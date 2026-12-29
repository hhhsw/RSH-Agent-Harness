import { ToolExecutionError } from '@ah/core';
import type { WorkspacePath, WorkspacePolicy } from '@ah/workspace';
import { WorkspaceError, workspaceReadPath } from '@ah/workspace';
import { MAX_OUTPUT_BYTES, MAX_SCAN_ENTRIES, boundedInteger, readDirectory, readSnapshot, textPreview } from './filesystem';

// 逐段匹配路径。独立的双星号段可以跨目录，普通星号只在单个路径分量内匹配。
function matchSegments(pattern: readonly string[], file: readonly string[]): boolean {
  let accepted = new Array<boolean>(file.length + 1).fill(false);
  accepted[0] = true;
  for (const part of pattern) {
    const next = new Array<boolean>(file.length + 1).fill(false);
    if (part === '**') next[0] = accepted[0];
    for (const [index, segment] of file.entries()) {
      next[index + 1] = part === '**'
        ? accepted[index + 1] || next[index]
        : accepted[index] && matchComponent(part, segment);
    }
    accepted = next;
  }
  return accepted[file.length];
}

function matchComponent(pattern: string, text: string): boolean {
  const characters = Array.from(text);
  let accepted = new Array<boolean>(characters.length + 1).fill(false);
  accepted[0] = true;
  for (const token of pattern) {
    const next = new Array<boolean>(characters.length + 1).fill(false);
    if (token === '*') next[0] = accepted[0];
    for (const [index, character] of characters.entries()) {
      next[index + 1] = token === '*'
        ? accepted[index + 1] || next[index]
        : accepted[index] && (token === '?' || token === character);
    }
    accepted = next;
  }
  return accepted[characters.length];
}

function globMatcher(pattern: string, root: WorkspacePath): (file: WorkspacePath) => boolean {
  if (!pattern || pattern.length > 256 || /[\\\x00-\x1f\[\]{}]/u.test(pattern) ||
    pattern.split('/').some(segment => !segment || segment === '.' || segment === '..')) {
    throw new ToolExecutionError('INVALID_ARGUMENTS', 'Use a relative glob with *, ? or ** path segments');
  }
  const parts = pattern.split('/');
  const prefix = root.relative === '.' ? 0 : root.relative.length + 1;
  return file => matchSegments(parts, file.relative.slice(prefix).split('/'));
}

type SearchLimit = 'scan-limit' | 'result-limit' | 'output-limit' | 'input-limit';

// 遍历和结果收集分别消耗预算。响应携带触发的截断原因供调用方判断覆盖范围。
async function walkFiles(
  policy: WorkspacePolicy, root: WorkspacePath, signal: AbortSignal,
  consume: (entry: WorkspacePath) => Promise<SearchLimit | undefined>,
): Promise<SearchLimit[]> {
  if (root.kind === 'file') {
    const limit = await consume(root);
    return limit ? [limit] : [];
  }
  const queue = [root.relative];
  let scanned = 0;
  let scanLimited = false;
  while (queue.length > 0 && scanned < MAX_SCAN_ENTRIES) {
    const directory = await readDirectory(policy, queue.shift()!, signal, MAX_SCAN_ENTRIES - scanned);
    scanned += directory.scanned;
    scanLimited ||= directory.truncated;
    for (const entry of directory.entries) {
      signal.throwIfAborted();
      if (entry.kind === 'directory') queue.push(entry.relative);
      else if (entry.kind === 'file') {
        const limit = await consume(entry);
        if (limit) return scanLimited ? ['scan-limit', limit] : [limit];
      }
    }
  }
  return scanLimited || queue.length > 0 ? ['scan-limit'] : [];
}

export async function glob(
  policy: WorkspacePolicy, input: { path?: string; pattern: string; limit?: number }, signal: AbortSignal,
) {
  const root = await policy.resolve(workspaceReadPath(policy.root, input.path ?? '.'), signal);
  if (root.kind !== 'directory') throw new WorkspaceError('PATH_TYPE_UNSUPPORTED', 'Glob requires a directory');
  const matches = globMatcher(input.pattern, root);
  const limit = boundedInteger(input.limit, 100, 500, 'limit');
  const files: string[] = [];
  let bytes = 0;
  const truncation = await walkFiles(policy, root, signal, async entry => {
    if (!matches(entry)) return;
    if (files.length >= limit) return 'result-limit';
    bytes += Buffer.byteLength(entry.relative) + 1;
    if (bytes > MAX_OUTPUT_BYTES) return 'output-limit';
    files.push(entry.relative);
  });
  return { path: root.relative, files, truncated: truncation.length > 0, ...(truncation.length > 0 && { truncation }) };
}

export async function grep(
  policy: WorkspacePolicy, input: { path?: string; pattern: string; limit?: number }, signal: AbortSignal,
) {
  if (!input.pattern || input.pattern.length > 256 || /[\x00\r\n]/u.test(input.pattern)) {
    throw new ToolExecutionError('INVALID_ARGUMENTS', 'Provide a nonempty single-line literal of at most 256 characters');
  }
  const root = await policy.resolve(workspaceReadPath(policy.root, input.path ?? '.'), signal);
  const limit = boundedInteger(input.limit, 100, 500, 'limit');
  const matches: { path: string; line: number; text: string; lineTruncated: boolean }[] = [];
  let outputBytes = 0;
  let inputBytes = 0;
  const truncation = await walkFiles(policy, root, signal, async entry => {
    let text: string;
    try {
      text = (await readSnapshot(policy, entry.relative, signal)).text!;
    } catch (error) {
      if (root.kind === 'directory' && (error instanceof WorkspaceError || error instanceof ToolExecutionError) &&
        ['PATH_NOT_FOUND', 'PATH_UNSAFE', 'PATH_PROTECTED', 'PATH_TYPE_UNSUPPORTED', 'FILE_NOT_TEXT', 'FILE_TOO_LARGE'].includes(error.code)) {
        return;
      }
      throw error;
    }
    inputBytes += Buffer.byteLength(text);
    if (inputBytes > 16 * 1024 * 1024) return 'input-limit';
    for (const [index, line] of text.split(/\r?\n/u).entries()) {
      signal.throwIfAborted();
      const matchOffset = line.indexOf(input.pattern);
      if (matchOffset < 0) continue;
      if (matches.length >= limit) return 'result-limit';
      let prefixStart = Math.max(0, matchOffset - 100);
      if (/[\uDC00-\uDFFF]/u.test(line[prefixStart])) prefixStart++;
      const prefix = line.slice(prefixStart, matchOffset);
      const offset = matchOffset - textPreview(Array.from(prefix).reverse().join(''), 100).length;
      const preview = textPreview(line.slice(offset), 400);
      outputBytes += Buffer.byteLength(entry.relative) + Buffer.byteLength(preview) + 24;
      if (outputBytes > MAX_OUTPUT_BYTES) return 'output-limit';
      matches.push({ path: entry.relative, line: index + 1, text: preview, lineTruncated: preview.length !== line.length });
    }
  });
  return { path: root.relative, matches, truncated: truncation.length > 0, ...(truncation.length > 0 && { truncation }) };
}
