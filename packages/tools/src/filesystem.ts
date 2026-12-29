import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, opendir } from 'node:fs/promises';
import { posix } from 'node:path';
import { ToolExecutionError } from '@ah/core';
import { fileVersion, isProtectedName, WorkspaceError } from '@ah/workspace';
import type { WorkspacePath, WorkspacePolicy } from '@ah/workspace';

export const MAX_FILE_BYTES = 512 * 1024;
const READ_BUFFER_BYTES = 64 * 1024;
export const MAX_OUTPUT_BYTES = 24 * 1024;
export const MAX_SCAN_ENTRIES = 4_000;

export interface FileSnapshot {
  readonly path: WorkspacePath;
  readonly digest: string | null;
  readonly text: string | null;
  readonly mode?: number;
}

export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export function samePath(left: WorkspacePath, right: WorkspacePath): boolean {
  return left.relative === right.relative && left.kind === right.kind &&
    left.version === right.version && left.lineage.join('/') === right.lineage.join('/');
}

export function assertSamePath(previous: WorkspacePath, actual: WorkspacePath): void {
  if (!samePath(previous, actual)) {
    throw new WorkspaceError('WORKSPACE_CHANGED', 'Workspace path changed. Re-read the target and request approval again');
  }
}

export async function readSnapshot(
  policy: WorkspacePolicy, input: string, signal: AbortSignal, allowMissing = false,
): Promise<FileSnapshot> {
  const path = await policy.resolve(input, signal, allowMissing);
  if (path.kind === 'missing') return { path, digest: null, text: null };
  if (path.kind !== 'file') throw new WorkspaceError('PATH_TYPE_UNSUPPORTED', 'Expected a regular text file');
  const handle = await open(path.absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    // 验证打开的描述符和路径解析所得的版本相同，并复查路径祖先未被替换。
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.nlink !== 1n || fileVersion(info) !== path.version) {
      throw new WorkspaceError('WORKSPACE_CHANGED', 'Workspace file changed before it could be read');
    }
    assertSamePath(path, await policy.resolve(input, signal));
    if (info.size > BigInt(MAX_FILE_BYTES)) throw new ToolExecutionError('FILE_TOO_LARGE', 'File exceeds the text size limit');
    const bytes = Buffer.alloc(Number(info.size) + 1);
    let position = 0;
    while (position < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, position, Math.min(READ_BUFFER_BYTES, bytes.length - position), position);
      if (bytesRead === 0) break;
      position += bytesRead;
    }
    if (position !== Number(info.size) || fileVersion(await handle.stat({ bigint: true })) !== path.version) {
      throw new WorkspaceError('WORKSPACE_CHANGED', 'Workspace file changed while reading');
    }
    assertSamePath(path, await policy.resolve(input, signal));
    const content = bytes.subarray(0, position);
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let text: string;
    try {
      if (content.includes(0)) throw new Error('binary');
      text = decoder.decode(content);
    } catch {
      throw new ToolExecutionError('FILE_NOT_TEXT', 'Expected valid UTF-8 text');
    }
    return { path, digest: sha256(content), text, mode: Number(info.mode) & 0o777 };
  } finally {
    await handle.close();
  }
}

export async function readDirectory(
  policy: WorkspacePolicy, input: string, signal: AbortSignal, maxEntries: number,
): Promise<{ path: WorkspacePath; entries: WorkspacePath[]; scanned: number; truncated: boolean }> {
  const path = await policy.resolve(input, signal);
  if (path.kind !== 'directory') throw new WorkspaceError('PATH_TYPE_UNSUPPORTED', 'Expected a directory');
  const directory = await opendir(path.absolute);
  const entries: WorkspacePath[] = [];
  let scanned = 0;
  let truncated = false;
  try {
    assertSamePath(path, await policy.resolve(input, signal));
    while (true) {
      signal.throwIfAborted();
      const entry = await directory.read();
      if (!entry) break;
      if (scanned >= maxEntries) {
        truncated = true;
        break;
      }
      // 扫描预算按实际遍历的目录项计数，过滤掉的文件也消耗预算。
      scanned++;
      if (isProtectedName(entry.name) || entry.isSymbolicLink()) continue;
      const relative = posix.join(path.relative, entry.name);
      try {
        entries.push(await policy.resolve(relative, signal));
      } catch (error) {
        if (!(error instanceof WorkspaceError) || ![
          'PATH_PROTECTED', 'PATH_NOT_FOUND', 'PATH_UNSAFE', 'PATH_TYPE_UNSUPPORTED',
        ].includes(error.code)) throw error;
      }
    }
    assertSamePath(path, await policy.resolve(input, signal));
  } finally {
    await directory.close();
  }
  entries.sort((left, right) => left.relative < right.relative ? -1 : Number(left.relative !== right.relative));
  return { path, entries, scanned, truncated };
}

export function boundedInteger(value: number | undefined, fallback: number, max: number, field: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new ToolExecutionError('INVALID_ARGUMENTS', `${field} must be an integer between 1 and ${max}`);
  }
  return value;
}

export function requireText(value: string): void {
  if (value.includes('\0') || Buffer.from(value, 'utf-8').toString('utf-8') !== value) {
    throw new ToolExecutionError('INVALID_ARGUMENTS', 'Content must be valid UTF-8 text');
  }
  if (Buffer.byteLength(value) > MAX_FILE_BYTES) throw new ToolExecutionError('FILE_TOO_LARGE', 'Text exceeds the file size limit');
}

export function textPreview(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let size = 0;
  let end = 0;
  for (const character of text) {
    size += Buffer.byteLength(character);
    if (size > maxBytes) break;
    end += character.length;
  }
  return text.slice(0, end);
}
