import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ToolExecutionError } from '@ah/core';
import { schema } from './evidence-schema';
import type { ResearchPhaseExecution } from './phase-execution';
import { validatePhaseExecution } from './phase-execution';
import type {
  ResearchCitation, ResearchCitationReference, ResearchClaim, ResearchClaimInput, ResearchDependency,
  ResearchDependencyInput, ResearchDependencyKind, ResearchEvidenceRelation, ResearchLocation,
  ResearchSourceObservation, ResearchSourceVersion,
} from './evidence-types';

type VersionRow = Omit<ResearchSourceVersion, 'current'> & { current: number; content: string | null };
type CitationRow = VersionRow & { citation_id: string; location: string };
type ClaimLinkRow = CitationRow & { claim_id: string; claim_text: string; relation: ResearchEvidenceRelation; revoked: number };
type DependencyRow = { kind: ResearchDependencyKind; id: string; claim_id: string; affected: number };

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const versionColumns = 'v.id, v.path, v.sha256, v.issue, v.current';
const affectedClaim = `EXISTS (
  SELECT 1 FROM research_claim_evidence e
    JOIN research_citations c ON c.id = e.citation_id
    JOIN research_versions v ON v.id = c.version_id
  WHERE e.claim_id = d.claim_id AND (v.current = 0 OR e.relation = 'contradicts'
    OR EXISTS (SELECT 1 FROM research_revoked_versions r WHERE r.version_id = v.id))
)`;

function versionFrom(row: Omit<VersionRow, 'content'>): ResearchSourceVersion {
  return { id: row.id, path: row.path, sha256: row.sha256, issue: row.issue, current: row.current === 1 };
}

function citationFrom(row: CitationRow): ResearchCitation {
  return { ...JSON.parse(row.location) as ResearchLocation, id: row.citation_id, version: versionFrom(row) };
}

// 按工作区维护报告来源、原文引用、主张和依赖的证据图。当前性由来源版本头决定。
export class ResearchEvidenceStore {
  private readonly db: DatabaseSync;

  /** The database belongs to a single trusted workspace and is opened by the host. */
  constructor(databasePath: string, readonly workspaceRoot: string) {
    this.db = new DatabaseSync(databasePath);
    try {
      this.db.exec('PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON');
      this.write(() => {
        this.db.exec(schema);
        this.db.prepare('INSERT OR IGNORE INTO research_scope VALUES (1, ?)').run(workspaceRoot);
        const scope = this.db.prepare('SELECT workspace_root FROM research_scope WHERE only_row = 1').get();
        if (scope?.workspace_root !== workspaceRoot) {
          throw new Error('Research database belongs to a different workspace');
        }
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  private write<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // SQLite can automatically roll back a failed transaction.
      }
      throw error;
    }
  }

  currentVersions(): readonly ResearchSourceVersion[] {
    const rows = this.db.prepare(`SELECT ${versionColumns} FROM research_versions v WHERE v.current = 1 ORDER BY v.path`)
      .all() as unknown as VersionRow[];
    return rows.map(versionFrom);
  }

  currentVersion(path: string): ResearchSourceVersion | undefined {
    const row = this.db.prepare(`SELECT ${versionColumns} FROM research_versions v WHERE v.current = 1 AND v.path = ?`)
      .get(path) as VersionRow | undefined;
    return row && versionFrom(row);
  }

  getVersion(id: string): (ResearchSourceVersion & { readonly text: string | null }) | undefined {
    const row = this.db.prepare(`SELECT ${versionColumns}, v.content FROM research_versions v WHERE v.id = ?`)
      .get(id) as VersionRow | undefined;
    return row && { ...versionFrom(row), text: row.content };
  }

  /** Atomically updates the source heads. A stale observer cannot overwrite a newer head. */
  recordObservations(observations: readonly ResearchSourceObservation[]): readonly ResearchSourceVersion[] {
    return this.write(() => this.updateObservations(observations));
  }

  private updateObservations(observations: readonly ResearchSourceObservation[]): readonly ResearchSourceVersion[] {
    return observations.map(({ path, previousId, content }) => {
      const previous = this.currentVersion(path);
      const sha256 = 'sha256' in content ? content.sha256 : null;
      const issue = 'issue' in content ? content.issue : null;
      const body = 'text' in content ? content.text : null;
      if (body !== null && digest(body) !== sha256) {
        throw new ToolExecutionError('RESEARCH_INVALID_SNAPSHOT', 'Report content does not match its digest');
      }
      if (previous && previous.sha256 === sha256 && previous.issue === issue) return previous;
      if (previousId !== previous?.id) {
        throw new ToolExecutionError('RESEARCH_SOURCE_CHANGED', 'A newer report version was recorded. Recheck the source');
      }
      const id = randomUUID();
      this.db.prepare('UPDATE research_versions SET current = 0 WHERE path = ? AND current = 1').run(path);
      this.db.prepare('INSERT INTO research_versions (id, path, sha256, content, issue, current) VALUES (?, ?, ?, ?, ?, 1)')
        .run(id, path, sha256, body, issue);
      return { id, path, sha256, issue, current: true };
    });
  }

  snapshot(name: string): readonly (ResearchSourceVersion & { readonly text: string | null })[] {
    const rows = this.db.prepare(`SELECT ${versionColumns}, v.content FROM research_snapshot_bindings b
      JOIN research_versions v ON v.id = b.version_id WHERE b.name = ? ORDER BY b.path`).all(name) as unknown as VersionRow[];
    return rows.map(row => ({ ...versionFrom(row), text: row.content }));
  }

  /** Freezes one named observation before a later stage can replace the same filename. */
  recordSnapshot(name: string, observations: readonly ResearchSourceObservation[]): readonly ResearchSourceVersion[] {
    if (!name.trim() || !observations.length || new Set(observations.map(item => item.path)).size !== observations.length) {
      throw new ToolExecutionError('RESEARCH_INVALID_SNAPSHOT', 'A named snapshot requires distinct source paths');
    }
    return this.write(() => {
      const frozen = this.snapshot(name);
      if (frozen.length) {
        if (frozen.length !== observations.length || observations.some(({ path, content }) => !frozen.some(item =>
          item.path === path && ('text' in content ? item.text === content.text && item.sha256 === content.sha256
            : item.issue === content.issue)))) {
          throw new ToolExecutionError('RESEARCH_SNAPSHOT_CONFLICT', 'A named snapshot is immutable');
        }
        return frozen.map(({ id, path, sha256, issue, current }) => ({ id, path, sha256, issue, current }));
      }
      const versions = this.updateObservations(observations);
      const bind = this.db.prepare('INSERT INTO research_snapshot_bindings VALUES (?, ?, ?)');
      for (const { path, id } of versions) bind.run(name, path, id);
      return versions;
    });
  }

  recordPhaseExecution(execution: ResearchPhaseExecution): ResearchPhaseExecution {
    validatePhaseExecution(execution);
    return this.write(() => {
      for (const { versionId, receipt } of execution.sources) {
        const source = this.getVersion(versionId);
        if (source?.path !== receipt.file.path || source.sha256 !== receipt.file.sha256) {
          throw new ToolExecutionError('RESEARCH_INVALID_EXECUTION', 'The source receipt does not match the captured evidence version');
        }
      }
      const prior = this.phaseExecution(execution.id);
      const body = JSON.stringify(execution);
      if (prior && JSON.stringify(prior) !== body) {
        throw new ToolExecutionError('RESEARCH_EXECUTION_CONFLICT', 'The verified phase execution is immutable');
      }
      this.db.prepare('INSERT OR IGNORE INTO research_phase_executions VALUES (?, ?)').run(execution.id, body);
      return execution;
    });
  }

  phaseExecution(id: string): ResearchPhaseExecution | undefined {
    const row = this.db.prepare('SELECT body FROM research_phase_executions WHERE id = ?').get(id);
    if (!row) return undefined;
    const execution = JSON.parse(String(row.body)) as ResearchPhaseExecution;
    validatePhaseExecution(execution);
    return execution;
  }

  /** Trusted host action. A missing or superseded source does not itself revoke the frozen version. */
  revokeVersion(id: string, reason: string): void {
    if (!reason.trim() || !this.getVersion(id)) {
      throw new ToolExecutionError('RESEARCH_INVALID_REVOCATION', 'A source revocation needs a known version and reason');
    }
    this.write(() => {
      this.db.prepare('INSERT OR IGNORE INTO research_revoked_versions VALUES (?, ?)').run(id, reason);
    });
  }

  versionRevocation(id: string): string | undefined {
    const row = this.db.prepare('SELECT reason FROM research_revoked_versions WHERE version_id = ?').get(id);
    return typeof row?.reason === 'string' ? row.reason : undefined;
  }

  // 以冻结正文复核行号和精确引文，通过后才为该位置登记可追溯的引用。
  private recordCitation(reference: ResearchCitationReference): ResearchCitation {
    const { versionId, location: { headerLine, headerQuote, rowLine, quote, tableHeading } } = reference;
    const version = this.getVersion(versionId);
    if (!version?.current || version.text === null || this.versionRevocation(versionId)) {
      throw new ToolExecutionError('RESEARCH_SOURCE_CHANGED', 'The citation must resolve to a current report version');
    }
    const lines = version.text.split(/\r\n|\n|\r/u);
    if (!Number.isSafeInteger(headerLine) || !Number.isSafeInteger(rowLine) ||
        headerLine < 1 || headerLine >= rowLine || !quote.trim() || !headerQuote.trim() ||
        lines[headerLine - 1] !== headerQuote || lines[rowLine - 1] !== quote) {
      throw new ToolExecutionError('RESEARCH_INVALID_CITATION', 'The citation does not resolve to the quoted report line');
    }
    const location = { headerLine, headerQuote, rowLine, quote, tableHeading };
    const id = digest(JSON.stringify([versionId, location]));
    this.db.prepare('INSERT OR IGNORE INTO research_citations VALUES (?, ?, ?)').run(id, versionId, JSON.stringify(location));
    const { id: sourceVersionId, path, sha256, issue, current } = version;
    return { id, version: { id: sourceVersionId, path, sha256, issue, current }, ...location };
  }

  /** Registers claims checked by the host, with exact quotes from current snapshots. */
  recordClaims(inputs: readonly ResearchClaimInput[]): readonly ResearchClaim[] {
    return this.write(() => inputs.map(input => {
      if (!input.text.trim() || !input.links.length) {
        throw new ToolExecutionError('RESEARCH_INVALID_CLAIM', 'A claim needs a statement and traceable evidence');
      }
      const links = input.links.map(link => ({ relation: link.relation, citation: this.recordCitation(link.citation) }));
      if (new Set(links.map(link => link.citation.id)).size !== links.length) {
        throw new ToolExecutionError('RESEARCH_INVALID_CLAIM', 'A citation can have only one relation to a claim');
      }
      const id = digest(JSON.stringify([input.text, links.map(link => [link.citation.id, link.relation]).sort()]));
      this.db.prepare('INSERT OR IGNORE INTO research_claims VALUES (?, ?)').run(id, input.text);
      this.writeClaimLinks(id, links);
      return this.getClaim(id)!;
    }));
  }

  private writeClaimLinks(id: string, links: ResearchClaim['links']): void {
    const read = this.db.prepare('SELECT relation FROM research_claim_evidence WHERE claim_id = ? AND citation_id = ?');
    const insert = this.db.prepare('INSERT INTO research_claim_evidence VALUES (?, ?, ?)');
    for (const link of links) {
      const existing = read.get(id, link.citation.id);
      if (!existing) insert.run(id, link.citation.id, link.relation);
      else if (existing.relation !== link.relation) {
        throw new ToolExecutionError('RESEARCH_INVALID_CLAIM', 'A citation can have only one relation to a claim');
      }
    }
  }

  /** Attach independently checked evidence to the same claim and its existing dependencies. */
  addClaimEvidence(id: string, links: ResearchClaimInput['links']): ResearchClaim {
    return this.write(() => {
      if (!links.length || !this.getClaim(id)) {
        throw new ToolExecutionError('RESEARCH_INVALID_CLAIM', 'Additional evidence requires an existing claim and citations');
      }
      this.writeClaimLinks(id, links.map(link => ({
        relation: link.relation,
        citation: this.recordCitation(link.citation),
      })));
      return this.getClaim(id)!;
    });
  }

  getCitation(id: string): ResearchCitation | undefined {
    const row = this.db.prepare(`
      SELECT c.id AS citation_id, c.location, ${versionColumns}
      FROM research_citations c JOIN research_versions v ON v.id = c.version_id
      WHERE c.id = ?
    `).get(id) as CitationRow | undefined;
    return row && citationFrom(row);
  }

  // 读取时先检查所有引用的来源版本是否仍有效，再根据支持与反驳关系推导主张状态。
  private claims(id?: string): readonly ResearchClaim[] {
    const query = this.db.prepare(`
      SELECT k.id AS claim_id, k.text AS claim_text, e.relation, c.id AS citation_id, c.location, ${versionColumns},
        r.version_id IS NOT NULL AS revoked
      FROM research_claims k JOIN research_claim_evidence e ON e.claim_id = k.id
        JOIN research_citations c ON c.id = e.citation_id
        JOIN research_versions v ON v.id = c.version_id
        LEFT JOIN research_revoked_versions r ON r.version_id = v.id
      WHERE (? IS NULL OR k.id = ?)
      ORDER BY k.id, c.id
    `);
    const rows = query.all(id ?? null, id ?? null) as unknown as ClaimLinkRow[];
    const grouped = new Map<string, { text: string; links: ResearchClaim['links'][number][]; revoked: boolean }>();
    for (const row of rows) {
      const entry = grouped.get(row.claim_id) ?? { text: row.claim_text, links: [], revoked: false };
      entry.revoked ||= row.revoked === 1;
      entry.links.push({ relation: row.relation, citation: citationFrom(row) });
      grouped.set(row.claim_id, entry);
    }
    return [...grouped].map(([claimId, { text, links, revoked }]) => ({
      id: claimId, text, links,
      status: revoked || links.some(link => !link.citation.version.current) ? 'pending-recheck'
        : links.every(link => link.relation === 'supports') ? 'supported'
        : links.every(link => link.relation === 'contradicts') ? 'refuted'
        : 'conflicted',
    }));
  }

  getClaim(id: string): ResearchClaim | undefined {
    return this.claims(id)[0];
  }

  currentClaims(): readonly ResearchClaim[] {
    return this.claims().filter(claim => claim.status === 'supported');
  }

  staleClaimIds(): readonly string[] {
    return this.db.prepare(`
      SELECT DISTINCT e.claim_id FROM research_claim_evidence e
      JOIN research_citations c ON c.id = e.citation_id
      JOIN research_versions v ON v.id = c.version_id
      WHERE v.current = 0 ORDER BY e.claim_id
    `).all().map(row => String(row.claim_id));
  }

  invalidClaimIds(): readonly string[] {
    return this.db.prepare(`
      SELECT DISTINCT e.claim_id FROM research_claim_evidence e
      JOIN research_citations c ON c.id = e.citation_id
      JOIN research_versions v ON v.id = c.version_id
      WHERE v.current = 0 OR e.relation = 'contradicts'
        OR EXISTS (SELECT 1 FROM research_revoked_versions r WHERE r.version_id = v.id) ORDER BY e.claim_id
    `).all().map(row => String(row.claim_id));
  }

  /**
   * IDs are stable across retries and must include the host's task/session scope.
   * A rechecked target can replace its evidence with current supported claims.
   */
  trackDependency(input: ResearchDependencyInput): ResearchDependency {
    return this.write(() => {
      const { kind, id } = input;
      const claimIds = [...new Set(input.claimIds)].sort();
      const previous = this.getDependency(kind, id);
      if (previous && JSON.stringify(claimIds) === JSON.stringify(previous.claimIds)) return previous;
      if (!id.trim() || !claimIds.length || claimIds.some(claimId => this.getClaim(claimId)?.status !== 'supported')) {
        throw new ToolExecutionError('RESEARCH_INVALID_DEPENDENCY', 'Dependencies must reference current supported claims');
      }
      this.db.prepare('DELETE FROM research_dependencies WHERE kind = ? AND id = ?').run(kind, id);
      const insert = this.db.prepare('INSERT INTO research_dependencies VALUES (?, ?, ?)');
      for (const claimId of claimIds) insert.run(kind, id, claimId);
      return { kind, id, claimIds, status: 'current', affectedClaimIds: [] };
    });
  }

  // 来源版本失效或出现反证时，将受影响的下游检查或记忆标记为待复核。
  private dependencies(kind?: ResearchDependencyKind, id?: string): readonly ResearchDependency[] {
    const query = this.db.prepare(`
      SELECT d.kind, d.id, d.claim_id, ${affectedClaim} AS affected
      FROM research_dependencies d
      WHERE (? IS NULL OR d.kind = ?) AND (? IS NULL OR d.id = ?)
      ORDER BY d.kind, d.id, d.claim_id
    `);
    const rows = query.all(kind ?? null, kind ?? null, id ?? null, id ?? null) as unknown as DependencyRow[];
    const grouped = new Map<string, {
      kind: ResearchDependencyKind; id: string; claimIds: string[]; affectedClaimIds: string[];
    }>();
    for (const row of rows) {
      const key = JSON.stringify([row.kind, row.id]);
      const entry = grouped.get(key) ?? { kind: row.kind, id: row.id, claimIds: [], affectedClaimIds: [] };
      entry.claimIds.push(row.claim_id);
      if (row.affected === 1) entry.affectedClaimIds.push(row.claim_id);
      grouped.set(key, entry);
    }
    return [...grouped.values()].map(entry => ({
      ...entry, status: entry.affectedClaimIds.length ? 'pending-recheck' : 'current',
    }));
  }

  getDependency(kind: ResearchDependencyKind, id: string): ResearchDependency | undefined {
    return this.dependencies(kind, id)[0];
  }

  pendingDependencies(): readonly ResearchDependency[] {
    return this.dependencies().filter(dependency => dependency.status === 'pending-recheck');
  }
}
