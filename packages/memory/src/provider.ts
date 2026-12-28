import { createHash } from 'node:crypto';

/**
 * Long-term memory contract. A memory document is an ordered set of keyed
 * entries (one text per key) with a monotonically increasing version. Every
 * write is journaled as an operation receipt before the document changes,
 * so a crashed writer can be reconciled and a replay never forks history.
 */
export interface MemoryEntry {
  key: string;
  text: string;
  source: string;
}

export interface MemoryDocument {
  version: number;
  operation: string;
  entries: MemoryEntry[];
}

export interface MemoryChange {
  expectedVersion: number;
  key: string;
  /** Omit to delete the key. */
  text?: string;
}

export interface MemoryReceipt {
  operation: string;
  version: number;
  digest: string;
}

export type MemoryAudience = 'USER' | 'SCOPE';

export interface MemoryScopeRef {
  audience: MemoryAudience;
  principal: string;
  /** Scope id for SCOPE audience; ignored for USER audience. */
  scopeId?: string;
}

/** Journaled operation row as stored by the host. */
export interface MemoryOperationRow {
  scope: string;
  operation: string;
  version: number;
  beforeDigest: string;
  digest: string;
  committed: boolean;
  committedBody: string | null;
}

/**
 * Persistence boundary for memory receipts. Hosts provide a database-backed
 * store (see @ah/persistence) or an in-memory one for embedded use.
 */
export interface MemoryReceiptStore<Tx = unknown, Lease = unknown> {
  lock(tx: Tx, scope: string): Promise<void>;
  latest(tx: Tx, scope: string): Promise<MemoryOperationRow | null>;
  pending(tx: Tx, scope: string): Promise<MemoryOperationRow | null>;
  findCommitted(tx: Tx, scope: string, operation: string): Promise<MemoryOperationRow | null>;
  reserve(tx: Tx, row: Pick<MemoryOperationRow, 'scope' | 'operation' | 'version' | 'beforeDigest' | 'digest'>): Promise<void>;
  clearPending(tx: Tx, scope: string): Promise<void>;
  /** Marks the operation committed if the lease predicate still holds; returns affected rows. */
  commit(tx: Tx, scope: string, operation: string, body: string, ownsLease: Lease): Promise<number>;
  trimBodies(tx: Tx, scope: string, beforeVersion: number): Promise<void>;
  /** Erases every receipt of the scope; used by scope deletion. */
  eraseAll(tx: Tx, scope: string): Promise<void>;
}

/**
 * The host wraps a memory write in its own transaction so that execution
 * ownership (`assertOwned`) and the lease predicate (`ownsLease`) are
 * evaluated inside the same database transaction as the receipt write.
 */
export type MemoryWriteTransaction<Tx = unknown, Lease = unknown> = <T>(
  action: (tx: Tx, assertOwned: () => Promise<void>, ownsLease: Lease) => Promise<T>,
) => Promise<T>;

export interface ScopedMemory {
  read(): Promise<MemoryDocument>;
  receipt(operation: string): Promise<MemoryReceipt | null>;
  change(transact: MemoryWriteTransaction, operation: string, source: string, change: MemoryChange): Promise<MemoryReceipt>;
  /** True when the key is currently erased (tombstoned) and may not be rewritten. */
  isErased?(key: string): Promise<boolean>;
}

export interface MemoryProvider {
  readonly id: string;
  forScope(ref: MemoryScopeRef): ScopedMemory;
}

export const MEMORY_DOCUMENT_TITLE = '# AgentHarness memory';
export const MEMORY_MAX_BYTES = 8192;
export const MEMORY_KEY_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export const digestOf = (body: string) => createHash('sha256').update(body).digest('hex');

export const emptyDocument = (): MemoryDocument => ({ version: 0, operation: '', entries: [] });

export function renderDocument(doc: MemoryDocument): string {
  return [MEMORY_DOCUMENT_TITLE, JSON.stringify([doc.version, doc.operation]),
    ...doc.entries.map(entry => '- ' + JSON.stringify([entry.key, entry.text, entry.source])), ''].join('\n');
}

export function parseDocument(body: string, title = MEMORY_DOCUMENT_TITLE): MemoryDocument {
  const [heading, meta, ...rows] = body.trimEnd().split('\n');
  if (heading !== title) throw Error('invalid memory file');
  const [version, operation] = JSON.parse(meta);
  return {
    version,
    operation,
    entries: rows.map(row => {
      const [key, text, source] = JSON.parse(row.slice(2));
      return { key, text, source };
    }),
  };
}

export function validateDocument(doc: MemoryDocument, canonical: string): boolean {
  return Number.isSafeInteger(doc.version)
    && typeof doc.operation === 'string'
    && Array.isArray(doc.entries)
    && doc.entries.every(entry => entry
      && typeof entry.key === 'string'
      && MEMORY_KEY_PATTERN.test(entry.key)
      && typeof entry.text === 'string'
      && entry.text.trim().length > 0
      && typeof entry.source === 'string'
      && entry.source.length > 0
      && entry.source.length <= 256)
    && new Set(doc.entries.map(entry => entry.key)).size === doc.entries.length
    && renderDocument(doc) === canonical
    && Buffer.byteLength(canonical) <= MEMORY_MAX_BYTES;
}

/** Scope key: stable hash of (provider, audience, principal, scopeId). */
export function memoryScopeKey(id: string, ref: MemoryScopeRef): string {
  return digestOf(JSON.stringify([id, ref.audience, ref.principal, ref.audience === 'USER' ? '*' : ref.scopeId ?? '*']));
}

export class MemoryConflictError extends Error {
  readonly code = 'MEMORY_CONFLICT';
}

export class MemoryCapacityError extends Error {
  readonly code = 'MEMORY_CAPACITY';
}

export class MemoryOwnershipError extends Error {
  readonly code = 'MEMORY_OWNERSHIP_LOST';
}
