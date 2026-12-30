import { isDeepStrictEqual } from 'node:util';

export interface VersionedRows<Row> {
  readonly rows: readonly Row[];
  readonly conditions: Readonly<Record<string, string>>;
  readonly unit: string;
  readonly complete: boolean;
}

/** A partial snapshot still supports inspection of known rows, but cannot establish a complete change set. */
export function compareVersionedRows<Row>(baseline: VersionedRows<Row> | undefined,
  current: VersionedRows<Row> | undefined, identity: (row: Row) => string) {
  if (!baseline?.complete || !current?.complete) return { status: 'unknown' as const, reason: 'incomplete-snapshot' };
  if (!baseline.unit || !current.unit) return { status: 'unknown' as const, reason: 'missing-unit' };
  if (baseline.unit !== current.unit || !isDeepStrictEqual(baseline.conditions, current.conditions)) {
    return { status: 'incomparable' as const, reason: 'different-conditions-or-unit' };
  }
  const index = (rows: readonly Row[]) => {
    const byId = new Map<string, Row>();
    for (const row of rows) {
      const id = identity(row);
      if (!id.trim() || byId.has(id)) return undefined;
      byId.set(id, row);
    }
    return byId;
  };
  const prior = index(baseline.rows);
  const next = index(current.rows);
  if (!prior || !next) return { status: 'unknown' as const, reason: 'invalid-row-identity' };
  const added = [...next.keys()].filter(id => !prior.has(id)).sort();
  const removed = [...prior.keys()].filter(id => !next.has(id)).sort();
  const modified = [...next.keys()].filter(id => prior.has(id) && !isDeepStrictEqual(prior.get(id), next.get(id))).sort();
  return { status: 'comparable' as const, added, removed, modified,
    changed: [...added, ...removed, ...modified].sort(), direction: 'current-minus-baseline' as const };
}
