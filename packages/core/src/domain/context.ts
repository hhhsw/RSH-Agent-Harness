import type { HarnessError } from './errors';
import type { AgentMessage } from './messages';
import type { StoredMessage, TemporaryMaterial } from './ports';
import type { WorkingMemorySummary } from './working-memory';

// 上下文预算同时预留输出空间，供各构建策略以同一口径衡量请求输入。
export interface ContextBudget {
  maxChars: number;
  reservedOutputChars: number;
}

export const DEFAULT_CONTEXT_BUDGET: ContextBudget = {
  maxChars: 8000,
  reservedOutputChars: 2000,
};

export interface ContextSummarySelection {
  id: string;
  version: number;
  coveredThroughNodeId: string;
  branchId?: string;
  sourceNodeIds: readonly string[];
}

export interface ContextBuildInput {
  rolePrompt: string;
  history: readonly StoredMessage[];
  /** Keep steering and the question it modifies in the same conversation turn. */
  groupSteering?: boolean;
  temporaryMaterials?: readonly TemporaryMaterial[];
  budget: ContextBudget;
  branchId?: string;
  signal?: AbortSignal;
}

export interface BuiltContext {
  messages: readonly AgentMessage[];
  selectedNodeIds: readonly string[];
  summary?: ContextSummarySelection;
}

export interface ContextBuilderPort {
  /** A builder may require its full evidence projection to fit before a model call. */
  readonly allowLossyReduction?: boolean;
  build(input: ContextBuildInput): Promise<BuiltContext>;
  buildReduced?(input: ContextBuildInput, reduce: (reservedHistoryChars: number) => ContextBuildInput): Promise<BuiltContext>;
}

export interface ContextBuildObservation {
  turnId?: string;
  round: number;
  headNodeId: string | null;
  selectedNodeIds: readonly string[];
  summary?: ContextSummarySelection;
  attempt?: 1 | 2;
  budget?: ContextBudget;
  projectedMessageBytes?: number;
  estimatedInputTokens?: number;
  contextWindowTokens?: number;
  status?: 'projected' | 'local-budget' | 'provider-overflow' | 'no-reduction' | 'recovery-failed';
  errorCode?: string;
}

export interface MemorySummaryObservation {
  summary: WorkingMemorySummary;
  created: boolean;
}

export interface MemoryFailureObservation {
  error: HarnessError | Error;
  code: string;
  coveredThroughNodeId?: string;
}
