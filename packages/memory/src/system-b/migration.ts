import { mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { digestOf, emptyDocument, memoryScopeKey, parseDocument, renderDocument, validateDocument } from '../provider';
import type { MemoryOperationRow } from '../provider';
import { redactSystemBText } from './governance';
import { missing } from './repository';
import { openSystemB, resolveSystemBDirectory } from './store';
import type { SystemBCandidate, SystemBEntry } from './types';

export interface SystemBMigrationOptions {
  legacyDirectory: string;
  /** Fresh destination for a trial. The caller controls activation of either provider. */
  trialDirectory: string;
  project: string;
  principal: string;
  /** The caller has stopped all legacy writers and taken a backup. */
  legacyFrozen: true;
  signal?: AbortSignal;
}

function overlap(a: string, b: string): boolean {
  const path = relative(a, b);
  return path === '' || !isAbsolute(path) && path !== '..' && !path.startsWith('../') && !path.startsWith('..\\');
}

async function canonicalDirectory(path: string): Promise<string> {
  const canonical = resolve(path);
  if (await realpath(canonical) !== canonical || !(await stat(canonical)).isDirectory()) {
    throw new Error('Invalid or aliased legacy migration directory');
  }
  return canonical;
}

async function readCommitted(path: string, scope: string): Promise<{ version: number; operation: string; body: string }> {
  if (await realpath(path) !== path || !(await stat(path)).isFile()) throw new Error('Invalid legacy journal path');
  const records: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (!Array.isArray(records) || !records.length) throw new Error('Legacy journal has no committed snapshot');
  let beforeDigest = digestOf(renderDocument(emptyDocument()));
  const operations = new Set<string>();
  let lastCommitted: MemoryOperationRow | undefined;
  for (const [index, unknownRow] of records.entries()) {
    const row = unknownRow as MemoryOperationRow;
    if (!row || row.scope !== scope || row.version !== index + 1 || row.beforeDigest !== beforeDigest
      || typeof row.operation !== 'string' || !row.operation || operations.has(row.operation)
      || typeof row.committed !== 'boolean' || !/^[a-f0-9]{64}$/u.test(row.digest)
      || row.committedBody !== null && (typeof row.committedBody !== 'string' || digestOf(row.committedBody) !== row.digest)
      || !row.committed && (index !== records.length - 1 || row.committedBody !== null)) {
      throw new Error('Legacy journal has an invalid receipt chain');
    }
    if (row.committed) {
      if (row.committedBody !== null) {
        const body = parseDocument(row.committedBody, '# AgentHarness memory');
        if (!validateDocument(body, row.committedBody) || body.version !== row.version || body.operation !== row.operation) {
          throw new Error('Legacy journal contains an invalid committed document');
        }
      }
      lastCommitted = row;
    }
    operations.add(row.operation);
    beforeDigest = row.digest;
  }
  if (!lastCommitted?.committedBody) throw new Error('Legacy committed document is unavailable');
  return { version: lastCommitted.version, operation: lastCommitted.operation, body: lastCommitted.committedBody };
}

function migrationKind(kind: string): Pick<SystemBCandidate, 'type' | 'confidence'> {
  switch (kind) {
    case 'preference': return { type: 'preference', confidence: 'fact' };
    case 'fact': return { type: 'experiment', confidence: 'fact' };
    case 'assumption': return { type: 'hypothesis', confidence: 'inferred' };
    default: throw new Error('Unsupported legacy entry kind');
  }
}

export async function trialMigrateSystemB(options: SystemBMigrationOptions): Promise<{
  directory: string;
  legacyVersion: number;
  legacyDigest: string;
  mapped: { key: string; source: string; entryId: string; sourceDigest: string; targetDigest: string; redacted: boolean }[];
}> {
  if (options.legacyFrozen !== true) throw new Error('Stop legacy writers and back up the directory before trial migration');
  options.signal?.throwIfAborted();
  const legacy = await canonicalDirectory(options.legacyDirectory);
  const project = await canonicalDirectory(options.project);
  const trial = resolveSystemBDirectory(options.trialDirectory, project);
  const parent = await canonicalDirectory(dirname(trial));
  if (overlap(legacy, trial) || overlap(trial, legacy)) {
    throw new Error('Legacy and trial migration scopes must remain separate');
  }
  try {
    await stat(trial);
    throw new Error('Trial migration requires a new destination directory');
  } catch (error) { if (!missing(error)) throw error; }
  const scope = memoryScopeKey('local-markdown', { audience: 'SCOPE', principal: options.principal, scopeId: project });
  const receiptDirectory = await canonicalDirectory(join(legacy, 'receipts'));
  const journal = join(receiptDirectory, scope + '.json');
  // 以经过校验的最新已提交回执作为源数据，忽略可能滞后的 Markdown 投影。
  const snapshot = await readCommitted(journal, scope);
  const document = parseDocument(snapshot.body);
  const stage = await mkdtemp(join(parent, '.' + basename(trial) + '-'));
  const mapped: { key: string; source: string; entryId: string; sourceDigest: string; targetDigest: string; redacted: boolean }[] = [];
  let reserved = false;
  let activated = false;
  try {
    const store = await openSystemB({ directory: stage, principal: options.principal, project });
    try {
      for (const row of document.entries) {
        options.signal?.throwIfAborted();
        const separator = row.key.indexOf('-');
        const classification = migrationKind(row.key.slice(0, separator));
        const sourceDigest = digestOf(row.text);
        const id = 'legacy:' + digestOf(JSON.stringify([scope, row.key, row.source]));
        const receipt = store.record({
          operation: 'migration:' + digestOf(JSON.stringify([scope, snapshot.version, row.key])),
          requestId: 'migration:' + scope, actor: 'legacy-migration', scope: 'project', signal: options.signal,
          sources: [{ id, version: String(snapshot.version), text: row.text }],
          candidate: { ...classification, text: row.text, sourceIds: [id], tags: ['legacy-migration', row.key] },
        });
        const entry: SystemBEntry | undefined = receipt.entryId && store.get('project', receipt.entryId) || undefined;
        if (receipt.decision !== 'committed' || !entry || entry.scope !== 'project' || entry.verification !== 'unverified'
          || entry.sources.length !== 1 || entry.sources[0].id !== id || entry.sources[0].version !== String(snapshot.version)) {
          throw new Error('Trial migration could not map every legacy entry: ' + receipt.reason);
        }
        mapped.push({ key: row.key, source: redactSystemBText(row.source), entryId: entry.id, sourceDigest,
          targetDigest: entry.digest, redacted: digestOf(entry.text) !== sourceDigest });
      }
      const check = store.reconcile('project');
      if (mapped.length !== document.entries.length || check.entries !== mapped.length || check.indexed !== mapped.length
        || check.degraded.length) throw new Error('Trial migration failed verification');
    } finally { store.close(); }
    // 全部条目完成对账后再次检查旧回执仍与快照一致，再发布试迁移目录。
    const checked = await readCommitted(journal, scope);
    if (snapshot.version !== checked.version || snapshot.operation !== checked.operation || snapshot.body !== checked.body) {
      throw new Error('Legacy journal changed during trial migration');
    }
    options.signal?.throwIfAborted();
    await mkdir(trial, { mode: 0o700 });
    reserved = true;
    await rename(stage, trial);
    activated = true;
    return { directory: trial, legacyVersion: snapshot.version, legacyDigest: digestOf(snapshot.body), mapped };
  } finally {
    if (!activated) {
      await rm(stage, { recursive: true, force: true });
      if (reserved) await rmdir(trial);
    }
  }
}
