import { createHash } from 'node:crypto';
import { ToolExecutionError } from '@ah/core';
import type { SystemBProjection, SystemBReceipt, SystemBScope, SystemBSource, SystemBStore } from '@ah/memory';
import type { LocalResearchEvidence, ResearchComparisonInput, ResearchComparisonResult, ResearchSourceRefresh } from '../research';
import { reportPath } from '../research/report-reader';
import type { TaskStore } from './store';
import type { TaskEvaluation, TaskSnapshot, TaskValidator } from './types';

const checkIds = ['left-report', 'right-report', 'compare-conditions'] as const;
const comparisonOperation = 'research-compare:';
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

interface ComparisonReceipt {
  readonly taskVersion: number;
  readonly comparison: ResearchComparisonResult;
}

// 从当前任务版本的比较回执核对验收结果，引用还必须出现在该回执的证据清单中。
export const researchTaskValidator: TaskValidator = ({ task, check, receipts }) => {
  const evaluated = [...receipts].reverse().find(receipt => receipt.intent.startsWith(comparisonOperation) &&
    receipt.status === 'committed' && (receipt.value as ComparisonReceipt | undefined)?.taskVersion === task.requirements.version);
  const comparison = (evaluated?.value as ComparisonReceipt | undefined)?.comparison;
  const result = comparison?.checks.find(item => item.id === check.id);
  if (!result || !evaluated) return { status: 'unknown', observation: 'No comparison receipt for this task version', refs: [] };
  const refs = result.refs.filter(ref => evaluated.evidenceIds.includes(ref));
  if (refs.some(ref => task.invalidEvidence.includes(ref))) {
    return { status: 'unknown', observation: 'A report source changed', refs: [] };
  }
  return { status: result.status, observation: result.observation, refs };
};

export interface ResearchWorkflowRefresh extends ResearchSourceRefresh {
  readonly tasks: readonly TaskSnapshot[];
  readonly memories: readonly SystemBReceipt[];
}

export interface ResearchTaskEvaluation {
  readonly task: TaskSnapshot;
  readonly evaluation: TaskEvaluation;
  readonly comparison?: ResearchComparisonResult;
}

// 串接科研来源刷新、任务验收与受治理记忆。来源变化沿依赖传递到任务和记忆投影。
export class ResearchTaskWorkflow {
  private readonly tasks: TaskStore;
  private readonly research: LocalResearchEvidence;
  private readonly memory: SystemBStore;
  private readonly actor: string;
  private readonly scope: SystemBScope;

  constructor(options: {
    readonly tasks: TaskStore;
    readonly research: LocalResearchEvidence;
    readonly memory: SystemBStore;
    readonly actor: string;
    readonly scope: SystemBScope;
  }) {
    this.tasks = options.tasks;
    this.research = options.research;
    this.memory = options.memory;
    this.actor = options.actor;
    this.scope = options.scope;
    if (options.memory.binding.project !== options.research.policy.root) {
      throw new Error('System B and research evidence must belong to the same workspace');
    }
    this.memory.authorizeScope(this.scope);
  }

  startComparison(input: ResearchComparisonInput & { readonly taskId: string; readonly constraints?: readonly string[] }): TaskSnapshot {
    return this.tasks.create({
      id: input.taskId, goal: 'Compare the selected reports on ' + input.metric,
      constraints: [
        ...input.constraints ?? [],
        'Report measurements with exact source citations. Rank only comparable accuracy measurements.',
      ],
      parameters: { leftPath: input.leftPath, rightPath: input.rightPath, metric: input.metric },
      checks: [...checkIds.map(id => ({
        id, kind: 'program', validator: 'research-comparison', required: true,
        instruction: id === 'compare-conditions' ? 'Verify the comparison conditions and conclusion' : 'Verify the original table row',
      } as const)), ...(input.constraints?.length ? [{
        id: 'research-user-constraints', kind: 'human', validator: 'research-constraints', required: true,
        instruction: 'Confirm the additional user constraints against the comparison and its evidence',
      } as const] : [])],
    });
  }

  /**
   * The requested scopes must be authorized on the configured System B binding.
   * Invalidation retires the claim version even if extraction has not committed a memory.
   */
  async refresh(signal: AbortSignal, scopes: readonly SystemBScope[] = [this.scope]): Promise<ResearchWorkflowRefresh> {
    const refreshed = await this.research.refreshSources(signal);
    const tasks = this.tasks.invalidateEvidence(refreshed.invalidatedClaimIds);
    const memories: SystemBReceipt[] = [];
    for (const scope of new Set(scopes)) {
      this.memory.authorizeScope(scope);
      for (const id of refreshed.invalidatedClaimIds) {
        signal.throwIfAborted();
        const operation = 'research-invalidate:' + id;
        if (this.memory.receipt(scope, operation)) continue;
        memories.push(this.memory.invalidateEvidence({
          scope, operation, requestId: 'research-source:' + id, actor: this.actor, evidenceId: id, version: id, signal,
        }));
      }
    }
    return { ...refreshed, tasks, memories };
  }

  async projectMemory(
    input: { readonly scopes: readonly SystemBScope[]; readonly query?: string; readonly budget?: number },
    signal: AbortSignal,
  ): Promise<SystemBProjection> {
    const refreshed = await this.refresh(signal, input.scopes);
    signal.throwIfAborted();
    const projection = this.memory.project(input);
    const stale = new Set(refreshed.invalidatedClaimIds);
    if (projection.entries.some(entry => entry.sources.some(source => stale.has(source.id)))) {
      throw new ToolExecutionError('RESEARCH_MEMORY_STALE', 'A memory source changed during projection. Reconcile the affected memory');
    }
    return projection;
  }

  /** Prepares currently checked sources for a separately authorized extraction or review. */
  async memorySources(taskId: string, signal: AbortSignal): Promise<readonly SystemBSource[]> {
    await this.refresh(signal);
    const task = this.tasks.get(taskId);
    if (!task || task.status === 'failed' || task.status === 'cancelled') return [];
    const refs = new Set(task.result?.checks.filter(check => check.status === 'passed').flatMap(check => check.refs));
    return [...refs].flatMap(id => {
      const claim = this.research.store.getClaim(id);
      return claim?.status === 'supported' ? [{ id, version: id, task: taskId, text: claim.text }] : [];
    });
  }

  async compare(input: { readonly taskId: string; readonly operationId: string }, signal: AbortSignal): Promise<ResearchTaskEvaluation> {
    return this.compareWithIntent(input, signal);
  }

  /** Host-only retry of a stopped report comparison. This path never dispatches general task operations. */
  async reconcileComparison(input: {
    readonly taskId: string;
    readonly previousOperationId: string;
    readonly operationId: string;
    readonly previousExecutionStopped: true;
  }, signal: AbortSignal): Promise<ResearchTaskEvaluation> {
    signal.throwIfAborted();
    const prior = this.tasks.receipts(input.taskId).find(receipt => receipt.operationId === input.previousOperationId);
    const resolvedReason = 'Stopped comparison reconciled by the host';
    if (!input.previousExecutionStopped || !prior?.intent.startsWith(comparisonOperation) ||
        input.operationId === prior.operationId ||
        !(prior.status === 'unknown' || prior.status === 'in-flight' || prior.status === 'failed' && prior.reason === resolvedReason)) {
      throw new ToolExecutionError('RESEARCH_RECONCILIATION_DENIED', 'Only a stopped report comparison can be reconciled');
    }
    this.tasks.recordReceipt(input.taskId, { operationId: prior.operationId, status: 'failed', reason: resolvedReason });
    const recoveryIntent = comparisonOperation + hash(['reconcile', prior.operationId]);
    return this.compareWithIntent(input, signal, recoveryIntent);
  }

  private async compareWithIntent(
    input: { readonly taskId: string; readonly operationId: string }, signal: AbortSignal, recoveryIntent?: string,
  ): Promise<ResearchTaskEvaluation> {
    const { taskId, operationId } = input;
    const refresh = await this.refresh(signal);
    const task = this.tasks.get(taskId);
    const parameters = task?.requirements.parameters;
    if (!task || !parameters?.leftPath || !parameters.rightPath || !parameters.metric ||
        !checkIds.every(id => task.requirements.checks.some(check => check.id === id && check.validator === 'research-comparison'))) {
      throw new ToolExecutionError('RESEARCH_TASK_NOT_FOUND', 'A report comparison task is required');
    }
    const receipts = this.tasks.receipts(taskId);
    const version = task.requirements.version;
    const leftPath = reportPath(this.research.policy, parameters.leftPath);
    const rightPath = reportPath(this.research.policy, parameters.rightPath);
    const previous = receipts.find(receipt => receipt.operationId === operationId)
      ?? receipts.find(receipt => receipt.intent.startsWith(comparisonOperation) && ['in-flight', 'unknown'].includes(receipt.status))
      ?? (task.status === 'completed' ? [...receipts].reverse().find(receipt => receipt.intent.startsWith(comparisonOperation) &&
        receipt.status === 'committed' && (receipt.value as ComparisonReceipt | undefined)?.taskVersion === version) : undefined);
    const intent = previous?.intent ?? recoveryIntent ?? comparisonOperation + hash([
      version, parameters, refresh.versions.filter(source => source.path === leftPath || source.path === rightPath),
    ]);
    signal.throwIfAborted();
    // 将语义意图绑定到任务版本及观察到的材料版本，先登记再比较，重复请求只使用可信回执或进入对账。
    const decision = this.tasks.beginOperation(taskId, operationId, intent, version);
    let comparison: ResearchComparisonResult | undefined;
    if (decision.action === 'dispatch') {
      try {
        comparison = await this.research.compareReports({
          leftPath, rightPath, metric: parameters.metric,
        }, signal);
      } catch (cause) {
        this.tasks.recordReceipt(taskId, { operationId, status: 'unknown', reason: 'Research operation requires reconciliation' });
        throw cause;
      }
      this.tasks.recordReceipt(taskId, {
        operationId, status: 'committed', evidenceIds: comparison.claimIds, value: { taskVersion: version, comparison },
      });
    } else if (decision.action === 'reuse' && decision.receipt.status === 'committed') {
      const previous = decision.receipt.value as ComparisonReceipt | undefined;
      if (decision.receipt.taskVersion === version && previous?.taskVersion === version) {
        comparison = previous.comparison;
      }
    }
    if (comparison) {
      const updated = await this.refresh(signal);
      if (comparison.claimIds.some(id => updated.invalidatedClaimIds.includes(id))) comparison = undefined;
    }
    const evaluation = await this.tasks.evaluate(taskId, { candidate: '', signal });
    const latest = this.tasks.get(taskId)!;
    if (latest.requirements.version !== version || latest.status === 'cancelled' || latest.status === 'failed' ||
        comparison?.claimIds.some(id => latest.invalidEvidence.includes(id) || this.research.store.getClaim(id)?.status !== 'supported')) {
      comparison = undefined;
    }
    return { task: latest, evaluation, comparison };
  }
}
