import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { HarnessError } from '../../domain/errors';

export const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

export async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, 'r');
  try { await directory.sync(); }
  finally { await directory.close(); }
}

// 通过同目录暂存文件和原子重命名发布 JSON，随后同步目录以持久化新文件名。
export async function publishJson(path: string, value: unknown, beforePublish?: () => void): Promise<void> {
  const stage = path + '.' + randomUUID() + '.tmp';
  try {
    const file = await open(stage, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(value) + '\n', 'utf8');
      await file.sync();
    } finally { await file.close(); }
    beforePublish?.();
    await rename(stage, path);
    await syncDirectory(dirname(path));
  } finally { await rm(stage, { force: true }); }
}

export async function readJson(path: string): Promise<unknown> {
  let data: string;
  try { data = await readFile(path, 'utf8'); }
  catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
  try { return JSON.parse(data); }
  catch { throw new HarnessError('SESSION_CORRUPTED', 'Local session metadata is not valid JSON'); }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    return true;
  }
}

// 写入者先公开候选票号，再读取同目录的竞争者；返回的释放函数撤销占用。
export async function claimWriter(directory: string): Promise<() => Promise<void>> {
  await mkdir(directory, { mode: 0o700, recursive: true });
  const name = String(process.pid) + '-' + randomUUID();
  const path = join(directory, name);
  const claim = await open(path, 'wx', 0o600);
  await claim.close();
  const release = () => rm(path, { force: true });

  async function tickets(): Promise<Map<string, number | null>> {
    const result = new Map<string, number | null>();
    for (const item of await readdir(directory)) {
      const match = /^([1-9][0-9]*)-[0-9a-f-]{36}$/u.exec(item);
      if (!match || item === name) continue;
      const peer = join(directory, item);
      if (!alive(Number(match[1]))) {
        await rm(peer, { force: true });
        continue;
      }
      const value = await readFile(peer, 'utf8').catch(error => {
        if (missing(error)) return undefined;
        throw error;
      });
      if (value === undefined) continue;
      const number = value === '' ? null : Number(value);
      if (number !== null && (!Number.isSafeInteger(number) || number < 1)) {
        throw new HarnessError('SESSION_CORRUPTED', 'Invalid local session writer claim');
      }
      result.set(item, number);
    }
    return result;
  }

  try {
    // Each writer publishes before checking peers. Empty claims mean that the
    // peer is choosing a ticket, so a contender yields rather than stealing.
    const next = Math.max(0, ...[...(await tickets()).values()].map(value => value ?? 0)) + 1;
    await publishJson(path, next);
    for (const [other, ticket] of await tickets()) {
      if (ticket === null || ticket < next || (ticket === next && other < name)) {
        throw new HarnessError('SESSION_LOCKED', 'Another process owns the local session writer');
      }
    }
    return release;
  } catch (error) {
    await release();
    throw error;
  }
}
