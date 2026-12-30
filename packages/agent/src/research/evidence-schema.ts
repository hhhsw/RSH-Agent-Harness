// 来源版本保留正文和当前标记，引用锁定具体版本，主张和下游依赖再通过独立关系表连接。
export const schema = `
  CREATE TABLE IF NOT EXISTS research_scope (
    only_row INTEGER PRIMARY KEY CHECK (only_row = 1),
    workspace_root TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS research_versions (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    sha256 TEXT,
    content TEXT,
    issue TEXT,
    current INTEGER NOT NULL CHECK (current IN (0, 1)),
    CHECK ((sha256 IS NOT NULL AND content IS NOT NULL AND issue IS NULL)
        OR (sha256 IS NULL AND content IS NULL AND issue IS NOT NULL))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS research_current_version
    ON research_versions (path) WHERE current = 1;
  CREATE TABLE IF NOT EXISTS research_citations (
    id TEXT PRIMARY KEY,
    version_id TEXT NOT NULL REFERENCES research_versions(id),
    location TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS research_claims (
    id TEXT PRIMARY KEY,
    text TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS research_claim_evidence (
    claim_id TEXT NOT NULL REFERENCES research_claims(id),
    citation_id TEXT NOT NULL REFERENCES research_citations(id),
    relation TEXT NOT NULL CHECK (relation IN ('supports', 'contradicts')),
    PRIMARY KEY (claim_id, citation_id)
  );
  CREATE TABLE IF NOT EXISTS research_dependencies (
    kind TEXT NOT NULL CHECK (kind IN ('check', 'memory')),
    id TEXT NOT NULL,
    claim_id TEXT NOT NULL REFERENCES research_claims(id),
    PRIMARY KEY (kind, id, claim_id)
  );
  CREATE TABLE IF NOT EXISTS research_snapshot_bindings (
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    version_id TEXT NOT NULL REFERENCES research_versions(id),
    PRIMARY KEY (name, path)
  );
  CREATE TABLE IF NOT EXISTS research_phase_executions (
    id TEXT PRIMARY KEY,
    body TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS research_revoked_versions (
    version_id TEXT PRIMARY KEY REFERENCES research_versions(id),
    reason TEXT NOT NULL
  );
`;
