// 核心运行时端口约定模型、会话、工具与回合控制之间的调用关系和持久化边界。
import type { AgentMessage, FinishReason, ModelOutput, ModelRequest, ModelStreamEvent, ModelUsage, ToolCall, ToolDescriptor, ToolResult } from './messages';
import type { AgentBlueprint, ExecutionPolicy } from './profile';
import type { ContextBuilderPort, ContextSummarySelection } from './context';
import type { WorkingMemoryPort } from './working-memory';

export const ServiceName = {
  model: 'harness.model',
  session: 'harness.session',
  tools: 'harness.tools',
  loop: 'harness.loop',
  memory: 'harness.memory',
  context: 'harness.context',
} as const;

export type ServiceKey = keyof typeof ServiceName;

export interface ModelPort {
  /** Optional context window (input plus output) for the routed model. */
  contextWindowTokens?(model: string): number | undefined;
  complete(request: ModelRequest): Promise<ModelOutput>;
  stream?(request: ModelRequest): AsyncIterable<ModelStreamEvent>;
}

export interface StoredMessage {
  nodeId: string;
  parentNodeId: string | null;
  message: AgentMessage;
  requestId?: string;
  createdAt?: string;
  inputKind?: 'steering';
}

export interface NodeReceipt {
  nodeId: string;
  parentNodeId: string | null;
  branchId?: string;
  branchVersion?: number;
}

export interface SessionAppendOptions {
  requestId?: string;
  branchId?: string;
  expectedVersion?: number;
  inputKind?: 'steering';
}

export interface ActiveBranchRef {
  branchId: string;
  headNodeId: string | null;
  version: number;
}

export interface SessionPort {
  read(nodeId: string | null): Promise<readonly StoredMessage[]>;
  append(
    parentNodeId: string | null,
    message: AgentMessage,
    options?: SessionAppendOptions,
  ): Promise<NodeReceipt>;
  activeBranch?(): Promise<ActiveBranchRef | null>;
  branchForNode?(nodeId: string): Promise<ActiveBranchRef | null>;
}

export interface ScopeAccessInput {
  principal: string;
  scopeId: string;
  sessionId: string;
}

export interface ScopeAccessPort {
  assertAccess(input: ScopeAccessInput): Promise<void>;
}

export interface ToolExecutionContext {
  callId: string;
  callNodeId?: string;
  turnId: string;
  principal: string;
  scopeId: string;
  sessionId: string;
  signal: AbortSignal;
}

export interface ToolDefinition extends ToolDescriptor {
  execute(args: unknown, context: ToolExecutionContext): Promise<unknown>;
  /** Read-only tools can restore an interrupted call under the current execution lease. */
  recover?(args: unknown, context: ToolExecutionContext): Promise<unknown>;
  onInvalidArguments?(args: unknown, context: ToolExecutionContext): Promise<void>;
  onExecutionLimit?(args: unknown, context: ToolExecutionContext): Promise<void>;
}

export interface ToolRegistry {
  list(): readonly ToolDescriptor[];
  get(name: string): ToolDefinition | undefined;
}

export interface TemporaryMaterial {
  id: string;
  text: string;
}

export type ToolStopReason = 'tool-limit' | 'max-rounds' | 'no-progress';

export interface TurnTrace {
  modelRounds: number;
  toolCalls: number;
  selectedNodeIds: readonly string[];
  headNodeId: string | null;
  summary?: ContextSummarySelection;
  toolStopReason?: ToolStopReason;
  skippedToolCalls?: number;
}

export interface TurnError {
  code: string;
  message: string;
}

export type ModelEvent = { turnId: string; round: number; model: string; attempt?: 1 | 2 } & (
  | { type: 'model_start'; streaming: boolean }
  | { type: 'text_delta'; text: string }
  | { type: 'model_end'; finishReason: FinishReason; usage?: ModelUsage; error?: TurnError }
);

export interface CommandOutputBoundary {
  bytes: number;
  truncated: boolean;
  captureTruncated: boolean;
  outputRef: { id: string; channel: 'stdout' | 'stderr' } | null;
}

export interface CommandReceiptMetadata {
  id: string;
  command: string;
  cwd: string;
  commandIdentity?: string;
  directoryIdentity?: string;
  status: 'exited' | 'timed-out' | 'cancelled';
  signal: string | null;
  stdout: CommandOutputBoundary;
  stderr: CommandOutputBoundary;
}

export type ToolEvent = { turnId: string; callId: string; round: number; name: string } & (
  | { type: 'tool_start' }
  | { type: 'tool_end'; ok: boolean; code?: string; exitCode?: number; process?: CommandReceiptMetadata }
);

export type TurnFailureStatus =
  | 'incomplete'
  | 'max-rounds'
  | 'tool-limit'
  | 'deadline'
  | 'context-overflow'
  | 'model-error'
  | 'protocol-error'
  | 'truncated'
  | 'access-denied'
  | 'session-conflict'
  | 'session-corrupted'
  | 'internal-error';

// 供验收使用的工具批次携带调用节点与结果节点，便于定位到已提交的历史。
export interface CommittedToolBatch {
  readonly round: number;
  readonly nodeId: string;
  readonly callNodeId: string;
  readonly calls: readonly ToolCall[];
  readonly results: readonly ToolResult[];
}

export type CompletionDecision =
  | { action: 'accept' }
  | { action: 'revise'; feedback: string }
  | { action: 'reject'; error: TurnError }
  | { action: 'stop'; text: string };

export interface CompletionReview {
  readonly turnId: string;
  readonly round: number;
  readonly candidate: ModelOutput;
  readonly batches: readonly CommittedToolBatch[];
  readonly canRevise: boolean;
  readonly toolStopReason?: ToolStopReason;
  readonly signal: AbortSignal;
}

export interface SteeringInput {
  readonly id: string;
  readonly text: string;
  committed(): void;
}

export interface TurnControl {
  steering?(): readonly SteeringInput[];
  temporaryMaterials?(): readonly TemporaryMaterial[];
  review?(candidate: CompletionReview): CompletionDecision | Promise<CompletionDecision>;
  observeCommittedBatch?(batch: CommittedToolBatch, remaining: { rounds: number; tools: number }): void;
  beforeTool?(call: ToolCall, callNodeId: string): TurnError | undefined;
  draftDiscarded?(reason: 'steering' | 'revision' | 'stopped'): void;
}

export interface LoopTurnInput {
  turnId: string;
  message?: AgentMessage;
  tools: readonly ToolDescriptor[];
  signal: AbortSignal;
  nodeId?: string | null;
  committed?: boolean;
  branchId?: string;
  expectedVersion?: number;
  requestId?: string;
  temporaryMaterials?: readonly TemporaryMaterial[];
  budget?: Partial<ExecutionPolicy>;
  model?: string;
  stream?: boolean;
  onModelEvent?: (event: ModelEvent) => void;
  onToolEvent?: (event: ToolEvent) => void;
  control?: TurnControl;
}

export type LoopTurnResult =
  | { status: 'completed'; output: ModelOutput; trace?: TurnTrace }
  | { status: 'cancelled'; trace?: TurnTrace }
  | { status: TurnFailureStatus; error: TurnError; trace?: TurnTrace };

export interface LoopPort {
  run(input: LoopTurnInput): Promise<LoopTurnResult>;
}

export interface HarnessServiceMap {
  model: ModelPort;
  session: SessionPort;
  tools: ToolRegistry;
  loop: LoopPort;
  memory: WorkingMemoryPort;
  context: ContextBuilderPort;
}

export interface TurnInput {
  onStart?: (turnId: string) => void;
  text?: string;
  nodeId?: string | null;
  committed?: boolean;
  branchId?: string;
  expectedVersion?: number;
  requestId?: string;
  temporaryMaterials?: readonly TemporaryMaterial[];
  budget?: Partial<ExecutionPolicy>;
  model?: string;
  stream?: boolean;
  onModelEvent?: (event: ModelEvent) => void;
  onToolEvent?: (event: ToolEvent) => void;
  control?: TurnControl;
}

export type TurnOutcome =
  | { status: 'completed'; turnId: string; output: ModelOutput; trace?: TurnTrace }
  | { status: 'cancelled'; turnId: string; trace?: TurnTrace }
  | { status: 'busy' }
  | { status: 'disposed' }
  | { status: TurnFailureStatus; turnId: string; error: TurnError; trace?: TurnTrace };

export interface AgentHandle {
  readonly id: string;
  readonly blueprint: AgentBlueprint;
  readonly disposed: boolean;
  getService<K extends ServiceKey>(name: K): HarnessServiceMap[K];
  getService(name: string): unknown;
  runTurn(input: TurnInput): Promise<TurnOutcome>;
  cancel(): void;
  dispose(): Promise<void>;
}
