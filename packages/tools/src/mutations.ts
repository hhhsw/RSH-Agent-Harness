import { randomUUID } from 'node:crypto';
import { link, open, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ToolExecutionError } from '@ah/core';
import type { ToolExecutionContext } from '@ah/core';
import { WorkspaceError } from '@ah/workspace';
import type { ApprovalAction, WorkspacePolicy } from '@ah/workspace';
import {
  MAX_OUTPUT_BYTES, assertSamePath, readSnapshot, requireText, sha256,
} from './filesystem';
import type { FileSnapshot } from './filesystem';
import { replaceLiteral, replaceRegions } from './edits';
import type { ExactEdit } from './edits';
import { publicationDiff } from './line-diff';
import { applyHunks, parsePatch } from './patch';

export const WORKSPACE_SOURCE_ID = 'local.workspace';

interface Change {
  readonly before: FileSnapshot;
  readonly after: string | null;
}

export interface WriteReceipt {
  readonly tool: string;
  readonly status: 'completed' | 'partial';
  readonly changes: readonly {
    readonly path: string;
    readonly beforeSha256: string | null;
    readonly afterSha256: string | null;
  }[];
  readonly diff?: string;
  readonly remaining?: readonly string[];
  readonly failure?: {
    readonly path: string;
    readonly code: string;
    readonly state: 'unchanged' | 'unknown';
  };
}

type Mutation = {
  readonly kind: 'write';
  readonly path: string;
  readonly content: string;
} | {
  readonly kind: 'edit';
  readonly path: string;
  readonly edits: readonly ExactEdit[] | ExactEdit;
} | {
  readonly kind: 'apply_patch';
  readonly patch: string;
};

async function prepare(policy: WorkspacePolicy, operation: Mutation, signal: AbortSignal): Promise<Change[]> {
  if (operation.kind === 'write') {
    requireText(operation.content);
    return [{ before: await readSnapshot(policy, operation.path, signal, true), after: operation.content }];
  }
  if (operation.kind === 'edit') {
    const before = await readSnapshot(policy, operation.path, signal);
    const after = 'oldText' in operation.edits ? replaceLiteral(before.text!, operation.edits)
      : replaceRegions(before.text!, operation.edits);
    requireText(after);
    return [{ before, after }];
  }
  requireText(operation.patch);
  const changes: Change[] = [];
  const targets = new Set<string>();
  for (const entry of parsePatch(operation.patch)) {
    const before = await readSnapshot(policy, entry.path, signal, entry.kind === 'add');
    const key = before.path.relative.normalize('NFC').toLowerCase();
    if (targets.has(key)) throw new ToolExecutionError('INVALID_PATCH', 'A patch may target each file once');
    targets.add(key);
    if (entry.kind === 'add' && before.text !== null) {
      throw new ToolExecutionError('EDIT_CONFLICT', 'Add File would replace an existing file');
    }
    const after = entry.kind === 'add' ? entry.content
      : entry.kind === 'update' ? applyHunks(before.text!, entry.hunks)
        : null;
    if (after !== null) requireText(after);
    changes.push({ before, after });
  }
  return changes;
}

async function revalidate(policy: WorkspacePolicy, before: FileSnapshot, signal: AbortSignal): Promise<void> {
  let current: FileSnapshot;
  try {
    current = await readSnapshot(policy, before.path.relative, signal, true);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof WorkspaceError) && !(error instanceof ToolExecutionError)) throw error;
    throw new WorkspaceError('WORKSPACE_CHANGED', 'Approved path changed. Re-read the target and request approval again');
  }
  assertSamePath(before.path, current.path);
  if (before.digest !== current.digest) throw new WorkspaceError('WORKSPACE_CHANGED', 'Approved file content changed');
}

class PublicationError extends Error {
  constructor(readonly original: unknown) {
    super('Filesystem publication could not be confirmed', { cause: original });
  }
}

async function confirmPublication(policy: WorkspacePolicy, change: Change): Promise<FileSnapshot> {
  const { before, after } = change;
  try {
    // Once publication has started, cancellation still needs a settled account of its effects.
    const current = await readSnapshot(policy, before.path.relative, new AbortController().signal, true);
    if (current.text !== after || current.path.lineage.join('/') !== before.path.lineage.join('/')) {
      throw new WorkspaceError('WORKSPACE_CHANGED', 'Published file content or directory could not be confirmed');
    }
    return current;
  } catch (error) {
    throw new PublicationError(error);
  }
}

async function publish(policy: WorkspacePolicy, change: Change, signal: AbortSignal): Promise<void> {
  const { before, after } = change;
  await revalidate(policy, before, signal);
  if (after === null) {
    signal.throwIfAborted();
    await unlink(before.path.absolute);
    return;
  }
  const directory = dirname(before.path.absolute);
  const parent = await policy.resolve(dirname(before.path.relative).replaceAll('\\', '/'), signal);
  if (parent.lineage.join('/') !== before.path.lineage.join('/')) {
    throw new WorkspaceError('WORKSPACE_CHANGED', 'Target directory changed');
  }
  const temporary = join(directory, '.ah-stage-' + randomUUID());
  const file = await open(temporary, 'wx', 0o600);
  let moved = false;
  let linked = false;
  try {
    try {
      await file.writeFile(after, { signal });
      if (before.mode !== undefined) await file.chmod(before.mode);
      await file.sync();
    } finally {
      await file.close();
    }
    await revalidate(policy, before, signal);
    signal.throwIfAborted();
    // 新建用硬链接发布，目标若在准备后出现则保留它。已有文件用原子重命名替换。
    if (before.path.kind === 'missing') {
      try {
        await link(temporary, before.path.absolute);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new WorkspaceError('WORKSPACE_CHANGED', 'A file appeared at the approved new path');
        }
        throw error;
      }
      linked = true;
    } else {
      await rename(temporary, before.path.absolute);
      moved = true;
    }
  } finally {
    if (!moved) {
      try {
        const cleanupSignal = new AbortController().signal;
        assertSamePath(parent, await policy.resolve(parent.relative, cleanupSignal));
        await unlink(temporary);
      } catch (error) {
        if (linked) throw new PublicationError(error);
      }
    }
  }
}

// 同一进程的工具源共用发布队列，包括工作区根目录相互重叠的会话。
let publicationTail = Promise.resolve();

const sensitiveNames = /^(?:agents(?:\.override)?\.md|claude\.md|gemini\.md|skill\.md|package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|dockerfile|makefile|justfile|.*\.env)$/iu;

function automaticEdit(changes: readonly Change[]): ApprovalAction['automaticEdit'] {
  if (changes.some(({ before, after }) => after === null
    || before.path.relative.split('/').some(part => part.startsWith('.') || sensitiveNames.test(part)))) return undefined;
  const [{ before, after }] = changes;
  if (changes.length === 1 && before.path.kind === 'missing' && after !== null
    && /^(?:[\w-]+\/)*[\w-]+\.(?:md|txt|csv)$/u.test(before.path.relative)
    && Buffer.byteLength(after) <= 8192 && !/[\p{Cf}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(after)) return 'low-risk-create';
  return 'ordinary';
}

export function createMutator(
  policy: WorkspacePolicy,
  onReceipt?: (receipt: WriteReceipt, context: ToolExecutionContext) => void,
  publishArtifact?: boolean,
) {
  return async (operation: Mutation, context: ToolExecutionContext, previewOnly: boolean) => {
    const { signal } = context;
    const changes = (await prepare(policy, operation, signal)).filter(change => change.before.text !== change.after);
    const receipts = changes.map(({ before, after }) => ({
      path: before.path.relative,
      beforeSha256: before.digest,
      afterSha256: after === null ? null : sha256(after),
    }));
    if (!changes.length) return { status: 'unchanged', changes: [] };
    const diff = changes.map(({ before, after }) => publicationDiff(before.path.relative, before.text, after)).join('\n\n');
    if (Buffer.byteLength(diff) > MAX_OUTPUT_BYTES) {
      throw new ToolExecutionError('DIFF_TOO_LARGE', 'Change preview exceeds the approval limit. Split it into smaller operations');
    }
    if (previewOnly) return { status: 'preview', changes: receipts, diff };

    const action: ApprovalAction = {
      tool: operation.kind,
      source: WORKSPACE_SOURCE_ID,
      targets: receipts.map(receipt => receipt.path),
      summary: diff,
      trustRequirement: 'exclusive-workspace',
      operationDigest: sha256(JSON.stringify([operation, receipts, changes.map(change => change.before.path)])),
      ...(!publishArtifact && { automaticEdit: automaticEdit(changes) }),
    };
    const permit = await policy.approve(action, context, signal);

    const previous = publicationTail;
    let release!: () => void;
    publicationTail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    const receipt = (result: WriteReceipt) => {
      try {
        onReceipt?.(result, context);
      } catch {
        // An observer cannot alter a committed write or trigger a retry.
      }
      return result;
    };
    try {
      signal.throwIfAborted();
      for (const change of changes) await revalidate(policy, change.before, signal);
      permit.consume(action, context);
      // 多文件变更逐项发布和确认。中断目标用 unchanged 表示未发布，用 unknown 表示发布结果无法确认。
      const confirmed: WriteReceipt['changes'][number][] = [];
      const applied: string[] = [];
      for (const [index, change] of changes.entries()) {
        try {
          await publish(policy, change, signal);
          const actual = await confirmPublication(policy, change);
          confirmed.push({ ...receipts[index], afterSha256: actual.digest });
          applied.push(publicationDiff(actual.path.relative, change.before.text, actual.text));
        } catch (error) {
          const unknown = error instanceof PublicationError;
          if (confirmed.length === 0 && !unknown) throw error;
          const cause = unknown ? error.original : error;
          const code = cause instanceof WorkspaceError || cause instanceof ToolExecutionError ? cause.code
            : signal.aborted ? 'CANCELLED' : 'TOOL_FAILED';
          return receipt({
            tool: operation.kind,
            status: 'partial',
            changes: confirmed,
            ...(applied.length > 0 && { diff: applied.join('\n\n') }),
            failure: { path: change.before.path.relative, code, state: unknown ? 'unknown' : 'unchanged' },
            ...(index + 1 < changes.length && { remaining: receipts.slice(index + 1).map(({ path }) => path) }),
          });
        }
      }
      return receipt({ tool: operation.kind, status: 'completed', changes: confirmed, diff: applied.join('\n\n') });
    } finally {
      release();
    }
  };
}
