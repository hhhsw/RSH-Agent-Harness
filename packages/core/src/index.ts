// 核心包公开领域端口、运行时装配和基础适配器，供 SDK、宿主或测试独立使用。
export { HarnessError, ModelRequestError, ToolExecutionError } from './domain/errors';
export type { HarnessErrorCode, ModelErrorCode, ToolErrorCode } from './domain/errors';

export {
  assistantTextMessage,
  assistantToolCallMessage,
  isUnverifiedToolResult,
  toolResultsMessage,
  userTextMessage,
} from './domain/messages';
export type {
  AgentMessage,
  ContentBlock,
  FinishReason,
  MessageRole,
  ModelOutput,
  ModelRequest,
  ModelStreamEvent,
  ModelUsage,
  TextContent,
  ToolCall,
  ToolDescriptor,
  ToolResult,
} from './domain/messages';

export { parseBlueprint, parseBudgetOverrides, parseProfile } from './domain/profile';
export type { AgentBlueprint, AgentLocation, AgentProfile, ExecutionPolicy } from './domain/profile';

export { ServiceName } from './domain/ports';
export type {
  ActiveBranchRef,
  AgentHandle,
  CommittedToolBatch,
  CompletionDecision,
  CompletionReview,
  ToolStopReason,
  HarnessServiceMap,
  LoopPort,
  LoopTurnInput,
  LoopTurnResult,
  ModelEvent,
  ToolEvent,
  ModelPort,
  NodeReceipt,
  ScopeAccessInput,
  ScopeAccessPort,
  ServiceKey,
  SessionAppendOptions,
  SessionPort,
  SteeringInput,
  StoredMessage,
  TemporaryMaterial,
  ToolDefinition,
  ToolExecutionContext,
  ToolRegistry,
  TurnError,
  TurnControl,
  TurnFailureStatus,
  TurnInput,
  TurnOutcome,
  TurnTrace,
} from './domain/ports';

export { DEFAULT_CONTEXT_BUDGET } from './domain/context';
export type {
  BuiltContext,
  ContextBudget,
  ContextBuildInput,
  ContextBuildObservation,
  ContextBuilderPort,
  ContextSummarySelection,
  MemoryFailureObservation,
  MemorySummaryObservation,
} from './domain/context';
export type {
  WorkingFact,
  WorkingMemoryBranchRef,
  WorkingMemoryCommitInput,
  WorkingMemoryCommitter,
  WorkingMemoryCompactInput,
  WorkingMemoryPort,
  WorkingMemoryReadInput,
  WorkingMemoryState,
  WorkingMemoryStore,
  WorkingMemorySummary,
} from './domain/working-memory';
export { InMemoryWorkingMemoryStore } from './domain/working-memory';

export { nodesWithOpenToolCalls, SessionStoreService, stableConversationNode } from './domain/session-tree';
export type {
  BranchPreview,
  BranchView,
  CommitNodeInput,
  CommitNodeResult,
  ConversationView,
  ForkSessionInput,
  ForkSessionResult,
  OpenConversationInput,
  SessionHandlePort,
  SessionStorePort,
  StoreAppendInput,
  StoreCommitInput,
  StoreForkInput,
} from './domain/session-tree';

export {
  buildContext,
  completeContextBuilder,
  messageLength,
  messagesLength,
  recentContextBuilder,
} from './application/context-builder';
export {
  createLayeredContextBuilder,
  WORKING_SUMMARY_MARKER,
  renderSummaryMessage,
  renderSummaryText,
} from './application/layered-context-builder';
export type { LayeredContextOptions } from './application/layered-context-builder';
export { executeToolCall, validateToolArguments, assertSupportedToolSchema } from './application/tool-executor';
export type { CordisComponent, CordisFiber, PluginContext } from './application/cordis';
export type { AgentPlugin } from './application/plugin';
export { planAssembly, startAssembly, providedServices, CORDIS_BUILTIN_SERVICES } from './application/plugin';
export type { AssemblyPlan, StartedPlugin } from './application/plugin';
export { AgentHandleImpl } from './application/handle';
export type { AgentHandleOptions } from './application/handle';
export { createAgentFactory } from './application/factory';
export type { AgentFactory, RuntimeComposition } from './application/factory';
export { AgentEventBus, ListenerErrorSink } from './application/events';
export type { ListenerErrorHandler, ListenerFailure } from './application/events';

export { agentLoopPlugin } from './infrastructure/agent-loop';
export type { AgentLoopOptions } from './infrastructure/agent-loop';
export { layeredContextPlugin, recentContextPlugin } from './infrastructure/context-plugin';
export type { LayeredContextPluginOptions } from './infrastructure/context-plugin';
export { noMemoryPlugin } from './infrastructure/memory/no-memory';
export {
  BranchSummaryMemory,
  branchSummaryMemoryPlugin,
  rowToSummary,
} from './infrastructure/memory/branch-summary-memory';
export type {
  BranchSummaryMemoryInfo,
  BranchSummaryMemoryOptions,
  SummaryRow,
} from './infrastructure/memory/branch-summary-memory';
export { deterministicModelPlugin } from './infrastructure/deterministic-model';
export type { DeterministicModelOptions } from './infrastructure/deterministic-model';
export { echoLoopPlugin } from './infrastructure/echo-loop';
export { createInMemoryAccess } from './infrastructure/in-memory-access';
export { memorySessionPlugin } from './infrastructure/memory-session';
export {
  createOpenAiCompatibleModel,
  openAiCompatibleModelPlugin,
  readOpenAiCompatibleResponse,
  readOpenAiCompatibleUsage,
  openAiCompatibleOverflow,
  requestOpenAiCompatible,
} from './infrastructure/openai-compatible-model';
export type { OpenAiCompatibleOptions } from './infrastructure/openai-compatible-model';
export { ToolTextGuard } from './infrastructure/tool-text-guard';
export type { ProjectToolResult, SummarizeToolResults } from './infrastructure/reduced-turn-context';
export { JsonlSessionFile } from './infrastructure/session/jsonl-file';
export { claimWriter as claimLocalWriter, publishJson as publishLocalJson, readJson as readLocalJson }
  from './infrastructure/session/local-files';
export { listLocalSessions, localToolIntent, openLocalSession } from './infrastructure/session/local-session';
export type { LocalSession, LocalSessionOptions, LocalSessionCheckpoint, LocalToolIntent, LocalToolReceipt }
  from './infrastructure/session/local-session';
export type { SessionNodeRecord } from './infrastructure/session/jsonl-file';
export { probeToolsPlugin } from './infrastructure/probe-tools';
export type { ProbeToolsOptions } from './infrastructure/probe-tools';
export {
  EXAMPLE_TOOL_NAMES,
  exampleToolsPlugin,
  exampleToolsRegistry,
  evaluate,
} from './infrastructure/example-tools';
export type { ExampleToolName, ExampleToolsOptions } from './infrastructure/example-tools';
