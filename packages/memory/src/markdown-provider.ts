import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  digestOf,
  emptyDocument,
  MemoryCapacityError,
  MemoryConflictError,
  memoryScopeKey,
  MEMORY_KEY_PATTERN,
  MEMORY_MAX_BYTES,
  parseDocument,
  renderDocument,
} from './provider';
import type {
  MemoryChange,
  MemoryDocument,
  MemoryOperationRow,
  MemoryProvider,
  MemoryReceipt,
  MemoryReceiptStore,
  MemoryScopeRef,
  MemoryWriteTransaction,
  ScopedMemory,
} from './provider';

/** Where the canonical document body lives. */
export interface MemoryDocumentBackend<Tx = unknown> {
  read(tx: Tx, scope: string): Promise<string>;
  replace(tx: Tx, scope: string, body: string): Promise<void>;
  remove(tx: Tx, scope: string): Promise<void>;
}

export class MarkdownDocumentBackend implements MemoryDocumentBackend {
  constructor(readonly rootDir: string) {}

  #file(scope: string): string {
    if (!/^[a-f0-9]{64}$/.test(scope)) throw Error('invalid memory scope');
    return path.join(this.rootDir, `${scope}.md`);
  }

  async read(_tx: unknown, scope: string): Promise<string> {
    try {
      return await readFile(this.#file(scope), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return renderDocument(emptyDocument());
      throw error;
    }
  }

  async replace(_tx: unknown, scope: string, body: string): Promise<void> {
    const file = this.#file(scope);
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${randomUUID()}`;
    try {
      await writeFile(tmp, body, { flag: 'wx', mode: 0o600, flush: true });
      await rename(tmp, file);
    } finally {
      await rm(tmp, { force: true });
    }
  }

  async remove(_tx: unknown, scope: string): Promise<void> {
    const file = this.#file(scope);
    const names = await readdir(this.rootDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const name of names) {
      const prefix = path.basename(file);
      if (name === prefix || (name.startsWith(prefix + '.') && /^[a-f0-9-]{36}$/.test(name.slice(prefix.length + 1)))) {
        await unlink(path.join(this.rootDir, name)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
      }
    }
  }
}

export class InMemoryDocumentBackend implements MemoryDocumentBackend {
  readonly #bodies = new Map<string, string>();

  async read(_tx: unknown, scope: string): Promise<string> {
    return this.#bodies.get(scope) ?? renderDocument(emptyDocument());
  }

  async replace(_tx: unknown, scope: string, body: string): Promise<void> {
    this.#bodies.set(scope, body);
  }

  async remove(_tx: unknown, scope: string): Promise<void> {
    this.#bodies.delete(scope);
  }
}

/** Hooks a host can use to veto or classify a write before it is journaled. */
export interface MemoryGovernance<Tx = unknown> {
  /** Return false to refuse the write. */
  admits?(input: { tx: Tx; scope: string; change: MemoryChange; document: MemoryDocument; operation: string; source: string }): Promise<boolean>;
  /** Return true when the key has been erased and must not be resurrected. */
  isErased?(input: { tx: Tx; scope: string; key: string }): Promise<boolean>;
}

interface Inspection {
  document: MemoryDocument;
  hash: string;
  pending: MemoryOperationRow | null;
}

export interface MarkdownMemoryProviderOptions<Tx = unknown, Lease = unknown> {
  id: string;
  receipts: MemoryReceiptStore<Tx, Lease>;
  backend: MemoryDocumentBackend<Tx>;
  governance?: MemoryGovernance<Tx>;
  /** Default transaction for read/receipt when the caller supplies none. */
  readTransaction?: <T>(action: (tx: Tx) => Promise<T>) => Promise<T>;
  hooks?: {
    beforeCommit?: () => void;
    afterCommit?: () => void;
  };
}

/**
 * Markdown document + journaled receipts. Every write is two-phase:
 *
 *  1. reserve  — under the scope lock, verify the expected version, journal
 *     (scope, operation, version, beforeDigest, digest) without a body.
 *  2. commit   — re-inspect, then mark the operation committed with the
 *     canonical body in a single statement guarded by the caller's lease
 *     predicate, so a stale worker can never publish.
 *
 * The file is a projection of the journal: `inspect` rewrites it to the
 * latest committed body whenever they differ (crash recovery).
 */
export class MarkdownMemoryProvider<Tx = unknown, Lease = unknown> implements MemoryProvider {
  readonly id: string;

  constructor(readonly options: MarkdownMemoryProviderOptions<Tx, Lease>) {
    this.id = options.id;
  }

  forScope(ref: MemoryScopeRef): ScopedMemory {
    const scope = memoryScopeKey(this.options.id, ref);
    const { receipts, backend, governance } = this.options;

    const inspect = async (tx: Tx): Promise<Inspection> => {
      await receipts.lock(tx, scope);
      const latest = await receipts.latest(tx, scope);
      const pending = await receipts.pending(tx, scope);
      const stored = await backend.read(tx, scope);
      const body = latest?.committedBody ?? (latest ? stored : renderDocument(emptyDocument()));
      const document = parseDocument(body);
      const hash = digestOf(body);
      if (latest && (latest.digest !== hash || latest.version !== document.version || latest.operation !== document.operation)) {
        throw Error('memory file does not match committed journal');
      }
      if (!latest && stored !== body
        && (pending?.digest !== digestOf(stored) || pending.beforeDigest !== hash || pending.version !== 1)) {
        throw Error('memory file is missing its committed journal');
      }
      // Only a journal-authorized document may become visible; this also
      // restores the empty document when an old writer left an uncommitted file.
      if (body !== stored) await backend.replace(tx, scope, body);
      return { document, hash, pending };
    };

    const withRead = <T>(action: (tx: Tx) => Promise<T>): Promise<T> => {
      if (!this.options.readTransaction) {
        return action(undefined as Tx);
      }
      return this.options.readTransaction(action);
    };

    return {
      read: () => withRead(async tx => (await inspect(tx)).document),

      receipt: operation => withRead(async tx => {
        await inspect(tx);
        const row = await receipts.findCommitted(tx, scope, operation);
        return row ? { operation, version: row.version, digest: row.digest } : null;
      }),

      change: async (transact, operation, source, change) => {
        const write = transact as MemoryWriteTransaction<Tx, Lease>;
        // Phase 1: reserve the receipt under the scope lock.
        const prepared = await write(async (tx, assertOwned) => {
          const { document, hash, pending } = await inspect(tx);
          await assertOwned();
          const prior = await receipts.findCommitted(tx, scope, operation);
          if (prior) return { receipt: { operation, version: prior.version, digest: prior.digest }, body: null as string | null };
          if (governance?.isErased && await governance.isErased({ tx, scope, key: change.key })) {
            throw new MemoryConflictError('memory key was erased');
          }
          if (governance?.admits && !await governance.admits({ tx, scope, change, document, operation, source })) {
            throw new MemoryConflictError('memory write was refused by governance');
          }
          if (document.version !== change.expectedVersion) throw new MemoryConflictError('memory version conflict: read again');
          if (!MEMORY_KEY_PATTERN.test(change.key)
            || (change.text !== undefined && (typeof change.text !== 'string' || !change.text.trim()))) {
            throw new MemoryConflictError('invalid memory entry');
          }
          const entries = document.entries.filter(entry => entry.key !== change.key);
          if (change.text !== undefined) entries.push({ key: change.key, text: change.text, source });
          else if (entries.length === document.entries.length) throw new MemoryConflictError('unknown memory key');
          const version = document.version + 1;
          const body = renderDocument({ version, operation, entries });
          if (Buffer.byteLength(body) > MEMORY_MAX_BYTES) throw new MemoryCapacityError('memory capacity exceeded');
          const next = digestOf(body);
          if (pending && pending.beforeDigest === hash) await receipts.clearPending(tx, scope);
          await receipts.reserve(tx, { scope, operation, version, beforeDigest: hash, digest: next });
          return { body, receipt: { operation, version, digest: next } };
        });
        if (prepared.body === null) return prepared.receipt;
        const body = prepared.body;
        // Phase 2: commit with the body, guarded by the caller's lease.
        const receipt = await write(async (tx, assertOwned, ownsLease) => {
          const { pending } = await inspect(tx);
          await assertOwned();
          const prior = await receipts.findCommitted(tx, scope, operation);
          if (prior) return { operation, version: prior.version, digest: prior.digest };
          if (pending?.operation !== operation || pending.digest !== prepared.receipt.digest
            || pending.version !== prepared.receipt.version) {
            throw new MemoryConflictError('memory version conflict: read again');
          }
          this.options.hooks?.beforeCommit?.();
          const updated = await receipts.commit(tx, scope, operation, body, ownsLease);
          if (updated !== 1) {
            await assertOwned();
            throw new MemoryConflictError('memory commit rejected because execution ownership was lost');
          }
          // Keep only the current document body; history keeps metadata only.
          await receipts.trimBodies(tx, scope, prepared.receipt.version);
          return prepared.receipt;
        });
        // The projection may be repeated after a crash; re-inspect under the
        // scope lock so a slower publisher always projects the latest version.
        await withRead(inspect);
        this.options.hooks?.afterCommit?.();
        return receipt as MemoryReceipt;
      },
    };
  }

  /** Inspect and repair a scope; returns the list of detected inconsistencies. */
  async inspectScope(ref: MemoryScopeRef, tx: Tx): Promise<{ document: MemoryDocument; issues: string[] }> {
    const scope = memoryScopeKey(this.options.id, ref);
    const issues: string[] = [];
    const rows = await this.options.receipts.latest(tx, scope);
    const pending = await this.options.receipts.pending(tx, scope);
    if (pending) issues.push('PENDING_OPERATION');
    const stored = await this.options.backend.read(tx, scope);
    const canonical = rows?.committedBody ?? renderDocument(emptyDocument());
    let document = emptyDocument();
    try {
      document = parseDocument(canonical);
    } catch {
      issues.push('INVALID_COMMITTED_DOCUMENT');
    }
    if (rows && (rows.committedBody === null || rows.digest !== digestOf(canonical))) issues.push('JOURNAL_MISMATCH');
    try {
      if (stored !== canonical) issues.push('PROJECTION_MISMATCH');
    } catch {
      issues.push('PROJECTION_UNREADABLE');
    }
    return { document, issues };
  }

  /** Remove every entry and receipt of a scope (scope deletion / erasure). */
  async eraseScope(ref: MemoryScopeRef, tx: Tx): Promise<void> {
    const scope = memoryScopeKey(this.options.id, ref);
    await this.options.receipts.lock(tx, scope);
    await this.options.backend.remove(tx, scope);
    await this.options.receipts.eraseAll(tx, scope);
  }
}
