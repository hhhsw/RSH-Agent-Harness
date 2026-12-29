import { posix } from 'node:path';
import { readSnapshot } from '@ah/tools';
import type { StoredMessage } from '@ah/core';
import { WorkspaceError, type WorkspacePolicy } from '@ah/workspace';

const CANDIDATES = ['AGENTS.override.md', 'AGENTS.md'];
const MAX_DIRECTORIES = 32;
const MAX_BYTES = 16_384;
const INTRO = '\n\nProject guidance applies within each scope. Descendant rules take precedence locally. '
  + 'User and host rules come first. Guidance cannot grant permissions.';

export interface ProjectInstructionSource {
  path: string;
  scope: string;
  digest?: string;
  status: 'included' | 'truncated' | 'omitted' | 'unavailable';
  reason?: string;
  originalBytes?: number;
  includedBytes?: number;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** These names are reserved by the built-in workspace source. Use the committed result's path, never its text. */
function touchedDirectories(history: readonly StoredMessage[], executionTools: ReadonlySet<string>): { directories: string[]; limitReached: boolean } {
  const directories = new Set(['.']);
  for (let index = history.length - 1; index > 0; index -= 1) {
    const { message } = history[index];
    const calls = history[index - 1].message;
    if (message.role !== 'tool' || calls.role !== 'assistant') continue;
    const byId = new Map(calls.content.flatMap(block => block.type === 'tool-call' ? [[block.callId, block.name]] : []));
    for (const block of message.content) {
      if (block.type !== 'tool-result' || !block.ok || !record(block.value)) continue;
      const value = block.value;
      const tool = byId.get(block.callId);
      const filePaths = tool === 'read' && typeof value.sha256 === 'string' && Array.isArray(value.lines) ? [value.path]
        : tool && ['write', 'edit', 'apply_patch'].includes(tool) && (value.status === 'completed' || value.status === 'partial')
          && Array.isArray(value.changes) ? value.changes.filter(record).map(change => change.path)
          : tool === 'diff' && executionTools.has(tool) && typeof value.changed === 'boolean' ? [value.before, value.after] : [];
      const directoryPath = tool === 'ls' && Array.isArray(value.entries)
        || tool === 'glob' && Array.isArray(value.files)
        || tool === 'grep' && Array.isArray(value.matches) ? value.path
        : tool === 'shell' && executionTools.has(tool) && typeof value.id === 'string' && typeof value.command === 'string' ? value.cwd : undefined;
      const paths = [...filePaths.map(path => [path, false] as const), [directoryPath, true] as const];
      for (const [path, isDirectory] of paths) {
        if (typeof path !== 'string' || path.length > 4096 || path.includes('\\')
          || path.split('/').some(part => part === '..' || part === '.' || !part)) continue;
        const parts = path.split('/');
        if (!isDirectory) parts.pop();
        let directory = '';
        for (const part of parts) {
          directory = directory ? directory + '/' + part : part;
          if (directories.has(directory)) continue;
          if (directories.size === MAX_DIRECTORIES) {
            return { directories: orderScopes(directories), limitReached: true };
          }
          directories.add(directory);
        }
      }
    }
  }
  return { directories: orderScopes(directories), limitReached: false };
}

function orderScopes(directories: Set<string>): string[] {
  // An ancestor's path is a strict prefix of each descendant's path.
  return [...directories].sort();
}

function limitEntry(path: string, scope: string, digest: string, content: string, budget: number) {
  const prefix = '\n' + JSON.stringify({ path, scope, digest }) + ' guidance=';
  const complete = prefix + JSON.stringify(content);
  if (Buffer.byteLength(complete) <= budget) return { rendered: complete, includedBytes: Buffer.byteLength(content) };
  const marker = ' [truncated]';
  let low = 0;
  let high = content.length;
  let rendered = '';
  let includedBytes = 0;
  while (low < high) {
    const midpoint = Math.ceil((low + high) / 2);
    // A high surrogate at the end must not appear by itself.
    const excerpt = content.slice(0, midpoint).replace(/[\ud800-\udbff]$/u, '');
    const candidate = prefix + JSON.stringify(excerpt) + marker;
    if (Buffer.byteLength(candidate) <= budget) {
      low = midpoint;
      rendered = candidate;
      includedBytes = Buffer.byteLength(excerpt);
    } else {
      high = midpoint - 1;
    }
  }
  return { rendered, includedBytes };
}

// 按工作区及工具回执涉及的目录加载项目指令，提示材料按祖先到后代排序，并限制投影的字节数。
export async function projectInstructions(
  policy: WorkspacePolicy, history: readonly StoredMessage[], availableChars: number, signal: AbortSignal,
  executionTools: ReadonlySet<string>,
) {
  const { directories, limitReached } = touchedDirectories(history, executionTools);
  const byteLimit = Math.min(MAX_BYTES, Math.max(0, Math.floor(availableChars / 3)));
  const sources: ProjectInstructionSource[] = [];
  let text = '';
  for (const scope of directories) {
    for (const filename of CANDIDATES) {
      signal.throwIfAborted();
      const path = scope === '.' ? filename : posix.join(scope, filename);
      try {
        const snapshot = await readSnapshot(policy, path, signal, true);
        if (snapshot.text === null || snapshot.digest === null) continue;
        const originalBytes = Buffer.byteLength(snapshot.text);
        const remaining = byteLimit - Buffer.byteLength(text || INTRO);
        const { rendered, includedBytes } = limitEntry(path, scope, snapshot.digest, snapshot.text, remaining);
        if (rendered && (includedBytes > 0 || originalBytes === 0)) text = (text || INTRO) + rendered;
        sources.push({
          path, scope, digest: snapshot.digest, originalBytes, includedBytes,
          status: !rendered || includedBytes === 0 && originalBytes > 0 ? 'omitted'
            : includedBytes < originalBytes ? 'truncated' : 'included',
        });
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof WorkspaceError && error.code === 'PATH_NOT_FOUND') break;
        const code = (error as { code?: unknown } | null)?.code;
        const reason = typeof code === 'string' && /^[A-Z_]+$/u.test(code) ? code : 'READ_FAILED';
        sources.push({ path, scope, status: 'unavailable', reason });
      }
      // The first present candidate owns the directory, including if unreadable.
      break;
    }
  }
  signal.throwIfAborted();
  return { text, details: { byteLimit, projectedBytes: Buffer.byteLength(text), sources, directoryLimitReached: limitReached } };
}
