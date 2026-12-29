import { ToolExecutionError } from '@ah/core';
import type { ToolDefinition, ToolExecutionContext } from '@ah/core';
import { WorkspaceError, workspaceReadPath } from '@ah/workspace';
import type { WorkspacePolicy } from '@ah/workspace';
import { posix } from 'node:path';
import {
  MAX_OUTPUT_BYTES, MAX_SCAN_ENTRIES, boundedInteger, readDirectory, readSnapshot, textPreview,
} from './filesystem';
import { createMutator, WORKSPACE_SOURCE_ID } from './mutations';
import type { WriteReceipt } from './mutations';
import type { ExactEdit } from './edits';
import { glob, grep } from './search';
import { isPreview, type ToolSource } from './registry';

export { createToolRegistry, isPreview, toolRegistryPlugin } from './registry';
export type { ToolDispatchGuard, ToolRegistration, ToolSource, WorkspaceToolRegistry } from './registry';
export type { WriteReceipt } from './mutations';
export { readSnapshot } from './filesystem';
export { createExecutionToolSource } from './execution';
export type { CommandBinding, ExecutionToolOptions, ExecutionToolSource } from './execution';
export type { TrustedCommand } from './process-runner';
export { createWebToolSource } from './web';
export type { WebSearchHit, WebSearchProvider, WebToolOptions, WebToolSource } from './web';
export { addressFamily as publicAddressFamily, systemResolve, withSignal } from './web-transport';
export type { PinnedWebTarget, WebResolver, WebResponse, WebTransport } from './web-transport';

const string = { type: 'string' };
const readPath = { ...string, description: 'Workspace-relative path or exact absolute path inside the current workspace.' };
const integer = { type: 'integer' };
const boolean = { type: 'boolean' };
const editList = {
  type: 'array',
  description: '1–64 exact replacements. Each oldText must uniquely match the original file and regions cannot overlap. LF matches LF or CRLF here.',
  items: {
    type: 'object', additionalProperties: false,
    properties: { oldText: string, newText: string }, required: ['oldText', 'newText'],
  },
};

function defineTool<Args>(
  name: string, description: string, properties: Record<string, unknown>, required: string[],
  handler: (args: Args, context: ToolExecutionContext) => Promise<unknown>,
): ToolDefinition {
  return {
    name,
    description,
    parameters: { type: 'object', additionalProperties: false, properties, required },
    async execute(args, context) {
      try {
        return await handler(args as Args, context);
      } catch (error) {
        if (error instanceof WorkspaceError) throw new ToolExecutionError(error.code, error.message);
        if ((error as NodeJS.ErrnoException)?.code === 'ELOOP') {
          throw new ToolExecutionError('PATH_UNSAFE', 'Symbolic links are forbidden');
        }
        throw error;
      }
    },
  };
}

export function createWorkspaceToolSource(policy: WorkspacePolicy, options?: {
  onWriteReceipt?: (receipt: WriteReceipt, context: ToolExecutionContext) => void;
  /** An artifact-producing operation retains explicit publication approval in every mode. */
  publishArtifact?: boolean;
}): ToolSource {
  // 内置读工具直接通过工作区路径策略。写入、编辑和补丁共用预览、审批与发布流程。
  const mutate = createMutator(policy, options?.onWriteReceipt, options?.publishArtifact);
  const definitions = [
    defineTool(
      'read', 'Read UTF-8 workspace text with one-based line numbers. Pass nextOffset to read the next line window. Individual long lines may be truncated.',
      { path: readPath, offset: integer, limit: integer }, ['path'],
      async ({ path, offset, limit }: { path: string; offset?: number; limit?: number }, context) => {
        const input = workspaceReadPath(policy.root, path);
        if (/\.pdf$/iu.test(input)) {
          await policy.resolve(input, context.signal);
          throw new ToolExecutionError('FILE_NOT_TEXT', 'Read supports UTF-8 text files only');
        }
        const first = boundedInteger(offset, 1, 524_289, 'offset');
        const count = boundedInteger(limit, 200, 1_000, 'limit');
        const snapshot = await readSnapshot(policy, input, context.signal);
        const lines = snapshot.text!.split(/\r?\n/u);
        if (lines.at(-1) === '') lines.pop();
        const result: { number: number; text: string; truncated: boolean }[] = [];
        let remaining = MAX_OUTPUT_BYTES;
        for (const [index, line] of lines.slice(first - 1, first + count - 1).entries()) {
          if (remaining < 24) break;
          const preview = textPreview(line, remaining - 24);
          const truncated = preview !== line;
          result.push({ number: first + index, text: preview, truncated });
          remaining -= Buffer.byteLength(preview) + 24;
        }
        const nextOffset = first + result.length <= lines.length ? first + result.length : null;
        const byteLimit = result.some(line => line.truncated) || nextOffset !== null && result.length < count;
        return {
          path: snapshot.path.relative,
          sha256: snapshot.digest,
          lines: result,
          totalLines: lines.length,
          nextOffset,
          ...(byteLimit || nextOffset !== null ? {
            truncated: true,
            truncation: byteLimit ? 'output-limit' : 'line-limit',
          } : {}),
        };
      },
    ),
    defineTool(
      'ls', 'List ordinary files and directories immediately under a workspace directory. Use "." for the current directory or the exact user-supplied path to verify its scope. Use glob for recursive discovery.',
      { path: readPath, limit: integer }, [],
      async ({ path, limit }: { path?: string; limit?: number }, context) => {
        const count = boundedInteger(limit, 100, 500, 'limit');
        const listing = await readDirectory(policy, workspaceReadPath(policy.root, path ?? '.'), context.signal, MAX_SCAN_ENTRIES);
        const entries: { name: string; kind: string }[] = [];
        let remaining = MAX_OUTPUT_BYTES;
        const truncation = listing.truncated ? ['scan-limit'] : [];
        for (const entry of listing.entries) {
          if (entries.length >= count) {
            truncation.push('result-limit');
            break;
          }
          const name = posix.basename(entry.relative);
          remaining -= Buffer.byteLength(name) + 24;
          if (remaining < 0) {
            truncation.push('output-limit');
            break;
          }
          entries.push({ name, kind: entry.kind });
        }
        return { path: listing.path.relative, entries, truncated: truncation.length > 0,
          ...(truncation.length > 0 && { truncation }),
        };
      },
    ),
    defineTool(
      'glob', 'Find workspace-relative file paths with case-sensitive *, ?, and ** patterns. Use **/*.ts for TypeScript files in any subdirectory or **/* for all extensions, then filter returned names. Braces and brackets are unsupported.',
      { path: readPath, pattern: string, limit: integer }, ['pattern'],
      (args: Parameters<typeof glob>[1], context) => glob(policy, args, context.signal),
    ),
    defineTool(
      'grep', 'Search workspace UTF-8 text for an exact case-sensitive literal. Returns paths, line numbers and excerpts.',
      { path: readPath, pattern: string, limit: integer }, ['pattern'],
      (args: Parameters<typeof grep>[1], context) => grep(policy, args, context.signal),
    ),
    defineTool(
      'write', 'Create or replace a workspace UTF-8 file after approval. Set preview to return the proposed diff only.',
      { path: string, content: string, preview: boolean }, ['path', 'content'],
      (args: { path: string; content: string; preview?: boolean }, context) =>
        mutate({ kind: 'write', path: args.path, content: args.content }, context, args.preview === true),
    ),
    defineTool(
      'edit', 'Apply exact text replacements in one workspace UTF-8 file after approval. Use edits for multiple original regions, or oldText and newText for a single literal replacement. Set preview to return the proposed diff.',
      { path: string, edits: editList, oldText: string, newText: string, preview: boolean }, ['path'],
      (args: { path: string; edits?: readonly ExactEdit[]; oldText?: string; newText?: string; preview?: boolean }, context) => {
        const { path, oldText, newText, edits } = args;
        if (edits !== undefined && oldText === undefined && newText === undefined) {
          return mutate({ kind: 'edit', path, edits }, context, args.preview === true);
        }
        if (edits === undefined && typeof oldText === 'string' && typeof newText === 'string') {
          return mutate({ kind: 'edit', path, edits: { oldText, newText } }, context, args.preview === true);
        }
        throw new ToolExecutionError('INVALID_ARGUMENTS', 'Supply edits or both oldText and newText');
      },
    ),
    defineTool(
      'apply_patch',
      'Apply an approved text patch between *** Begin Patch and *** End Patch. Use *** Add File: path with + lines, *** Delete File: path, or *** Update File: path with @@ hunks containing exact context/removal/addition lines. Set preview to return the proposed diff only.',
      { patch: string, preview: boolean }, ['patch'],
      (args: { patch: string; preview?: boolean }, context) =>
        mutate({ kind: 'apply_patch', patch: args.patch }, context, args.preview === true),
    ),
  ];
  return {
    id: WORKSPACE_SOURCE_ID,
    version: '0.4.0',
    permission: (tool, input) => ['read', 'ls', 'glob', 'grep'].includes(tool) || isPreview(input) ? 'read-only' : 'managed',
    async list(signal) {
      signal.throwIfAborted();
      return definitions;
    },
    async dispose() {},
  };
}
