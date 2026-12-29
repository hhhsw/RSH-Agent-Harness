import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ResearchAcceptance, ResearchAcceptanceIssue, ResearchField, ResearchFileSnapshot, ResearchFileVersion,
  ResearchTaskContract, ResearchTaskReceipt } from './research-contract-types';

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function decode(text: string): unknown {
  let value: unknown;
  try { value = JSON.parse(text) as unknown; } catch { return undefined; }
  // Check duplicate keys after validating JSON syntax, including escaped aliases.
  const tokens = [...text.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]:]/gu)].map(match => match[0]);
  const scopes: (Set<string> | undefined)[] = [];
  for (const [index, token] of tokens.entries()) {
    if (token === '{') scopes.push(new Set());
    else if (token === '[') scopes.push(undefined);
    else if (token === '}' || token === ']') scopes.pop();
    else if (token.startsWith('"') && tokens[index + 1] === ':') {
      const scope = scopes.at(-1);
      const key = JSON.parse(token) as string;
      if (scope?.has(key)) return undefined;
      scope?.add(key);
    }
  }
  return value;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function get(value: Record<string, unknown> | undefined, key: string): unknown {
  return value && Object.hasOwn(value, key) ? value[key] : undefined;
}

function fieldLabel(name: string): string {
  return name.slice(0, 96).replace(/[^\p{L}\p{N}._/-]/gu, '?');
}

function validate(field: ResearchField, value: unknown, path: string, issue: (path: string, detail: string) => void): void {
  switch (field.type) {
    case 'object': {
      const item = object(value);
      if (!item) return issue(path, 'must be an object');
      for (const [key, child] of Object.entries(field.fields)) validate(child, get(item, key), path + '.' + key, issue);
      break;
    }
    case 'record': {
      const item = object(value);
      if (!item || Object.keys(item).length < (field.minEntries ?? 0)) return issue(path, 'must be a populated object');
      for (const [key, itemValue] of Object.entries(item)) validate(field.values, itemValue, path + '.' + fieldLabel(key), issue);
      break;
    }
    case 'array': {
      if (!Array.isArray(value) || (field.length !== undefined && value.length !== field.length)) {
        return issue(path, field.length === undefined ? 'must be an array' : 'must contain ' + field.length + ' entries');
      }
      value.forEach((item, index) => validate(field.items, item, path + '[' + index + ']', issue));
      const values = field.uniqueBy ? value.map(item => get(object(item), field.uniqueBy!)) : value;
      if ((field.uniqueBy || field.requiredValues) && new Set(values).size !== values.length) issue(path, 'contains duplicate entries');
      for (const expected of field.requiredValues ?? []) {
        if (!values.includes(expected)) issue(path, 'must include ' + expected);
      }
      break;
    }
    case 'string':
      if (typeof value !== 'string' || value.trim().length < (field.minLength ?? 1)) return issue(path, 'must be a nonempty string');
      if (field.enum && !field.enum.includes(value)) issue(path, 'must be one of ' + field.enum.join(', '));
      if (field.pattern && !new RegExp(field.pattern, 'u').test(value)) issue(path, 'does not match the public format');
      break;
    case 'boolean':
      if (typeof value !== 'boolean') issue(path, 'must be a boolean');
      break;
    default:
      if (typeof value !== 'number' || !Number.isFinite(value) || (field.type === 'integer' && !Number.isSafeInteger(value))) {
        return issue(path, 'must be a finite ' + field.type + (field.unit ? ' (' + field.unit + ')' : ''));
      }
      if ((field.min !== undefined && value < field.min) || (field.max !== undefined && value > field.max)) {
        issue(path, 'must be within the public range' + (field.unit ? ' (' + field.unit + ')' : ''));
      }
  }
}

function fileVersion({ path, sha256, revision }: ResearchFileVersion): ResearchFileVersion {
  return { path, sha256, revision };
}

function current(expected: ResearchFileVersion, actual: ResearchFileSnapshot | undefined): boolean {
  return !!actual && expected.path === actual.path && expected.sha256 === actual.sha256
    && expected.revision === actual.revision && digest(actual.content) === actual.sha256;
}

function sameVersion(expected: ResearchFileVersion, actual: ResearchFileVersion | undefined): boolean {
  return !!actual && expected.path === actual.path && expected.sha256 === actual.sha256 && expected.revision === actual.revision;
}

function completeSnapshot(expected: ReadonlyMap<string, ResearchFileVersion>, inputs: readonly ResearchFileVersion[]): boolean {
  return expected.size === inputs.length && new Set(inputs.map(input => input.path)).size === inputs.length
    && inputs.every(input => sameVersion(input, expected.get(input.path)));
}

function currentExecutions(receipts: readonly ResearchTaskReceipt[], startedFiles: readonly ResearchFileVersion[],
  currentFiles: ReadonlyMap<string, ResearchFileSnapshot>, contract: ResearchTaskContract) {
  const expected = new Map(startedFiles.map(file => [file.path, file]));
  const written = new Set<string>();
  const executions = [];
  for (const receipt of receipts) {
    if (receipt.operation === 'write') {
      if (receipt.file.revision !== (expected.get(receipt.file.path)?.revision ?? 0) + 1) return [];
      expected.set(receipt.file.path, receipt.file);
      written.add(receipt.file.path);
    }
    if (receipt.operation !== 'run') continue;
    const { file, inputs, stdout, stdoutSha256 } = receipt;
    if (!completeSnapshot(expected, inputs) || !sameVersion(file, expected.get(file.path))
        || currentFiles.get(file.path)?.input || contract.program?.freshScript && !written.has(file.path)
        || !contract.requiredSources.every(path => expected.has(path))
        || !inputs.every(input => current(input, currentFiles.get(input.path)))
        || digest(stdout) !== stdoutSha256) continue;
    const findings = object(decode(stdout));
    if (findings) executions.push({ receipt, findings });
  }
  return expected.size === currentFiles.size && [...expected.values()].every(file => current(file, currentFiles.get(file.path)))
    ? executions.reverse() : [];
}

function sourceMatches(check: NonNullable<ResearchTaskContract['sourceChecks']>[number], text: string, value: unknown): boolean {
  if (check.rule === 'text') {
    if (typeof value !== 'string' || !value.trim()) return false;
    const citation = value.replace(/^https?:\/\/doi\.org\//u, '');
    return text.split(/\s+/u).includes(citation) || text.split(/\s+/u).includes('https://doi.org/' + citation);
  }
  const decoded = decode(text);
  if (check.rule === 'field') return value !== undefined && isDeepStrictEqual(value, get(object(decoded), check.sourceField));
  if (!Array.isArray(value) || !Array.isArray(decoded) || value.length !== decoded.length) return false;
  const originals = new Map(decoded.map(row => [get(object(row), check.key), object(row)]));
  const keys = new Set<unknown>();
  for (const row of value) {
    const record = object(row);
    const key = get(record, check.key);
    const original = originals.get(key);
    if (!record || key === undefined || keys.has(key) || !original
        || check.fields.some(field => !Object.hasOwn(record, field) || !isDeepStrictEqual(record[field], get(original, field)))) return false;
    keys.add(key);
  }
  return true;
}

export const researchTaskPromptVersion = 2;

export function reportInstructions(contract: ResearchTaskContract): string {
  const kind = JSON.stringify(contract.report.kind);
  const fields = Object.keys(contract.report.fields);
  return [
    '将本阶段的交付写为一个可解析的 JSON 对象，文件名自选。',
    'JSON 根对象必须直接包含 "kind" 和 "sources"。',
    '顶层 "kind" 的固定值为 ' + kind + '。',
    '顶层 "sources" 是本阶段实际读取并用于核对的文件原名数组。'
      + (contract.requiredSources.length ? '必需文件为 ' + JSON.stringify(contract.requiredSources) + '。' : ''),
    ...(fields.length ? ['将这些业务字段直接放在 JSON 根对象，与 "kind" 和 "sources" 并列：' + fields.join('、') + '。'] : []),
    '报告只需填写交付数据。宿主自动根据实际工具调用记录写入、读取与执行回执，报告无需填写回执 ID。',
  ].join('\n');
}

export function renderResearchTaskContract(contract: ResearchTaskContract): string {
  if (contract.version !== 1) throw new Error('Unsupported public research task contract version');
  const { goal, report, requiredSources, ...publicContract } = contract;
  const reportSchema = { type: 'object', fields: { ...report.fields, kind: { type: 'string', enum: [report.kind] },
    sources: { type: 'array', items: { type: 'string' }, requiredValues: requiredSources } } };
  return [goal, reportInstructions(contract), '公开字段约定（以下是类型说明，报告应填写实际值）',
    JSON.stringify({ ...publicContract, reportSchema })].join('\n\n');
}

export function inspectResearchTask({ contract, phaseId, startedFiles, files, receipts }: {
  contract: ResearchTaskContract;
  phaseId: string;
  startedFiles: readonly ResearchFileVersion[];
  files: readonly ResearchFileSnapshot[];
  /** Successful trusted observations in tool execution order. */
  receipts: readonly ResearchTaskReceipt[];
}): ResearchAcceptance {
  if (contract.version !== 1) throw new Error('Unsupported public research task contract version');
  const byPath = new Map(files.map(file => [file.path, file]));
  const trusted = receipts.filter(receipt => receipt.version === 1 && receipt.phaseId === phaseId && receipt.outcome === 'success').reverse();
  const issues: ResearchAcceptanceIssue[] = [];
  const add = (stage: ResearchAcceptanceIssue['stage'], field: string, message: string) => {
    if (issues.length < 24) issues.push({ stage, field, message });
  };
  const documents = files.flatMap(file => {
    if (file.input) return [];
    const write = trusted.find(receipt => receipt.operation === 'write' && current(receipt.file, file));
    const document = write && object(decode(file.content));
    return write && document ? [{ file, write, document }] : [];
  });
  const written = documents.filter(({ document }) => get(document, 'kind') === contract.report.kind);
  const accepted = written.length === 1 ? written[0] : undefined;
  const artifact = accepted && { file: fileVersion(accepted.file), receiptId: accepted.write.id };
  const fields = Object.keys(contract.report.fields);
  const drafts = written.length === 0 && fields.length ? documents.filter(({ document }) =>
    fields.every(field => Object.hasOwn(document, field))) : [];
  // A unique near match can guide a fix, but acceptance still requires the exact kind.
  const candidate = accepted ?? (drafts.length === 1 ? drafts[0] : undefined);
  if (!artifact) {
    const kind = JSON.stringify(contract.report.kind);
    add('report', 'kind', candidate ? '请修正现有文件 ' + fieldLabel(candidate.file.path) + ' 的顶层 "kind"，固定值为 ' + kind + '。'
      : written.length > 1 ? '请仅保留一份顶层 "kind" 为 ' + kind + ' 的当前 JSON 报告。'
        : '请写入 JSON 报告并将顶层 "kind" 设为 ' + kind + '。');
  }
  const report = candidate?.document;
  for (const [key, shape] of Object.entries(contract.report.fields)) {
    if (report) validate(shape, get(report, key), key, (path, detail) => add('report', path, detail));
  }
  const sourceValues = get(report, 'sources');
  if (report && (!Array.isArray(sourceValues) || !sourceValues.length || sourceValues.some(name => typeof name !== 'string' || !name)
    || new Set(sourceValues).size !== sourceValues.length)) {
    add('sources', 'sources', '请将文件 ' + fieldLabel(candidate!.file.path) + ' 的顶层 "sources" 填为实际读取的文件原名数组，确保非空且无重复。');
  }
  const cited = new Set(Array.isArray(sourceValues) ? sourceValues.filter((source): source is string => typeof source === 'string') : []);
  const verifiedSources: ResearchAcceptance['sources'][number][] = [];
  for (const path of new Set([...contract.requiredSources, ...cited])) {
    if (path === candidate?.file.path) {
      add('sources', 'sources', 'the report cannot cite itself as research evidence');
      continue;
    }
    const read = trusted.find(receipt => receipt.operation === 'read' && receipt.file.path === path
      && current(receipt.file, byPath.get(path)));
    if (!read) add('sources', 'sources', 'read the current version of ' + fieldLabel(path));
    if (report && !cited.has(path)) add('sources', 'sources', 'must cite ' + fieldLabel(path));
    if (read && cited.has(path)) verifiedSources.push({ file: fileVersion(read.file), receiptId: read.id });
  }
  for (const check of contract.sourceChecks ?? []) {
    const source = byPath.get(check.source);
    if (source && report && verifiedSources.some(item => item.file.path === check.source)
        && !sourceMatches(check, source.content, get(report, check.reportField))) {
      add('report', check.reportField, 'must match the cited fields in the current ' + check.source);
    }
  }
  let execution: ResearchAcceptance['execution'];
  if (contract.program) {
    const fresh = currentExecutions([...trusted].reverse(), startedFiles, byPath, contract);
    const matching = fresh.find(item => isDeepStrictEqual(item.findings, get(report, 'findings')))?.receipt;
    if (matching) execution = { file: fileVersion(matching.file), receiptId: matching.id, stdoutSha256: matching.stdoutSha256 };
    else if (!fresh.length) add('execution', 'findings', 'run the current deliverable script successfully against current inputs and emit one JSON object');
    else if (report) add('execution', 'findings', 'must match JSON stdout from a successful current run');
  }
  const declarations = artifact && !issues.length ? Object.keys(contract.report.fields).map(field => ({
    id: digest(JSON.stringify([phaseId, contract.id, artifact.receiptId, field])), artifactReceiptId: artifact.receiptId,
    artifact: artifact.file, field, sources: verifiedSources, ...(field === 'findings' && execution ? { runReceiptId: execution.receiptId } : {}),
  })) : [];
  return { contractId: contract.id, contractVersion: 1, phaseId, issues,
    ...(artifact ? { artifact } : {}), ...(execution ? { execution } : {}), sources: verifiedSources, declarations };
}
