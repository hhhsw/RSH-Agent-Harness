import { createHash } from 'node:crypto';

export function canonicalDigest(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))
      : item);
  return createHash('sha256').update(canonical ?? 'null').digest('hex');
}
