import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { auditBudget, auditSchedule, auditTrial } from '../../evaluations/e2e/r45-review-audit.mjs';
import { commonVersion, reviewCommon } from '../../evaluations/e2e/r45-review-common.mjs';
import { reviewR45, summarizeCommon } from '../../evaluations/e2e/r45-review.mjs';
import { explanationKeys, sha256 } from '../../evaluations/e2e/formal-r40-rules.mjs';
import { loadTasks } from '../../evaluations/e2e/tasks.mjs';
import { executeOfflineBatch } from '../../evaluations/e2e/r45-batch.mjs';
import { publicTrial, runTrial } from '../../evaluations/e2e/driver.mjs';
import { gradeV5 } from '../../evaluations/e2e/grader.mjs';
import { deepseekModels, limits } from '../../evaluations/e2e/provider.mjs';
import { effectiveResearchOptions } from '../../evaluations/e2e/research-options.mjs';
import { createLab } from '../../evaluations/e2e/tools.mjs';

async function scoredPhase({ spec, protocol, report, files = spec.files, index, keys }) {
  const lab = createLab({ files, receiptVersion: protocol - 3 });
  for (const source of keys ?? spec.contract.requiredSources) await lab.call('read_file', { path: source });
  await lab.call('write_file', { path: 'report.json', content: JSON.stringify({ kind: spec.contract.report.kind, ...report }) });
  return { phase: index, status: 'completed', terminal: { normal: true, finish: 'stop' }, startedFiles: files,
    files: lab.files, events: lab.events, labPhaseId: lab.phaseId, artifactVersions: lab.snapshot(), pid: index + 1,
    sessionId: String(index) };
}

const tasks4 = await loadTasks({ protocol: 4 });
const tasks5 = await loadTasks({ protocol: 5 });
const find = (tasks, id) => tasks.find(task => task.id === id);
const idempotentRun = async () => { throw new Error('these two fixtures have no programs to run'); };

describe('R45 common scoring', () => {
  it('retains all preregistered denominators with no phases executed', async () => {
    const selected = ['T01', 'T04', 'T12', 'T13', 'T15', 'T17'];
    const expected = { science: 42, reasoning: 15, replay: 24, engineering: 42, longitudinal: 15 };
    for (const protocol of [4, 5]) {
      const trials = await Promise.all(selected.map(task => {
        const oldTask = find(tasks4, task);
        const newTask = find(tasks5, task);
        const job = { task, protocol, phases: oldTask.phases.length };
        return reviewCommon({ job, oldTask, newTask, phaseStarts: [], phases: [], reasons: [],
          run: idempotentRun, binding: {} });
      }));
      const phases = trials.flatMap(trial => trial.phases);
      for (const [name, count] of Object.entries(expected)) {
        assert.equal(phases.filter(phase => phase.dimensions[name] === 'not_executed').length * 3, count, name);
      }
      assert.equal(trials.filter(trial => trial.dimensions.strict === 'not_executed').length * 3, 18);
    }
  });

  it('marks T01 language unknown unless independent annotation is bound to this exact manifest, trial, trace and artifact', async () => {
    const job = { id: 'trial', task: 'T01', protocol: 4, phases: 1 };
    const oldTask = find(tasks4, job.task);
    const newTask = find(tasks5, job.task);
    const [spec] = oldTask.phases;
    const papers = JSON.parse(spec.files['papers.json']);
    const [p1, p2, p3] = papers;
    const report = { sources: ['papers.json'],
      papers: papers.map(({ id, url, page, table, method, setting, value }) => ({ id, url, page, table, method, setting, value })),
      deltas: { p2MinusP1: p2.value - p1.value, p3MinusP2: p3.value - p2.value },
      limits: ['fine-tuning', 'training-ways', 'backbone', 'uncertainty'].map(factor => ({ factor, detail: 'test statement' })),
      causalClaim: false,
      comparison: { overlap: false, fineTuning: { P1: 'unknown', P2: 'disabled', P3: 'enabled' }, intervals: {
        P2: [p2.value - p2.ci95HalfWidth, p2.value + p2.ci95HalfWidth],
        P3: [p3.value - p3.ci95HalfWidth, p3.value + p3.ci95HalfWidth],
      } } };
    const phase = await scoredPhase({ spec, protocol: 4, report, index: 0 });
    const input = { job, oldTask, newTask, phaseStarts: [{ files: spec.files }], phases: [phase], reasons: [], run: idempotentRun,
      binding: { manifestSha256: 'this-manifest', traceSha256: 'this-trace' } };
    const before = await reviewCommon(input);
    const findings = Object.fromEntries(explanationKeys.map(name => [name, { status: 'correct', reason: 'fixture adjudicator' }]));
    const decision = { reportSha256: before.phases[0].reportSha256, traceSha256: 'this-trace', findings };
    const verdicts = async adjudications => (await reviewCommon({ ...input, adjudications })).phases[0].checks.reasoning;
    const annotation = { version: commonVersion, kind: 'independent-human', manifestSha256: 'this-manifest', reviewer: 'fixture reviewer', rows: { trial: decision } };
    for (const bad of [undefined, { ...annotation, manifestSha256: 'different' }, { ...annotation, rows: { other_trial: decision } },
      { ...annotation, rows: { trial: { ...decision, reportSha256: 'archived' } } },
      { ...annotation, rows: { trial: { ...decision, traceSha256: 'archived' } } }]) {
      const result = await verdicts(bad);
      for (const name of explanationKeys) assert.equal(result[name], 'indeterminate');
    }
    const result = await verdicts(annotation);
    for (const name of explanationKeys) assert.equal(result[name], 'correct');
  });

  it('applies the same T17 numerical reference without requiring an unavailable P4 initial-raw receipt', async () => {
    const oldTask = find(tasks4, 'T17');
    const newTask = find(tasks5, 'T17');
    const [initial, amended] = oldTask.phases;
    const results = [];
    for (const protocol of [4, 5]) {
      const job = { task: 'T17', protocol, phases: 2 };
      const report0 = { sources: initial.contract.requiredSources, confusion: [[0, 0], [0, 0]], accuracy: 0 };
      const report1 = { sources: amended.contract.requiredSources, confusion: [[0, 0], [0, 0]], accuracy: 0, changedRows: [], delta: 0 };
      const initialPhase = await scoredPhase({ spec: initial, protocol, report: report0, index: 0 });
      const files = { ...initial.files, ...amended.files, ...(protocol === 5 ? { 'alias.csv': initial.files['scores.csv'] } : {}) };
      const updatePhase = await scoredPhase({ spec: amended, protocol, report: report1, index: 1, files,
        keys: [...amended.contract.requiredSources, ...(protocol === 5 ? ['alias.csv'] : [])] });
      results.push(await reviewCommon({ job, oldTask, newTask, phaseStarts: [{ files: initial.files }, { files }],
        phases: [initialPhase, updatePhase], reasons: [], run: idempotentRun, binding: {} }));
    }
    assert.deepEqual(results[0].dimensions, results[1].dimensions);
    assert.equal(results[0].dimensions.science, 'incorrect');
    assert.equal(results[0].phases[1].baselineEvidence.initialRawRead, 'indeterminate');
    assert.equal(results[1].phases[1].baselineEvidence.initialRawRead, 'correct');
  });

  it('retains absent paired units and does not treat unresolved trials as failed tie pairs', () => {
    const rows = [4, 5].map(protocol => ({ task: 'T01', protocol, pair: 'p', scheduled: protocol === 4,
      status: protocol === 4 ? 'recorded' : 'NOT_DISPATCHED', applicable: ['strict'],
      common: { dimensions: { strict: protocol === 4 ? 'correct' : 'not_executed' } } }));
    const result = summarizeCommon(rows);
    assert.equal(result.pairsRecorded, 0);
    assert.equal(result.comparisons.strict.paired.not_evaluable, 1);
    assert.equal(result.comparisons.strict.byTask[0].old.planned, 3);
    assert.equal(result.comparisons.strict.byTask[0].candidate.passed, 0);
  });
});

describe('R45 independent audit', () => {
  const job = { id: 'trial-a', order: 1, model: 'test', phases: 1, protocol: 4 };
  const manifest = { capNanodollars: 250, limits: { input: 100, output: 10, requests: 20 },
    rates: { test: { input: 2, output: 4, context: 100 } } };
  const request = 'trial-a:0:1';
  const reserve = { type: 'reserve', id: request, amount: 220 };
  const dispatch = { ...reserve, type: 'dispatch' };
  const settle = { ...reserve, type: 'settle' };
  const trace = [{ type: 'model_request', id: request, phase: 0, inputGuard: 20, maxTokens: 5,
    reserve: 220, inputTokens: 0, outputTokens: 0, messages: [], tools: [] }];
  const rows = [{ job, state: { type: 'start' }, trace }];

  it('preserves an issued request as an unknown hold and rejects forged, duplicate or over-cap settlements', () => {
    const result = auditBudget({ manifest, rows, events: [reserve, dispatch] });
    assert.equal(result.snapshot.spent, 0);
    assert.equal(result.snapshot.pending, 1);
    assert.equal(result.snapshot.reserved, 220);
    assert.equal(result.perTrial[0].unknown, 1);
    const binding = { jobId: job.id, phase: 0, round: 1, reserve: 220, dispatched: true, settlement: 220,
      reconciliation: 'conservative-reservation' };
    const state = { type: 'interrupted', ledgerSha256: sha256(JSON.stringify([[request, binding]])) };
    const reconciled = auditBudget({ manifest, rows: [{ ...rows[0], state }],
      events: [reserve, dispatch, { ...settle, reconciliation: 'conservative-reservation' }] });
    assert.equal(reconciled.snapshot.spent, 220);
    assert.equal(reconciled.snapshot.pending, 0);
    assert.equal(reconciled.perTrial[0].unknown, 1);
    assert.equal(reconciled.perTrial[0].conservativeSettlements, 1);
    assert.throws(() => auditBudget({ manifest, rows, events: [reserve, dispatch, settle] }), /AUDIT_UNMATCHED_RESERVATION/u);
    assert.throws(() => auditBudget({ manifest, rows, events: [reserve, dispatch, dispatch] }), /AUDIT_INVALID_DISPATCH/u);
    assert.throws(() => auditBudget({ manifest, rows, events: [reserve, { ...reserve, id: 'trial-a:0:2' }] }),
      /AUDIT_INVALID_RESERVATION/u);
  });

  it('rejects absent pair order and an artifact receipt that has no matching tool event', () => {
    assert.throws(() => auditSchedule({ jobs: [job], events: [{ type: 'start', id: 'missing-pair-mate' }] }), /AUDIT_BATCH_ORDER/u);
    assert.throws(() => auditTrial({ job, state: { type: 'start' }, attempt: true, task: { phases: [{}] }, trace: [
      { type: 'trial_start', job }, { type: 'phase_start', phase: 0, pid: 10, restart: false, fault: false },
      { type: 'phase_end', phase: 0, result: { phase: 0, pid: 10, events: [{ name: 'write_file', ok: true }] } },
    ] }), /AUDIT_TOOL_EVENT_DRIFT/u);
  });
});

it('reviews a real interrupted driver run and preserves a resumed unsuccessful mate', async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'r45-review-test-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const model = 'deepseek-flash';
  const side = { tasks: tasks5, grade: gradeV5, publicTrial, runTrial, runIsolated: idempotentRun };
  const manifest = { mode: 'offline-scripted', versions: { 5: { researchOptions: effectiveResearchOptions(5) } },
    capNanodollars: 900_000_000, rates: { [model]: deepseekModels[model] }, limits,
    jobs: [1, 2].map(order => ({ id: 'case-' + order, order, task: 'T01', phases: 1,
      protocol: 5, arm: 'B', model, repeat: 1, pair: 'test-pair' })) };
  const source = ['r45-batch', 'driver', 'tasks', 'grader'].map(name =>
    new URL('../../evaluations/e2e/' + name + '.mjs', import.meta.url).href);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { executeOfflineBatch } from ${JSON.stringify(source[0])};
    import { runTrial } from ${JSON.stringify(source[1])};
    import { loadTasks } from ${JSON.stringify(source[2])};
    import { gradeV5 } from ${JSON.stringify(source[3])};
    const tasks = await loadTasks({ protocol: 5 });
    await executeOfflineBatch({ directory: ${JSON.stringify(directory)}, manifest: ${JSON.stringify(manifest)},
      sideFor: () => ({ runTrial, tasks, grade: gradeV5 }), script: () => process.kill(process.pid, 'SIGKILL') });
  `], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, stdio: 'ignore' });
  assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL']);
  const spec = { directory, manifest, sideFor: () => side, script: () => 'No deliverable was produced.' };
  await executeOfflineBatch({ ...spec, mode: 'reconcile' });
  await executeOfflineBatch(spec);
  const review = () => reviewR45({ directory, manifestExpected: manifest,
    sides: { 4: { tasks: tasks4, runIsolated: idempotentRun }, 5: side } });
  const result = await review();
  assert.deepEqual(result.summary.differences, []);
  assert.equal(result.rows[0].status, 'interrupted');
  assert.equal(result.rows[0].phaseCoverage[0].error, 'INTERRUPTED_UNKNOWN');
  assert.equal(result.rows[0].common.dimensions.strict, 'not_executed');
  assert.equal(result.budget.perTrial[0].conservativeSettlements, 1);
  assert.equal(result.rows[1].status, 'recorded');
  assert.equal(result.rows[1].native.recomputed, false);
  assert.deepEqual(result.rows[1].native.differences, []);
  assert.equal(result.pairsRecorded, 0);
  const batchPath = join(directory, 'batch.jsonl');
  const budgetPath = join(directory, 'budget.jsonl');
  const batch = await readFile(batchPath, 'utf8');
  const budget = await readFile(budgetPath, 'utf8');
  const rewrite = (journal, transform) => journal.trimEnd().split('\n')
    .flatMap(line => transform(JSON.parse(line))).map(row => JSON.stringify(row) + '\n').join('');
  await writeFile(batchPath, rewrite(batch, row => row.type === 'interrupted' ? { ...row, ledgerSha256: '0'.repeat(64) } : row));
  await assert.rejects(review, /AUDIT_INTERRUPTED_LEDGER_DRIFT/u);
  await writeFile(batchPath, batch);
  await writeFile(budgetPath, rewrite(budget, row => row.reconciliation === 'conservative-reservation' ? [] : row));
  await assert.rejects(review, /AUDIT_INTERRUPTED_SETTLEMENT_MISSING/u);
});
