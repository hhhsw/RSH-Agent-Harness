import { mkdir, open, readFile, stat, truncate } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { HarnessError } from '../../domain/errors';
import type { AgentMessage } from '../../domain/messages';
import type { StoredMessage } from '../../domain/ports';

const NODE_VERSION = 1;

export interface SessionNodeRecord extends StoredMessage {
  sessionId: string;
  requestId?: string;
  kind: AgentMessage['role'];
  createdAt: string;
}

interface FileIndex {
  records: Map<string, SessionNodeRecord>;
  requestIds: Map<string, string>;
  size: number;
  mtimeMs: number;
}

function corrupted(path: string, line: number, message: string): never {
  throw new HarnessError('SESSION_CORRUPTED', `${path}:${line} ${message}`);
}

function parseLine(path: string, lineNumber: number, sessionId: string, line: string): SessionNodeRecord {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    corrupted(path, lineNumber, 'line is not valid JSON');
  }
  if (typeof value !== 'object' || value === null) corrupted(path, lineNumber, 'node must be an object');
  const record = value as Record<string, unknown>;
  if (record.version !== NODE_VERSION) {
    corrupted(path, lineNumber, `unsupported node version ${String(record.version)}`);
  }
  if (record.sessionId !== sessionId) corrupted(path, lineNumber, 'node belongs to another session');
  if (typeof record.nodeId !== 'string' || record.nodeId.length === 0) {
    corrupted(path, lineNumber, 'nodeId must be a non-empty string');
  }
  if (record.parentId !== null && typeof record.parentId !== 'string') {
    corrupted(path, lineNumber, 'parentId must be a string or null');
  }
  if (record.parentId === record.nodeId) corrupted(path, lineNumber, 'node cannot be its own parent');
  if (record.requestId !== undefined && typeof record.requestId !== 'string') {
    corrupted(path, lineNumber, 'requestId must be a string when present');
  }
  if (record.inputKind !== undefined && (record.inputKind !== 'steering' || record.kind !== 'user')) {
    corrupted(path, lineNumber, 'invalid input kind');
  }
  const message = record.message;
  if (typeof message !== 'object' || message === null) corrupted(path, lineNumber, 'message must be an object');
  const candidate = message as Record<string, unknown>;
  if (typeof candidate.role !== 'string' || !['user', 'assistant', 'system', 'tool'].includes(candidate.role) || !Array.isArray(candidate.content)) {
    corrupted(path, lineNumber, 'message must contain role and content');
  }
  if (record.kind !== candidate.role) corrupted(path, lineNumber, 'kind must match message role');
  return {
    nodeId: record.nodeId,
    parentNodeId: (record.parentId ?? null) as string | null,
    message: candidate as unknown as AgentMessage,
    sessionId,
    ...(record.requestId !== undefined ? { requestId: record.requestId as string } : {}),
    kind: candidate.role as AgentMessage['role'],
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : '',
    ...(record.inputKind === 'steering' ? { inputKind: record.inputKind } : {}),
  };
}

// 节点按追加顺序写入 JSONL，内存索引校验父节点和请求 ID，并服务祖先链读取。
export class JsonlSessionFile {
  readonly path: string;
  #sessionId: string;
  #index?: FileIndex;

  constructor(rootDir: string, sessionId: string) {
    this.#sessionId = sessionId;
    this.path = join(rootDir, `${encodeURIComponent(sessionId)}.jsonl`);
  }

  get sessionId(): string {
    return this.#sessionId;
  }

  async ensureLoaded(options: { repair?: boolean; force?: boolean } = {}): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    let info;
    try {
      info = await stat(this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.#index = { records: new Map(), requestIds: new Map(), size: 0, mtimeMs: 0 };
      return;
    }
    if (
      options.force !== true
      && this.#index
      && this.#index.size === info.size
      && this.#index.mtimeMs === info.mtimeMs
    ) {
      return;
    }
    await this.#load(options.repair === true, info.mtimeMs);
  }

  async #load(repair: boolean, mtimeMs: number): Promise<void> {
    const raw = await readFile(this.path);
    let complete = raw;
    let size = raw.length;
    if (raw.length > 0 && raw[raw.length - 1] !== 0x0a) {
      const lastNewline = raw.lastIndexOf(0x0a);
      const keep = lastNewline + 1;
      if (repair) {
        await truncate(this.path, keep);
        size = keep;
      }
      complete = raw.subarray(0, keep);
    }
    let content: string;
    try { content = new TextDecoder('utf-8', { fatal: true }).decode(complete); }
    catch { corrupted(this.path, 0, 'complete node contains invalid UTF-8'); }

    const records = new Map<string, SessionNodeRecord>();
    const requestIds = new Map<string, string>();
    const lines = content.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.length === 0) continue;
      const record = parseLine(this.path, index + 1, this.#sessionId, line);
      if (records.has(record.nodeId)) {
        corrupted(this.path, index + 1, `duplicate nodeId "${record.nodeId}"`);
      }
      if (record.parentNodeId !== null && !records.has(record.parentNodeId)) {
        corrupted(this.path, index + 1, `missing parent node "${record.parentNodeId}"`);
      }
      if (record.requestId !== undefined) {
        const existing = requestIds.get(record.requestId);
        if (existing !== undefined && existing !== record.nodeId) {
          corrupted(this.path, index + 1, `duplicate requestId "${record.requestId}"`);
        }
        requestIds.set(record.requestId, record.nodeId);
      }
      records.set(record.nodeId, record);
    }

    // Bind the index to the bytes read and the pre-read timestamp. A concurrent
    // append may finish before parsing ends, but its bytes are not in this index.
    this.#index = { records, requestIds, size, mtimeMs };
  }

  #requireIndex(): FileIndex {
    if (!this.#index) throw new Error('session file must be loaded before use');
    return this.#index;
  }

  getRecord(nodeId: string): SessionNodeRecord | undefined {
    return this.#requireIndex().records.get(nodeId);
  }

  getRecordByRequestId(requestId: string): SessionNodeRecord | undefined {
    const nodeId = this.#requireIndex().requestIds.get(requestId);
    return nodeId === undefined ? undefined : this.#requireIndex().records.get(nodeId);
  }

  readChain(nodeId: string | null): StoredMessage[] {
    if (nodeId === null) return [];
    const index = this.#requireIndex();
    const chain: StoredMessage[] = [];
    const visited = new Set<string>();
    let cursor = index.records.get(nodeId);
    if (!cursor) {
      throw new HarnessError('SESSION_CORRUPTED', `${this.path} references unknown node "${nodeId}"`);
    }
    while (cursor) {
      if (visited.has(cursor.nodeId)) {
        throw new HarnessError('SESSION_CORRUPTED', `${this.path} contains a parent cycle at "${cursor.nodeId}"`);
      }
      visited.add(cursor.nodeId);
      chain.push({
        nodeId: cursor.nodeId,
        parentNodeId: cursor.parentNodeId,
        message: cursor.message,
        createdAt: cursor.createdAt,
        ...(cursor.requestId !== undefined ? { requestId: cursor.requestId } : {}),
        ...(cursor.inputKind ? { inputKind: cursor.inputKind } : {}),
      });
      cursor = cursor.parentNodeId === null ? undefined : index.records.get(cursor.parentNodeId);
    }
    return chain.reverse();
  }

  // 节点同步成功后再更新内存索引，分支头由上层提交协议另行发表。
  async appendNode(input: {
    nodeId: string;
    parentNodeId: string | null;
    requestId?: string;
    message: AgentMessage;
    inputKind?: 'steering';
  }): Promise<SessionNodeRecord> {
    const index = this.#requireIndex();
    if (index.records.has(input.nodeId)) {
      throw new HarnessError('SESSION_CONFLICT', `node "${input.nodeId}" already exists in this session`);
    }
    if (input.parentNodeId !== null && !index.records.has(input.parentNodeId)) {
      throw new HarnessError('SESSION_CONFLICT', `parent node "${input.parentNodeId}" is not visible in this session`);
    }
    if (input.requestId !== undefined && index.requestIds.has(input.requestId)) {
      throw new HarnessError('SESSION_CONFLICT', `request "${input.requestId}" already produced a node`);
    }

    const record: SessionNodeRecord = {
      nodeId: input.nodeId,
      parentNodeId: input.parentNodeId,
      message: input.message,
      sessionId: this.#sessionId,
      ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
      kind: input.message.role,
      createdAt: new Date().toISOString(),
      ...(input.inputKind ? { inputKind: input.inputKind } : {}),
    };
    const line = JSON.stringify({
      version: NODE_VERSION,
      sessionId: record.sessionId,
      nodeId: record.nodeId,
      parentId: record.parentNodeId,
      requestId: record.requestId,
      kind: record.kind,
      message: record.message,
      inputKind: record.inputKind,
      createdAt: record.createdAt,
    }) + '\n';

    const handle = await open(this.path, 'a', 0o600);
    try {
      await handle.writeFile(line, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }

    index.records.set(record.nodeId, record);
    if (record.requestId !== undefined) index.requestIds.set(record.requestId, record.nodeId);
    const info = await stat(this.path);
    index.size = info.size;
    index.mtimeMs = info.mtimeMs;
    return record;
  }
}
