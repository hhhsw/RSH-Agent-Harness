import { digestOf } from '../provider';
import { SYSTEM_B_TYPES } from './types';
import type { SystemBCandidate, SystemBOptions, SystemBSource, SystemBSourceRef } from './types';

const kinds = new Set<unknown>(SYSTEM_B_TYPES);
const confidences = new Set<unknown>(['fact', 'inferred', 'experimental']);
const idPattern = /^[\p{L}\p{N}_.:@/+-]{1,256}$/u;
const candidateKeys = new Set(['text', 'type', 'confidence', 'sourceIds', 'tags', 'evidenceIds', 'corrects']);

export function validId(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value) && redactSystemBText(value) === value;
}
export function validDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function idList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 32 && value.every(validId)
    && new Set(value).size === value.length;
}

export function validCorrection(value: unknown): value is NonNullable<SystemBCandidate['corrects']> {
  return record(value) && Object.keys(value).length === 2 && validDigest(value.id) && validDigest(value.digest);
}

export function validCandidate(value: unknown): value is SystemBCandidate {
  return record(value) && Object.keys(value).every(key => candidateKeys.has(key))
    && typeof value.text === 'string' && value.text.trim().length > 0 && Buffer.byteLength(value.text) <= 8192
    && !value.text.includes('\0') && kinds.has(value.type) && confidences.has(value.confidence)
    && idList(value.sourceIds) && value.sourceIds.length > 0
    && (value.tags === undefined || idList(value.tags)) && (value.evidenceIds === undefined || idList(value.evidenceIds))
    && (value.corrects === undefined || validCorrection(value.corrects));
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
    byId.set(source.id, {
      id: source.id, version: source.version, text: source.text,
      session: source.session, branch: source.branch, task: source.task, tool: source.tool,
    });
  }
  return byId;
}

export function bindCandidate(candidate: SystemBCandidate, byId: ReadonlyMap<string, SystemBSource>): SystemBSourceRef[] {
  const refs = new Map<string, SystemBSourceRef>();
  for (const id of [...candidate.sourceIds, ...candidate.evidenceIds ?? []]) {
    const source = byId.get(id);
    if (!source) throw new Error('System B candidate references an unauthorized source');
    const ref: SystemBSourceRef = { id, version: source.version };
    for (const key of ['session', 'branch', 'task', 'tool'] as const) {
      if (source[key] !== undefined) ref[key] = source[key];
    }
    refs.set(id, ref);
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
  // Recognize visually disguised credentials while preserving ordinary full-width scientific text.
  const normalized = result.normalize('NFKC');
  let sanitized = normalized;
  for (const expression of privateMaterial) sanitized = sanitized.replace(expression, '[redacted]');
  return sanitized === normalized ? result : sanitized;
}

export function governText(candidate: SystemBCandidate): { text: string; tags: string[]; rejection?: string } {
  const text = redactSystemBText(candidate.text).trim();
  const tags = (candidate.tags ?? []).map(redactSystemBText).filter(validId);
  if ([candidate.text, text, ...candidate.tags ?? [], ...tags].some(value => pollution.test(value.normalize('NFKC')))) {
    return { text, tags, rejection: 'test-contamination' };
  }
  if (!/[\p{L}\p{N}]/u.test(text.replaceAll('[redacted]', ''))) {
    return { text, tags, rejection: 'no-usable-content-after-redaction' };
  }
  return { text, tags };
}

export function contentKey(text: string): string {
  // Keep punctuation significant so sign, decimal separator and unit remain distinguishable.
  return digestOf(text.normalize('NFKC').replace(/\s+/gu, ' ').trim());
}

export function ftsTerms(text: string): string[] {
  const words = text.normalize('NFKC').toLowerCase().match(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{M}\p{N}])+/gu) ?? [];
  return words.flatMap(word => {
    if (!/^\p{Script=Han}+$/u.test(word)) return [word];
    const chars = Array.from(word);
    return [...chars, ...chars.slice(1).map((char, index) => chars[index] + char)];
  });
}
