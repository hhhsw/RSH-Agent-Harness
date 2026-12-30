import type { SystemBResearchConditions } from './types';

export const requiredResearchFields = ['subject', 'metric', 'dataset', 'datasetVersion', 'split'] as const;
export const optionalResearchFields = ['model', 'modelVersion', 'method', 'setting', 'batchSize', 'environment', 'unit'] as const;
const required = requiredResearchFields;
const dimensions = [...required, ...optionalResearchFields] as const;
const unknownCondition = /^(?:unknown|unspecified|unreported|n\/?a|none|null|未知|未说明|未报告)$/iu;

export function researchField(value: string): string {
  return value.normalize('NFKC').replace(/\s+/gu, ' ').trim();
}

const batchSizePattern = /\bbatch(?:\s+size)?(?:\s*[:=]\s*|\s+)([1-9]\d{0,8})\b/giu;

export function observedBatchSizes(text: string): string[] {
  return [...researchField(text).matchAll(batchSizePattern)].map(([, value]) => value);
}

export function batchSizeOf(condition: string): string | undefined {
  return /^batch(?:\s+size)?(?:\s*[:=]\s*|\s+)([1-9]\d{0,8})$/iu.exec(researchField(condition))?.[1];
}

export function validResearch(value: unknown): value is SystemBResearchConditions {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const fields = value as Record<string, unknown>;
  return required.every(key => Object.hasOwn(fields, key))
    && Object.entries(fields).every(([key, text]) => dimensions.some(dimension => key === dimension)
      && typeof text === 'string' && researchField(text).length > 0 && Buffer.byteLength(text) <= 200 && !text.includes('\0'));
}

function unit(value?: string): string | undefined {
  if (!value) return;
  const normalized = researchField(value);
  if (['ratio', 'fraction', 'proportion', '%', 'percent', 'percentage'].includes(normalized.toLowerCase())) return 'ratio';
  return normalized;
}

function known(value: string | undefined): string | undefined {
  if (!value) return;
  const normalized = researchField(value);
  return unknownCondition.test(normalized) ? undefined : normalized;
}

export function researchComparability(left?: SystemBResearchConditions, right?: SystemBResearchConditions):
  'comparable' | 'different' | 'unknown' {
  if (!left || !right) return 'unknown';
  let unknown = false;
  for (const key of dimensions) {
    const a = key === 'unit' ? unit(known(left[key])) : known(left[key]);
    const b = key === 'unit' ? unit(known(right[key])) : known(right[key]);
    if (a !== undefined && b !== undefined && a !== b) return 'different';
    if (a === undefined && (left[key] !== undefined || required.some(field => field === key))
      || b === undefined && (right[key] !== undefined || required.some(field => field === key))
      || (a === undefined) !== (b === undefined)) unknown = true;
  }
  return unknown ? 'unknown' : 'comparable';
}

export function researchKey(research: SystemBResearchConditions): (string | null)[] {
  return dimensions.map(key => (key === 'unit' ? unit(research[key]) : research[key] && researchField(research[key])) ?? null);
}

// A bounded decimal transformation preserves exact digits and punctuation around the measurement.
export function normalizeResearchValue(text: string, research: SystemBResearchConditions): string | undefined {
  const original = researchField(text);
  const declaredUnit = research.unit?.normalize('NFKC').trim().toLowerCase();
  if (unit(declaredUnit) !== 'ratio') return;
  const percent = ['%', 'percent', 'percentage'].includes(declaredUnit ?? '');
  const pattern = /(?<![\p{L}\p{N}.,+\-])([+-]?)(\d{1,20})(?:\.(\d{1,20}))?(?:\s*(%|percentage|percent))?(?![\p{L}\p{N}]|[,.]\d|\s*[%\d])/giu;
  const matches = [...original.matchAll(pattern)].filter(match => Boolean(match[4]) === percent);
  if (matches.length !== 1) return;
  const [token, sign, integer, fraction = ''] = matches[0];
  const position = matches[0].index;
  const numerator = BigInt(integer + fraction);
  const width = fraction.length + (percent ? 2 : 0);
  if (numerator > 10n ** BigInt(width)) return;
  const digits = numerator.toString().padStart(width + 1, '0');
  const split = digits.length - width;
  const decimal = digits.slice(split).replace(/0+$/u, '');
  const ratio = (sign === '-' && numerator !== 0n ? '-' : '') + digits.slice(0, split) + (decimal ? '.' + decimal : '');
  return original.slice(0, position) + ratio + ' <ratio>' + original.slice(position + token.length);
}

const concepts: ReadonlyMap<string, string> = new Map([
  ['reproduce', 'reproducibility'], ['replicate', 'reproducibility'], ['replication', 'reproducibility'],
  ['reproducibility', 'reproducibility'], ['复现', 'reproducibility'],
  ['accuracy', 'accuracy'], ['准确率', 'accuracy'], ['精度', 'accuracy'],
  ['evaluation', 'evaluation'], ['assessment', 'evaluation'], ['评估', 'evaluation'],
  ['dataset', 'dataset'], ['corpus', 'dataset'], ['数据', 'dataset'],
]);

export function researchConcepts(terms: readonly string[]): Set<string> {
  return new Set(terms.flatMap(term => {
    const concept = concepts.get(term);
    return concept ? [concept] : [];
  }));
}
