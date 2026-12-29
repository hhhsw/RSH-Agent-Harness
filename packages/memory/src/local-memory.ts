import { claimLocalWriter, publishLocalJson, readLocalJson } from '@ah/core';
import { realpath, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { MarkdownDocumentBackend, MarkdownMemoryProvider } from './markdown-provider';
import { digestOf, memoryScopeKey, MemoryConflictError, renderDocument } from './provider';
import type { MemoryOperationRow, MemoryReceiptStore } from './provider';

interface LocalTransaction {
  scope?: string;
  release?: () => Promise<void>;
}

// 旧版工作区记忆在每个作用域锁下更新 JSON 回执与 Markdown 投影。
class LocalReceiptStore implements MemoryReceiptStore<LocalTransaction, AbortSignal | undefined> {
  constructor(readonly root: string) {}

  async lock(tx: LocalTransaction, scope: string): Promise<void> {
    if (!/^[0-9a-f]{64}$/u.test(scope)) throw new Error('Invalid memory scope');
    if (tx.scope === scope) return;
    if (tx.scope !== undefined) throw new Error('Local memory transaction already owns another scope');
    tx.release = await claimLocalWriter(join(this.root, scope + '.writers'));
    tx.scope = scope;
  }

  #path(tx: LocalTransaction, scope: string): string {
    if (tx.scope !== scope) throw new Error('Local memory journal must be locked');
    return join(this.root, scope + '.json');
  }

  // 读取时检查连续版本、相邻摘要和操作唯一性。未提交回执只能位于末尾且不带正文。
  async #rows(tx: LocalTransaction, scope: string): Promise<MemoryOperationRow[]> {
    const rows = await readLocalJson(this.#path(tx, scope));
    if (rows === undefined) return [];
    if (!Array.isArray(rows) || !rows.every((row, index) => row && typeof row === 'object' &&
      row.scope === scope && typeof row.operation === 'string' && row.operation.length > 0
      && row.version === index + 1 && typeof row.committed === 'boolean'
      && /^[0-9a-f]{64}$/u.test(row.digest) && /^[0-9a-f]{64}$/u.test(row.beforeDigest)
      && (index === 0 || row.beforeDigest === rows[index - 1].digest)
      && (row.committed || index === rows.length - 1 && row.committedBody === null)
      && (row.committedBody === null || typeof row.committedBody === 'string' && digestOf(row.committedBody) === row.digest))
      || new Set(rows.map(row => row.operation)).size !== rows.length
      || rows.filter(row => row.committed).at(-1)?.committedBody === null) {
      throw new Error('Local Markdown memory receipt journal is invalid');
    }
    return rows;
  }

  async latest(tx: LocalTransaction, scope: string): Promise<MemoryOperationRow | null> {
    return (await this.#rows(tx, scope)).filter(row => row.committed).at(-1) ?? null;
  }

  async pending(tx: LocalTransaction, scope: string): Promise<MemoryOperationRow | null> {
    return (await this.#rows(tx, scope)).find(row => !row.committed) ?? null;
  }

  async findCommitted(tx: LocalTransaction, scope: string, operation: string): Promise<MemoryOperationRow | null> {
    return (await this.#rows(tx, scope)).find(row => row.committed && row.operation === operation) ?? null;
  }

  async reserve(tx: LocalTransaction, row: Pick<MemoryOperationRow, 'scope' | 'operation' | 'version' | 'beforeDigest' | 'digest'>): Promise<void> {
    const rows = await this.#rows(tx, row.scope);
    if (rows.length !== row.version - 1 || rows.some(item => item.operation === row.operation || !item.committed)) {
      throw new MemoryConflictError('Local memory journal has a different active receipt');
    }
    await publishLocalJson(this.#path(tx, row.scope), [...rows, { ...row, committed: false, committedBody: null }]);
  }

  async clearPending(tx: LocalTransaction, scope: string): Promise<void> {
    await publishLocalJson(this.#path(tx, scope), (await this.#rows(tx, scope)).filter(row => row.committed));
  }

  async commit(tx: LocalTransaction, scope: string, operation: string, body: string, signal?: AbortSignal): Promise<number> {
    const rows = await this.#rows(tx, scope);
    const pending = rows.at(-1);
    if (!pending || pending.committed || pending.operation !== operation || pending.digest !== digestOf(body)) return 0;
    const committed = { ...pending, committed: true, committedBody: body };
    // 文件发布前最后检查执行信号，防止已取消的写入提交回执。
    await publishLocalJson(this.#path(tx, scope), [...rows.slice(0, -1), committed], () => signal?.throwIfAborted());
    return 1;
  }

  async trimBodies(tx: LocalTransaction, scope: string, beforeVersion: number): Promise<void> {
    const rows = await this.#rows(tx, scope);
    await publishLocalJson(this.#path(tx, scope), rows.map(row =>
      row.version < beforeVersion ? { ...row, committedBody: null } : row));
  }

  async eraseAll(tx: LocalTransaction, scope: string): Promise<void> {
    await rm(this.#path(tx, scope), { force: true });
  }
}

export type LocalMemoryKind = 'preference' | 'fact' | 'assumption';

export interface LocalMemoryChange {
  operation: string;
  expectedVersion: number;
  kind: LocalMemoryKind;
  key: string;
  /** Omit to delete an existing entry. */
  text?: string;
  source: string;
  signal?: AbortSignal;
}

export async function openWorkspaceMemory(options: {
  directory: string;
  workspace: string;
  principal: string;
  hooks?: MarkdownMemoryProvider<LocalTransaction>['options']['hooks'];
}) {
  const workspace = await realpath(options.workspace);
  if (!(await stat(workspace)).isDirectory() || !options.principal.trim()) throw new Error('Invalid local memory scope');
  const within = async <T>(action: (tx: LocalTransaction) => Promise<T>): Promise<T> => {
    const tx: LocalTransaction = {};
    try { return await action(tx); }
    finally { await tx.release?.(); }
  };
  const provider = new MarkdownMemoryProvider<LocalTransaction, AbortSignal | undefined>({
    id: 'local-markdown',
    receipts: new LocalReceiptStore(join(options.directory, 'receipts')),
    backend: new MarkdownDocumentBackend(join(options.directory, 'documents')),
    readTransaction: within,
    hooks: options.hooks,
  });
  const ref = { audience: 'SCOPE' as const, principal: options.principal, scopeId: workspace };
  const scope = Object.freeze({ workspace, principal: ref.principal, id: memoryScopeKey(provider.id, ref) });
  const scoped = provider.forScope(ref);
  return {
    scope,
    async read() {
      const document = await scoped.read();
      return {
        ...document,
        scope,
        receipt: document.version === 0 ? null : {
          operation: document.operation, version: document.version, digest: digestOf(renderDocument(document)), scope,
        },
        entries: document.entries.map(entry => {
          const split = entry.key.indexOf('-');
          return { ...entry, kind: entry.key.slice(0, split) as LocalMemoryKind, key: entry.key.slice(split + 1) };
        }),
      };
    },
    async receipt(operation: string) {
      const receipt = await scoped.receipt(operation);
      return receipt && { ...receipt, scope };
    },
    async change(input: LocalMemoryChange) {
      if (!['preference', 'fact', 'assumption'].includes(input.kind) || !/^[a-zA-Z0-9_-]{1,48}$/u.test(input.key)
        || !input.operation.trim() || input.operation.length > 256 || !input.source.trim() || input.source.length > 256) {
        throw new MemoryConflictError('Local memory requires a classified key, operation ID and source');
      }
      const assertOwned = async () => { input.signal?.throwIfAborted(); };
      const receipt = await scoped.change(action => within(tx => action(tx, assertOwned, input.signal)),
        input.operation, input.source.trim(), {
          expectedVersion: input.expectedVersion, key: input.kind + '-' + input.key, text: input.text,
        });
      return { ...receipt, scope };
    },
  };
}
