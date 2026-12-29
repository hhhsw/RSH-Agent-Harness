import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const templates = new URL('./reports/', import.meta.url);
export const reports = [
  { id: 'a', path: 'report-a.md', name: '实验 A · 基线模型' },
  { id: 'b', path: 'report-b.md', name: '实验 B · 改进模型' },
];
const maxReportBytes = 48 * 1024;
export const hash = input => createHash('sha256').update(input).digest('hex');
export const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
export const digestPattern = /^[a-f0-9]{64}$/u;

export class ResearchHostError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ResearchHostError';
    this.code = code;
  }
}

async function privateDirectory(path) {
  await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const meta = await lstat(path);
  if (!meta.isDirectory() || (process.getuid && ((meta.mode & 0o077) !== 0 || meta.uid !== process.getuid()))) {
    throw new ResearchHostError('UNSAFE_DATA_DIRECTORY', '案例目录须为由当前用户独占的实际目录。');
  }
}

export async function prepareDirectories(dataDirectory) {
  if (typeof dataDirectory !== 'string' || !dataDirectory.trim()) {
    throw new ResearchHostError('INVALID_DATA_DIRECTORY', '请提供本地数据目录。');
  }
  const target = resolve(dataDirectory);
  await mkdir(target, { recursive: true, mode: 0o700 });
  if (!(await lstat(target)).isDirectory()) {
    throw new ResearchHostError('UNSAFE_DATA_DIRECTORY', '本地数据目录须为实际目录。');
  }
  const base = join(await realpath(target), 'rsh-cli-v1');
  const workspace = join(base, 'reports');
  await privateDirectory(base);
  await privateDirectory(workspace);
  return { base, workspace };
}

// 打开 SQLite 前同时核对主数据库与可能残留的侧车文件。
export async function checkStatePaths(base, names) {
  for (const name of names) {
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      const meta = await lstat(join(base, name + suffix)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (meta && (!meta.isFile() || meta.nlink !== 1)) {
        throw new ResearchHostError('UNSAFE_STATE_FILE', '状态文件须为独立的实际文件。');
      }
    }
  }
}

export async function seedReports(workspace) {
  for (const report of reports) {
    try {
      await writeFile(join(workspace, report.path), await readFile(new URL(report.path, templates)), { flag: 'wx', mode: 0o600 });
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
}

export async function readReportFile(filename) {
  let handle;
  try {
    handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const meta = await handle.stat({ bigint: true });
    if (!meta.isFile() || meta.nlink !== 1n || meta.size > BigInt(maxReportBytes)) {
      throw new ResearchHostError('INVALID_REPORT', '报告文件类型或大小不受支持。');
    }
    const bytes = Buffer.alloc(maxReportBytes + 1);
    let position = 0;
    while (position < bytes.length) {
      const { bytesRead } = await handle.read(bytes, position, bytes.length - position, position);
      if (bytesRead === 0) break;
      position += bytesRead;
    }
    if (position > maxReportBytes) throw new ResearchHostError('INVALID_REPORT', '报告大小超过限制。');
    // 读取前后通过同一个文件描述符检查大小与修改时间，版本摘要取自实际读到的字节。
    const after = await handle.stat({ bigint: true });
    if (after.size !== BigInt(position) || after.mtimeNs !== meta.mtimeNs || after.ctimeNs !== meta.ctimeNs) {
      throw new ResearchHostError('REPORT_CHANGED', '读取期间报告已变更。请重试。');
    }
    const data = bytes.subarray(0, position);
    if (data.includes(0)) throw new ResearchHostError('INVALID_REPORT', '报告须为 UTF-8 文本。');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    return { text, sha256: hash(data) };
  } catch (error) {
    if (error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') throw new ResearchHostError('INVALID_REPORT', '报告须为 UTF-8 文本。');
    if (error.code === 'ELOOP') throw new ResearchHostError('INVALID_REPORT', '报告须为实际文件。');
    throw error;
  } finally { await handle?.close(); }
}

export async function loadReport(workspace, report) {
  try { return { ...report, ...await readReportFile(join(workspace, report.path)) }; }
  catch (error) {
    if (error.code === 'ENOENT') return { ...report, text: '', sha256: null };
    throw error;
  }
}

export async function saveReport(workspace, report, text, expected) {
  if (typeof text !== 'string' || text.includes('\0') || !text.isWellFormed() || Buffer.byteLength(text) > maxReportBytes ||
      !(expected === null || typeof expected === 'string' && digestPattern.test(expected))) {
    throw new ResearchHostError('INVALID_REPORT', '请提交有效的 UTF-8 Markdown 和当前版本摘要。');
  }
  const filename = join(workspace, report.path);
  const staged = join(workspace, '.edit-' + randomUUID());
  try {
    await writeFile(staged, text, { flag: 'wx', mode: 0o600 });
    // 在同一目录准备完整文件，然后以预期摘要检查当前版本，最后通过重命名发布。
    const actual = await loadReport(workspace, report);
    if (actual.sha256 !== expected) {
      throw new ResearchHostError('REPORT_CHANGED', '报告已变更。请重新读取当前版本后再替换。');
    }
    await rename(staged, filename);
    return { ...report, text, sha256: hash(text) };
  } finally { await rm(staged, { force: true }); }
}

export const revisedReport = () => readFile(new URL('report-b-revised.md', templates), 'utf8');

// 用独立数据库的独占事务协调同一案例目录的宿主实例，连接关闭时释放租约。
export function holdDataLease(base) {
  const db = new DatabaseSync(join(base, 'host-lease.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
    return db;
  } catch (error) {
    db.close();
    if (error.errcode === 5) {
      throw new ResearchHostError('DATA_DIRECTORY_BUSY', '已有本地宿主正在使用此案例目录。');
    }
    throw error;
  }
}

export function openCatalog(base) {
  const db = new DatabaseSync(join(base, 'host.sqlite'));
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, createdAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions (id), body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_by_session ON events (session, id);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY);
    `);
    const insert = db.prepare('INSERT INTO sessions VALUES (?, ?)');
    const get = db.prepare('SELECT * FROM sessions WHERE id = ?');
    const latest = db.prepare('SELECT * FROM sessions ORDER BY rowid DESC LIMIT 1');
    const list = db.prepare('SELECT * FROM sessions ORDER BY rowid DESC');
    const push = db.prepare('INSERT INTO events (session, body) VALUES (?, ?)');
    const events = db.prepare('SELECT body FROM events WHERE session = ? ORDER BY id DESC LIMIT 100');
    const initialized = db.prepare("SELECT key FROM settings WHERE key = 'reports-seeded'");
    const recordInitialized = db.prepare("INSERT INTO settings VALUES ('reports-seeded')");

    return {
      insert: ({ id, createdAt }) => insert.run(id, createdAt),
      get: id => get.get(id),
      latest: () => latest.get(),
      list: () => list.all(),
      push: (id, event) => push.run(id, JSON.stringify(event)),
      events: id => events.all(id).reverse().map(row => JSON.parse(row.body)),
      initialized: () => Boolean(initialized.get()),
      recordInitialized: () => recordInitialized.run(),
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
