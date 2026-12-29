import { HarnessError, ModelRequestError } from '../domain/errors';
import {
  assistantTextMessage,
  assistantToolCallMessage,
  isUnverifiedToolResult,
  toolResultsMessage,
  userTextMessage,
} from '../domain/messages';
import type { ModelOutput, ModelRequest, ToolCall, ToolResult } from '../domain/messages';
import type { AgentBlueprint, ExecutionPolicy } from '../domain/profile';
import { parseBudgetOverrides } from '../domain/profile';
import type {
  CommandOutputBoundary,
  CommandReceiptMetadata,
  CommittedToolBatch,
  LoopPort,
  LoopTurnInput,
  LoopTurnResult,
  ModelPort,
  ScopeAccessPort,
  SessionPort,
  StoredMessage,
  ToolRegistry,
  ToolStopReason,
  TurnError,
  TurnTrace,
} from '../domain/ports';
import { ServiceName } from '../domain/ports';
import type { AgentPlugin } from '../application/plugin';
import { DEFAULT_CONTEXT_BUDGET } from '../domain/context';
import type {
  ContextBudget,
  ContextBuilderPort,
  ContextBuildObservation,
  ContextBuildInput,
  BuiltContext,
} from '../domain/context';
import { buildContext, messageLength, messagesLength, temporaryMessage } from '../application/context-builder';
import { assertSupportedToolSchema, executeToolCall } from '../application/tool-executor';
import { runModelRound } from './model-round';
import { escapeToolText, guardedToolText } from './tool-text-guard';
import { localToolIntent, type LocalSession, type LocalToolIntent } from './session/local-session';
import { reduceTurnContext, type ProjectToolResult, type SummarizeToolResults } from './reduced-turn-context';
import { ContextSizing, overflowBudget, projectionBytes } from './context-sizing';
import { ToolProgress, type ObserveTool } from './tool-progress';

export interface AgentLoopOptions {
  blueprint: AgentBlueprint;
  access: ScopeAccessPort;
  toolJournal?: Pick<LocalSession, 'beginTool' | 'toolReceipt' | 'completeTool'> &
    Partial<Pick<LocalSession, 'hasUnverifiedProcess'>>;
  context?: Partial<ContextBudget>;
  onContext?: (observation: ContextBuildObservation) => void | Promise<void>;
  requestGuidance?: (history: readonly StoredMessage[], availableChars: number, signal: AbortSignal) => Promise<string>;
  requestSupplement?: {
    id: string;
    load(input: { history: readonly StoredMessage[]; availableChars: number; branchId: string; turnId: string;
      round: number; attempt: 1 | 2 }, signal: AbortSignal): Promise<string | undefined>;
  };
  recoveryAnchorNodeId?: string;
  transformHistory?: (history: readonly StoredMessage[]) => readonly StoredMessage[];
  /** Select an already validated, host-authorized registry at the turn boundary. */
  toolSnapshot?: () => ToolRegistry;
  /** Settling tools drain and report any published or unknown effects before returning. */
  toolCancellation?: (registry: ToolRegistry, name: string) => 'settle' | 'detach';
  /** Opt-in tool-free settlement, context reduction, and repeat observation for the selected tools. */
  boundedExploration?: { observeTool: ObserveTool; projectResult?: ProjectToolResult; summarizeResults?: SummarizeToolResults };
  /** An optional tool-free completion after every call in an exhausted batch has a committed result. */
  completeAfterToolLimit?: (request: ModelRequest, batch: {
    calls: readonly ToolCall[]; results: readonly ToolResult[]; skippedCalls: number;
  }) => Promise<ModelOutput | undefined>;
}

const TOOL_STOP_DETAILS: Record<ToolStopReason, string> = {
  'tool-limit': 'The tool call budget has been used.',
  'max-rounds': 'The remaining model round is reserved for a final answer.',
  'no-progress': 'Repeated tool batches produced no new evidence.',
};

function finalAnswerPrompt(reason: ToolStopReason): string {
  return TOOL_STOP_DETAILS[reason] + ' Answer now with the evidence available and do not call tools. '
    + 'State what was actually checked and anything still missing. Do not claim to have read or verified unseen material.';
}

const RECOVERY_GUIDANCE = 'Retained tool results describe past operations. Check current files and unconfirmed effects '
  + 'before proposing changes. Use current permissions and rerun required tests.';

function turnError(code: string, message: string): TurnError {
  return { code, message };
}

function failure(
  status: Exclude<LoopTurnResult['status'], 'completed' | 'cancelled'>,
  code: string,
  message: string,
  trace: TurnTrace,
): LoopTurnResult {
  return { status, error: turnError(code, message), trace };
}

function abortedResult(timedOut: boolean, trace: TurnTrace): LoopTurnResult {
  if (timedOut) {
    return { status: 'deadline', error: turnError('DEADLINE', 'turn deadline exceeded'), trace };
  }
  return { status: 'cancelled', trace };
}

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

function unknownTool(callId: string): ToolResult {
  return { callId, ok: false, error: {
    code: 'TOOL_OUTCOME_UNKNOWN',
    message: 'The prior tool call has an unverified outcome. Check its effects before retrying.',
  } };
}

function commandOutputBoundary(
  value: unknown, id: string, channel: 'stdout' | 'stderr',
): CommandOutputBoundary | undefined {
  if (!value || typeof value !== 'object') return;
  const { bytes, truncated, captureTruncated, outputRef } = value as Partial<CommandOutputBoundary>;
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0 || typeof truncated !== 'boolean') return;
  return {
    bytes,
    truncated,
    captureTruncated: captureTruncated === true,
    outputRef: outputRef?.id === id && outputRef.channel === channel ? { id, channel } : null,
  };
}

function commandMetadata(value: object): CommandReceiptMetadata | undefined {
  const { id, command, cwd, commandIdentity, directoryIdentity, status, signal, stdout, stderr } = value as Partial<CommandReceiptMetadata>;
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/u.test(id) || typeof command !== 'string'
    || !/^[a-zA-Z0-9_-]{1,64}$/u.test(command) || typeof cwd !== 'string'
    || status !== 'exited' && status !== 'timed-out' && status !== 'cancelled') return;
  const output = commandOutputBoundary(stdout, id, 'stdout');
  const errors = commandOutputBoundary(stderr, id, 'stderr');
  if (!output || !errors) return;
  return {
    id, command, cwd, status, signal: typeof signal === 'string' ? signal : null, stdout: output, stderr: errors,
    ...(typeof commandIdentity === 'string' && /^[a-f0-9]{64}$/u.test(commandIdentity) && { commandIdentity }),
    ...(typeof directoryIdentity === 'string' && /^[a-f0-9]{64}$/u.test(directoryIdentity) && { directoryIdentity }),
  };
}

function toolEventResult(name: string, result: ToolResult, managed: boolean) {
  if (!result.ok) return { ok: false, code: result.error.code };
  const value = result.value;
  if (!value || typeof value !== 'object') return { ok: true };
  const exit = 'exitCode' in value && typeof value.exitCode === 'number' ? { exitCode: value.exitCode } : {};
  if (managed && name === 'shell' && 'status' in value) {
    const process = commandMetadata(value);
    const metadata = { ...exit, ...(process && { process }) };
    if (value.status === 'cancelled') return { ok: false, code: 'PROCESS_CANCELLED', ...metadata };
    if (value.status === 'timed-out') return { ok: false, code: 'PROCESS_TIMEOUT', ...metadata };
    return { ok: true, ...metadata };
  }
  return { ok: true, ...exit };
}

function operationKey(intent: LocalToolIntent): string {
  return intent.tool + ':' + intent.argumentsDigest;
}

function unresolvedToolCalls(messages: readonly StoredMessage[]) {
  const pending = new Map<string, ToolCall & { callNodeId: string }>();
  for (const { message, nodeId } of messages) {
    for (const block of message.content) {
      if (block.type === 'tool-call') {
        pending.set(block.callId, {
          callNodeId: nodeId,
          callId: block.callId,
          name: block.name,
          arguments: block.arguments,
        });
      } else if (block.type === 'tool-result') {
        pending.delete(block.callId);
      }
    }
  }
  return [...pending.values()];
}

function hasDuplicateCallIds(calls: readonly ToolCall[]): boolean {
  const ids = new Set<string>();
  for (const call of calls) {
    if (ids.has(call.callId)) return true;
    ids.add(call.callId);
  }
  return false;
}

function cancelledResult(call: ToolCall): ToolResult {
  return { callId: call.callId, ok: false, error: { code: 'CANCELLED', message: 'tool call was cancelled' } };
}

function limitResult(call: ToolCall): ToolResult {
  return { callId: call.callId, ok: false, error: { code: 'TOOL_LIMIT', message: 'tool call budget exhausted' } };
}

function isContextOverflow(error: unknown): error is HarnessError {
  return error instanceof HarnessError
    && (error.code === 'CONTEXT_OVERFLOW' || error.code === 'CONTEXT_INSUFFICIENT');
}

function tighter(base: number | undefined, requested: number | undefined): number | undefined {
  if (base === undefined) return requested;
  if (requested === undefined) return base;
  return Math.min(base, requested);
}

function resolvePolicy(blueprint: AgentBlueprint, budget: LoopTurnInput['budget']): ExecutionPolicy {
  const base = blueprint.profile.executionPolicy;
  return {
    maxTurns: Math.min(base.maxTurns, budget?.maxTurns ?? base.maxTurns),
    maxToolCalls: tighter(base.maxToolCalls, budget?.maxToolCalls),
    deadlineMs: tighter(base.deadlineMs, budget?.deadlineMs),
  };
}

// 驱动单回合的访问授权、上下文构建和工具执行；执行痕迹跟随真正提交的会话节点推进。
async function runAgentLoop(
  input: LoopTurnInput,
  blueprint: AgentBlueprint,
  access: ScopeAccessPort,
  contextBudget: ContextBudget,
  model: ModelPort,
  session: SessionPort,
  registry: ToolRegistry,
  builder: ContextBuilderPort,
  onContext?: AgentLoopOptions['onContext'],
  transformHistory?: AgentLoopOptions['transformHistory'],
  recoveryAnchorNodeId?: string,
  completeAfterToolLimit?: AgentLoopOptions['completeAfterToolLimit'],
  toolJournal?: AgentLoopOptions['toolJournal'],
  boundedExploration?: AgentLoopOptions['boundedExploration'],
  toolCancellation?: AgentLoopOptions['toolCancellation'],
  requestGuidance?: AgentLoopOptions['requestGuidance'],
  requestSupplement?: AgentLoopOptions['requestSupplement'],
): Promise<LoopTurnResult> {
  const trace: TurnTrace = { modelRounds: 0, toolCalls: 0, selectedNodeIds: [], headNodeId: input.nodeId ?? null };
  let budget: Partial<ExecutionPolicy> | undefined;
  try {
    budget = parseBudgetOverrides(input.budget);
  } catch (error) {
    return failure('protocol-error', 'INVALID_BUDGET', safeMessage(error), trace);
  }
  const policy = resolvePolicy(blueprint, budget);
  const modelId = input.model ?? blueprint.profile.model;

  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(input.signal.reason);
  if (input.signal.aborted) controller.abort(input.signal.reason);
  else input.signal.addEventListener('abort', onAbort, { once: true });
  const signal = controller.signal;
  const timer = policy.deadlineMs !== undefined && policy.deadlineMs > 0
    ? setTimeout(() => {
      if (signal.aborted) return;
      timedOut = true;
      controller.abort(new Error('turn deadline exceeded'));
    }, policy.deadlineMs)
    : undefined;

  let abortWaiter: (() => void) | undefined;
  const aborted = new Promise<'aborted'>(resolve => {
    abortWaiter = () => resolve('aborted');
    if (signal.aborted) abortWaiter();
    else signal.addEventListener('abort', abortWaiter, { once: true });
  });

  try {
    if (signal.aborted) return abortedResult(timedOut, trace);

    const accessOutcome = Promise.resolve()
      .then(() => access.assertAccess({
        principal: blueprint.principal,
        scopeId: blueprint.scopeId,
        sessionId: blueprint.sessionId,
      }))
      .then(
        () => ({ allowed: true as const }),
        () => ({ allowed: false as const }),
      );
    const accessResult = await Promise.race([accessOutcome, aborted]);
    if (accessResult === 'aborted') return abortedResult(timedOut, trace);
    if (signal.aborted) return abortedResult(timedOut, trace);
    if (!accessResult.allowed) {
      return failure('access-denied', 'ACCESS_DENIED', 'access to the scope is not allowed', trace);
    }

    let branchId = input.branchId;
    let head = input.nodeId ?? null;
    let expectedVersion = input.expectedVersion;
    const turnKey = input.requestId ?? input.turnId;

    if (!branchId && head === null && !input.committed && typeof session.activeBranch === 'function') {
      const active = await session.activeBranch();
      if (active) {
        branchId = active.branchId;
        head = active.headNodeId;
        expectedVersion = active.version;
      }
    }
    if (!branchId && head !== null && typeof session.branchForNode === 'function') {
      const owner = await session.branchForNode(head);
      if (!owner) {
        return failure(
          'protocol-error',
          'BRANCH_REQUIRED',
          'turn node is not the head of a branch; create or activate a branch first',
          trace,
        );
      }
      branchId = owner.branchId;
      if (expectedVersion === undefined) expectedVersion = owner.version;
    }
    trace.headNodeId = head;

    const internalOptions = (suffix: string) => branchId
      ? { branchId, requestId: `${turnKey}:${suffix}` }
      : undefined;

    if (input.committed) {
      if (!head) {
        return failure('protocol-error', 'INVALID_INPUT', 'committed turn requires a node id', trace);
      }
    } else if (!input.message) {
      return failure('protocol-error', 'INVALID_INPUT', 'turn message is required', trace);
    }

    const allowedTools = new Set(blueprint.profile.tools);
    const uncertain = new Set<string>();
    let cleanupUnknown = await toolJournal?.hasUnverifiedProcess?.() ?? false;
    const retainUnknown = (intent: LocalToolIntent, result: ToolResult) => {
      if (!isUnverifiedToolResult(result)) return;
      uncertain.add(operationKey(intent));
      if (intent.tool === 'shell') cleanupUnknown = true;
    };
    const maxToolCalls = policy.maxToolCalls ?? Number.POSITIVE_INFINITY;
    const executionContext = (callId: string, callNodeId: string) => ({
      callId, callNodeId, turnId: input.turnId,
      principal: blueprint.principal, scopeId: blueprint.scopeId, sessionId: blueprint.sessionId, signal,
    });
    // 按工具的取消策略决定是否等待结算；允许停止等待的工具在取消竞速获胜时返回效果未知。
    const dispatch = async (call: ToolCall, callNodeId: string, cancellation?: 'settle' | 'detach') => {
      const pending = executeToolCall(call, registry, executionContext(call.callId, callNodeId),
        allowedTools, false, cancellation === 'settle');
      if (cancellation !== 'detach') return pending;
      const result = await Promise.race([aborted, pending]);
      return result === 'aborted' || signal.aborted ? unknownTool(call.callId) : result;
    };
    const skipTool = async (call: ToolCall, callNodeId: string) => {
      if (signal.aborted) return cancelledResult(call);
      const tool = allowedTools.has(call.name) ? registry.get(call.name) : undefined;
      if (tool?.onExecutionLimit) {
        await Promise.race([aborted, Promise.resolve().then(() => {
          if (!signal.aborted) return tool.onExecutionLimit?.(call.arguments, executionContext(call.callId, callNodeId));
        }).catch(() => undefined)]);
      }
      return signal.aborted ? cancelledResult(call) : limitResult(call);
    };
    if (branchId && head !== null) {
      const history = await session.read(head);
      if (toolJournal || toolCancellation) {
        const priorCalls = new Map<string, ToolCall & { nodeId: string }>();
        for (const entry of history) {
          for (const block of entry.message.content) {
            if (block.type === 'tool-call') priorCalls.set(block.callId, { ...block, nodeId: entry.nodeId });
            if (block.type === 'tool-result') {
              const prior = priorCalls.get(block.callId);
              if (prior) retainUnknown(localToolIntent(prior, prior.nodeId), block);
            }
          }
        }
      }
      // 先结算历史上未配对的调用。持久会话查账本确认结果，其他会话只对明确提供恢复入口的当轮工具尝试恢复。
      const interrupted = unresolvedToolCalls(history);
      const anchor = recoveryAnchorNodeId ? history.findIndex(node => node.nodeId === recoveryAnchorNodeId) : -1;
      const currentNodes = new Set((recoveryAnchorNodeId && anchor < 0 ? [] : history.slice(anchor + 1)).map(node => node.nodeId));
      if (interrupted.length > 0) {
        const results: ToolResult[] = [];
        for (const call of interrupted) {
          if (toolJournal) {
            const intent = localToolIntent(call, call.callNodeId);
            const receipt = await toolJournal.toolReceipt(intent);
            const result = receipt?.status === 'completed' ? receipt.result : unknownTool(call.callId);
            retainUnknown(intent, result);
            results.push(result);
            try {
              void Promise.resolve(input.onToolEvent?.({
                type: 'tool_end', turnId: input.turnId, round: 0, callId: call.callId, name: call.name,
                ...toolEventResult(call.name, result, toolCancellation?.(registry, call.name) === 'settle'),
              })).catch(() => undefined);
            } catch { /* Observers cannot affect recovery. */ }
          } else if (input.committed && currentNodes.has(call.callNodeId) && allowedTools.has(call.name) && registry.get(call.name)?.recover) {
            if (trace.toolCalls >= maxToolCalls) {
              results.push(await skipTool(call, call.callNodeId));
              continue;
            }
            results.push(await executeToolCall(call, registry, executionContext(call.callId, call.callNodeId), allowedTools, true));
            trace.toolCalls += 1;
          } else {
            results.push({ callId: call.callId, ok: false, error: {
              code: 'INTERRUPTED', message: 'tool call was interrupted before its result was recorded',
            } });
          }
        }
        const receipt = await session.append(head, toolResultsMessage(results), internalOptions('tool-recovery'));
        head = receipt.nodeId;
        expectedVersion = receipt.branchVersion ?? expectedVersion;
        trace.headNodeId = head;
      }
    }

    if (!input.committed) {
      const userAppendOptions = branchId
        ? {
          branchId,
          requestId: input.requestId ?? `${turnKey}:user`,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        }
        : {
          ...(input.requestId ? { requestId: input.requestId } : {}),
          ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
        };
      head = (await session.append(head, input.message!, userAppendOptions)).nodeId;
      trace.headNodeId = head;
    }

    const maxRounds = policy.maxTurns;
    // 为本回合固定可见工具描述，进入仅生成答复的结算阶段时清空请求中的工具列表。
    const visibleTools = registry.list().filter(tool => allowedTools.has(tool.name));

    const toolBatches: CommittedToolBatch[] = [];
    const progress = boundedExploration && new ToolProgress(boundedExploration.observeTool);
    let stalled = false;
    let reminder: string | undefined;
    let feedback: string | undefined;
    const windowTokens = model.contextWindowTokens?.(modelId);
    const sizing = new ContextSizing(windowTokens && Number.isSafeInteger(windowTokens) && windowTokens > 0 ? windowTokens : undefined);
    let overflowRetried = false;
    const reduce = async (contextInput: ContextBuildInput) => {
      const project = (reserve: number) => reduceTurnContext(
        contextInput, boundedExploration?.observeTool ?? (() => undefined),
        boundedExploration?.projectResult, boundedExploration?.summarizeResults, reserve,
      );
      return builder.buildReduced ? builder.buildReduced(contextInput, project) : buildContext(project(0));
    };
    for (let round = 1; round <= maxRounds; round += 1) {
      if (signal.aborted) return abortedResult(timedOut, trace);

      for (const pending of input.control?.steering?.() ?? []) {
        if (signal.aborted) return abortedResult(timedOut, trace);
        head = (await session.append(head, userTextMessage(pending.text), { ...internalOptions(`steering:${pending.id}`), inputKind: 'steering' })).nodeId;
        trace.headNodeId = head;
        pending.committed();
        progress?.reset();
        stalled = false;
        reminder = undefined;
      }

      let toolStopReason: ToolStopReason | undefined;
      if (boundedExploration) {
        if (trace.toolCalls >= maxToolCalls) toolStopReason = 'tool-limit';
        else if (stalled) toolStopReason = 'no-progress';
        else if (maxRounds > 1 && round === maxRounds) toolStopReason = 'max-rounds';
      }
      if (toolStopReason) trace.toolStopReason = toolStopReason;
      else delete trace.toolStopReason;
      const history = await session.read(head);
      const temporary = [
        ...(round === 1 ? input.temporaryMaterials ?? [] : []),
        ...(feedback === undefined ? [] : [{ id: 'host-completion-check', text: feedback }]),
        ...(input.control?.temporaryMaterials?.() ?? []),
      ];
      const guidance = toolStopReason ? finalAnswerPrompt(toolStopReason) : reminder;
      const tools = toolStopReason ? [] : visibleTools;
      const effectiveBudget = sizing.budget(contextBudget, tools);
      const projectGuidance = await requestGuidance?.(history, effectiveBudget.maxChars - effectiveBudget.reservedOutputChars, signal);
      const rolePrompt = [blueprint.profile.rolePrompt,
        input.committed && toolJournal ? RECOVERY_GUIDANCE : undefined, guidance].filter(Boolean).join('\n\n');
      const contextInput: ContextBuildInput = {
        rolePrompt: rolePrompt + (projectGuidance ?? ''),
        history: transformHistory ? transformHistory(history) : history,
        ...(boundedExploration && { groupSteering: true }),
        temporaryMaterials: temporary.length ? temporary : undefined,
        budget: effectiveBudget,
        ...(branchId ? { branchId } : {}),
        signal,
      };
      const supplement = async (base: BuiltContext, projectedBudget: ContextBudget, attempt: 1 | 2): Promise<BuiltContext> => {
        if (!requestSupplement || !branchId) return base;
        const { id } = requestSupplement;
        const overhead = messageLength(temporaryMessage([{ id, text: '' }])!);
        const availableChars = Math.max(0, projectedBudget.maxChars - projectedBudget.reservedOutputChars -
          messagesLength(base.messages) - overhead);
        const text = await requestSupplement.load({ history, availableChars, branchId, turnId: input.turnId, round, attempt }, signal);
        if (!text || text.length > availableChars) return base;
        const material = temporaryMessage([{ id, text }])!;
        return { ...base, messages: [...base.messages, material] };
      };
      const observeContext = async (
        status: ContextBuildObservation['status'], attempt: 1 | 2, budget: ContextBudget,
        projection?: BuiltContext, errorCode?: string,
      ) => {
        const bytes = projection && projectionBytes(projection.messages);
        await onContext?.({
          turnId: input.turnId, round, headNodeId: head, selectedNodeIds: projection?.selectedNodeIds ?? [],
          status, attempt, budget,
          ...(projection?.summary ? { summary: projection.summary } : {}),
          ...(bytes !== undefined ? {
            projectedMessageBytes: bytes, estimatedInputTokens: sizing.estimate(bytes + projectionBytes(tools)),
          } : {}),
          ...(sizing.contextWindowTokens !== undefined ? { contextWindowTokens: sizing.contextWindowTokens } : {}),
          ...(errorCode ? { errorCode } : {}),
        });
      };
      let built: BuiltContext;
      try {
        try {
          built = await builder.build(contextInput);
        } catch (error) {
          if (!boundedExploration || builder.allowLossyReduction === false || !isContextOverflow(error) || signal.aborted) throw error;
          built = await reduce(contextInput);
        }
      } catch (error) {
        if (isContextOverflow(error)) await observeContext('local-budget', 1, effectiveBudget, undefined, error.code);
        throw error;
      }
      built = await supplement(built, effectiveBudget, 1);
      feedback = undefined;
      reminder = undefined;
      trace.modelRounds = round;

      let output: ModelOutput;
      let attempt: 1 | 2 = 1;
      let projectedBudget = effectiveBudget;
      for (;;) {
        if (signal.aborted) return abortedResult(timedOut, trace);
        trace.selectedNodeIds = built.selectedNodeIds;
        if (built.summary) trace.summary = built.summary;
        else delete trace.summary;
        await observeContext('projected', attempt, projectedBudget, built);
        let streamedText = false;
        try {
          output = await runModelRound(model, {
            messages: built.messages, tools, model: modelId, signal, ...(toolStopReason ? { closing: true } : {}),
          }, input, round, aborted, attempt, () => { streamedText = true; });
          sizing.observe(output.usage?.inputTokens, projectionBytes(built.messages) + projectionBytes(tools));
          break;
        } catch (error) {
          if (signal.aborted) return abortedResult(timedOut, trace);
          const code = error instanceof ModelRequestError ? error.code : 'MODEL_ERROR';
          if (code !== 'PROVIDER_CONTEXT_OVERFLOW') return failure('model-error', code, safeMessage(error), trace);
          await observeContext('provider-overflow', attempt, projectedBudget, built, code);
          const overflow = () => failure('context-overflow', code, safeMessage(error), trace);
          if (builder.allowLossyReduction === false || overflowRetried || streamedText) return overflow();
          overflowRetried = true;
          // 上下文溢出只在尚未发出文本增量时缩减重试，且每回合最多一次。
          const smallerBudget = overflowBudget(projectedBudget, built.messages);
          const smallerInput = { ...contextInput, budget: smallerBudget };
          let smaller: BuiltContext | 'aborted';
          try {
            smaller = await Promise.race([aborted, builder.build(smallerInput).catch(recoveryError => {
              if (!isContextOverflow(recoveryError) || signal.aborted) throw recoveryError;
              return reduce(smallerInput);
            })]);
          } catch (recoveryError) {
            if (signal.aborted) return abortedResult(timedOut, trace);
            await observeContext('recovery-failed', attempt, smallerBudget, undefined,
              recoveryError instanceof HarnessError ? recoveryError.code : 'CONTEXT_RECOVERY_FAILED');
            return overflow();
          }
          if (smaller === 'aborted' || signal.aborted) return abortedResult(timedOut, trace);
          smaller = await supplement(smaller, smallerBudget, 2);
          const latestToolResult = [...contextInput.history].reverse().find(stored => stored.message.role === 'tool'
            || stored.message.role === 'user' && stored.inputKind !== 'steering');
          if (projectionBytes(smaller.messages) >= projectionBytes(built.messages)
            || latestToolResult?.message.role === 'tool' && built.selectedNodeIds.includes(latestToolResult.nodeId)
              && !smaller.selectedNodeIds.includes(latestToolResult.nodeId)) {
            await observeContext('no-reduction', attempt, smallerBudget, smaller);
            return overflow();
          }
          built = smaller;
          projectedBudget = smallerBudget;
          attempt = 2;
        }
      }
      if (signal.aborted) return abortedResult(timedOut, trace);
      if (output.finishReason === 'cancelled') return { status: 'cancelled', trace };
      if (output.finishReason === 'error') {
        return failure('model-error', 'MODEL_ERROR', 'model finished with an error', trace);
      }
      if (output.finishReason === 'length') {
        return failure(
          'truncated',
          'TRUNCATED_OUTPUT',
          'model output was truncated; tool calls were not executed',
          trace,
        );
      }

      const calls = output.calls ?? [];
      if (toolStopReason && (output.finishReason !== 'stop' || calls.length || !output.text?.trim())) {
        input.control?.draftDiscarded?.('stopped');
        return failure('protocol-error', 'PROTOCOL', 'The tool-free completion must finish with an answer and no tool calls.', trace);
      }
      if ((output.finishReason === 'tool-calls') !== (calls.length > 0)) {
        return failure('protocol-error', 'PROTOCOL', 'The model finish reason disagrees with its tool calls.', trace);
      }
      if (hasDuplicateCallIds(calls)) {
        return failure('protocol-error', 'DUPLICATE_CALL_ID', 'duplicate tool call id in model output', trace);
      }

      if (calls.length === 0) {
        if (round < maxRounds && input.control?.steering?.().length) {
          input.control.draftDiscarded?.('steering');
          continue;
        }
        // 模型的终止原因只是生成完成信号。宿主仍可依据已提交工具批次要求纠偏或结束验收。
        const review = input.control?.review;
        if (review) {
          const canRevise = !toolStopReason && round < maxRounds - (boundedExploration ? 1 : 0)
            && trace.toolCalls < maxToolCalls;
          const decision = await Promise.race([
            aborted,
            Promise.resolve().then(() => review({
              turnId: input.turnId, round, candidate: output, batches: [...toolBatches],
              canRevise, toolStopReason, signal,
            })),
          ]);
          if (decision === 'aborted' || signal.aborted) return abortedResult(timedOut, trace);
          if (round < maxRounds && input.control?.steering?.().length) {
            input.control.draftDiscarded?.('steering');
            continue;
          }
          if (decision.action === 'revise') {
            if (!canRevise) {
              return failure('max-rounds', 'REVIEW_LIMIT', 'no budget remains for a revised candidate', trace);
            }
            input.control?.draftDiscarded?.('revision');
            feedback = decision.feedback;
            continue;
          }
          if (decision.action === 'stop') {
            input.control?.draftDiscarded?.('stopped');
            output = { ...output, text: escapeToolText(decision.text) };
          }
          if (decision.action === 'reject') {
            input.control?.draftDiscarded?.('stopped');
            return failure('incomplete', decision.error.code, decision.error.message, trace);
          }
        }
        if (output.text) {
          head = (await session.append(
            head,
            assistantTextMessage(output.text),
            internalOptions(`assistant-final:${round}`),
          )).nodeId;
          trace.headNodeId = head;
        }
        return { status: 'completed', output, trace };
      }

      // 先提交调用节点，再以该节点关联每个工具意图和回执，供中途取消或崩溃后的恢复使用。
      const callMessage = assistantToolCallMessage(output.text, calls);
      const callNodeId = (await session.append(head, callMessage, internalOptions(`assistant-call:${round}`))).nodeId;
      head = callNodeId;
      trace.headNodeId = head;
      const results: ToolResult[] = [];
      let skippedCalls = 0;

      for (let index = 0; index < calls.length; index += 1) {
        if (signal.aborted) {
          for (const call of calls.slice(index)) results.push(cancelledResult(call));
          trace.headNodeId = (await session.append(
            head,
            toolResultsMessage(results),
            internalOptions(`tool-results:${round}`),
          )).nodeId;
          return abortedResult(timedOut, trace);
        }
        if (trace.toolCalls >= maxToolCalls) {
          for (const call of calls.slice(index)) results.push(await skipTool(call, head));
          skippedCalls = calls.length - index;
          trace.skippedToolCalls = (trace.skippedToolCalls ?? 0) + skippedCalls;
          break;
        }

        const call = calls[index];
        trace.toolCalls += 1;
        const cancellation = toolCancellation?.(registry, call.name);
        const toolEvent = { turnId: input.turnId, callId: call.callId, round, name: call.name };
        try {
          void Promise.resolve(input.onToolEvent?.({ ...toolEvent, type: 'tool_start' })).catch(() => undefined);
        } catch { /* Observers cannot affect execution. */ }
        const blocked = input.control?.beforeTool?.(call, callNodeId);
        let result: ToolResult;
        if (signal.aborted) result = cancelledResult(call);
        else if (cleanupUnknown && call.name === 'shell') result = unknownTool(call.callId);
        else if (blocked) result = { callId: call.callId, ok: false, error: blocked };
        else if (toolJournal) {
          const intent = localToolIntent(call, head);
          const key = operationKey(intent);
          if (uncertain.has(key)) result = unknownTool(call.callId);
          else {
            const receipt = await toolJournal.beginTool(intent);
            if (receipt.status === 'completed') result = receipt.result;
            else if (receipt.status === 'unknown') result = unknownTool(call.callId);
            else if (signal.aborted) {
              result = cancelledResult(call);
              await toolJournal.completeTool(intent.id, result);
            } else {
              result = await dispatch(call, head, cancellation);
              // Host-managed tools report partial and unknown effects themselves. A
              // plain cancellation from other tools gives no proof of what happened.
              if (!signal.aborted || cancellation === 'settle' || result.ok || result.error.code !== 'CANCELLED') {
                await toolJournal.completeTool(intent.id, result);
              } else result = unknownTool(call.callId);
            }
            retainUnknown(intent, result);
          }
        } else if (toolCancellation) {
          const intent = localToolIntent(call, head);
          result = uncertain.has(operationKey(intent)) ? unknownTool(call.callId) : await dispatch(call, head, cancellation);
          retainUnknown(intent, result);
        } else {
          result = await dispatch(call, head);
          if (call.name === 'shell') retainUnknown(localToolIntent(call, head), result);
        }
        try {
          void Promise.resolve(input.onToolEvent?.({
            ...toolEvent,
            type: 'tool_end',
            ...toolEventResult(call.name, result, cancellation === 'settle'),
          })).catch(() => undefined);
        } catch { /* Observers cannot affect execution. */ }
        results.push(result);

        if (signal.aborted) {
          for (const remaining of calls.slice(index + 1)) results.push(cancelledResult(remaining));
          trace.headNodeId = (await session.append(
            head,
            toolResultsMessage(results),
            internalOptions(`tool-results:${round}`),
          )).nodeId;
          return abortedResult(timedOut, trace);
        }
      }

      const resultMessage = toolResultsMessage(results);
      head = (await session.append(head, resultMessage, internalOptions(`tool-results:${round}`))).nodeId;
      trace.headNodeId = head;
      if (signal.aborted) return abortedResult(timedOut, trace);
      const batch = { round, nodeId: head, callNodeId, calls, results };
      if (input.control?.review) toolBatches.push(batch);
      input.control?.observeCommittedBatch?.(batch, { rounds: maxRounds - round, tools: maxToolCalls - trace.toolCalls });
      if (boundedExploration && round < maxRounds && (skippedCalls || trace.toolCalls >= maxToolCalls)) continue;
      if (progress && !skippedCalls) ({ stalled, reminder } = progress.observeBatch(calls, results));
      if (skippedCalls) {
        if (completeAfterToolLimit && !input.control?.review && round < maxRounds) {
          let final: ModelOutput | undefined;
          try {
            const response = await Promise.race([aborted, completeAfterToolLimit({
              messages: [...built.messages, callMessage, resultMessage], tools: [], model: modelId, signal,
            }, { calls, results, skippedCalls })]);
            if (response === 'aborted') return abortedResult(timedOut, trace);
            final = response;
            if (final?.text !== undefined) {
              final = { ...final, text: guardedToolText(final.text, final.finishReason === 'stop') };
            }
          } catch (error) {
            if (signal.aborted) return abortedResult(timedOut, trace);
            const code = error instanceof ModelRequestError ? error.code : 'MODEL_ERROR';
            return failure('model-error', code, safeMessage(error), trace);
          }
          if (signal.aborted) return abortedResult(timedOut, trace);
          if (final) {
            trace.modelRounds = round + 1;
            if (final.finishReason === 'cancelled') return { status: 'cancelled', trace };
            if (final.finishReason === 'error') {
              return failure('model-error', 'MODEL_ERROR', 'model finished with an error', trace);
            }
            if (final.finishReason === 'length') {
              return failure('truncated', 'TRUNCATED_OUTPUT', 'model output was truncated; tool calls were not executed', trace);
            }
            if (final.finishReason !== 'stop' || final.calls?.length) {
              return failure('model-error', 'PROTOCOL', 'the tool-free completion did not finish without tools', trace);
            }
            if (final.text) {
              trace.headNodeId = (await session.append(head, assistantTextMessage(final.text),
                internalOptions(`assistant-final:${round + 1}`))).nodeId;
            }
            return { status: 'completed', output: final, trace };
          }
        }
        return failure('tool-limit', 'TOOL_LIMIT', 'tool call budget exhausted', trace);
      }
      if (round === maxRounds) {
        return failure('max-rounds', 'MAX_ROUNDS', 'model round budget exhausted', trace);
      }
    }

    return failure('max-rounds', 'MAX_ROUNDS', 'model round budget exhausted', trace);
  } catch (error) {
    if (signal.aborted) return abortedResult(timedOut, trace);
    if (isContextOverflow(error)) {
      return failure('context-overflow', error.code, error.message, trace);
    }
    if (error instanceof HarnessError && error.code === 'SESSION_CONFLICT') {
      return failure('session-conflict', 'SESSION_CONFLICT', error.message, trace);
    }
    if (error instanceof HarnessError && error.code === 'SESSION_CORRUPTED') {
      return failure('session-corrupted', 'SESSION_CORRUPTED', error.message, trace);
    }
    return failure('internal-error', 'INTERNAL_ERROR', safeMessage(error), trace);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    input.signal.removeEventListener('abort', onAbort);
    if (abortWaiter) signal.removeEventListener('abort', abortWaiter);
  }
}

export function agentLoopPlugin(options: AgentLoopOptions): AgentPlugin {
  return {
    id: 'harness.agent-loop',
    requires: [ServiceName.model, ServiceName.session, ServiceName.tools, ServiceName.context],
    provides: [ServiceName.loop],
    setup(context) {
      const model = context.get(ServiceName.model) as ModelPort | undefined;
      const session = context.get(ServiceName.session) as SessionPort | undefined;
      const registry = context.get(ServiceName.tools) as ToolRegistry | undefined;
      const builder = context.get(ServiceName.context) as ContextBuilderPort | undefined;
      if (!model || !session || !registry || !builder) {
        throw new Error('agent loop requires the model, session, tools and context services');
      }
      if (!options.access || typeof options.access.assertAccess !== 'function') {
        throw new Error('agent loop requires a scope access port');
      }
      for (const tool of registry.list()) {
        assertSupportedToolSchema(tool.parameters, `tool "${tool.name}" parameters`);
      }
      const contextBudget: ContextBudget = { ...DEFAULT_CONTEXT_BUDGET, ...options.context };
      const loop: LoopPort = {
        run: input => {
          const snapshot = options.toolSnapshot?.() ?? registry;
          const blueprint = options.toolSnapshot ? {
            ...options.blueprint,
            profile: { ...options.blueprint.profile, tools: snapshot.list().map(tool => tool.name) },
          } : options.blueprint;
          return runAgentLoop(
            input,
            blueprint,
            options.access,
            contextBudget,
            model,
            session,
            snapshot,
            builder,
            options.onContext,
            options.transformHistory,
            options.recoveryAnchorNodeId,
            options.completeAfterToolLimit,
            options.toolJournal,
            options.boundedExploration,
            options.toolCancellation,
            options.requestGuidance,
            options.requestSupplement,
          );
        },
      };
      context.provide(ServiceName.loop, loop);
    },
  };
}
