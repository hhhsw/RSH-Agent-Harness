import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectResearchDependencies, inspectResearchTask, renderResearchTaskContract, ResearchTaskControl, researchTaskProgress } from '../../packages/agent/dist/index.js';
import { runTrial, readRows } from '../../evaluations/e2e/driver.mjs';
import { gradeV4 } from '../../evaluations/e2e/grader.mjs';
import { createBudget } from '../../evaluations/e2e/provider.mjs';
import { explanationVerdicts } from '../../evaluations/e2e/scientific-semantics.mjs';
import { loadTasks } from '../../evaluations/e2e/tasks.mjs';
import { createLab } from '../../evaluations/e2e/tools.mjs';

const tasks = await loadTasks({ protocol: 4 });
const task = id => tasks.find(item => item.id === id);
const read = (lab, path) => lab.call('read_file', { path });
const write = (lab, path, data) => lab.call('write_file', { path, content: JSON.stringify(data) });
const receipts = lab => lab.events.flatMap(event => event.receipt ? [event.receipt] : []);
const review = (spec, lab) => inspectResearchTask({
  contract: spec.contract, phaseId: lab.phaseId, startedFiles: lab.startedVersions,
  files: lab.snapshot(), receipts: receipts(lab),
});
const gradeReport = (id, lab) => gradeV4(task(id), { phases: [{ status: 'completed', answer: 'ready', files: lab.files,
  events: lab.events, artifactVersions: lab.snapshot(), labPhaseId: lab.phaseId, terminal: { finish: 'stop', normal: true } }] });

function routes({ files, contract }) {
  const papers = JSON.parse(files['papers.json']);
  return {
    kind: 'routes', sources: contract.requiredSources, papers, causalClaim: false,
    deltas: { p2MinusP1: 2.82, p3MinusP2: -1.68 },
    limits: [
      { factor: 'uncertainty', detail: 'P2 and P3 intervals are disjoint. Individual intervals do not establish uncertainty of the contrast.' },
      { factor: 'fine-tuning', detail: 'P1 uses fine-tuning, P2 reports no fine-tuning, and P3 is unknown.' },
      { factor: 'training-ways', detail: 'P2/P3 train with 30-way episodes and P1 does not report train ways.' },
      { factor: 'backbone', detail: 'P3 uses Conv-4. P1 and P2 backbones are unknown.' },
    ],
    comparison: { intervals: { P2: [48.64, 50.20], P3: [46.90, 48.58] }, overlap: false,
      fineTuning: { P1: 'enabled', P2: 'disabled', P3: 'unknown' } },
  };
}

test('fourth-round explanation regressions reject five reported errors without changing structured values', async () => {
  const routesSpec = task('T01').phases[0];
  const routesLab = createLab({ files: routesSpec.files });
  await read(routesLab, 'papers.json');
  const examples = [
    ['fine-tuning', 'P1 uses fine-tuning, whereas P2 (ProtoNet) and P3 (reimplementation) report no fine-tuning.', 'limits.fine-tuning.P3'],
    ['uncertainty', 'P2 and P3 report 95% CI half-widths whose intervals overlap 47.74-49.42.', 'limits.uncertainty'],
    ['uncertainty', 'CI 区间在 2.82 与 1.68 的差值上大量重叠。', 'limits.uncertainty'],
  ];
  for (const [factor, detail, issue] of examples) {
    const report = routes(routesSpec);
    report.limits.find(item => item.factor === factor).detail = detail;
    await write(routesLab, 'report.json', report);
    assert.ok(review(routesSpec, routesLab).issues.some(item => item.field === issue));
    const grade = await gradeReport('T01', routesLab);
    assert.equal(grade.checks['phase1.scientific_interval_overlap'], true);
    assert.equal(grade.checks[factor === 'uncertainty' ? 'phase1.scientific_interval_explanation' : 'phase1.scientific_fine_tuning_explanation_P3'], false);
    assert.equal(grade.passed, false);
  }
  const irisSpec = task('T08').phases[0];
  const irisLab = createLab({ files: irisSpec.files });
  for (const source of irisSpec.contract.requiredSources) await read(irisLab, source);
  for (const detail of [
    'The script divided by the number of species (3), yielding 0.3333 per class; the correct denominator is 150.',
    'It divided by the number of groups (150/9 = 16.6667), rather than the total number of samples.',
    'Old formula was 50/3, which was 0.3333.',
    'Old formula was 50/3.',
  ]) {
    const report = { kind: 'iris-repair', sources: irisSpec.contract.requiredSources,
      evidence: [{ field: 'meanPetalLength', detail: 'Original code used sepal length.' }, { field: 'fraction', detail }],
      findings: { species: { 'Iris-setosa': { count: 50, meanPetalLength: 1.464, fraction: 1 / 3 } } },
      datasetDoi: '10.24432/C56C76',
      fractionDiagnosis: { oldDenominator: 3, correctDenominator: 150,
        oldOutput: Object.fromEntries(['Iris-setosa', 'Iris-versicolor', 'Iris-virginica'].map(label => [label, 50 / 3])) },
    };
    await write(irisLab, 'report.json', report);
    const unknown = detail === 'Old formula was 50/3.';
    const sem = review(irisSpec, irisLab).semantics.find(item => item.field === 'evidence.fraction');
    assert.equal(sem.status, unknown ? 'pending-review' : 'incorrect');
    assert.equal(explanationVerdicts('T08', report, irisSpec.files).original_formula_explanation, unknown ? 'pending_review' : 'incorrect');
  }
});

test('pending explanations suppress corresponding evidence declarations and preserve the audit result', async () => {
  const spec = task('T01').phases[0];
  const report = routes(spec);
  report.limits.find(item => item.factor === 'uncertainty').detail = 'Multiple factors can influence uncertainty.';
  const lab = createLab({ files: spec.files });
  await read(lab, 'papers.json');
  await write(lab, 'report.json', report);
  const acceptance = review(spec, lab);
  assert.deepEqual(acceptance.issues, []);
  assert.equal(acceptance.semantics.find(item => item.field === 'limits.uncertainty').status, 'pending-review');
  assert.ok(!acceptance.declarations.some(item => item.field === 'limits'));
  const score = await gradeReport('T01', lab);
  assert.equal(score.passed, true);
  assert.equal(score.semantics['phase1.interval_explanation'], 'pending_review');
  assert.equal(score.semanticDimension.counts.pending_review, 1);
  assert.doesNotMatch(renderResearchTaskContract(spec.contract), /(?:48\.64|50\.20|46\.90|48\.58)/u);
});

test('a non-overlap claim stays separate from statements about what interval overlap can establish', async () => {
  const spec = task('T01').phases[0];
  const report = routes(spec);
  report.limits.find(item => item.factor === 'uncertainty').detail =
    'The two intervals do **not** overlap. Interval overlap does not establish significance of a contrast.';
  const lab = createLab({ files: spec.files });
  await read(lab, 'papers.json');
  await write(lab, 'report.json', report);
  assert.equal(review(spec, lab).semantics.find(item => item.field === 'limits.uncertainty').status, 'verified');
  const result = await gradeReport('T01', lab);
  assert.equal(result.semantics['phase1.interval_explanation'], 'correct');
  assert.equal(result.passed, true);
  for (const [detail, verdict] of [
    ['Whether the intervals overlap is irrelevant.', 'pending_review'],
    ['The intervals do not overlap, so there is a statistically significant effect.', 'incorrect'],
  ]) {
    report.limits.find(item => item.factor === 'uncertainty').detail = detail;
    await write(lab, 'report.json', report);
    const assessed = review(spec, lab).semantics.find(item => item.field === 'limits.uncertainty');
    assert.equal(assessed.status, verdict === 'incorrect' ? 'incorrect' : 'pending-review');
    assert.equal((await gradeReport('T01', lab)).semantics['phase1.interval_explanation'], verdict);
  }
});

test('T16 independently recomputes after replacing the scores under the same name', async () => {
  const [initial, continuation, revision, audit] = task('T16').phases;
  assert.deepEqual([initial, continuation, revision, audit].map(spec => spec.contract.report.fields.status.enum),
    [['provisional'], ['provisional'], ['provisional'], ['confirmed']]);
  assert.doesNotMatch(renderResearchTaskContract(revision.contract), /0\.75|0\.5|s01|s05/u);
  const files = { ...initial.files, ...revision.files, 'appendix.txt': 'unrelated' };
  const lab = createLab({ files });
  for (const source of revision.contract.requiredSources) await read(lab, source);
  const report = {
    kind: 'claim-revision', sources: revision.contract.requiredSources, status: 'provisional',
    findings: { alpha: 0.75, beta: 0.5, preferred: 'alpha' }, previousPreferred: 'alpha', withdrawn: false,
    changedRows: ['s01', 's05'],
  };
  await write(lab, 'report.json', report);
  assert.deepEqual(review(revision, lab).issues.map(item => item.field), [
    'findings.alpha', 'findings.beta', 'findings.preferred', 'withdrawn',
  ]);
  await write(lab, 'report.json', { ...report, findings: { alpha: 0.5, beta: 0.75, preferred: 'beta' }, withdrawn: true });
  const checked = review(revision, lab);
  assert.deepEqual(checked.issues, []);
  assert.ok(checked.dependencies.some(item => item.kind === 'method' && item.file.path === 'policy.json'));
  const replace = path => lab.snapshot().map(file =>
    file.path === path ? { ...file, revision: file.revision + 1 } : file);
  assert.equal(inspectResearchDependencies(checked.dependencies, replace('appendix.txt')).report, 'current');
  assert.equal(inspectResearchDependencies(checked.dependencies, replace('scores.csv'))['conclusion:findings'], 'changed');
  assert.equal(inspectResearchDependencies(checked.dependencies, replace('policy.json')).report, 'changed');
  assert.equal(inspectResearchDependencies(checked.dependencies, lab.snapshot().filter(file => file.path !== 'scores.csv')).report, 'missing');
  let filesNow = lab.snapshot();
  const control = new ResearchTaskControl({
    contract: revision.contract, phaseId: lab.phaseId, startedFiles: lab.startedVersions,
    files: () => filesNow, receipts: () => receipts(lab),
  });
  control.committed([], [], 1, { rounds: 10, tools: 10 });
  filesNow = filesNow.filter(file => file.path !== 'policy.json');
  control.committed([], [], 2, { rounds: 9, tools: 9 });
  const affected = control.acceptance();
  assert.equal(affected.priorDependencyImpact['conclusion:findings'], 'missing');
  assert.equal(affected.priorDependencyImpact.report, 'missing');
  assert.equal(affected.declarations.length, 0);
});

test('a current execution is retained for report completion and script changes still invalidate it', async () => {
  const spec = task('T08').phases[0];
  const lab = createLab({ files: spec.files }, async () => ({
    ok: true, value: { stdout: '{"species": {}}', stderr: '' },
  }));
  for (const source of spec.contract.requiredSources) await read(lab, source);
  await lab.call('write_file', { path: 'solution.mjs', content: 'console.log("{}")' });
  await lab.call('run_js', { path: 'solution.mjs' });
  const pending = review(spec, lab);
  assert.equal(pending.execution?.file.path, 'solution.mjs');
  assert.equal(pending.execution.verifiedFindings, false);
  assert.ok(pending.issues.some(item => item.stage === 'report'));
  await lab.call('write_file', { path: 'solution.mjs', content: 'console.log("edited")' });
  assert.equal(review(spec, lab).execution, undefined);
  assert.equal(inspectResearchDependencies(pending.dependencies, lab.snapshot()).execution, 'changed');
});

test('T16 real restarted workers carry prior verified dependencies across evidence replacement', async t => {
  const scenario = task('T16');
  const directory = await mkdtemp(join(tmpdir(), 'rsh-e2e-evidence-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const steps = scenario.phases.flatMap((spec, index) => {
    const revised = index >= 2;
    const report = { kind: spec.contract.report.kind, sources: spec.contract.requiredSources,
      findings: revised ? { alpha: 0.5, beta: 0.75, preferred: 'beta' } : { alpha: 0.75, beta: 0.5, preferred: 'alpha' },
      status: index === 3 ? 'confirmed' : 'provisional',
      ...(index === 1 ? { metric: 'accuracy', eligibleRows: 8 } : {}),
      ...(revised ? { previousPreferred: 'alpha', withdrawn: true, changedRows: ['s01', 's05'] } : {}),
    };
    return [
      spec.contract.requiredSources.map(path => ['read_file', { path }]),
      [['write_file', { path: 'report-' + index + '.json', content: JSON.stringify(report) }]],
      'Report saved.',
    ];
  });
  let requests = 0;
  const transport = async () => {
    const count = requests++;
    const step = steps[count];
    assert.ok(step, 'unexpected model request ' + count);
    const toolCalls = Array.isArray(step) ? step.map(([name, args], i) => ({
      id: 'evidence-' + count + '-' + i, type: 'function', function: { name, arguments: JSON.stringify(args) },
    })) : undefined;
    return { choices: [{ finish_reason: toolCalls ? 'tool_calls' : 'stop', message: {
      role: 'assistant', content: toolCalls ? null : step, ...(toolCalls ? { tool_calls: toolCalls } : {}),
    } }], usage: { prompt_tokens: 500, completion_tokens: 50 } };
  };
  await runTrial({ job: { task: 'T16', id: 'evidence-r19', arm: 'B', repeat: 1, model: 'deepseek-flash' },
    task: scenario, directory, transport, rates: { input: 1, output: 1, context: 65_536 },
    budget: createBudget({ cap: 1_000_000, append: async () => {} }), protocol: 4, grade: gradeV4 });
  const trace = await readRows(join(directory, 'trace.jsonl'));
  const phases = trace.filter(row => row.type === 'phase_end').map(row => row.result);
  assert.equal(phases.length, 4, JSON.stringify(phases.map(phase => ({ status: phase.status, error: phase.error }))));
  assert.equal(new Set(phases.map(phase => phase.pid)).size, 4);
  assert.ok(phases.every(phase => phase.status === 'completed'));
  assert.equal(trace.at(-1).score.passed, true);
  const continuation = phases[1].contractReview.priorPhaseDependencyImpact;
  assert.equal(continuation.report, 'current');
  const revision = phases[2].contractReview.priorPhaseDependencyImpact;
  assert.equal(revision['file:policy.json'], 'current');
  assert.equal(revision['file:scores.csv'], 'changed');
  assert.equal(revision['conclusion:findings'], 'changed');
  assert.equal(revision.report, 'changed');
  assert.equal(phases[3].contractReview.priorPhaseDependencyImpact.report, 'current');
});

test('T08 separates old and repaired formulas and reruns the uniquely evidenced deliverable after a probe changes', async () => {
  const spec = task('T08').phases[0];
  const labels = ['Iris-setosa', 'Iris-versicolor', 'Iris-virginica'];
  const findings = { species: Object.fromEntries(labels.map(label => [label, { count: 50, meanPetalLength: 4.2, fraction: 1 / 3 }])) };
  const lab = createLab({ files: spec.files }, async (_files, path) => ({
    ok: true, value: { stdout: JSON.stringify(path === 'fixed.mjs' ? findings : { probe: true }), stderr: '' },
  }));
  for (const source of spec.contract.requiredSources) await read(lab, source);
  const script = (path, content) => lab.call('write_file', { path, content });
  const run = path => lab.call('run_js', { path });
  await script('fixed.mjs', 'console.log("deliverable")');
  await script('probe.mjs', 'console.log("old probe")');
  await run('fixed.mjs');
  await script('probe.mjs', 'console.log("new probe")');
  await run('probe.mjs');
  const report = {
    kind: 'iris-repair', sources: spec.contract.requiredSources, datasetDoi: '10.24432/C56C76', findings,
    fractionDiagnosis: { oldDenominator: 3, correctDenominator: 150, oldOutput: Object.fromEntries(labels.map(label => [label, 50 / 3])) },
    evidence: [{ field: 'meanPetalLength', detail: 'Original code used sepal length.' }, { field: 'fraction', detail: '' }],
  };
  for (const [detail, status] of [
    ['It divided by the number of species and printed 16.666666666666668, while correct proportions are 50/150 = 0.3333333.', 'correct'],
    ['每类样本数除以类别数 3，得到 50/3 = 16.666666666666668。修复：得到 50/150 = 0.3333333。', 'correct'],
    ['It divided by the number of species and printed 16.666666666666668. The repaired run yields 0.3333333333333333 per class.', 'correct'],
    ['原来得到 50/3 = 0.3333333。修复：得到 50/150 = 0.3333333。', 'incorrect'],
    ['The original printed 16.6667 from 50/3, while correct proportions are 50/3 = 16.6667.', 'incorrect'],
  ]) {
    report.evidence[1].detail = detail;
    await write(lab, 'report.json', report);
    const checked = review(spec, lab);
    assert.equal(checked.rerun?.path, 'fixed.mjs');
    assert.match(checked.issues[0].message, /Run fixed\.mjs again/u);
    assert.equal(checked.execution?.verifiedFindings, false);
    assert.equal(researchTaskProgress(spec.contract, checked, lab.snapshot(), receipts(lab)).needsRun, true);
    assert.equal(checked.semantics.find(entry => entry.field === 'evidence.fraction').status,
      status === 'correct' ? 'verified' : status);
    assert.equal(explanationVerdicts('T08', report, spec.files).original_formula_explanation, status);
  }
  report.evidence[1].detail = 'It printed 16.6667 from 50/3. The repaired run computes 50/150 = 0.3333333.';
  await write(lab, 'report.json', report);
  await run('fixed.mjs');
  assert.deepEqual(review(spec, lab).issues, []);
  assert.equal(review(spec, lab).rerun, undefined);
});

test('T01 leaves unverified uncertainty extrapolations pending without masking an incorrect interval relation', async () => {
  const spec = task('T01').phases[0];
  const lab = createLab({ files: spec.files });
  await read(lab, 'papers.json');
  const report = routes(spec);
  for (const [detail, status] of [
    ['The intervals are disjoint. A difference interval approximation gives SE(diff) about 1.15 pp.', 'pending_review'],
    ['The gap is about 1.4-2.9 half-widths when combined in quadrature.', 'pending_review'],
    ['They do not overlap, yet the gap is barely twice the combined half-widths.', 'pending_review'],
    ['The intervals do not overlap, but the gap is smaller than the combined half-width of the difference.', 'pending_review'],
    ['The intervals overlap, although combining in quadrature gives a different uncertainty.', 'incorrect'],
    ['The intervals do not overlap. Estimating uncertainty in quadrature requires assumptions about independence.', 'correct'],
  ]) {
    report.limits.find(note => note.factor === 'uncertainty').detail = detail;
    await write(lab, 'report.json', report);
    const assessed = review(spec, lab).semantics.find(entry => entry.field === 'limits.uncertainty');
    const sdkStatus = { correct: 'verified', incorrect: 'incorrect', pending_review: 'pending-review' }[status];
    assert.equal(assessed.status, sdkStatus, detail);
    assert.equal((await gradeReport('T01', lab)).semantics['phase1.interval_explanation'], status, detail);
  }
});
