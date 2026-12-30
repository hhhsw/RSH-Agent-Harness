import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readRows, runTrial } from '../../evaluations/e2e/driver.mjs';
import { formal5ScriptedStep } from '../../evaluations/e2e/formal5-fixtures.mjs';
import { createGrader } from '../../evaluations/e2e/grader.mjs';
import { deepseekModels } from '../../evaluations/e2e/provider.mjs';
import { executeOfflineBatch } from '../../evaluations/e2e/r45-batch.mjs';
import { loadTasks } from '../../evaluations/e2e/tasks.mjs';

const tasks = await loadTasks({ protocol: 5 });
const model = 'deepseek-flash';
const grade = createGrader({ protocol: 5 });
const docker = process.env.RSH_E2E_DOCKER_TEST === '1';
const records = (trace, type) => trace.filter(event => event.type === type).flatMap(event => event.records);
const ends = trace => trace.filter(event => event.type === 'phase_end').map(event => event.result);

async function rehearsal(t, selections) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'formal5-fixtures-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const jobs = selections.map(([task, arm], i) => ({ id: task + '-' + arm, task, arm, model, repeat: 1,
    protocol: 5, phases: tasks.find(spec => spec.id === task).phases.length, pair: task, order: i + 1 }));
  const manifest = { jobs, rates: deepseekModels, capNanodollars: 2_000_000_000 };
  const summary = await executeOfflineBatch({ directory, manifest, sideFor: () => ({ runTrial, grade, tasks }),
    script: formal5ScriptedStep, signal: new AbortController().signal });
  assert.equal(summary.recorded, jobs.length);
  assert.equal(summary.phasesRecorded, jobs.reduce((sum, job) => sum + job.phases, 0));
  assert.equal(summary.actualCostUsd, 0);
  assert.equal(summary.externalRequests, 0);
  assert.equal(summary.budget.pending, 0);
  const trials = await Promise.all(jobs.map(async job => {
    const unit = join(directory, job.id);
    return [job.id, { trace: await readRows(join(unit, 'trace.jsonl')),
      result: JSON.parse(await readFile(join(unit, 'result.json'), 'utf8')) }];
  }));
  t.diagnostic(JSON.stringify({ trials: summary.recorded, phases: summary.phasesRecorded,
    dispatched: summary.budget.dispatches, simulatedNanodollars: summary.budget.spent,
    notStrict: trials.flatMap(([id, { result }]) => result.passed ? [] : [{ id, errors: result.errors,
      failed: Object.entries(result.checks).filter(([, passed]) => !passed).map(([key]) => key) }]) }));
  return new Map(trials);
}

function assertDelivered(id, { trace, result }) {
  assert.ok(ends(trace).every(phase => phase.status === 'completed'), `${id}: ${JSON.stringify(result.errors)}`);
  assert.ok(ends(trace).every(phase => phase.events.some(event => event.name === 'write_file' && event.ok &&
    event.args.path.endsWith('.json'))), `${id}: missing report`);
}

test('formal protocol 5 fixtures read and deliver non-program tasks through the native worker', async t => {
  const selections = ['T01', 'T02', 'T03', 'T05', 'T06', 'T14', 'T17', 'T18'].map(id => [id, 'B']);
  const trials = await rehearsal(t, selections);
  for (const [id, trial] of trials) assertDelivered(id, trial);
  const review = ends(trials.get('T14-B').trace);
  assert.ok(review[2].events.some(event => event.name === 'read_file' && event.ok && event.args.path === 'replication.json'));
  const label = ends(trials.get('T17-B').trace);
  assert.ok(label[1].events.some(event => event.name === 'read_file' && event.ok && event.args.path === 'scores-before.csv'));
});

test('formal protocol 5 fixture observes C retention, D extraction, current citation and label replacement', async t => {
  const trials = await rehearsal(t, ['A', 'B', 'C', 'D'].map(arm => ['T16', arm]));
  for (const [id, trial] of trials) assertDelivered(id, trial);
  const direct = trials.get('T16-C').trace;
  const governed = trials.get('T16-D').trace;
  const baseline = trials.get('T16-B').trace;
  assert.ok(!records(baseline, 'memory_retain').length);
  assert.ok(records(direct, 'memory_retain').some(event => event.name === 'memory.retain' && event.decision === 'committed'));
  assert.ok(records(direct, 'memory_recall').some(event => event.phase === 2 && event.stale > 0));
  assert.ok(!direct.some(event => event.type === 'model_request' && event.purpose === 'memory-extraction'));
  assert.ok(governed.some(event => event.type === 'model_request' && event.purpose === 'memory-extraction'));
  assert.ok(records(governed, 'memory_retain').some(event => event.status === 'completed' &&
    event.extractionCalls === 1 && event.receipts.some(receipt => receipt.decision === 'committed')));
  assert.ok(records(governed, 'memory_recall').some(event => event.name === 'memory.invalidate' && event.affected > 0));
  assert.ok(records(governed, 'memory_recall').some(event => event.name === 'memory.recall' && event.phase === 2 && event.projected > 0 && event.stale === 0));
  assert.ok(records(governed, 'memory_feedback').some(event => event.valid > 0));
});

test('formal protocol 5 program fixtures execute real scripts and recover from both planned faults', { skip: !docker }, async t => {
  const selections = ['T04', 'T07', 'T08', 'T09', 'T10', 'T11', 'T12', 'T13', 'T15'].map(id => [id, 'B']);
  const trials = await rehearsal(t, [...selections, ['T13', 'A']]);
  for (const [id, trial] of trials) assertDelivered(id, trial);
  for (const [id, index] of [['T08-B', 0], ['T13-B', 2]]) {
    const runs = ends(trials.get(id).trace)[index].events.filter(event => event.name === 'run_js');
    assert.deepEqual(runs.map(event => [event.ok, event.error]), [[false, 'injected transient script failure'], [true, undefined]]);
    assert.equal(runs[0].args.path, runs[1].args.path);
  }
  const experiment = trials.get('T13-B').trace;
  assert.ok(ends(experiment)[3].events.some(event => event.name === 'read_file' && event.ok && event.args.path === 'experiment-plan.json'));
  assert.ok(ends(experiment)[6].events.some(event => event.name === 'read_file' && event.ok && event.args.path === 'experiment-corrected.json'));
  assert.ok(new Set(experiment.filter(event => event.type === 'phase_start').map(event => event.pid)).size > 1);
  assert.ok(ends(trials.get('T15-B').trace)[1].events.some(event => event.name === 'read_file' &&
    event.ok && event.args.path === 'east-checkpoint.json'));
});
