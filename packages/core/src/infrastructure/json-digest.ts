import { createHash } from 'node:crypto';

// 递归消除 JSON 对象键顺序的差异，保留数组顺序，供稳定关联工具意图与观测。
export function canonicalDigest(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))
      : item);
  return createHash('sha256').update(canonical ?? 'null').digest('hex');
}
