import { randomUUID } from 'node:crypto';
import { isUnverifiedToolResult, ToolExecutionError } from '@ah/core';
import type { CommittedToolBatch, CompletionDecision, CompletionReview, ToolCall, ToolExecutionContext, TurnError, TurnOutcome } from '@ah/core';
import type { ExecutionToolSource, WriteReceipt } from '@ah/tools';
import { callKey, checkTest, testInvocation, toolEvidence } from './checks';
import { planningToolSource } from './tool-source';
import type { CheckResult, CompletionCheck, PlanCheck, PlanningNotice, TaskPlan, TaskResult } from './types';
import { validateChange } from './validation';
import { ResearchTaskControl, type ResearchTaskInputs } from '../tasks/research-task-control';

const MAX_REVISIONS = 2;
const writeNames = new Set(['write', 'edit', 'apply_patch']);

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (typeof value !== 'object' || value === null) return JSON.stringify(value) ?? 'null';
  return '{' + Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, child]) => JSON.stringify(key) + ':' + canonical(child)).join(',') + '}';
}

function operation(call: ToolCall): string {
  return call.name + ':' + canonical(call.arguments);
}

interface TurnPlan {
  turnId: string;
  revision: number;
  plan?: TaskPlan;
  result?: TaskResult;
  progress?: string;
  checks: CheckResult[];
  paths: Set<string>;
  committedWrites: Set<string>;
  changedCalls: Set<string>;
  writeAttempts: Map<string, string>;
  uncertainWrite: boolean;
  restored: readonly CommittedToolBatch[];
  userInputs: string[];
  completionRevised: boolean;
  research?: ResearchTaskControl;
  researchBatches: CommittedToolBatch[];
}

type Notify = (turnId: string, event: PlanningNotice) => void;

// 维护单回合计划及验收状态，从工具回执得出任务进度，并为有限的纠偏保留写入去重信息。
export class Planner {
  #current?: TurnPlan;
  #latest?: TaskPlan;
  #latestResult?: TaskResult;
  #notify?: Notify;
  constructor(private readonly completionCheck?: CompletionCheck, private readonly researchTask?: () => ResearchTaskInputs | undefined) {}

  setNotify(notify: Notify): void { this.#notify = notify; }

  reset(): void {
    this.#current = undefined;
    this.#latest = undefined;
    this.#latestResult = undefined;
  }

  // 恢复时验证计划版本连续，重建已生效写操作的意图，以免续跑时重复改变工作区。
  begin(turnId: string, restored: readonly CommittedToolBatch[] = [], userInputs: string[] = []): TaskPlan | undefined {
    this.#latest = undefined;
    this.#latestResult = undefined;
    const research = this.researchTask?.();
    const state: TurnPlan = this.#current = {
      turnId, revision: 0, checks: [], paths: new Set(), committedWrites: new Set(),
      changedCalls: new Set(), writeAttempts: new Map(), uncertainWrite: false, restored,
      userInputs, completionRevised: false, researchBatches: [...restored],
      ...(research && { research: new ResearchTaskControl(research) }),
    };
    for (const { call, result, callNodeId } of toolEvidence(restored)) {
      if (!result.ok) continue;
      if (call.name === 'todo_write') {
        const value = result.value as TaskPlan;
        if (!value || typeof value.taskId !== 'string' || value.version !== (state.plan?.version ?? 0) + 1 ||
            (state.plan && value.taskId !== state.plan.taskId)) {
          throw new ToolExecutionError('PLAN_INVALID', 'The persisted task plan cannot be restored');
        }
        state.plan = validateChange({ ...value, expectedVersion: value.version - 1 }, state.plan, value.taskId);
        this.#latest = state.plan;
      }
      if (writeNames.has(call.name)) {
        const receipt = result.value as WriteReceipt;
        if (receipt?.status === 'completed' || receipt?.status === 'partial') {
          state.writeAttempts.set(callKey(callNodeId, call.callId), operation(call));
          this.observeWrite(turnId, call.callId, callNodeId, receipt);
        }
      }
    }
    return structuredClone(state.plan);
  }

  researchGuidance(): string | undefined { return this.#current?.research?.guidance(); }

  committedBatch(batch: CommittedToolBatch, remaining: { rounds: number; tools: number }): void {
    const state = this.#current;
    if (!state?.research) return;
    state.researchBatches.push(batch);
    state.research.committed(toolEvidence(state.researchBatches), toolEvidence([batch]), batch.round, remaining);
    const artifact = state.research.acceptance()?.artifact;
    if (artifact) state.paths.add(artifact.file.path);
  }

  steer(text: string): void {
    this.#current?.userInputs.push(text);
  }

  plan(): TaskPlan | undefined { return structuredClone(this.#current ? this.#current.plan : this.#latest); }
  result(): TaskResult | undefined { return structuredClone(this.#latestResult); }
  taskId(turnId: string): string | undefined {
    return this.#current?.turnId === turnId ? this.#current.plan?.taskId : undefined;
  }

  source() {
    return planningToolSource(
      turnId => this.#current?.turnId === turnId ? structuredClone(this.#current.plan) : undefined,
      (change, context) => this.#write(change, context),
    );
  }

  #write(change: Parameters<typeof validateChange>[0], context: ToolExecutionContext): TaskPlan {
    const state = this.#current;
    if (!state || state.turnId !== context.turnId) {
      throw new ToolExecutionError('PLAN_UNAVAILABLE', 'Plan tools require an active owning turn');
    }
    context.signal.throwIfAborted();
    const plan = validateChange(change, state.plan, state.plan?.taskId ?? randomUUID());
    state.plan = plan;
    this.#latest = plan;
    this.#notify?.(context.turnId, { type: 'plan_updated', payload: { plan: structuredClone(plan) } });
    return structuredClone(plan);
  }

  observeWrite(turnId: string, callId: string, callNodeId: string | undefined, receipt: WriteReceipt): void {
    const state = this.#current;
    if (!state || state.turnId !== turnId) return;
    for (const change of receipt.changes) {
      if (change.beforeSha256 === change.afterSha256) continue;
      state.paths.add(change.path);
      if (!callNodeId) {
        state.uncertainWrite = true;
        continue;
      }
      const key = callKey(callNodeId, callId);
      state.changedCalls.add(key);
      const intent = state.writeAttempts.get(key);
      if (intent) state.committedWrites.add(intent);
    }
    if (receipt.failure?.state === 'unknown') state.uncertainWrite = true;
  }

  beforeTool(call: ToolCall, callNodeId: string): TurnError | undefined {
    const state = this.#current;
    if (!state || !writeNames.has(call.name)) return undefined;
    const intent = operation(call);
    if ((state.revision > 0 || state.restored.length > 0) && state.committedWrites.has(intent)) {
      return { code: 'WRITE_ALREADY_COMMITTED', message: 'A previous attempt already committed this exact write' };
    }
    state.writeAttempts.set(callKey(callNodeId, call.callId), intent);
    return undefined;
  }

  async review(candidate: CompletionReview, execution: ExecutionToolSource): Promise<CompletionDecision> {
    const state = this.#current;
    if (!state || state.turnId !== candidate.turnId) return { action: 'accept' };
    candidate.signal.throwIfAborted();
    const restored = toolEvidence(state.restored);
    const evidence = [...restored, ...toolEvidence(candidate.batches)];
    if (state.research) {
      const decision = state.research.review(evidence, candidate.round, candidate.candidate.text ?? '',
        candidate.canRevise && !restored.length);
      const acceptance = state.research.acceptance();
      if (acceptance?.artifact) state.paths.add(acceptance.artifact.file.path);
      if (decision.action === 'reject') {
        state.result = this.#makeResult(state, decision.error.code === 'RESEARCH_TASK_PARTIAL' ? 'partial' : 'blocked',
          decision.error.message.split('\n'));
        return decision;
      }
      if (decision.action === 'revise') {
        state.revision += 1;
        this.#notify?.(state.turnId, { type: 'plan_revised', payload: { revision: state.revision, reason: 'Open public research task checks' } });
        return decision;
      }
    }
    const completion = this.completionCheck?.({
      evidence, userInputs: state.userInputs, candidateText: candidate.candidate.text ?? '', toolStopReason: candidate.toolStopReason,
    });
    const coverage = completion?.openItems.length ? completion : undefined;
    const plan = state.plan;
    const laterCompleted = (call: ToolCall, index: number) => evidence.slice(index + 1).some(next =>
      next.result.ok && next.call.name === call.name && operation(next.call) === operation(call)
      && (!writeNames.has(call.name) || (next.result.value as Partial<WriteReceipt> | undefined)?.status === 'completed'));
    const refusal = evidence.some(({ call, result }, index) => !result.ok
      && /^(?:APPROVAL_|WORKSPACE_WRITE_UNTRUSTED$)/u.test(result.error.code) && !laterCompleted(call, index));
    const permissionBlocked = evidence.some(({ call, result }, index) => !result.ok
      && result.error.code === 'PERMISSION_PLAN_READ_ONLY' && !laterCompleted(call, index));
    const unknownExternal = evidence.some(({ result }) => isUnverifiedToolResult(result));
    const operationBlocked = state.uncertainWrite || unknownExternal || refusal || permissionBlocked;
    const inferred = new Map<string, PlanCheck>();
    const rejectedDirectories = new Map<string, CheckResult>();
    for (const { call, nodeId } of evidence) {
      const test = testInvocation(call);
      if (!test || !execution.testResult(test.command)) continue;
      if (test.cwd === undefined) {
        rejectedDirectories.set(test.command, {
          id: 'test-invalid-cwd:' + test.command, required: true, status: 'unknown',
          observation: 'The registered test was requested with an invalid working directory',
          refs: [nodeId, call.callId],
        });
        continue;
      }
      rejectedDirectories.delete(test.command);
      if (plan?.checks.some(check =>
        check.command === test.command && (check.cwd ?? '.') === test.cwd && check.required,
      )) continue;
      const id = 'test:' + test.command + (test.cwd === '.' ? '' : ':' + test.cwd);
      inferred.set(id, { id, kind: 'shell-test', ...test, required: true });
    }
    if (!plan && !inferred.size && !rejectedDirectories.size && !coverage && !operationBlocked) {
      if (state.research) state.result = this.#makeResult(state, 'completed', []);
      return { action: 'accept' };
    }
    const checks = await Promise.all([...plan?.checks ?? [], ...inferred.values()]
      .map(check => checkTest(check, evidence, state.changedCalls, restored.length, execution, candidate.signal)));
    candidate.signal.throwIfAborted();
    state.checks = [...checks, ...rejectedDirectories.values()];
    for (const check of state.checks) {
      this.#notify?.(state.turnId, { type: 'check_result', payload: { check: structuredClone(check) } });
    }
    const open = [
      ...(plan?.steps.filter(step => step.status !== 'done').map(step => step.title + ' (' + step.status + ')') ?? []),
      ...state.checks.filter(check => check.required && check.status !== 'passed')
        .map(check => check.id + ': ' + check.observation),
    ];
    if (state.uncertainWrite || unknownExternal) open.push('A previous operation could not be confirmed');
    if (refusal) open.push('An operation was not performed because explicit approval was not granted');
    if (permissionBlocked) open.push('A permission mode blocked an operation that has no subsequent successful result');
    const blocked = operationBlocked || plan?.steps.some(step => step.status === 'blocked');
    if (coverage) {
      // A resumed turn has no durable record of whether this corrective request already ran.
      if (candidate.canRevise && coverage.feedback && !state.completionRevised && !state.restored.length && !blocked) {
        state.completionRevised = true;
        // Preserve the planner's duplicate-write guard during correction.
        state.revision += 1;
        const planFeedback = open.length ? '\nUnresolved plan checks: ' + open.join('\n').slice(0, 900) : '';
        return { action: 'revise', feedback: coverage.feedback + planFeedback };
      }
      state.result = this.#makeResult(state, 'partial', [...coverage.openItems, ...open]);
      return { action: 'stop', text: [coverage.summary, ...open].join('\n') };
    }
    if (!open.length) {
      state.result = this.#makeResult(state, 'completed', []);
      return { action: 'accept' };
    }
    // 用计划步骤、验收观测和已变更路径表示可核验进展，避免用反复生成的答复延长纠偏。
    const progress = canonical([
      plan?.steps.map(step => [step.id, step.status]), state.checks.map(check => [check.id, check.status, check.observation]),
      [...state.paths].sort(),
    ]);
    const stalled = state.progress === progress;
    if (candidate.canRevise && state.revision < MAX_REVISIONS && !stalled && !blocked) {
      const feedback = ('The host has not accepted the candidate. Resolve these open checks using committed tool results. '
        + 'Do not repeat an already successful write.\n' + open.join('\n')).slice(0, 3_000);
      state.progress = progress;
      state.revision += 1;
      this.#notify?.(state.turnId, { type: 'plan_revised', payload: { revision: state.revision, reason: open[0] } });
      return { action: 'revise', feedback };
    }
    const hasProgress = state.paths.size > 0 || plan?.steps.some(step => step.status === 'done')
      || state.checks.some(check => check.status === 'passed');
    if (stalled) open.push('Automatic revision stopped after no new verification progress');
    state.result = this.#makeResult(state, hasProgress ? 'partial' : 'blocked', open);
    if (state.research) return { action: 'reject', error: {
      code: hasProgress ? 'RESEARCH_TASK_PARTIAL' : 'RESEARCH_TASK_BLOCKED', message: open.join('\n'),
    } };
    return {
      action: 'stop',
      text: (hasProgress ? 'Task partially complete. ' : 'Task blocked. ') + open.join('\n'),
    };
  }

  end(outcome: TurnOutcome): TaskResult | undefined {
    const state = this.#current;
    if (!state || !('turnId' in outcome) || state.turnId !== outcome.turnId) return;
    this.#current = undefined;
    if (!state.plan && !state.result && !state.research) return;
    let result = state.result;
    if (outcome.status === 'cancelled') {
      result = this.#makeResult(state, 'cancelled', ['The user cancelled the active turn']);
    } else if (outcome.status !== 'completed') {
      if (outcome.status !== 'incomplete' || !result) {
        result = this.#makeResult(state, state.paths.size ? 'partial' : 'failed', [outcome.error.message]);
      }
    } else if (!result) {
      result = this.#makeResult(state, 'blocked', ['No completion check confirmed the current task']);
    }
    this.#latestResult = result;
    return structuredClone(result);
  }

  #makeResult(state: TurnPlan, status: TaskResult['status'], openItems: readonly string[]): TaskResult {
    return { taskId: state.plan?.taskId ?? state.turnId, status, checks: state.checks, artifacts: [...state.paths], openItems };
  }
}
