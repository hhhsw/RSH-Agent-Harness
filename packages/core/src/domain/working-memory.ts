import type { StoredMessage } from './ports';

export interface WorkingFact {
  fact: string;
  sourceNodeIds: readonly string[];
}

// 工作摘要记录确定的分支覆盖边界和来源节点，供上下文构建判断能否替换较早历史。
export interface WorkingMemorySummary {
  id: string;
  scopeId: string;
  sessionId: string;
  branchId: string;
  version: number;
  coveredThroughNodeId: string;
  coveredNodeIds: readonly string[];
  sourceNodeIds: readonly string[];
  content: string;
  goal: string | null;
  constraints: readonly string[];
  verifiedFacts: readonly WorkingFact[];
  todos: readonly string[];
  createdAt: string | null;
}

export interface WorkingMemoryReadInput {
  scopeId: string;
  sessionId: string;
  branchId: string;
  headNodeId: string;
}

export interface WorkingMemoryState {
  latest: WorkingMemorySummary | null;
  applicable: readonly WorkingMemorySummary[];
}

export interface WorkingMemoryCompactInput extends WorkingMemoryReadInput {
  prior: WorkingMemorySummary | null;
  turns: readonly StoredMessage[];
  coveredThroughNodeId: string;
  maxSummaryChars: number;
  maxInputChars: number;
  signal?: AbortSignal;
  assertWritable?: () => Promise<void>;
}

export interface WorkingMemoryCommitInput {
  id: string;
  scopeId: string;
  sessionId: string;
  branchId: string;
  coverageKey: string;
  previousSummaryId: string | null;
  version: number;
  coveredThroughNodeId: string;
  coveredNodeIds: readonly string[];
  sourceNodeIds: readonly string[];
  content: string;
  goal: string | null;
  constraints: readonly string[];
  verifiedFacts: readonly WorkingFact[];
  todos: readonly string[];
  modelId: string | null;
  provider: string | null;
  modelName: string | null;
}

/**
 * Host-provided atomic commit for a working summary. The host must verify the
 * caller's execution right and persist the row in one operation/transaction so
 * a revocation that happens after validation cannot be followed by a write.
 */
export type WorkingMemoryCommitter = (
  input: WorkingMemoryCommitInput,
) => Promise<WorkingMemorySummary>;

export interface WorkingMemoryPort {
  read(input: WorkingMemoryReadInput): Promise<WorkingMemoryState>;
  compact(input: WorkingMemoryCompactInput): Promise<WorkingMemorySummary>;
}

/**
 * Persistence boundary for branch working summaries. The core only depends on
 * this port; hosts provide an in-memory, file or database-backed store.
 */
export interface WorkingMemoryBranchRef {
  headNodeId: string | null;
}

export interface WorkingMemoryStore {
  /** Resolve the branch and verify it belongs to (scopeId, sessionId). */
  branch(input: Pick<WorkingMemoryReadInput, 'scopeId' | 'sessionId' | 'branchId'>): Promise<WorkingMemoryBranchRef>;
  list(sessionId: string): Promise<WorkingMemorySummary[]>;
  findByCoverageKey(coverageKey: string): Promise<WorkingMemorySummary | null>;
  create(input: WorkingMemoryCommitInput): Promise<WorkingMemorySummary>;
}

export class InMemoryWorkingMemoryStore implements WorkingMemoryStore {
  readonly #branches = new Map<string, { scopeId: string; sessionId: string } & WorkingMemoryBranchRef>();
  readonly #summaries = new Map<string, WorkingMemorySummary>();
  #coverage = new Map<string, string>();

  registerBranch(sessionId: string, scopeId: string, branchId: string, headNodeId: string | null): void {
    this.#branches.set(`${sessionId}:${branchId}`, { scopeId, sessionId, headNodeId });
  }

  moveHead(sessionId: string, branchId: string, headNodeId: string | null): void {
    const branch = this.#branches.get(`${sessionId}:${branchId}`);
    if (branch) branch.headNodeId = headNodeId;
  }

  async branch(input: WorkingMemoryReadInput): Promise<WorkingMemoryBranchRef> {
    const branch = this.#branches.get(`${input.sessionId}:${input.branchId}`);
    if (!branch) throw new Error(`branch "${input.branchId}" does not exist in this session`);
    if (branch.scopeId !== input.scopeId) throw new Error(`conversation "${input.sessionId}" belongs to another scope`);
    return branch;
  }

  async list(sessionId: string): Promise<WorkingMemorySummary[]> {
    return [...this.#summaries.values()].filter(summary => summary.sessionId === sessionId);
  }

  async findByCoverageKey(coverageKey: string): Promise<WorkingMemorySummary | null> {
    const id = this.#coverage.get(coverageKey);
    return id ? this.#summaries.get(id) ?? null : null;
  }

  async create(input: WorkingMemoryCommitInput): Promise<WorkingMemorySummary> {
    const existing = await this.findByCoverageKey(input.coverageKey);
    if (existing) return existing;
    const summary: WorkingMemorySummary = {
      id: input.id,
      scopeId: input.scopeId,
      sessionId: input.sessionId,
      branchId: input.branchId,
      version: input.version,
      coveredThroughNodeId: input.coveredThroughNodeId,
      coveredNodeIds: [...input.coveredNodeIds],
      sourceNodeIds: [...input.sourceNodeIds],
      content: input.content,
      goal: input.goal,
      constraints: [...input.constraints],
      verifiedFacts: input.verifiedFacts.map(fact => ({ fact: fact.fact, sourceNodeIds: [...fact.sourceNodeIds] })),
      todos: [...input.todos],
      createdAt: new Date().toISOString(),
    };
    this.#summaries.set(summary.id, summary);
    this.#coverage.set(input.coverageKey, summary.id);
    return summary;
  }
}
