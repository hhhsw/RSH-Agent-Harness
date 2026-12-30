import { randomUUID } from 'node:crypto';
import {
  closeSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync,
  readSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { digestOf } from '../provider';
import { recheckFragmentLocation, recheckFragmentText } from './evidence';
import type { CoverageAudit } from './evidence-coverage';
import { ftsTerms, validDigest } from './governance';
import type { SystemBAuditRecord, SystemBEntry, SystemBEntryRef, SystemBEvidenceOffer, SystemBReconciliation, SystemBSourceRef } from './types';

export type StoredEntry = Omit<SystemBEntry, 'text'> & { key: string; publication?: { version: 1; offer: SystemBEvidenceOffer } };
export type EntryMatch = { entry: SystemBEntry; rank: number };
const projectionHeading = '# System B memory\n\n';

export function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

function assertFile(path: string): void {
  if (!lstatSync(path).isFile() || realpathSync(path) !== path || lstatSync(path).nlink !== 1) {
    throw new Error('System B file alias or invalid file');
  }
}

function syncDirectory(path: string): void {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function storageDirectory(path: string, create: boolean): string {
  const absolute = resolve(path);
  if (create) {
    try { storageDirectory(dirname(absolute), false); }
    catch (error) {
      if (!missing(error)) throw error;
      storageDirectory(dirname(absolute), true);
    }
    try {
      mkdirSync(absolute, { mode: 0o700 });
      syncDirectory(dirname(absolute));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
    }
  }
  if (realpathSync(absolute) !== absolute || !lstatSync(absolute).isDirectory()) {
    throw new Error('System B directory alias or invalid directory');
  }
  return absolute;
}

function publish(path: string, text: string): void {
  const temp = path + '.' + randomUUID() + '.tmp';
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, path);
    syncDirectory(dirname(path));
  } finally { rmSync(temp, { force: true }); }
}

function markdown(text: string): string {
  return '# System B memory entry\n\n' + text + '\n';
}

const ftsSchema = 'CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(id UNINDEXED, terms)';

type JournalChange =
  | { kind: 'entry'; entry: StoredEntry }
  | { kind: 'retire'; id: string; version: string }
  | { kind: 'refresh'; id: string; version: string; exceptions: string[] }
  | { kind: 'extraction'; request: string; fingerprint: string; plan: string }
  | { kind: 'audit'; fingerprint: string; audit: CoverageAudit };

interface JournalRecord {
  format: 1;
  scope: string;
  sequence: number;
  previous: string;
  changes: JournalChange[];
}

// 每个作用域有独立的 Markdown 正文、治理日志和 SQLite 清单。日志可重建清单中的治理状态。
export class SystemBRepository {
  readonly root: string;
  readonly documents: string;
  readonly db: DatabaseSync;
  readonly #identity: string;
  readonly #journal: string;
  #changes?: JournalChange[];
  #ready = false;
  #verifiedJournal?: { shape: string; sequence: number; checksum: string };

  constructor(directory: string, identity: string) {
    this.#identity = digestOf(identity);
    this.root = storageDirectory(join(directory, this.#identity), true);
    this.#journal = join(this.root, 'audit.jsonl');
    this.documents = storageDirectory(join(this.root, 'entries'), true);
    const database = join(this.root, 'manifest.sqlite');
    let fd: number | undefined;
    try {
      fd = openSync(database, 'wx', 0o600);
      syncDirectory(this.root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
    } finally { if (fd !== undefined) closeSync(fd); }
    assertFile(database);
    for (const suffix of ['-journal', '-wal', '-shm']) {
      try { assertFile(database + suffix); }
      catch (error) { if (!missing(error)) throw error; }
    }
    this.db = new DatabaseSync(database);
    try {
      this.db.exec('PRAGMA busy_timeout = 3000; PRAGMA synchronous = EXTRA');
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS scope (identity TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS journal_cursor (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
            sequence INTEGER NOT NULL,
            checksum TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS entries (
            id TEXT PRIMARY KEY,
            type TEXT NOT NULL,
            state TEXT NOT NULL,
            exact_key TEXT NOT NULL,
            metadata TEXT NOT NULL,
            accesses INTEGER NOT NULL DEFAULT 0
          );
          CREATE UNIQUE INDEX IF NOT EXISTS active_exact ON entries(type, exact_key) WHERE state = 'active';
          CREATE TABLE IF NOT EXISTS extractions (
            request TEXT PRIMARY KEY,
            fingerprint TEXT NOT NULL,
            plan TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS retired_sources (
            id TEXT NOT NULL,
            version TEXT NOT NULL,
            PRIMARY KEY (id, version)
          );
          CREATE TABLE IF NOT EXISTS checked_documents (
            id TEXT NOT NULL,
            version TEXT NOT NULL,
            exceptions TEXT NOT NULL,
            PRIMARY KEY (id, version)
          );
          CREATE TABLE IF NOT EXISTS audit (
            operation TEXT PRIMARY KEY,
            fingerprint TEXT NOT NULL,
            record TEXT NOT NULL
          );
        `);
        const saved = this.db.prepare('SELECT identity FROM scope').get();
        if (!saved) this.db.prepare('INSERT INTO scope VALUES (?)').run(identity);
        else if (saved.identity !== identity) throw new Error('System B scope identity mismatch');
        this.#syncJournal();
      });
      this.#ready = true;
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  transaction<T>(action: () => T): T {
    // SQLite 写事务同时串行化对治理日志的写入，进入事务后先追回未应用的记录。
    this.db.exec('BEGIN IMMEDIATE');
    const changes: JournalChange[] = [];
    this.#changes = changes;
    try {
      if (this.#ready) this.#syncJournal();
      const result = action();
      if (changes.length) {
        const cursor = this.#cursor();
        if (!cursor) throw new Error('Missing System B journal cursor');
        this.#appendJournal(cursor.sequence + 1, cursor.checksum, changes);
      }
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally { this.#changes = undefined; }
  }

  #readCurrent<T>(action: () => T): T {
    return this.#changes ? action() : this.transaction(action);
  }

  #cursor(): { sequence: number; checksum: string } | undefined {
    const row = this.db.prepare('SELECT sequence, checksum FROM journal_cursor WHERE singleton = 1').get();
    return row && { sequence: Number(row.sequence), checksum: String(row.checksum) };
  }

  #setCursor(sequence: number, checksum: string): void {
    this.db.prepare('INSERT OR REPLACE INTO journal_cursor VALUES (1, ?, ?)').run(sequence, checksum);
  }

  #journalShape(): string {
    const stat = lstatSync(this.#journal, { bigint: true });
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  }

  #appendJournal(sequence: number, previous: string, changes: JournalChange[]): void {
    // 访问计数只保存在派生清单中，全量重建时会重置。
    const durableChanges = changes.map(change => change.kind === 'entry'
      ? { ...change, entry: { ...change.entry, accesses: 0 } } : change);
    const record: JournalRecord = { format: 1, scope: this.#identity, sequence, previous, changes: durableChanges };
    const checksum = digestOf(JSON.stringify(record));
    const line = JSON.stringify({ ...record, checksum }) + '\n';
    if (sequence === 0) {
      publish(this.#journal, line);
    } else {
      assertFile(this.#journal);
      const fd = openSync(this.#journal, 'a');
      try {
        writeFileSync(fd, line);
        fsyncSync(fd);
      } finally { closeSync(fd); }
    }
    // 治理日志落盘即越过提交边界。清单提交中断时，可按游标重放这条记录。
    this.#setCursor(sequence, checksum);
    this.#verifiedJournal = { shape: this.#journalShape(), sequence, checksum };
  }

  #syncJournal(): void {
    const cursor = this.#cursor();
    let body: Buffer;
    try {
      assertFile(this.#journal);
      const verified = this.#verifiedJournal;
      if (verified && cursor?.sequence === verified.sequence && cursor.checksum === verified.checksum
        && this.#journalShape() === verified.shape) return;
      body = readFileSync(this.#journal);
    } catch (error) {
      if (!missing(error)) throw error;
      if (cursor) throw new Error('System B governance journal is missing');
      const entries = this.db.prepare('SELECT metadata, accesses FROM entries ORDER BY rowid').all().map(row => this.#metadata(row));
      if (!entries.length && readdirSync(this.documents).length) {
        throw new Error('System B documents have no recoverable governance manifest');
      }
      const records: JournalChange[] = entries.map(entry => ({ kind: 'entry', entry }));
      for (const row of this.db.prepare('SELECT * FROM retired_sources').all()) {
        records.push({ kind: 'retire', id: String(row.id), version: String(row.version) });
      }
      for (const row of this.db.prepare('SELECT * FROM checked_documents').all()) {
        records.push({ kind: 'refresh', id: String(row.id), version: String(row.version), exceptions: JSON.parse(String(row.exceptions)) });
      }
      for (const row of this.db.prepare('SELECT * FROM extractions').all()) {
        records.push({ kind: 'extraction', request: String(row.request), fingerprint: String(row.fingerprint), plan: String(row.plan) });
      }
      for (const row of this.db.prepare('SELECT * FROM audit ORDER BY rowid').all()) {
        records.push({ kind: 'audit', fingerprint: String(row.fingerprint), audit: JSON.parse(String(row.record)) });
      }
      this.#appendJournal(0, '', records);
      return;
    }

    // 完整记录须逐条校验序号和摘要。只能截去末尾未写完且游标尚未认可的字节。
    let previous = '';
    const completeBytes = body.lastIndexOf(10) + 1;
    if (!completeBytes) throw new Error('System B governance journal has no complete record');
    const lines = body.subarray(0, completeBytes).toString('utf8').slice(0, -1).split('\n');
    for (const [index, line] of lines.entries()) {
      const { checksum, ...record } = JSON.parse(line) as JournalRecord & { checksum: string };
      if (record.format !== 1 || record.scope !== this.#identity || record.sequence !== index || record.previous !== previous
        || !Array.isArray(record.changes) || checksum !== digestOf(JSON.stringify(record))) {
        throw new Error('System B governance journal checksum or sequence mismatch');
      }
      if (cursor?.sequence === index && cursor.checksum !== checksum) throw new Error('System B journal cursor mismatch');
      if (index > (cursor?.sequence ?? -1)) {
        for (const change of record.changes) this.#apply(change, true);
        this.#setCursor(index, checksum);
      }
      previous = checksum;
    }
    if (cursor && cursor.sequence >= lines.length) throw new Error('System B governance journal lost a committed record');
    if (completeBytes !== body.length) {
      const fd = openSync(this.#journal, 'r+');
      try { ftruncateSync(fd, completeBytes); fsyncSync(fd); }
      finally { closeSync(fd); }
    }
    this.#verifiedJournal = { shape: this.#journalShape(), sequence: lines.length - 1, checksum: previous };
  }

  #apply(change: JournalChange, replay = false): void {
    switch (change.kind) {
      case 'entry': {
        const entry = change.entry;
        this.db.prepare(`
          INSERT INTO entries (id, type, state, exact_key, metadata, accesses) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET state = excluded.state, metadata = excluded.metadata
        `).run(entry.id, entry.type, entry.state, entry.key, JSON.stringify(entry), entry.accesses);
        if (replay) {
          let text: string | undefined;
          try { text = this.read(entry).text; } catch { /* Reconciliation reports the missing or corrupt document. */ }
          this.index(entry, text);
        }
        break;
      }
      case 'retire':
        this.db.prepare('INSERT OR IGNORE INTO retired_sources VALUES (?, ?)').run(change.id, change.version);
        break;
      case 'refresh':
        this.db.prepare('INSERT OR REPLACE INTO checked_documents VALUES (?, ?, ?)')
          .run(change.id, change.version, JSON.stringify(change.exceptions));
        break;
      case 'extraction':
        this.db.prepare('INSERT OR IGNORE INTO extractions VALUES (?, ?, ?)').run(change.request, change.fingerprint, change.plan);
        break;
      case 'audit':
        this.db.prepare('INSERT OR IGNORE INTO audit VALUES (?, ?, ?)')
          .run(change.audit.operation, change.fingerprint, JSON.stringify(change.audit));
        break;
      default: throw new Error('Unknown System B governance journal operation');
    }
  }

  #record(change: JournalChange): void {
    if (!this.#changes) throw new Error('System B governance writes require a transaction');
    this.#apply(change);
    this.#changes.push(change);
  }

  close(): void { this.db.close(); }

  retireSource(id: string, version?: string): void {
    this.#record({ kind: 'retire', id, version: version ?? '*' });
  }

  isSourceRetired(id: string, version: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM retired_sources WHERE id = ? AND version IN (?, '*')").get(id, version));
  }

  refreshDocument(id: string, version: string, exceptions: string[]): void {
    this.#record({ kind: 'refresh', id, version, exceptions });
  }

  isReferenceRevoked(source: SystemBSourceRef): boolean {
    if (this.isSourceRetired(source.id, source.version)) return true;
    const fragment = source.fragment;
    return Boolean(fragment && this.isSourceRetired(fragment.documentId, fragment.documentVersion));
  }

  isReferenceRetired(source: SystemBSourceRef): boolean {
    if (this.isReferenceRevoked(source)) return true;
    const fragment = source.fragment;
    const checked = this.db.prepare('SELECT exceptions FROM checked_documents WHERE id = ? AND version = ?')
      .get(fragment?.documentId ?? source.id, fragment?.documentVersion ?? source.version);
    return Boolean(checked && (!fragment || !(JSON.parse(String(checked.exceptions)) as string[]).includes(source.id + '@' + source.version)));
  }

  validDependencies(refs: readonly SystemBEntryRef[] = [], forbidden?: string, authorized?: (entry: StoredEntry) => boolean): boolean {
    const stack = refs.map(ref => ({ ref, complete: false }));
    const visiting = new Set<string>();
    const verified = new Map<string, string>();
    while (stack.length) {
      const { ref, complete } = stack.pop()!;
      if (complete) {
        visiting.delete(ref.id);
        verified.set(ref.id, ref.digest);
        continue;
      }
      if (visiting.has(ref.id) || ref.id === forbidden) return false;
      if (verified.has(ref.id)) {
        if (verified.get(ref.id) !== ref.digest) return false;
        continue;
      }
      const entry = this.metadata(ref.id);
      if (!entry || entry.digest !== ref.digest || entry.state !== 'active' || !this.#validChain(entry)
        || ['conflicted', 'refuted', 'needs-review'].includes(entry.verification)
        || entry.sources.some(source => this.isReferenceRetired(source)) || authorized && !authorized(entry)) return false;
      try { this.read(entry); } catch { return false; }
      visiting.add(ref.id);
      stack.push({ ref, complete: true });
      for (const parent of entry.upstream ?? []) stack.push({ ref: parent, complete: false });
    }
    return true;
  }

  receipt(operation: string): { fingerprint: string; audit: CoverageAudit } | undefined {
    return this.#readCurrent(() => {
      const row = this.db.prepare('SELECT fingerprint, record FROM audit WHERE operation = ?').get(operation);
      return row && { fingerprint: String(row.fingerprint), audit: JSON.parse(String(row.record)) };
    });
  }

  extraction(request: string): { fingerprint: string; plan: string } | undefined {
    return this.#readCurrent(() => {
      const row = this.db.prepare('SELECT fingerprint, plan FROM extractions WHERE request = ?').get(request);
      return row && { fingerprint: String(row.fingerprint), plan: String(row.plan) };
    });
  }

  stageExtraction(request: string, fingerprint: string, plan: string): void {
    this.#record({ kind: 'extraction', request, fingerprint, plan });
  }

  hasReview(operation: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM audit WHERE json_extract(record, '$.reviewedOperation') = ?
        AND (json_extract(record, '$.decision') = 'committed' OR json_extract(record, '$.reason') = 'pending-review-rejected')
      LIMIT 1
    `).get(operation));
  }

  hasManualInvalidation(id: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM audit
      WHERE json_extract(record, '$.entryId') = ?
        AND json_extract(record, '$.decision') = 'transitioned'
        AND json_extract(record, '$.reason') = 'invalidated'
      LIMIT 1
    `).get(id));
  }

  audit(): SystemBAuditRecord[] {
    return this.#readCurrent(() => this.db.prepare('SELECT record FROM audit ORDER BY rowid').all().map(row => {
      const audit = JSON.parse(String(row.record)) as CoverageAudit;
      delete audit.coverage;
      return audit;
    }));
  }

  latestCoverage(study: string): CoverageAudit[] {
    const latest = this.db.prepare(`
      SELECT json_extract(record, '$.coverage.batch') AS batch FROM audit
      WHERE json_extract(record, '$.coverage.study') = ?
      ORDER BY json_extract(record, '$.coverage.stage') DESC, rowid DESC LIMIT 1
    `).get(study);
    if (!latest) return [];
    return this.db.prepare(`
      SELECT record FROM audit
      WHERE json_extract(record, '$.coverage.study') = ? AND json_extract(record, '$.coverage.batch') = ?
    `).all(study, latest.batch).map(row => JSON.parse(String(row.record)) as CoverageAudit);
  }

  append(fingerprint: string, audit: CoverageAudit): void {
    this.#record({ kind: 'audit', fingerprint, audit });
  }

  metadata(id: string): StoredEntry | undefined {
    return this.#readCurrent(() => {
      const row = this.db.prepare('SELECT metadata, accesses FROM entries WHERE id = ?').get(id);
      return row && this.#metadata(row);
    });
  }

  allMetadata(): StoredEntry[] {
    return this.db.prepare('SELECT metadata, accesses FROM entries ORDER BY id').all().map(row => this.#metadata(row));
  }

  #metadata(row: Record<string, unknown>): StoredEntry {
    return { ...JSON.parse(String(row.metadata)) as StoredEntry, accesses: Number(row.accesses) };
  }

  #path(id: string): string {
    if (!validDigest(id)) throw new Error('Invalid System B entry ID');
    return join(this.documents, id + '.md');
  }

  read(meta: StoredEntry): SystemBEntry {
    const path = this.#path(meta.id);
    assertFile(path);
    const body = readFileSync(path, 'utf8');
    const prefix = markdown('');
    const text = body.slice(prefix.length - 1, -1);
    if (body !== markdown(text) || digestOf(body) !== meta.digest) {
      throw new Error('System B Markdown digest mismatch');
    }
    const entry = { ...meta, text };
    if (entry.publication?.offer.kind === 'recheck-fragment') {
      const location = recheckFragmentLocation(entry.publication.offer, entry.sources);
      if (!location || text !== recheckFragmentText(location)) throw new Error('System B fragment recheck binding mismatch');
      entry.recheckFragment = location;
    }
    delete (entry as Partial<StoredEntry>).key;
    delete entry.publication;
    return entry;
  }

  duplicate(type: string, key: string): StoredEntry | undefined {
    const row = this.db.prepare("SELECT metadata, accesses FROM entries WHERE type = ? AND exact_key = ? AND state = 'active'")
      .get(type, key);
    return row && this.#metadata(row);
  }

  put(meta: Omit<StoredEntry, 'digest'>, text: string): StoredEntry {
    const body = markdown(text);
    const path = this.#path(meta.id);
    try {
      assertFile(path);
      if (readFileSync(path, 'utf8') !== body) this.#quarantine(path);
    } catch (error) { if (!missing(error)) throw error; }
    // 先持久化完整正文，再登记引用它的治理记录。
    publish(path, body);
    const entry = { ...meta, digest: digestOf(body) };
    this.#record({ kind: 'entry', entry });
    return entry;
  }

  update(entry: StoredEntry): void {
    this.#record({ kind: 'entry', entry });
  }

  #quarantine(path: string): void {
    const quarantine = storageDirectory(join(this.root, 'quarantine'), true);
    renameSync(path, join(quarantine, randomUUID()));
    syncDirectory(dirname(path));
    syncDirectory(quarantine);
  }

  reconcile(): SystemBReconciliation {
    return this.transaction(() => {
      const metadata = this.allMetadata();
      const byId = new Map(metadata.map(entry => [entry.id, entry]));
      const repairedOrphans: string[] = [];
      const degraded: string[] = [];
      const active: SystemBEntry[] = [];
      for (const entry of metadata) {
        const prior = entry.previousId && byId.get(entry.previousId);
        const next = entry.nextId && byId.get(entry.nextId);
        if ((entry.previousId && (!prior || prior.nextId !== entry.id || prior.state !== 'superseded'))
          || (entry.nextId && (!next || next.previousId !== entry.id || entry.state !== 'superseded'))
          || (entry.state === 'superseded' && !entry.nextId)) {
          degraded.push(entry.id + ':version-link');
          continue;
        }
        try {
          const content = this.read(entry);
          if (entry.state === 'active') active.push(content);
        } catch { degraded.push(entry.id + ':document'); }
      }
      // 识别已落盘但不在清单中的条目与残留暂存文件，移入隔离区以保留对账线索。
      for (const name of readdirSync(this.documents)) {
        if (!/^[a-f0-9]{64}\.md(?:\.[a-f0-9-]{36}\.tmp)?$/u.test(name)) {
          degraded.push('unexpected-document');
          continue;
        }
        if (name.endsWith('.md') && byId.has(name.slice(0, -3))) continue;
        this.#quarantine(join(this.documents, name));
        repairedOrphans.push(name);
      }
      try {
        this.db.exec('SAVEPOINT rebuild_index');
        this.db.exec(ftsSchema);
        this.db.exec('DELETE FROM memory_fts');
        const insert = this.db.prepare('INSERT INTO memory_fts VALUES (?, ?)');
        for (const entry of active) insert.run(entry.id, ftsTerms([entry.text, ...entry.tags].join(' ')).join(' '));
        this.db.exec('RELEASE rebuild_index');
      } catch {
        this.db.exec('ROLLBACK TO rebuild_index; RELEASE rebuild_index');
        degraded.push('fts-unavailable');
      }
      return { entries: metadata.length, indexed: degraded.includes('fts-unavailable') ? 0 : active.length, repairedOrphans, degraded };
    });
  }

  // Index writes are part of the same operation as the manifest whenever FTS5 is available.
  index(entry: StoredEntry, text?: string): void {
    this.db.exec('SAVEPOINT update_index');
    try {
      this.db.exec(ftsSchema);
      this.db.prepare('DELETE FROM memory_fts WHERE id = ?').run(entry.id);
      if (entry.state === 'active' && text !== undefined) {
        this.db.prepare('INSERT INTO memory_fts VALUES (?, ?)').run(entry.id, ftsTerms([text, ...entry.tags].join(' ')).join(' '));
      }
      this.db.exec('RELEASE update_index');
    } catch { this.db.exec('ROLLBACK TO update_index; RELEASE update_index'); }
  }

  find(query: string | undefined, degraded: string[], authorized?: (entry: StoredEntry) => boolean): EntryMatch[] {
    return this.#readCurrent(() => this.#find(query, degraded, authorized));
  }

  #find(query: string | undefined, degraded: string[], authorized?: (entry: StoredEntry) => boolean): EntryMatch[] {
    let rows: Record<string, unknown>[];
    if (query === undefined) {
      rows = this.db.prepare("SELECT metadata, accesses, 0 AS rank FROM entries WHERE state = 'active'").all();
    } else {
      const terms = [...new Set(ftsTerms(query))].slice(0, 64);
      if (!terms.length) return [];
      try {
        rows = this.db.prepare(`
          SELECT entries.metadata, entries.accesses, bm25(memory_fts) AS rank
          FROM memory_fts JOIN entries ON memory_fts.id = entries.id
          WHERE memory_fts MATCH ? AND entries.state = 'active'
        `).all(terms.map(term => '"' + term.replaceAll('"', '""') + '"').join(' OR '));
      } catch {
        degraded.push('fts-unavailable');
        return [];
      }
    }
    // 查到的条目还需核对来源状态、版本链和 Markdown 内容一致性。
    const result: EntryMatch[] = [];
    for (const row of rows) {
      const entry = this.#metadata(row);
      if (authorized && (!authorized(entry) || ['conflicted', 'refuted', 'needs-review'].includes(entry.verification))) continue;
      if (entry.sources.some(source => this.isReferenceRetired(source))) {
        degraded.push(entry.id + ':retired-source');
        continue;
      }
      if (!this.#validChain(entry)) {
        degraded.push(entry.id + ':version-link');
        continue;
      }
      if (!this.validDependencies(entry.upstream, entry.id, authorized)) {
        degraded.push(entry.id + ':upstream');
        continue;
      }
      try { result.push({ entry: this.read(entry), rank: Number(row.rank) }); }
      catch { degraded.push(entry.id + ':document'); }
    }
    return result;
  }

  #validChain(entry: StoredEntry): boolean {
    const seen = new Set([entry.id]);
    if (entry.nextId) return false;
    let next = entry;
    while (next.previousId) {
      if (seen.has(next.previousId)) return false;
      seen.add(next.previousId);
      const prior = this.metadata(next.previousId);
      if (!prior || prior.state !== 'superseded' || prior.nextId !== next.id) return false;
      next = prior;
    }
    return true;
  }

  access(id: string): void {
    this.db.prepare("UPDATE entries SET accesses = accesses + 1 WHERE id = ? AND state = 'active'").run(id);
  }

  clearProjection(managedOnly = false): void {
    const path = join(this.root, 'MEMORY.md');
    try {
      if (managedOnly) {
        const entry = lstatSync(path);
        if (!entry.isFile() || entry.nlink !== 1) return;
        const header = Buffer.alloc(Buffer.byteLength(projectionHeading));
        const fd = openSync(path, 'r');
        try {
          if (readSync(fd, header) !== header.length || header.toString('utf8') !== projectionHeading) return;
        } finally { closeSync(fd); }
      }
      rmSync(path);
      syncDirectory(this.root);
    } catch (error) { if (!missing(error)) throw error; }
  }

  project(text: string): void {
    publish(join(this.root, 'MEMORY.md'), projectionHeading + text + '\n');
  }
}
