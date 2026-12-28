import { join } from 'node:path';
import { ToolExecutionError } from '@ah/core';
import { SystemBStore } from '@ah/memory';
import { createWorkspacePolicy, WorkspaceError } from '@ah/workspace';
import {
  LocalResearchEvidence, ResearchEvidenceStore, ResearchTaskWorkflow, TaskStore, researchTaskValidator,
} from '@ah/agent';
import { compareTool, comparisonText } from './demo-model.mjs';
import { hash, reports } from './storage.mjs';

export const researchSourceId = 'rsh.research-host';
const taskId = 'research-accuracy';
const scope = 'project';
const scopeList = [scope];
const args = { leftPath: 'report-a.md', rightPath: 'report-b.md', metric: 'accuracy' };
const defaultSignal = () => new AbortController().signal;
const comparisonIntentPrefix = 'research-compare:';
const stoppedComparisonReason = 'Stopped comparison reconciled by the host';

export function safeReceipt(receipt) {
  const { operation, requestId, candidateId, decision, reason, entryId, affectedIds, reviewedOperation, checkId, at } = receipt;
  return { operation, requestId, candidateId, decision, reason, entryId, affectedIds, reviewedOperation, checkId, at };
}

export async function openResearch(base, workspace) {
  const policy = await createWorkspacePolicy({ root: workspace });
  const memoryDirectory = join(base, 'system-b');
  const memory = new SystemBStore({ directory: memoryDirectory, project: workspace, principal: 'local' });
  let tasks;
  let evidence;
  try {
    tasks = new TaskStore(join(base, 'tasks.sqlite'), { scope, validators: { program: { 'research-comparison': researchTaskValidator } } });
    evidence = new ResearchEvidenceStore(join(base, 'evidence.sqlite'), workspace);
  } catch (error) {
    tasks?.close();
    memory.close();
    throw error;
  }
  const workflow = new ResearchTaskWorkflow({
    tasks, memory, research: new LocalResearchEvidence(policy, evidence), actor: 'host', scope,
  });
  function recoveryForComparison() {
    if (!tasks.get(taskId)) return;
    const receipts = tasks.receipts(taskId);
    const unsettled = receipts.filter(receipt => receipt.status === 'unknown' || receipt.status === 'in-flight');
    if (unsettled.length) {
      const prior = unsettled[0];
      if (unsettled.length !== 1 || !prior.intent.startsWith(comparisonIntentPrefix)) {
        throw new ToolExecutionError('RESEARCH_RECONCILE', 'Unsettled operations cannot be reconciled by this comparison');
      }
      return prior;
    }
    // A crash can occur after the prior receipt is marked stopped and before its recovery is registered.
    const recent = receipts.at(-1);
    if (recent?.intent.startsWith(comparisonIntentPrefix) && recent.status === 'failed' &&
        recent.reason === stoppedComparisonReason) return recent;
  }

  const compare = async (policy, context) => {
    const prior = recoveryForComparison();
    const plan = { ...args, previousOperationId: prior?.operationId };
    const action = {
      tool: compareTool,
      source: researchSourceId,
      targets: reports.map(report => report.path),
      summary: prior
        ? '对账并重新核查：确认上一轮比较已停止，结算未确认的比较回执，再读取实验 A 与 B 的当前版本并记录检查结果。'
        : '读取实验 A 与 B 的 Markdown 表格，并保存带版本引用的准确率比较和检查结果。',
      operationDigest: hash(JSON.stringify(plan)),
    };
    try {
      const permit = await policy.approve(action, context, context.signal);
      const current = recoveryForComparison();
      if (current?.operationId !== prior?.operationId || current?.status !== prior?.status) {
        throw new ToolExecutionError('RESEARCH_RECONCILE', 'Comparison recovery changed while awaiting approval');
      }
      permit.consume(action, context);
    } catch (error) {
      if (error instanceof WorkspaceError) throw new ToolExecutionError(error.code, error.message);
      throw error;
    }
    if (!tasks.get(taskId)) workflow.startComparison({ ...args, taskId });
    const operation = { taskId, operationId: hash(JSON.stringify([
      context.sessionId, context.turnId, context.callNodeId ?? context.callId,
    ])) };
    const result = prior
      ? await workflow.reconcileComparison({
        ...operation, previousOperationId: prior.operationId, previousExecutionStopped: true,
      }, context.signal)
      : await workflow.compare(operation, context.signal);
    if (!result.comparison && result.evaluation.result.status !== 'completed') {
      throw new ToolExecutionError('RESEARCH_RECONCILE', 'Comparison evidence requires reconciliation');
    }
    const comparison = result.comparison;
    return {
      summary: comparisonText(comparison),
      taskStatus: result.task.status,
      measurements: comparison?.reports.map(report => report.status === 'verified' ? {
        path: report.path, measurement: report.measurement, row: report.citation.rowLine,
        version: report.citation.version.id,
      } : { path: report.path, issue: report.issue }),
      claimIds: comparison?.claimIds,
    };
  };
  // The research host holds the exclusive data lease until all SDK sessions finish disposing.
  // This guard also excludes a second comparison call within the same model turn.
  let comparisonActive = false;
  const operation = async (policy, context) => {
    if (comparisonActive) throw new ToolExecutionError('RESEARCH_COMPARISON_BUSY', 'A report comparison is already active');
    comparisonActive = true;
    try { return await compare(policy, context); }
    finally { comparisonActive = false; }
  };
  const refresh = (signal = defaultSignal()) => workflow.refresh(signal);
  const audit = () => memory.audit(scope);
  const readEntries = records => [...new Set(records.flatMap(record => [record.entryId, ...record.affectedIds ?? []]).filter(Boolean))]
    .flatMap(id => {
      const entry = memory.get(scope, id);
      if (!entry) return [];
      const { text, type, state, verification, previousId, nextId, sources, updatedAt } = entry;
      return [{ id, text, type, state, verification, previousId, nextId, sources, updatedAt }];
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const memoryView = projectionEvent => {
    try {
      const records = audit();
      const entries = readEntries(records);
      // The event names the items actually given to the main model. Report their status as of this snapshot.
      const included = projectionEvent?.payload?.selected ?? [];
      const projection = projectionEvent ? {
        entries: entries.filter(entry => included.includes(entry.id)),
        availableChars: projectionEvent.payload.availableChars,
        degraded: projectionEvent.payload.degraded ?? [],
        omitted: projectionEvent.payload.omitted ?? [],
      } : undefined;
      return { entries, receipts: records.slice(-100).map(safeReceipt), projection };
    } catch {
      return { entries: [], receipts: [], degraded: ['project:unavailable'] };
    }
  };

  return {
    memoryDirectory,
    scopes: scopeList,
    refresh,
    async authorizeExtraction(proposal, signal) {
      if (!['retain', 'correct'].includes(proposal.purpose)) return;
      const task = tasks.get(taskId);
      if (task?.status !== 'completed') return;
      const sources = await workflow.memorySources(taskId, signal);
      // Only the checked comparison claim is retained; per-report observations remain in the evidence store.
      const claim = task.result?.checks.find(check => check.id === 'compare-conditions')?.refs[0];
      const selected = sources.filter(source => source.id === claim);
      if (!selected.length) return;
      if (proposal.purpose === 'retain') return { scope, sources: selected };
      const correction = readEntries(audit()).find(entry =>
        entry.state === 'invalidated' && entry.type === 'experiment' && entry.sources.some(source => source.task === taskId));
      if (!correction) return;
      const target = memory.get(scope, correction.id);
      return { scope, sources: selected, corrects: { id: target.id, digest: target.digest } };
    },
    toolSource(workspacePolicy) {
      return {
        id: researchSourceId, version: '1',
        permission: () => 'managed',
        async list(signal) {
          signal.throwIfAborted();
          return [{
            name: compareTool,
            description: 'Compare accuracy in the two host-selected local reports. Requires user approval, saves cited evidence, and runs three checks.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
            execute: (_args, context) => operation(workspacePolicy, context),
          }];
        },
        async dispose() {},
      };
    },
    view() {
      const task = tasks.get(taskId);
      const heads = new Set(evidence.currentVersions().map(version => version.id));
      const comparisons = task ? [...tasks.receipts(taskId)].reverse().flatMap(receipt => {
        const comparison = receipt.value?.comparison;
        if (!comparison) return [];
        const reports = comparison.reports.map(report => {
          if (!report.citation) return report;
          const version = report.citation.version;
          return { ...report, citation: { ...report.citation, version: { ...version, current: heads.has(version.id) } } };
        });
        return [{
          operationId: receipt.operationId, comparison: { ...comparison, reports },
          current: !comparison.claimIds.some(id => task.invalidEvidence.includes(id)) &&
            reports.every(report => !report.citation || report.citation.version.current),
        }];
      }) : [];
      const versions = new Map(evidence.currentVersions().map(version => [version.id, version]));
      for (const { comparison } of comparisons) {
        for (const report of comparison.reports) {
          if (report.citation) versions.set(report.citation.version.id, report.citation.version);
        }
      }
      return {
        task, comparisons: comparisons.slice(0, 24), versions: [...versions.values()],
        operations: task ? tasks.receipts(taskId).slice(-24).map(({ operationId, intent, status, reason, evidenceIds }) => ({
          operationId, intent, status, reason, evidenceIds,
        })) : [],
      };
    },
    memoryView,
    getVersion: id => evidence.getVersion(id),
    close() { tasks.close(); evidence.close(); memory.close(); },
  };
}
