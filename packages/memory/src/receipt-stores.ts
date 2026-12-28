import type { MemoryOperationRow, MemoryReceiptStore } from './provider';

/** Journal-only store for the embedded runtime; nothing survives a restart. */
export class InMemoryMemoryReceiptStore implements MemoryReceiptStore {
  readonly #rows = new Map<string, MemoryOperationRow[]>();
  #erasures = new Map<string, Set<string>>();

  rows(scope: string): readonly MemoryOperationRow[] {
    return this.#rows.get(scope) ?? [];
  }

  tombstone(scope: string, key: string): void {
    const set = this.#erasures.get(scope) ?? new Set<string>();
    set.add(key);
    this.#erasures.set(scope, set);
  }

  isTombstoned(scope: string, key: string): boolean {
    return this.#erasures.get(scope)?.has(key) ?? false;
  }

  async lock(): Promise<void> {
    // Single-process embedded mode: no cross-process lock is required.
  }

  async latest(_tx: unknown, scope: string): Promise<MemoryOperationRow | null> {
    const committed = this.rows(scope).filter(row => row.committed);
    return committed.at(-1) ?? null;
  }

  async pending(_tx: unknown, scope: string): Promise<MemoryOperationRow | null> {
    return this.rows(scope).find(row => !row.committed) ?? null;
  }

  async findCommitted(_tx: unknown, scope: string, operation: string): Promise<MemoryOperationRow | null> {
    return this.rows(scope).find(row => row.committed && row.operation === operation) ?? null;
  }

  async reserve(_tx: unknown, row: Pick<MemoryOperationRow, 'scope' | 'operation' | 'version' | 'beforeDigest' | 'digest'>): Promise<void> {
    const rows = [...this.rows(row.scope), { ...row, committed: false, committedBody: null }];
    this.#rows.set(row.scope, rows);
  }

  async clearPending(_tx: unknown, scope: string): Promise<void> {
    this.#rows.set(scope, this.rows(scope).filter(row => row.committed));
  }

  async commit(_tx: unknown, scope: string, operation: string, body: string, ownsLease: unknown): Promise<number> {
    // The embedded store relies on the caller's in-memory lease check.
    if (ownsLease === false) return 0;
    const rows = [...this.rows(scope)];
    const index = rows.findIndex(row => row.scope === scope && row.operation === operation && !row.committed);
    if (index < 0) return 0;
    rows[index] = { ...rows[index], committed: true, committedBody: body };
    this.#rows.set(scope, rows);
    return 1;
  }

  async trimBodies(_tx: unknown, scope: string, beforeVersion: number): Promise<void> {
    this.#rows.set(scope, this.rows(scope).map(row =>
      row.version < beforeVersion && row.committedBody !== null ? { ...row, committedBody: null } : row));
  }

  async eraseAll(_tx: unknown, scope: string): Promise<void> {
    this.#rows.delete(scope);
  }
}
