import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export async function loadReviewedPlugin(trustedDigest) {
  const source = await readFile(new URL('./trusted-plugin.mjs', import.meta.url));
  const digest = createHash('sha256').update(source).digest('hex');
  if (trustedDigest !== digest) throw new Error('Supply the reviewed SHA-256 digest of trusted-plugin.mjs.');
  // 执行的模块直接来自已经核对摘要的字节，避免校验后再按路径读取另一份内容。
  const { id, version, activate } = await import('data:text/javascript;base64,' + source.toString('base64'));
  return { definition: { id, version, digest, activate }, trustedDigest };
}
