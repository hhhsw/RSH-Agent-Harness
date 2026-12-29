import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SystemBStore } from '../../packages/memory/dist/index.js';
import { createWorkspacePolicy } from '../../packages/workspace/dist/index.js';
import { LocalResearchEvidence, ResearchEvidenceStore } from '../../packages/agent/dist/research/index.js';
import { ResearchTaskWorkflow, TaskStore, researchTaskValidator } from '../../packages/agent/dist/tasks/index.js';

const report = (name, value, split = 'holdout') => [
  '# ' + name,
  '',
  '| Metric | Value | Unit | Dataset | Dataset Version | Split | Setting |',
  '| --- | --- | --- | --- | --- | --- | --- |',
  `| Accuracy | ${value} | % | RSH-1 | 1 | ${split} | single trial |`,
  '',
].join('\n');
const live = () => new AbortController().signal;

// 只替换一边的报告，借另一边依赖作为对照，验证失效传播范围精确到来源。
test('report replacement invalidates exactly dependent task checks and System B memories across reopened sessions', async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'ah-task-research-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'project');
  await mkdir(root);
  const leftPath = 'a.md';
  const rightPath = 'b.md';
  await writeFile(join(root, leftPath), report('Experiment A', '80.1'));
  await writeFile(join(root, rightPath), report('Experiment B', '85.3'));
  const policy = await createWorkspacePolicy({ root });
  const open = session => {
    const tasks = new TaskStore(join(temp, 'tasks.sqlite'), {
      scope: 'project', validators: { program: { 'research-comparison': researchTaskValidator } },
    });
    const evidence = new ResearchEvidenceStore(join(temp, 'evidence.sqlite'), root);
    const memory = new SystemBStore({ directory: join(temp, 'memory'), project: root, principal: 'principal', session });
    const workflow = new ResearchTaskWorkflow({
      tasks, memory, research: new LocalResearchEvidence(policy, evidence), actor: 'host', scope: 'project',
    });
    return { tasks, evidence, memory, workflow, close: () => { tasks.close(); evidence.close(); memory.close(); } };
  };
  const first = open('session-first');
  let oldClaim;
  let bVersion;
  let memoryId;
  let sourceOnlyMemoryId;
  let stableMemoryId;
  let pendingMemoryOperation;
  let bSource;
  try {
    first.workflow.startComparison({ taskId: 'comparison', leftPath, rightPath, metric: 'accuracy' });
    const evaluated = await first.workflow.compare({ taskId: 'comparison', operationId: 'initial' }, live());
    assert.equal(evaluated.evaluation.result.status, 'completed');
    assert.deepEqual(evaluated.comparison.outcome.kind, 'ranked');
    assert.equal(evaluated.comparison.outcome.difference, '5.2');
    bVersion = evaluated.comparison.reports[1].citation.version.id;
    oldClaim = evaluated.comparison.outcome.claimId;
    const sources = await first.workflow.memorySources('comparison', live());
    const ranking = sources.find(source => source.id === oldClaim);
    const stable = sources.find(source => source.id === evaluated.comparison.reports[0].claimId);
    bSource = sources.find(source => source.id === evaluated.comparison.reports[1].claimId);
    const stalePending = first.memory.record({
      operation: 'pending-b-only', requestId: 'retain', scope: 'project', actor: 'memory-extractor',
      candidate: { type: 'finding', confidence: 'fact', text: bSource.text,
        sourceIds: [bSource.id], evidenceIds: [bSource.id] },
      sources: [bSource],
    });
    assert.equal(stalePending.decision, 'pending');
    pendingMemoryOperation = stalePending.operation;
    const pending = first.memory.record({
      operation: 'report-finding', requestId: 'retain', scope: 'project', actor: 'memory-extractor',
      candidate: { type: 'finding', confidence: 'fact', text: ranking.text, sourceIds: [ranking.id], evidenceIds: [ranking.id] },
      sources,
    });
    assert.equal(pending.decision, 'pending');
    const reviewed = first.memory.reviewPending({
      operation: 'confirmed-by-reviewer', requestId: 'review', scope: 'project', actor: 'reviewer',
      pendingOperation: pending.operation, checkId: 'compare-conditions', decision: 'approve', evidence: [ranking],
    });
    assert.equal(reviewed.decision, 'committed');
    memoryId = reviewed.entryId;
    assert.equal(first.memory.get('project', memoryId).verification, 'supported');
    const sourceOnly = first.memory.record({
      operation: 'ranking-note', requestId: 'retain', scope: 'project', actor: 'memory-extractor',
      candidate: { type: 'experiment', confidence: 'fact', text: 'Report B originally showed higher accuracy',
        sourceIds: [ranking.id] },
      sources,
    });
    sourceOnlyMemoryId = sourceOnly.entryId;
    assert.equal(first.memory.get('project', sourceOnlyMemoryId).verification, 'unverified');
    const retained = first.memory.record({
      operation: 'report-a', requestId: 'retain', scope: 'project', actor: 'memory-extractor',
      candidate: { type: 'experiment', confidence: 'fact', text: stable.text, sourceIds: [stable.id], evidenceIds: [stable.id] },
      sources,
    });
    assert.equal(retained.decision, 'committed');
    stableMemoryId = retained.entryId;
    const initialProjection = await first.workflow.projectMemory({ scopes: ['project'] }, live());
    assert.ok(initialProjection.entries.some(entry => entry.id === memoryId));
  } finally { first.close(); }

  const second = open('session-second');
  try {
    await writeFile(join(root, rightPath), report('Experiment B revised', '86.0', 'cross-validation'));
    const projection = await second.workflow.projectMemory({ scopes: ['project'] }, live());
    assert.equal(second.memory.get('project', memoryId).state, 'invalidated');
    assert.equal(second.memory.get('project', memoryId).verification, 'needs-review');
    assert.equal(second.memory.get('project', sourceOnlyMemoryId).state, 'invalidated');
    assert.equal(second.memory.get('project', stableMemoryId).state, 'active');
    assert.deepEqual(projection.entries.map(entry => entry.id), [stableMemoryId]);
    assert.doesNotMatch(projection.text, /85\.3|higher accuracy/u);
    const lateReview = second.memory.reviewPending({
      operation: 'stale-review', requestId: 'review', scope: 'project', actor: 'reviewer',
      pendingOperation: pendingMemoryOperation, checkId: 'right-report', decision: 'approve', evidence: [bSource],
    });
    assert.equal(lateReview.decision, 'rejected');
    const lateCandidate = second.memory.record({
      operation: 'late-extraction', requestId: 'retain', scope: 'project', actor: 'memory-extractor',
      candidate: { type: 'experiment', confidence: 'fact', text: bSource.text,
        sourceIds: [bSource.id], evidenceIds: [bSource.id] },
      sources: [bSource],
    });
    assert.equal(lateCandidate.decision, 'rejected');
    assert.equal(second.evidence.getClaim(oldClaim).status, 'pending-recheck');
    assert.equal(second.evidence.getVersion(bVersion).text, report('Experiment B', '85.3'));
    assert.equal(second.tasks.get('comparison').status, 'partial');
    assert.deepEqual(second.tasks.get('comparison').result.checks.map(check => check.status), ['passed', 'unknown', 'unknown']);
    const replay = await second.workflow.compare({ taskId: 'comparison', operationId: 'initial' }, live());
    assert.equal(replay.comparison, undefined);
    assert.equal(second.tasks.receipts('comparison').length, 1);
    const revised = await second.workflow.compare({ taskId: 'comparison', operationId: 'revision' }, live());
    assert.equal(revised.evaluation.result.status, 'completed');
    assert.equal(revised.comparison.outcome.kind, 'incomparable');
    assert.deepEqual(revised.comparison.outcome.differences, ['split']);
    assert.equal(second.tasks.assessments('comparison').filter(item => item.result.status === 'completed').length, 2);
    assert.equal((await second.workflow.refresh(live())).memories.length, 0);
  } finally { second.close(); }
});

test('comparison results exclude stale rankings on dispatch and receipt reuse, and stopped research can be reconciled', async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'ah-task-recovery-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'project');
  await mkdir(root);
  const leftPath = 'a.md';
  const rightPath = 'b.md';
  const fullRight = join(root, rightPath);
  await writeFile(join(root, leftPath), report('Experiment A', '80.1'));
  await writeFile(fullRight, report('Experiment B', '85.3'));
  const policy = await createWorkspacePolicy({ root });
  const tasks = new TaskStore(':memory:', { scope: 'project', validators: { program: { 'research-comparison': researchTaskValidator } } });
  const evidence = new ResearchEvidenceStore(':memory:', root);
  const memory = new SystemBStore({ directory: join(temp, 'memory'), project: root, principal: 'principal' });
  t.after(() => { memory.close(); evidence.close(); tasks.close(); });

  let replaceOnRefresh = 2;
  let refreshes = 0;
  let executions = 0;
  let transientFailure = false;
  class ControlledResearch extends LocalResearchEvidence {
    async refreshSources(signal) {
      if (++refreshes === replaceOnRefresh) await writeFile(fullRight, report('Experiment B revised', '86.0', 'all-data'));
      return super.refreshSources(signal);
    }
    async compareReports(input, signal) {
      executions++;
      if (transientFailure) throw new Error('Transient report read failure');
      return super.compareReports(input, signal);
    }
  }
  const workflow = new ResearchTaskWorkflow({
    tasks, memory, research: new ControlledResearch(policy, evidence), actor: 'host', scope: 'project',
  });
  workflow.startComparison({ taskId: 'dispatch', leftPath, rightPath, metric: 'accuracy' });
  const dispatched = await workflow.compare({ taskId: 'dispatch', operationId: 'initial' }, live());
  assert.equal(dispatched.evaluation.result.status, 'partial');
  assert.equal(dispatched.comparison, undefined);
  assert.equal(tasks.receipts('dispatch')[0].value.comparison.outcome.kind, 'ranked');

  await writeFile(fullRight, report('Experiment B', '85.3'));
  workflow.startComparison({ taskId: 'reuse', leftPath, rightPath, metric: 'accuracy' });
  const reusable = await workflow.compare({ taskId: 'reuse', operationId: 'initial' }, live());
  assert.equal(reusable.comparison.outcome.kind, 'ranked');
  replaceOnRefresh = refreshes + 2;
  const reused = await workflow.compare({ taskId: 'reuse', operationId: 'initial' }, live());
  assert.equal(reused.evaluation.result.status, 'partial');
  assert.equal(reused.comparison, undefined);
  assert.equal(executions, 2);

  workflow.startComparison({ taskId: 'recover', leftPath, rightPath, metric: 'accuracy' });
  transientFailure = true;
  await assert.rejects(workflow.compare({ taskId: 'recover', operationId: 'stopped' }, live()), /Transient/u);
  transientFailure = false;
  const blocked = await workflow.compare({ taskId: 'recover', operationId: 'new-call-id' }, live());
  assert.equal(blocked.evaluation.result.status, 'blocked');
  assert.equal(executions, 3);
  const retry = { taskId: 'recover', previousOperationId: 'stopped', operationId: 'recovered', previousExecutionStopped: true };
  const recovered = await workflow.reconcileComparison(retry, live());
  assert.equal(recovered.evaluation.result.status, 'completed');
  assert.equal(executions, 4);
  assert.equal((await workflow.reconcileComparison(retry, live())).evaluation.result.status, 'completed');
  assert.equal(executions, 4);
});
