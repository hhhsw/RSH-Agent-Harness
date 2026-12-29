import { HarnessError } from '../../domain/errors';
import type { StoredMessage } from '../../domain/ports';
import type { WorkingMemoryCommitInput, WorkingMemoryStore, WorkingMemorySummary } from '../../domain/working-memory';
import { publishJson, readJson } from './local-files';

interface SavedSummary extends WorkingMemorySummary {
  coverageKey: string;
  previousSummaryId: string | null;
}

interface Options {
  path: string;
  workspace: string;
  sessionId: string;
  branchChain(branchId: string): readonly StoredMessage[];
  run<T>(operation: () => Promise<T>): Promise<T>;
}

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(item => typeof item === 'string');

function validSummary(value: unknown): value is SavedSummary {
  if (value === null || typeof value !== 'object') return false;
  const row = value as Partial<SavedSummary>;
  return typeof row.id === 'string' && typeof row.scopeId === 'string' && typeof row.sessionId === 'string'
    && typeof row.branchId === 'string' && typeof row.coverageKey === 'string'
    && (row.previousSummaryId === null || typeof row.previousSummaryId === 'string')
    && Number.isSafeInteger(row.version) && Number(row.version) > 0
    && typeof row.coveredThroughNodeId === 'string' && typeof row.content === 'string' && !!row.content.trim()
    && typeof row.createdAt === 'string' && (row.goal === null || typeof row.goal === 'string')
    && strings(row.coveredNodeIds) && strings(row.sourceNodeIds) && strings(row.constraints) && strings(row.todos)
    && Array.isArray(row.verifiedFacts) && row.verifiedFacts.every(fact => fact !== null
      && typeof fact === 'object' && typeof fact.fact === 'string' && strings(fact.sourceNodeIds));
}

function publicSummary(row: SavedSummary): WorkingMemorySummary {
  const { coverageKey, previousSummaryId, ...summary } = row;
  // The keys belong only to the persistence protocol.
  void coverageKey;
  void previousSummaryId;
  return structuredClone(summary);
}

// 沿用本地会话的作用域和串行提交边界，写入前验证摘要覆盖的节点仍属于目标分支。
export function createLocalWorkingMemoryStore(options: Options): WorkingMemoryStore {
  function assertScope(scopeId: string, sessionId: string): void {
    if (scopeId !== options.workspace || sessionId !== options.sessionId) {
      throw new HarnessError('MEMORY_CONFLICT', 'Working memory belongs to another workspace or session');
    }
  }
  async function rows(): Promise<SavedSummary[]> {
    const raw = await readJson(options.path);
    if (raw === undefined) return [];
    if (!Array.isArray(raw) || !raw.every(validSummary)
      || raw.some(row => row.scopeId !== options.workspace || row.sessionId !== options.sessionId)
      || new Set(raw.map(row => row.coverageKey)).size !== raw.length
      || new Set(raw.map(row => row.id)).size !== raw.length) {
      throw new HarnessError('SESSION_CORRUPTED', 'Local working summaries are invalid');
    }
    return raw;
  }
  return {
    branch: input => options.run(async () => {
      assertScope(input.scopeId, input.sessionId);
      return { headNodeId: options.branchChain(input.branchId).at(-1)?.nodeId ?? null };
    }),
    list: sessionId => options.run(async () => {
      assertScope(options.workspace, sessionId);
      return (await rows()).map(publicSummary);
    }),
    findByCoverageKey: key => options.run(async () => {
      const row = (await rows()).find(item => item.coverageKey === key);
      return row ? publicSummary(row) : null;
    }),
    create: (input: WorkingMemoryCommitInput) => options.run(async () => {
      assertScope(input.scopeId, input.sessionId);
      const all = await rows();
      const through = options.branchChain(input.branchId);
      const position = through.findIndex(node => node.nodeId === input.coveredThroughNodeId);
      const sourceIds = new Set(through.slice(0, position + 1).map(node => node.nodeId));
      const prior = all.find(row => row.id === input.previousSummaryId);
      if (position < 0 || !input.coveredNodeIds.includes(input.coveredThroughNodeId)
        || ![...input.coveredNodeIds, ...input.sourceNodeIds, ...input.verifiedFacts.flatMap(fact => fact.sourceNodeIds)]
          .every(id => sourceIds.has(id))
        || (input.previousSummaryId !== null && (!prior || !sourceIds.has(prior.coveredThroughNodeId)
          || ![...prior.coveredNodeIds, ...prior.sourceNodeIds].every(id => sourceIds.has(id))))
        || input.version !== (prior?.version ?? 0) + 1) {
        throw new HarnessError('MEMORY_CONFLICT', 'Working summary does not match the branch ancestry or prior version');
      }
      const existing = all.find(row => row.coverageKey === input.coverageKey);
      if (existing) {
        if (existing.branchId !== input.branchId || existing.coveredThroughNodeId !== input.coveredThroughNodeId ||
            existing.previousSummaryId !== input.previousSummaryId) {
          throw new HarnessError('MEMORY_CONFLICT', 'Working summary coverage key belongs to a different operation');
        }
        return publicSummary(existing);
      }
      if (all.some(row => row.id === input.id ||
          row.branchId === input.branchId && row.version === input.version)) {
        throw new HarnessError('MEMORY_CONFLICT', 'Working summary ID or branch version already exists');
      }
      const row: SavedSummary = {
        id: input.id, scopeId: input.scopeId, sessionId: input.sessionId, branchId: input.branchId,
        version: input.version, coveredThroughNodeId: input.coveredThroughNodeId,
        coveredNodeIds: [...input.coveredNodeIds], sourceNodeIds: [...input.sourceNodeIds],
        content: input.content, goal: input.goal, constraints: [...input.constraints],
        verifiedFacts: structuredClone(input.verifiedFacts), todos: [...input.todos], createdAt: new Date().toISOString(),
        coverageKey: input.coverageKey, previousSummaryId: input.previousSummaryId,
      };
      if (!validSummary(row)) throw new HarnessError('MEMORY_CONFLICT', 'Working summary payload is invalid');
      await publishJson(options.path, [...all, row]);
      return publicSummary(row);
    }),
  };
}
