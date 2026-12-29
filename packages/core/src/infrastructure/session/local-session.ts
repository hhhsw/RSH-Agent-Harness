import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { HarnessError } from '../../domain/errors';
import { canonicalDigest } from '../json-digest';
import { isUnverifiedToolResult } from '../../domain/messages';
import type { ToolCall, ToolResult } from '../../domain/messages';
import type { ActiveBranchRef, NodeReceipt, SessionPort } from '../../domain/ports';
import { JsonlSessionFile } from './jsonl-file';
import { createLocalWorkingMemoryStore } from './local-working-memory';
import type { WorkingMemoryStore } from '../../domain/working-memory';
import { claimWriter, missing, publishJson, readJson, syncDirectory } from './local-files';

export type LocalSessionCheckpoint = 'append_intent' | 'node_synced' | 'index_synced' | 'tool_intent' | 'tool_receipt';

export interface LocalSessionOptions {
  directory: string;
  workspace: string;
  sessionId: string;
  resumeOnly?: boolean;
  /** Optional instrumentation at a durable boundary. */
  checkpoint?: (phase: LocalSessionCheckpoint) => void | Promise<void>;
}

interface Index {
  version: 1;
  active: string;
  branches: ActiveBranchRef[];
  requests: RequestReceipt[];
}
interface RequestReceipt {
  requestId: string;
  head: ActiveBranchRef;
}
interface AppendIntent {
  before: ActiveBranchRef;
  nodeId: string;
  requestId?: string;
}
export interface LocalToolIntent {
  /** Stable assistant-call node ID and call ID encoded by the integration. */
  id: string;
  callId: string;
  tool: string;
  /** Digest of the authorized arguments, without persisting them in the ledger. */
  argumentsDigest: string;
}
interface JournalEntry extends LocalToolIntent {
  result?: ToolResult;
}
export type LocalToolReceipt =
  | { status: 'started' }
  | { status: 'unknown' }
  | { status: 'completed'; result: ToolResult };

export function localToolIntent(call: ToolCall, nodeId: string): LocalToolIntent {
  return {
    id: canonicalDigest([nodeId, call.callId]), callId: call.callId, tool: call.name,
    argumentsDigest: canonicalDigest(call.arguments),
  };
}

export interface LocalSession extends SessionPort {
  readonly directory: string;
  readonly workingMemory: WorkingMemoryStore;
  activeBranch(): Promise<ActiveBranchRef>;
  fork(branchId: string, nodeId?: string | null, options?: { checkout?: boolean }): Promise<ActiveBranchRef>;
  checkoutBranch(branchId: string): Promise<ActiveBranchRef>;
  beginTool(intent: LocalToolIntent): Promise<LocalToolReceipt>;
  toolReceipt(intent: LocalToolIntent): Promise<Exclude<LocalToolReceipt, { status: 'started' }> | null>;
  completeTool(id: string, result: ToolResult): Promise<void>;
  hasUnverifiedProcess(): Promise<boolean>;
  close(): Promise<void>;
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function corrupt(text: string): never {
  throw new HarnessError('SESSION_CORRUPTED', text);
}
function conflict(text: string): never {
  throw new HarnessError('SESSION_CONFLICT', text);
}
function validId(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= 512;
}
function isRef(value: unknown): value is ActiveBranchRef {
  return isObject(value) && validId(value.branchId) && (value.headNodeId === null || validId(value.headNodeId))
    && Number.isSafeInteger(value.version) && Number(value.version) >= 0;
}
function isToolIntent(value: unknown): value is LocalToolIntent {
  return isObject(value) && validId(value.id) && validId(value.callId) && validId(value.tool)
    && typeof value.argumentsDigest === 'string' && /^[0-9a-f]{64}$/u.test(value.argumentsDigest);
}
function isToolResult(value: unknown): value is ToolResult {
  if (!isObject(value) || !validId(value.callId)) return false;
  return value.ok === true || (value.ok === false && isObject(value.error) &&
    typeof value.error.code === 'string' && typeof value.error.message === 'string');
}
function branch(index: Index, id = index.active): ActiveBranchRef {
  return index.branches.find(item => item.branchId === id) ?? conflict('Unknown local session branch');
}
function advanced(before: ActiveBranchRef, nodeId: string): ActiveBranchRef {
  if (!Number.isSafeInteger(before.version + 1)) conflict('Local branch version is exhausted');
  return { branchId: before.branchId, version: before.version + 1, headNodeId: nodeId };
}
function replaceHead(index: Index, head: ActiveBranchRef, requestId?: string): Index {
  return {
    ...index,
    branches: index.branches.map(item => item.branchId === head.branchId ? head : item),
    requests: requestId === undefined ? index.requests : [...index.requests, { requestId, head }],
  };
}

function isRequest(value: unknown): value is RequestReceipt {
  return isObject(value) && validId(value.requestId) && isRef(value.head) && value.head.headNodeId !== null;
}

async function loadIndex(path: string): Promise<Index | undefined> {
  const value = await readJson(path);
  if (value === undefined) return undefined;
  if (!isObject(value) || value.version !== 1 || !validId(value.active) ||
      !Array.isArray(value.branches) || !value.branches.every(isRef) ||
      new Set(value.branches.map(item => item.branchId)).size !== value.branches.length ||
      !value.branches.some(item => item.branchId === value.active) ||
      !Array.isArray(value.requests) || !value.requests.every(isRequest) ||
      new Set(value.requests.map(item => item.requestId)).size !== value.requests.length) {
    corrupt('Local session index is invalid');
  }
  return { version: 1, active: value.active, branches: value.branches, requests: value.requests };
}

async function repairTail(nodes: JsonlSessionFile): Promise<void> {
  const original = await readFile(nodes.path).catch(error => {
    if (missing(error)) return Buffer.alloc(0);
    throw error;
  });
  if (!original.length || original.at(-1) === 10) return;
  const keep = original.lastIndexOf(10) + 1;
  const backup = await open(nodes.path + '.tail-' + randomUUID(), 'wx', 0o600);
  try { await backup.writeFile(original.subarray(keep)); await backup.sync(); }
  finally { await backup.close(); }
  await syncDirectory(dirname(nodes.path));
  const file = await open(nodes.path, 'r+');
  try { await file.truncate(keep); await file.sync(); }
  finally { await file.close(); }
  await nodes.ensureLoaded({ force: true });
}

// 根据待提交意图、磁盘节点和分支头区分未写入、待发布与已提交三个恢复状态，拒绝不一致组合。
async function recoverAppend(index: Index, path: string, indexPath: string, nodes: JsonlSessionFile): Promise<Index> {
  const raw = await readJson(path);
  if (raw === undefined) return index;
  if (!isObject(raw) || !isRef(raw.before) || !validId(raw.nodeId) ||
      raw.requestId !== undefined && !validId(raw.requestId)) {
    corrupt('Local session append journal is invalid');
  }
  const before = raw.before;
  const current = index.branches.find(item => item.branchId === before.branchId);
  if (!current) corrupt('Append journal references an unknown branch');
  const target = advanced(before, raw.nodeId);
  const node = nodes.getRecord(raw.nodeId);
  const oldHead = current.headNodeId === before.headNodeId && current.version === before.version;
  const newHead = current.headNodeId === target.headNodeId && current.version === target.version;
  if (
    (!oldHead && !newHead) || (newHead && !node) ||
    (node && (node.parentNodeId !== before.headNodeId || node.requestId !== raw.requestId))
  ) corrupt('Local node, journal and branch head disagree');
  if (raw.requestId !== undefined) {
    const recorded = index.requests.find(item => item.requestId === raw.requestId);
    if ((newHead && recorded?.head.headNodeId !== target.headNodeId) || (oldHead && recorded)) {
      corrupt('Local request receipt disagrees with the append journal');
    }
  }
  if (node && oldHead) {
    index = replaceHead(index, target, raw.requestId);
    await publishJson(indexPath, index);
  }
  await rm(path);
  await syncDirectory(dirname(path));
  return index;
}

async function readTools(path: string): Promise<Map<string, JournalEntry>> {
  const value = await readJson(path);
  if (value === undefined) return new Map();
  if (!Array.isArray(value) || !value.every(item => isToolIntent(item) &&
    (!('result' in item) || isToolResult(item.result)))) corrupt('Local tool receipt journal is invalid');
  const entries = new Map<string, JournalEntry>(value.map(item => [item.id, item]));
  if (entries.size !== value.length) corrupt('Local tool receipt IDs are duplicated');
  return entries;
}

// 以工作区和会话标识定位本地存储，持有单写租约、串行提交分支索引，并独立登记工具效果。
export async function openLocalSession(options: LocalSessionOptions): Promise<LocalSession> {
  if (!validId(options.sessionId)) conflict('Local session ID must be nonempty');
  const workspace = await realpath(options.workspace);
  if (!(await stat(workspace)).isDirectory()) conflict('Local session workspace must be a directory');
  const storageId = hash(options.sessionId);
  const directory = join(options.directory, hash(workspace), storageId);
  const identityPath = join(directory, 'identity.json');
  if (options.resumeOnly && await readJson(identityPath) === undefined) {
    conflict('Unknown local session in this workspace');
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const release = await claimWriter(join(directory, 'writers'));
  const indexPath = join(directory, 'index.json');
  const pendingPath = join(directory, 'append.json');
  const toolsPath = join(directory, 'tools.json');
  const nodes = new JsonlSessionFile(directory, storageId);
  try {
    const identity = await readJson(identityPath);
    if (identity !== undefined && identity !== options.sessionId) corrupt('Local session identity is invalid');
    if (options.resumeOnly && identity === undefined) conflict('Unknown local session in this workspace');
    const loaded = await loadIndex(indexPath);
    if (!loaded) {
      const previousNodes = await stat(nodes.path).catch(error => {
        if (missing(error)) return undefined;
        throw error;
      });
      if (identity !== undefined || previousNodes?.size || await readJson(pendingPath)) {
        corrupt('Local session history is missing its index');
      }
    }
    let index: Index = loaded ?? {
      version: 1, active: 'main', branches: [{ branchId: 'main', headNodeId: null, version: 0 }], requests: [],
    };
    const ledger = await readTools(toolsPath);
    await nodes.ensureLoaded({ force: true });
    for (const reference of index.branches) {
      if (reference.headNodeId !== null && !nodes.getRecord(reference.headNodeId)) corrupt('Local branch head is missing');
    }
    for (const request of index.requests) {
      const node = nodes.getRecordByRequestId(request.requestId);
      if (node?.nodeId !== request.head.headNodeId ||
          !index.branches.some(item => item.branchId === request.head.branchId && item.version >= request.head.version)) {
        corrupt('Local request receipt references an invalid node or branch');
      }
    }
    await repairTail(nodes);
    index = await recoverAppend(index, pendingPath, indexPath, nodes);
    // Materialize the initial index before an append can refer to it.
    await publishJson(indexPath, index);
    if (identity === undefined) await publishJson(identityPath, options.sessionId);
    const runningTools = new Set<string>();
    let queue = Promise.resolve();
    let closed: Promise<void> | undefined;
    let faulted = false;
    function run<T>(operation: () => Promise<T>): Promise<T> {
      if (closed) return Promise.reject(new HarnessError('SESSION_LOCKED', 'Local session is closed'));
      const result = queue.then(() => {
        if (faulted) corrupt('Reopen the local session to recover an interrupted transaction');
        return operation();
      });
      queue = result.then(() => undefined, () => undefined);
      return result;
    }
    async function commitIndex(next: Index): Promise<void> {
      try {
        await publishJson(indexPath, next);
        index = next;
      } catch (error) {
        faulted = true;
        throw error;
      }
    }
    async function commitTools(): Promise<void> {
      try { await publishJson(toolsPath, [...ledger.values()]); }
      catch (error) { faulted = true; throw error; }
    }
    // 账本可复用已完成结果；进程重启后遗留的未完成意图只能作为未知效果返回。
    function toolReceipt(intent: LocalToolIntent): Exclude<LocalToolReceipt, { status: 'started' }> | null {
      if (!isToolIntent(intent)) conflict('Tool intent is invalid');
      const existing = ledger.get(intent.id);
      if (!existing) return null;
      if (existing.callId !== intent.callId || existing.tool !== intent.tool ||
          existing.argumentsDigest !== intent.argumentsDigest) conflict('Tool intent changed');
      return existing.result?.callId === intent.callId
        ? { status: 'completed', result: structuredClone(existing.result) }
        : { status: 'unknown' };
    }
    return {
      directory,
      workingMemory: createLocalWorkingMemoryStore({
        path: join(directory, 'working-memory.json'), workspace, sessionId: options.sessionId,
        branchChain: id => nodes.readChain(branch(index, id).headNodeId),
        run,
      }),
      read: nodeId => run(async () => structuredClone(nodes.readChain(nodeId))),
      activeBranch: () => run(async () => ({ ...branch(index) })),
      branchForNode: nodeId => run(async () => {
        const current = branch(index);
        return current.headNodeId === nodeId ? { ...current } : null;
      }),
      fork: (id, parent, options) => run(async () => {
        if (!validId(id) || index.branches.some(item => item.branchId === id)) conflict('Branch ID is invalid or already exists');
        const headNodeId = parent === undefined ? branch(index).headNodeId : parent;
        if (headNodeId !== null && !nodes.getRecord(headNodeId)) conflict('Unknown fork node');
        const ref = { branchId: id, headNodeId, version: 0 };
        await commitIndex({ ...index, active: options?.checkout ? id : index.active, branches: [...index.branches, ref] });
        return { ...ref };
      }),
      checkoutBranch: id => run(async () => {
        const target = branch(index, id);
        await commitIndex({ ...index, active: id });
        return { ...target };
      }),
      append: (parent, message, appendOptions) => run(async () => {
        const before = branch(index);
        const { requestId, branchId, expectedVersion, inputKind } = appendOptions ?? {};
        if (inputKind !== undefined && (inputKind !== 'steering' || message.role !== 'user')) conflict('Invalid local input kind');
        if (requestId !== undefined && !validId(requestId)) conflict('Local request ID is invalid');
        const existing = requestId === undefined ? undefined : nodes.getRecordByRequestId(requestId);
        if (existing) {
          const receipt = index.requests.find(item => item.requestId === requestId)?.head;
          if (!receipt || receipt.headNodeId !== existing.nodeId) corrupt('Append node is missing its request receipt');
          if (before.branchId !== receipt.branchId || parent !== existing.parentNodeId ||
              (branchId !== undefined && branchId !== receipt.branchId) ||
              (expectedVersion !== undefined && expectedVersion !== receipt.version - 1) ||
              existing.inputKind !== inputKind ||
              JSON.stringify(existing.message) !== JSON.stringify(message)) conflict('Request ID already belongs to a different append');
          return { nodeId: existing.nodeId, parentNodeId: parent, branchId: receipt.branchId, branchVersion: receipt.version };
        }
        if (before.headNodeId !== parent || (branchId !== undefined && branchId !== before.branchId) ||
            (expectedVersion !== undefined && expectedVersion !== before.version)) conflict('Local session head or version has changed');
        const nodeId = randomUUID();
        // 先持久化追加意图，再写节点及新分支头。只有头索引同步之后才能撤销恢复记录。
        const intent: AppendIntent = { before, nodeId, requestId };
        const next = advanced(before, nodeId);
        try {
          await publishJson(pendingPath, intent);
          await options.checkpoint?.('append_intent');
          await nodes.appendNode({ nodeId, parentNodeId: parent, requestId, inputKind, message: structuredClone(message) });
          await syncDirectory(directory);
          await options.checkpoint?.('node_synced');
          await commitIndex(replaceHead(index, next, requestId));
          await options.checkpoint?.('index_synced');
          await rm(pendingPath);
          await syncDirectory(directory);
        } catch (error) {
          faulted = true;
          throw error;
        }
        return { nodeId, parentNodeId: parent, branchId: next.branchId, branchVersion: next.version } satisfies NodeReceipt;
      }),
      beginTool: intent => run(async () => {
        const existing = toolReceipt(intent);
        if (existing) return existing;
        ledger.set(intent.id, { ...intent });
        await commitTools();
        try { await options.checkpoint?.('tool_intent'); }
        catch (error) { faulted = true; throw error; }
        runningTools.add(intent.id);
        return { status: 'started' };
      }),
      toolReceipt: intent => run(async () => toolReceipt(intent)),
      hasUnverifiedProcess: () => run(async () => {
        for (const entry of ledger.values()) {
          if (entry.tool === 'shell' && (!entry.result || isUnverifiedToolResult(entry.result))) return true;
        }
        return false;
      }),
      completeTool: (id, result) => run(async () => {
        const existing = ledger.get(id);
        if (!existing || !runningTools.has(id) || !isToolResult(result) || result.callId !== existing.callId) conflict('No matching active tool intent');
        ledger.set(id, { ...existing, result: structuredClone(result) });
        await commitTools();
        runningTools.delete(id);
        try { await options.checkpoint?.('tool_receipt'); }
        catch (error) { faulted = true; throw error; }
      }),
      close: () => (closed ??= queue.then(release)),
    };
  } catch (error) {
    await release().catch(() => undefined);
    throw error;
  }
}

export async function listLocalSessions(directory: string, workspace: string) {
  const root = join(directory, hash(await realpath(workspace)));
  const entries = await readdir(root, { withFileTypes: true }).catch(error => {
    if (missing(error)) return [];
    throw error;
  });
  const sessions = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/u.test(entry.name)) continue;
    const path = join(root, entry.name);
    const sessionId = await readJson(join(path, 'identity.json'));
    if (!validId(sessionId) || hash(sessionId) !== entry.name) continue;
    const index = await loadIndex(join(path, 'index.json')).catch(() => undefined);
    if (index) sessions.push({ sessionId, branch: branch(index) });
  }
  return sessions.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
}
