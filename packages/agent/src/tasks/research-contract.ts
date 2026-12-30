import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { inspectTaskSemantics } from '../research/task-semantics';
import { researchProseValidationVersion } from '../research/prose-checks';
import { inspectResearchDependencies, researchDependencies, type ResearchDependencyNode } from '../research/task-dependencies';
import type { ResearchAcceptance, ResearchAcceptanceIssue, ResearchDiagnostic, ResearchField, ResearchFileSnapshot, ResearchFileVersion,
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

type DiagnosticDetail = Omit<ResearchDiagnostic, 'fingerprint'> & { readonly subject?: string; readonly checkPointer?: string };
type AddIssue = (stage: ResearchAcceptanceIssue['stage'], field: string, message: string, diagnostic?: DiagnosticDetail) => void;

function escapePointer(key: string): string {
  return key.replaceAll('~', '~0').replaceAll('/', '~1');
}

function describe(value: unknown): string {
  return value === undefined ? 'missing' : value === null ? 'null' : Array.isArray(value) ? 'array(' + value.length + ')' :
    typeof value === 'object' ? 'object' : typeof value;
}

function observedValue(value: unknown): string {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'string') return JSON.stringify(value.slice(0, 80));
  return describe(value);
}

function firstDifference(expected: unknown, provided: unknown, pointer = ''): { pointer: string; expected: unknown; provided: unknown } {
  const left = object(expected);
  const right = object(provided);
  if (left && right) {
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      if (!isDeepStrictEqual(get(left, key), get(right, key))) {
        return firstDifference(get(left, key), get(right, key), pointer + '/' + escapePointer(key));
      }
    }
  }
  if (Array.isArray(expected) && Array.isArray(provided) && expected.length === provided.length) {
    const index = expected.findIndex((value, offset) => !isDeepStrictEqual(value, provided[offset]));
    if (index >= 0) return firstDifference(expected[index], provided[index], pointer + '/' + index);
  }
  return { pointer, expected, provided };
}

function validate(field: ResearchField, value: unknown, path: string,
  issue: (path: string, detail: string, pointer: string, expected: string, observed: string, code?: string) => void,
  exact = false, pointer = ''): void {
  if (field.nullable && value === null) return;
  const fail = (detail: string) => issue(path, detail, pointer, field.type, describe(value));
  switch (field.type) {
    case 'object': {
      const item = object(value);
      if (!item) return fail('must be an object');
      for (const [key, child] of Object.entries(field.fields)) {
        validate(child, get(item, key), path ? path + '.' + key : key, issue, exact, pointer + '/' + escapePointer(key));
      }
      if (exact) for (const key of Object.keys(item)) {
        if (!Object.hasOwn(field.fields, key)) {
          issue(path ? path + '.' + fieldLabel(key) : fieldLabel(key), 'contains an extra field',
            pointer + '/' + escapePointer(key), 'absent', describe(item[key]), 'EXTRA_FIELD');
        }
      }
      break;
    }
    case 'record': {
      const item = object(value);
      if (!item || Object.keys(item).length < (field.minEntries ?? 0)) return fail('must be a populated object');
      for (const [key, itemValue] of Object.entries(item)) {
        validate(field.values, itemValue, path + '.' + fieldLabel(key), issue, exact, pointer + '/' + escapePointer(key));
      }
      break;
    }
    case 'array': {
      if (!Array.isArray(value) || (field.length !== undefined && value.length !== field.length)) {
        return fail(field.length === undefined ? 'must be an array' : 'must contain ' + field.length + ' entries');
      }
      if (field.maxLength !== undefined && value.length > field.maxLength) return fail('must contain at most ' + field.maxLength + ' entries');
      value.forEach((item, index) => validate(field.items, item, path + '[' + index + ']', issue, exact, pointer + '/' + index));
      const values = field.uniqueBy ? value.map(item => get(object(item), field.uniqueBy!)) : value;
      if ((field.uniqueBy || field.requiredValues) && new Set(values).size !== values.length) fail('contains duplicate entries');
      for (const expected of field.requiredValues ?? []) {
        if (!values.includes(expected)) fail('must include ' + expected);
      }
      break;
    }
    case 'string':
      if (typeof value !== 'string' || value.trim().length < (field.minLength ?? 1)) return fail('must be a nonempty string');
      if (field.enum && !field.enum.includes(value)) fail('must be one of ' + field.enum.join(', '));
      if (field.pattern && !new RegExp(field.pattern, 'u').test(value)) fail('does not match the public format');
      break;
    case 'boolean':
      if (typeof value !== 'boolean') fail('must be a boolean');
      break;
    default:
      if (typeof value !== 'number' || !Number.isFinite(value) || (field.type === 'integer' && !Number.isSafeInteger(value))) {
        return fail('must be a finite ' + field.type + (field.unit ? ' (' + field.unit + ')' : ''));
      }
      if ((field.min !== undefined && value < field.min) || (field.max !== undefined && value > field.max)) {
        fail('must be within the public range' + (field.unit ? ' (' + field.unit + ')' : ''));
      }
  }
}

function stdoutFields(shape: ResearchField, findings: unknown,
  issue: Parameters<typeof validate>[3]): void {
  validate(shape, findings, '', issue, true);
}

export function inspectResearchProgramStdout(contract: ResearchTaskContract, receipt: ResearchTaskReceipt) {
  const shape = contract.program?.stdout;
  if (contract.version !== 3 || shape?.type !== 'object' || receipt.operation !== 'run' ||
      digest(receipt.stdout) !== receipt.stdoutSha256) return undefined;
  const findings = object(decode(receipt.stdout));
  if (!findings) return undefined;
  const fields = Object.entries(shape.fields);
  const resemblesDeliverable = (value: Record<string, unknown> | undefined) => {
    if (!value) return false;
    const matches = fields.filter(([key, field]) => {
      const item = get(value, key);
      if (item === undefined) return false;
      let valid = true;
      validate(field, item, '', () => { valid = false; }, true);
      return valid;
    }).length;
    return matches >= Math.max(1, fields.length - 1) && matches > fields.length / 2;
  };
  if (!resemblesDeliverable(findings) && !resemblesDeliverable(object(get(findings, 'findings')))) return undefined;
  const issues: string[] = [];
  stdoutFields(shape, findings, (_field, _detail, pointer, _expected, observed, code) => {
    if (issues.length < 6) issues.push((code === 'EXTRA_FIELD' ? 'extra' : observed === 'missing' ? 'missing' : 'invalid')
      + ' ' + JSON.stringify(pointer.slice(0, 96)));
  });
  return { hint: issues.length ? 'If this run is your deliverable program, its stdout has ' + issues.join(', ') +
    '. Correct the output, rerun it, then update the report. Auxiliary output is allowed.' : undefined };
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

type BoundRun = Extract<ResearchTaskReceipt, { operation: 'run' }>;
type ReportArtifact = NonNullable<ResearchAcceptance['artifact']>;
const scriptPath = '^(?=.{1,96}$)[A-Za-z0-9][A-Za-z0-9_.-]*\\.(?:js|mjs|cjs)$';
const programShape: ResearchField = { type: 'object', fields: {
  path: { type: 'string', pattern: scriptPath },
  arguments: { type: 'array', items: { type: 'string', minLength: 0 } },
} };

function boundExecution({ contract, receipts, startedFiles, files, artifact, report, add }: {
  contract: ResearchTaskContract; receipts: readonly ResearchTaskReceipt[]; startedFiles: readonly ResearchFileVersion[];
  files: ReadonlyMap<string, ResearchFileSnapshot>; artifact?: ReportArtifact; report?: Record<string, unknown>; add: AddIssue;
}) {
  const chosen = object(get(report, 'program'));
  const path = get(chosen, 'path');
  const args = get(chosen, 'arguments');
  if (!artifact || typeof path !== 'string' || !new RegExp(scriptPath, 'u').test(path) || !Array.isArray(args) ||
      args.some(arg => typeof arg !== 'string')) return undefined;
  const issue = (code: string, affected: string, pointer: string, expected: string, observed: string,
    nextStep: string, checkPointer?: string) =>
    add('execution', pointer, nextStep, { code, artifact: affected, pointer, expected, observed, nextStep,
      disposition: 'repairable', checkPointer });
  if (args.length > 16 || args.some(arg => Buffer.byteLength(arg) > 256 || arg.includes('\0'))) {
    issue('INVALID_ARGUMENTS', artifact.file.path, '/program/arguments', 'up to 16 strings of at most 256 UTF-8 bytes each, without NUL',
      'argument list exceeds the public limits', 'Correct the argument list and run the declared script with it.');
    return undefined;
  }
  const script = files.get(path);
  if (!script || script.input || path === artifact.file.path ||
      contract.program?.freshScript && !receipts.some(receipt => receipt.operation === 'write' && current(receipt.file, script))) {
    issue('INVALID_SCRIPT', artifact.file.path, '/program/path', 'eligible JavaScript deliverable',
      !script ? 'missing file ' + path : script.input ? 'read-only file ' + path : 'file is ineligible for this phase',
      'Write or select an eligible JavaScript deliverable and run it.');
    return undefined;
  }
  const expected = new Map(startedFiles.map(file => [file.path, file]));
  let latest: { receipt: BoundRun; index: number; valid: boolean } | undefined;
  let otherArgs = false;
  for (const [index, receipt] of receipts.entries()) {
    if (receipt.operation === 'write') {
      if (receipt.file.revision !== (expected.get(receipt.file.path)?.revision ?? 0) + 1) break;
      expected.set(receipt.file.path, receipt.file);
    }
    if (receipt.operation !== 'run' || receipt.file.path !== path) continue;
    if (!isDeepStrictEqual(receipt.arguments, args)) { otherArgs = true; continue; }
    latest = { receipt, index, valid: completeSnapshot(expected, receipt.inputs) &&
      sameVersion(receipt.file, expected.get(path)) && digest(receipt.stdout) === receipt.stdoutSha256 };
  }
  if (!latest || !latest.valid || expected.size !== files.size ||
      ![...expected.values()].every(file => current(file, files.get(file.path)))) {
    issue('RUN_REQUIRED', path, '', 'successful current-phase run with the declared arguments and intact receipt',
      otherArgs && !latest ? 'script ran with different arguments' : 'no matching trusted run',
      'Run ' + path + ' with the declared arguments and write the report from that output.');
    return undefined;
  }
  const { receipt, index } = latest;
  const executionInputs = receipt.inputs.filter(file => file.path !== artifact.file.path);
  const currentWorkspace = [...files.values()].filter(file => file.path !== artifact.file.path);
  if (!current(receipt.file, script) || executionInputs.length !== currentWorkspace.length ||
      !executionInputs.every(file => current(file, files.get(file.path)))) {
    issue('STALE_RUN', path, '', 'run using the current script and workspace versions',
      'script or workspace changed since the matching run',
      'Run ' + path + ' again after completing script and workspace changes, then update the report.');
    return { rerun: fileVersion(script) };
  }
  const findings = object(decode(receipt.stdout));
  const shape = contract.program?.stdout;
  let valid = !!findings && !!shape;
  if (!valid) {
    issue('STDOUT_JSON', path, '', 'one JSON object without duplicate keys', 'invalid, ambiguous or non-object stdout',
      'Make the script print one JSON object, rerun it, and update findings.');
  } else if (shape) {
    stdoutFields(shape, findings, (_field, detail, pointer, expected, observed, code) => {
      valid = false;
      issue(code ?? 'STDOUT_FIELD', path, pointer, expected + ' (' + detail + ')', observed,
        'Correct stdout at ' + (pointer ? JSON.stringify(pointer) : 'the root') + ', rerun the script, and update findings.');
    });
  }
  if (valid && !isDeepStrictEqual(findings, get(report, 'findings'))) {
    valid = false;
    const change = firstDifference(findings, get(report, 'findings'), '/findings');
    issue('FINDINGS_MISMATCH', artifact.file.path, change.pointer, 'value from the declared run (' +
      describe(change.expected) + ') ' + observedValue(change.expected), 'report has ' + observedValue(change.provided),
      'Update only the differing report findings using stdout from the declared run.', '/findings');
  }
  if (valid && receipts.findIndex(item => item.id === artifact.receiptId) <= index) {
    valid = false;
    issue('REPORT_PRECEDES_RUN', artifact.file.path, '/findings', 'report written after the selected run',
      'report write occurred before the selected run', 'Write the report after the selected run.');
  }
  const execution = { file: fileVersion(receipt.file), receiptId: receipt.id, stdoutSha256: receipt.stdoutSha256, verifiedFindings: valid };
  const workspace = receipt.inputs.map(fileVersion).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const binding = valid ? { report: artifact.file, reportReceiptId: artifact.receiptId, script: execution.file,
    runReceiptId: receipt.id, arguments: [...args] as string[], workspace, workspaceSha256: digest(JSON.stringify(workspace)),
    stdoutSha256: receipt.stdoutSha256 } : undefined;
  return { execution, executionInputs, binding };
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
export const researchBoundTaskPromptVersion = 3;

function sampleValue(shape: ResearchField): unknown {
  switch (shape.type) {
    case 'object': return Object.fromEntries(Object.entries(shape.fields).map(([key, child]) => [key, sampleValue(child)]));
    case 'record': return { example: sampleValue(shape.values) };
    case 'array': return Array.from({ length: shape.length ?? 1 }, () => sampleValue(shape.items));
    case 'string': return 'example';
    case 'boolean': return false;
    default: return shape.min ?? 0;
  }
}

const referenceDigest = { type: 'string', pattern: '^[a-f0-9]{64}$' } as const;
const memoryReferenceShape = {
  type: 'array', maxLength: 128, uniqueBy: 'id', items: {
    type: 'object', fields: { id: referenceDigest, digest: referenceDigest },
  },
} as const satisfies ResearchField;

export function reportInstructions(contract: ResearchTaskContract): string {
  const kind = JSON.stringify(contract.report.kind);
  const fields = Object.keys(contract.report.fields);
  const stdoutExample = contract.version === 3 && contract.program?.stdout ? JSON.stringify(sampleValue(contract.program.stdout)) : undefined;
  return [
    '将本阶段的交付写为一个可解析的 JSON 对象，文件名自选。',
    'JSON 根对象必须直接包含 "kind" 和 "sources"。',
    '顶层 "kind" 的固定值为 ' + kind + '。',
    '顶层 "sources" 是本阶段实际读取并用于核对的文件原名数组。'
      + (contract.requiredSources.length ? '必需文件为 ' + JSON.stringify(contract.requiredSources) + '。' : ''),
    ...(fields.length ? ['将这些业务字段直接放在 JSON 根对象，与 "kind" 和 "sources" 并列：' + fields.join('、') + '。'] : []),
    ...(contract.version === 3 ? [
      '所有固定结构的 JSON 对象只接受约定的字段。类型为 record 的对象接受实际数据键。',
      '只有在已读取并列出记忆对应的当前来源后，才可选填 memoryReferences，记录宿主本阶段提供的原样 {id, digest}。记忆引用不能代替证据。',
      ...(contract.priorReport ? ['实际读取至少一份前阶段已通过公开交付验收的 JSON，并在 sources 引用其当前原名。'] : []),
      ...(contract.program ? [
        '在报告顶层的 program 填写实际交付脚本 { "path": "文件名.mjs", "arguments": [] }。arguments 是运行时按顺序传入的字符串数组，省略工具 arguments 等价于 []。每项最多 256 字节，最多 16 项，不含 NUL。',
        '完成用到的文件后，对声明的脚本和参数进行最后一次成功执行，再写报告。宿主用实际运行与写入记录绑定脚本版本、运行文件快照、参数、stdout 摘要及报告版本。辅助脚本的输出不能作为声明脚本的凭据。',
        'stdout 根对象遵循 stdoutSchema。报告 findings 等于完整 stdout 对象。以下用虚构值演示 stdout 根结构：'
          + stdoutExample + '。在根对象外加 {"findings": ...} 包装，或加入额外字段，均无法验收。',
      ] : []),
    ] : []),
    '报告只需填写交付数据。宿主自动根据实际工具调用记录写入、读取与执行回执，报告无需填写回执 ID。',
  ].join('\n');
}

export function renderResearchTaskContract(contract: ResearchTaskContract, { unified = true } = {}): string {
  if (![1, 2, 3].includes(contract.version)) throw new Error('Unsupported public research task contract version');
  const { goal, report, requiredSources, ...publicContract } = contract;
  const boundProgram = contract.version === 3 ? contract.program : undefined;
  const reportSchema = { type: 'object', fields: { ...report.fields,
    ...(boundProgram && unified ? { findings: { $ref: '#/stdoutSchema' } } : {}), kind: { type: 'string', enum: [report.kind] },
    sources: { type: 'array', items: { type: 'string' }, requiredValues: requiredSources },
    ...(contract.version === 3 ? { memoryReferences: { ...memoryReferenceShape, optional: true },
      ...(contract.program ? { program: programShape } : {}) } : {}) } };
  if (contract.version === 3 && !unified) {
    const { program, ...publicRules } = publicContract;
    return [goal, reportInstructions(contract), '报告字段 ' + JSON.stringify(reportSchema),
      ...(program ? ['stdoutSchema ' + JSON.stringify(program.stdout), '程序规则 ' + JSON.stringify({ freshScript: program.freshScript })] : []),
      '阶段规则 ' + JSON.stringify(publicRules)].join('\n\n');
  }
  return [goal, reportInstructions(contract), '公开字段约定（以下是类型说明，报告应填写实际值）',
    JSON.stringify({ ...publicContract, reportSchema, ...(boundProgram ? {
      program: boundProgram.freshScript ? { freshScript: true } : {},
      stdoutSchema: boundProgram.stdout,
    } : {}) })].join('\n\n');
}

export function inspectResearchTask({ contract, phaseId, startedFiles, files, receipts, priorPhaseDependencies, priorReports }: {
  contract: ResearchTaskContract;
  phaseId: string;
  startedFiles: readonly ResearchFileVersion[];
  files: readonly ResearchFileSnapshot[];
  /** Successful trusted observations in tool execution order. */
  receipts: readonly ResearchTaskReceipt[];
  /** Previously accepted phase graph. File revisions are scoped to their phase. */
  priorPhaseDependencies?: readonly ResearchDependencyNode[];
  /** Reports accepted in earlier phases. Their content must still be current and actually read. */
  priorReports?: readonly ResearchFileVersion[];
}): ResearchAcceptance {
  if (![1, 2, 3].includes(contract.version)) throw new Error('Unsupported public research task contract version');
  const bound = contract.version === 3;
  if (bound && contract.program && (!contract.program.stdout || !isDeepStrictEqual(contract.report.fields.findings, contract.program.stdout))) {
    throw new Error('Bound program requires matching findings and stdout schemas');
  }
  const byPath = new Map(files.map(file => [file.path, file]));
  const eligible = receipts.filter(receipt => receipt.version === (bound ? 2 : 1) && receipt.phaseId === phaseId && receipt.outcome === 'success');
  const receiptCounts = new Map<string, number>();
  if (bound) for (const receipt of eligible) receiptCounts.set(receipt.id, (receiptCounts.get(receipt.id) ?? 0) + 1);
  const trusted = eligible.filter(receipt => !bound || receiptCounts.get(receipt.id) === 1).reverse();
  const issues: ResearchAcceptanceIssue[] = [];
  const add: AddIssue = (stage, field, message, diagnostic) => {
    if (issues.length >= 24) return;
    const raw: DiagnosticDetail = diagnostic ?? { code: 'PUBLIC_CHECK', artifact: candidate?.file.path ?? '(report)',
      pointer: '/' + field.split('.').map(escapePointer).join('/'), expected: message, observed: 'check did not pass',
      nextStep: message, disposition: 'repairable' as const };
    const { subject, checkPointer, ...publicDetail } = raw;
    const detail = bound ? { ...publicDetail, fingerprint: digest(JSON.stringify([contract.version, contract.id,
      stage, raw.code, checkPointer ?? raw.pointer, subject])) } : undefined;
    issues.push({ stage, field, message, ...(detail ? { diagnostic: detail } : {}) });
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
    const unparsed = bound && !candidate && !written.length ? files.filter(file =>
      !file.input && /\.json$/u.test(file.path) && !object(decode(file.content)) &&
      trusted.some(receipt => receipt.operation === 'write' && current(receipt.file, file))) : [];
    const malformed = unparsed.length === 1 ? unparsed[0] : undefined;
    add('report', 'kind', candidate ? '请修正现有文件 ' + fieldLabel(candidate.file.path) + ' 的顶层 "kind"，固定值为 ' + kind + '。'
      : written.length > 1 ? '请仅保留一份顶层 "kind" 为 ' + kind + ' 的当前 JSON 报告。'
        : '请写入 JSON 报告并将顶层 "kind" 设为 ' + kind + '。', {
      code: written.length > 1 ? 'REPORT_AMBIGUOUS' : candidate ? 'REPORT_KIND' : malformed ? 'REPORT_JSON' : 'REPORT_REQUIRED',
      artifact: candidate?.file.path ?? malformed?.path ?? '(report)', pointer: malformed ? '' : '/kind',
      expected: 'one current JSON object with kind ' + kind + ' and no duplicate keys',
      observed: written.length > 1 ? written.length + ' reports: ' + written.map(item => item.file.path).join(', ') :
        candidate ? observedValue(get(candidate.document, 'kind')) :
          malformed ? 'current JSON file has an invalid, ambiguous or non-object root' : 'no report selected',
      nextStep: written.length > 1 ? 'Keep the intended report and change kind in the other current files.' :
        malformed ? 'Correct the JSON in this file if it is the intended report.' :
          'Write one current JSON report with the stated kind.', disposition: 'repairable',
    });
  }
  const report = candidate?.document;
  if (bound && report) {
    const shape: ResearchField = { type: 'object', fields: { ...contract.report.fields, kind: { type: 'string' },
      sources: { type: 'array', items: { type: 'string' } }, ...(contract.program ? { program: programShape } : {}),
      ...(Object.hasOwn(report, 'memoryReferences') ? { memoryReferences: memoryReferenceShape } : {}) } };
    validate(shape, report, '', (field, detail, pointer, expected, observed, code) => add('report', field, detail, {
      code: code ?? 'REPORT_FIELD', artifact: candidate!.file.path, pointer, expected: expected + ' (' + detail + ')',
      observed, nextStep: code === 'EXTRA_FIELD' ? 'Remove only the extra field.' : 'Correct the report field and preserve verified fields.',
      disposition: 'repairable',
    }), true);
  } else if (report) for (const [key, shape] of Object.entries(contract.report.fields)) {
    validate(shape, get(report, key), key, (path, detail) => add('report', path, detail));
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
    const unavailable = !byPath.has(path);
    const required = contract.requiredSources.includes(path);
    if (!read) add('sources', 'sources', 'read the current version of ' + fieldLabel(path), {
      code: 'SOURCE_READ_REQUIRED', artifact: path, pointer: '', expected: 'read receipt for the current source version',
      observed: unavailable ? 'file unavailable' : 'no current read receipt',
      nextStep: !unavailable ? 'Read the current source before finalizing.' : required ? 'Report that required source is unavailable.' :
        'Remove the unavailable optional source citation.',
      disposition: unavailable && required ? 'blocked' : 'repairable', subject: path,
    });
    if (report && !cited.has(path)) add('sources', 'sources', 'must cite ' + fieldLabel(path), {
      code: 'SOURCE_CITATION_REQUIRED', artifact: candidate!.file.path, pointer: '/sources', expected: 'citation to ' + fieldLabel(path),
      observed: 'source missing from citations', nextStep: 'Add the original filename after reading the current source.', disposition: 'repairable',
      subject: path,
    });
    if (read && cited.has(path)) verifiedSources.push({ file: fileVersion(read.file), receiptId: read.id });
  }
  for (const check of contract.sourceChecks ?? []) {
    const source = byPath.get(check.source);
    if (source && report && verifiedSources.some(item => item.file.path === check.source)
        && !sourceMatches(check, source.content, get(report, check.reportField))) {
      add('report', check.reportField, 'must match the cited fields in the current ' + check.source);
    }
  }
  if (bound && contract.priorReport) {
    const earlier = (priorReports ?? []).filter(file => byPath.get(file.path)?.sha256 === file.sha256);
    if (!earlier.some(file => verifiedSources.some(source => source.file.path === file.path && source.file.sha256 === file.sha256))) {
      add('sources', 'sources', 'read and cite a retained report accepted in an earlier phase', {
        code: 'PRIOR_REPORT_REQUIRED', artifact: candidate?.file.path ?? '(report)', pointer: '/sources',
        expected: 'read receipt and citation for an accepted earlier report',
        observed: earlier.length ? 'accepted reports available: ' + earlier.map(file => file.path).join(', ') : 'no accepted earlier report available',
        nextStep: earlier.length ? 'Read an accepted earlier report and add its filename to sources.' : 'Report the missing earlier evidence.',
        disposition: earlier.length ? 'repairable' : 'blocked',
      });
    }
  }
  let execution: ResearchAcceptance['execution'];
  let binding: ResearchAcceptance['binding'];
  let rerun: ResearchAcceptance['rerun'];
  let executionInputs: readonly ResearchFileVersion[] = [];
  if (bound && contract.program) {
    const result = boundExecution({ contract, receipts: [...trusted].reverse(), startedFiles, files: byPath, artifact, report, add });
    if (result) {
      execution = result.execution;
      executionInputs = result.executionInputs ?? [];
      binding = result.binding;
      rerun = result.rerun;
    }
  } else if (contract.program) {
    const fresh = currentExecutions([...trusted].reverse(), startedFiles, byPath, contract);
    const matching = fresh.find(item => isDeepStrictEqual(item.findings, get(report, 'findings')))?.receipt;
    const receipt = matching ?? (contract.version === 2 ? fresh[0]?.receipt : undefined);
    if (receipt) {
      execution = { file: fileVersion(receipt.file), receiptId: receipt.id, stdoutSha256: receipt.stdoutSha256,
        ...(contract.version === 2 ? { verifiedFindings: !!matching } : {}) };
      executionInputs = receipt.inputs;
    }
    if (!matching) {
      if (contract.version === 2 && contract.semantics?.some(rule => rule.rule === 'iris-fraction') && report) {
        const findings = object(get(report, 'findings'));
        const staleMatches = new Map<string, ResearchFileVersion>();
        for (const item of trusted) {
          if (item.operation !== 'run' || !findings || digest(item.stdout) !== item.stdoutSha256 ||
              !isDeepStrictEqual(decode(item.stdout), findings) || byPath.get(item.file.path)?.input ||
              !current(item.file, byPath.get(item.file.path)) ||
              !trusted.some(write => write.operation === 'write' && sameVersion(write.file, item.file))) continue;
          staleMatches.set(item.file.path, fileVersion(item.file));
        }
        if (staleMatches.size === 1) rerun = staleMatches.values().next().value;
      }
      if (rerun) add('execution', 'findings', 'Run ' + fieldLabel(rerun.path) +
        ' again after completing all auxiliary file changes. The earlier run matching findings no longer matches the current workspace.');
      else if (!fresh.length) add('execution', 'findings', 'run the current deliverable script successfully against current inputs and emit one JSON object');
      else if (report) add('execution', 'findings', 'must match JSON stdout from a successful current run');
    }
  }
  const semantics = contract.version >= 2 && report && contract.semantics
    ? inspectTaskSemantics(contract.semantics, report, path =>
      verifiedSources.some(item => item.file.path === path) ? byPath.get(path)?.content : undefined, decode)
    : undefined;
  for (const entry of semantics ?? []) {
    if (entry.status === 'incorrect' || entry.status === 'missing-evidence') add('report', entry.field, entry.message);
  }
  const declarations = artifact && !issues.length ? Object.keys(contract.report.fields).filter(field =>
    !semantics?.some(entry => entry.status === 'pending-review' && (entry.field === field || entry.field.startsWith(field + '.'))))
    .map(field => ({
    id: digest(JSON.stringify([phaseId, contract.id, artifact.receiptId, field])), artifactReceiptId: artifact.receiptId,
    artifact: artifact.file, field, sources: verifiedSources, ...(field === 'findings' && execution ? { runReceiptId: execution.receiptId } : {}),
  })) : [];
  const priorPhaseDependencyImpact = contract.version >= 2 && priorPhaseDependencies?.length
    ? inspectResearchDependencies(priorPhaseDependencies, files.filter(file => digest(file.content) === file.sha256), { contentOnly: true })
    : undefined;
  return { contractId: contract.id, contractVersion: contract.version, phaseId, issues,
    ...(artifact ? { artifact } : {}), ...(execution ? { execution } : {}), sources: verifiedSources, declarations,
    ...(binding ? { binding } : {}),
    ...(semantics ? { semantics, proseValidationVersion: researchProseValidationVersion } : {}),
    ...(rerun ? { rerun } : {}),
    ...(priorPhaseDependencyImpact ? { priorPhaseDependencyImpact } : {}),
    ...(contract.version >= 2 ? { dependencies: researchDependencies({ artifact, execution, sources: verifiedSources, declarations },
      contract.semantics?.filter(rule => rule.rule === 'adjudicated-accuracy').map(rule => rule.method) ?? [], executionInputs) } : {}) };
}
