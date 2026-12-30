import { digestOf } from '../provider';
import { fragmentIdentity, validLocator } from './fragments';
import { batchSizeOf, observedBatchSizes, researchField, validResearch } from './research';
import { SYSTEM_B_TYPES } from './types';
import type { SystemBCandidate, SystemBLocator, SystemBOptions, SystemBResearchConditions, SystemBSource, SystemBSourceRef } from './types';

const kinds = new Set<unknown>(SYSTEM_B_TYPES);
export const candidateConfidences = ['fact', 'inferred', 'experimental'] as const;
export const candidateFields = {
  required: ['text', 'type', 'confidence', 'sourceIds'],
  optional: ['tags', 'evidenceIds', 'corrects', 'conditions', 'research', 'upstream'],
} as const;
export const candidateFieldLimits = { textBytes: 8192, ids: 32, conditions: 8, conditionBytes: 512, upstream: 16 } as const;
const confidences = new Set<unknown>(candidateConfidences);
const idPattern = /^[\p{L}\p{N}_.:@/+-]{1,256}$/u;
const candidateKeys = new Set<string>([...candidateFields.required, ...candidateFields.optional]);
const narrowTypes = new Set(['method', 'convention', 'limitation']);

export function validId(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value) && redactSystemBText(value) === value;
}
export function validDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
}

export function validSourceLocator(value: unknown): value is SystemBLocator {
  if (!validLocator(value)) return false;
  const text = JSON.stringify(value);
  return redactSystemBText(text) === text;
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function idList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= candidateFieldLimits.ids && value.every(validId)
    && new Set(value).size === value.length;
}

export function validCorrection(value: unknown): value is NonNullable<SystemBCandidate['corrects']> {
  return record(value) && Object.keys(value).length === 2 && validDigest(value.id) && validDigest(value.digest);
}

export function validUpstream(value: unknown): value is NonNullable<SystemBCandidate['upstream']> {
  return Array.isArray(value) && value.length <= candidateFieldLimits.upstream && value.every(validCorrection)
    && new Set(value.map(ref => ref.id)).size === value.length;
}

export function validCandidate(value: unknown): value is SystemBCandidate {
  return record(value) && Object.keys(value).every(key => candidateKeys.has(key))
    && typeof value.text === 'string' && value.text.trim().length > 0 && Buffer.byteLength(value.text) <= candidateFieldLimits.textBytes
    && !value.text.includes('\0') && kinds.has(value.type) && confidences.has(value.confidence)
    && idList(value.sourceIds) && value.sourceIds.length > 0
    && (value.tags === undefined || idList(value.tags)) && (value.evidenceIds === undefined || idList(value.evidenceIds))
    && (value.corrects === undefined || validCorrection(value.corrects))
    && (value.upstream === undefined || validUpstream(value.upstream))
    && (value.research === undefined || validResearch(value.research))
    && (value.conditions === undefined || Array.isArray(value.conditions) && value.conditions.length <= candidateFieldLimits.conditions
      && value.conditions.every(item => typeof item === 'string' && item.trim()
        && Buffer.byteLength(item) <= candidateFieldLimits.conditionBytes && !item.includes('\0')));
}

export function validateSources(sources: readonly SystemBSource[], binding: SystemBOptions): Map<string, SystemBSource> {
  if (!Array.isArray(sources) || sources.length === 0 || sources.length > 32) {
    throw new Error('System B requires between one and 32 bound sources');
  }
  const byId = new Map<string, SystemBSource>();
  let bytes = 0;
  for (const source of sources) {
    if (!source || !validId(source.id) || !validId(source.version) || byId.has(source.id)
      || typeof source.text !== 'string' || !source.text.trim()
      || source.session !== undefined && (!validId(source.session) || binding.session !== source.session)
      || source.branch !== undefined && (!validId(source.branch) || binding.branch !== source.branch)
      || source.tool !== undefined && !validId(source.tool) || source.task !== undefined && !validId(source.task)) {
      throw new Error('Invalid System B source binding');
    }
    bytes += Buffer.byteLength(source.text);
    if (bytes > 128_000) throw new Error('System B source budget exceeded');
    const fragment = source.fragment;
    if (fragment !== undefined) {
      if (!fragment || Object.keys(fragment).length !== 4 || !validSourceLocator(fragment.locator)
        || !validId(fragment.documentId) || !validDigest(fragment.documentVersion) || !validDigest(fragment.digest)) {
        throw new Error('Invalid System B fragment binding');
      }
      const identity = fragmentIdentity(fragment);
      if (identity.id !== source.id || identity.version !== source.version) throw new Error('Invalid System B fragment identity');
    }
    byId.set(source.id, {
      id: source.id, version: source.version, text: source.text,
      session: source.session, branch: source.branch, task: source.task, tool: source.tool,
      ...(fragment && { fragment: { ...fragment, locator: { ...fragment.locator } } }),
    });
  }
  return byId;
}

export function sourceReference(source: SystemBSource): SystemBSourceRef {
  const ref: SystemBSourceRef = { id: source.id, version: source.version };
  for (const key of ['session', 'branch', 'task', 'tool'] as const) {
    if (source[key] !== undefined) ref[key] = source[key];
  }
  if (source.fragment) ref.fragment = source.fragment;
  return ref;
}

// 候选只可提供授权来源的 ID，版本和会话等溯源字段从宿主来源表重建。
export function bindCandidate(candidate: SystemBCandidate, byId: ReadonlyMap<string, SystemBSource>): SystemBSourceRef[] {
  const refs = new Map<string, SystemBSourceRef>();
  for (const id of [...candidate.sourceIds, ...candidate.evidenceIds ?? []]) {
    const source = byId.get(id);
    if (!source) throw new Error('System B candidate references an unauthorized source');
    if (source.fragment && (!narrowTypes.has(candidate.type) || candidate.conditions?.length || candidate.research
      || redactSystemBText(source.text).trim() !== redactSystemBText(candidate.text).trim())) {
      throw new Error('Candidate must quote a host-bound standalone method, convention or limitation to use a fragment');
    }
    refs.set(id, sourceReference(source));
  }
  return [...refs.values()];
}

const pollution = /(?:\b(?:lorem ipsum|dummy data|synthetic fixture|test[ _-]?(?:fixture|canary|only)|fixture[ _-]?canary)\b|测试污染|仅供测试|测试夹具)/iu;
const privateMaterial = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu,
  /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis(?:s)?|amqp(?:s)?|mssql|sqlserver):\/\/[^\s<>"']+/giu,
  /\b(?:Bearer\s+)[a-z\d._~+/=-]+/giu,
  /\b(?:sk-(?:proj-)?|gh[pousr]_|github_pat_|AKIA)[a-z\d_-]{10,}\b/giu,
  /(?<=[?&])(?:token|access[_-]?token|refresh[_-]?token|api[_-]?key|password|secret)=[^&#\s<>"']+/giu,
  /\b(?:password|passwd|api[_ -]?key|secret|access[_ -]?token|authorization|database[_ -]?url|connection[_ -]?string)\s*[:=：]\s*(?:"[^"]*"|'[^']*'|[^\s,;，；。]+)/giu,
  /(?:密码|密钥|访问令牌|授权令牌)\s*[:=：]\s*(?:"[^"]*"|'[^']*'|“[^”]*”|‘[^’]*’|[^\s,;，；。]+)/gu,
  /[\p{L}\p{N}.%+_-]+@[\p{L}\p{N}.-]+\.[a-z]{2,}/giu,
];

export function redactSystemBText(value: string): string {
  let result = value;
  for (const expression of privateMaterial) result = result.replace(expression, '[redacted]');
  // 检测可能藏在兼容字符里的凭据。仅当额外脱敏确实发生时才采用规范化结果。
  const normalized = result.normalize('NFKC');
  let sanitized = normalized;
  for (const expression of privateMaterial) sanitized = sanitized.replace(expression, '[redacted]');
  return sanitized === normalized ? result : sanitized;
}

export function governText(candidate: SystemBCandidate, bound?: readonly SystemBSource[]): {
  text: string; tags: string[]; conditions?: string[]; research?: SystemBResearchConditions; rejection?: string;
} {
  const text = redactSystemBText(candidate.text).trim();
  const tags = (candidate.tags ?? []).map(redactSystemBText).filter(validId);
  const conditions = candidate.conditions?.map(value => redactSystemBText(value).trim());
  const values = Object.values(candidate.research ?? {});
  if ([candidate.text, text, ...candidate.tags ?? [], ...tags, ...candidate.conditions ?? [], ...conditions ?? [], ...values]
    .some(value => pollution.test(value.normalize('NFKC')))) {
    return { text, tags, rejection: 'test-contamination' };
  }
  if (!/[\p{L}\p{N}]/u.test(text.replaceAll('[redacted]', ''))) {
    return { text, tags, rejection: 'no-usable-content-after-redaction' };
  }
  // Omitted or ungrounded dimensions cannot exempt a candidate from the conservative conflict rule.
  const materials = values.length ? bound?.map(source => researchField(redactSystemBText(source.text))) : undefined;
  const observedBatches = new Set(materials?.flatMap(observedBatchSizes));
  const research = candidate.research && Object.entries(candidate.research).every(([key, value]) => {
    const normalized = researchField(value);
    return redactSystemBText(value) === value && (materials === undefined || materials.some(material => key === 'batchSize'
      ? observedBatches.has(normalized)
      : material.includes(normalized)));
  }) ? candidate.research : undefined;
  if (research && research.batchSize === undefined && materials) {
    const batchSizes = new Set((conditions ?? []).flatMap(condition => {
      const batchSize = batchSizeOf(condition);
      return batchSize && observedBatches.has(batchSize) ? [batchSize] : [];
    }));
    if (batchSizes.size === 1) return { text, tags, conditions, research: { ...research, batchSize: [...batchSizes][0] } };
  }
  return { text, tags, ...(conditions && { conditions }), ...(research && { research }) };
}

export function contentKey(text: string): string {
  // 内容去重保留标点差异，以区分符号、小数点和单位。
  return digestOf(text.normalize('NFKC').replace(/\s+/gu, ' ').trim());
}

// 汉字序列生成单字和相邻双字词元，写索引与查询使用同一分词方式。
export function ftsTerms(text: string): string[] {
  const words = text.normalize('NFKC').toLowerCase().match(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{M}\p{N}])+/gu) ?? [];
  return words.flatMap(word => {
    if (!/^\p{Script=Han}+$/u.test(word)) return [word];
    const chars = Array.from(word);
    return [...chars, ...chars.slice(1).map((char, index) => chars[index] + char)];
  });
}
