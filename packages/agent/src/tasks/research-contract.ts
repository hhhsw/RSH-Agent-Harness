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

export function renderResearchTaskContract(contract: ResearchTaskContract): string {
  if (contract.version !== 1) throw new Error('Unsupported public research task contract version');
  const { goal, ...publicContract } = contract;
  return [goal, 'Public research task contract', JSON.stringify(publicContract)].join('\n');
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
  const candidates = files.filter(file => !file.input && get(object(decode(file.content)), 'kind') === contract.report.kind);
  const written = candidates.filter(file => trusted.some(receipt => receipt.operation === 'write' && current(receipt.file, file)));
  const file = written.length === 1 ? written[0] : undefined;
  const committedWrite = file && trusted.find(receipt => receipt.operation === 'write' && current(receipt.file, file));
  const artifact = committedWrite && { file: fileVersion(committedWrite.file), receiptId: committedWrite.id };
  if (!artifact) {
    add('report', 'kind', written.length > 1 ? 'submit exactly one current JSON report with kind=' + contract.report.kind
      : 'write a current JSON report with kind=' + contract.report.kind + ' and keep its successful write receipt');
  }
  const report = file && object(decode(file.content));
  for (const [key, shape] of Object.entries(contract.report.fields)) {
    if (report) validate(shape, get(report, key), key, (path, detail) => add('report', path, detail));
  }
  const sourceValues = get(report, 'sources');
  if (report && (!Array.isArray(sourceValues) || !sourceValues.length || sourceValues.some(name => typeof name !== 'string' || !name)
    || new Set(sourceValues).size !== sourceValues.length)) add('sources', 'sources', 'must be a nonempty array of distinct filenames');
  const cited = new Set(Array.isArray(sourceValues) ? sourceValues.filter((source): source is string => typeof source === 'string') : []);
  const verifiedSources: ResearchAcceptance['sources'][number][] = [];
  for (const path of new Set([...contract.requiredSources, ...cited])) {
    if (path === file?.path) {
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
