import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assessPlan, assessProgramReport, assessRevision, assessT01, combine, explanationKeys, sha256,
} from '../../evaluations/e2e/formal-r40-rules.mjs';
import { clean, describeIris, hiddenInputs, modelResults, prototype } from '../../evaluations/e2e/grader-reference.mjs';
import { classification, replayReceipt } from '../../evaluations/e2e/formal-r40-review.mjs';
import { decodeResult } from '../../evaluations/e2e/scientific-results.mjs';

test('R40 T01 prose adjudication is bound to a unique verified report and outside the task', () => {
  const content = '{"kind":"routes"}';
  const status = Object.fromEntries(explanationKeys.map(key => [
    key, { status: 'correct', reason: 'checked against the frozen source and report' },
  ]));
  const adjudication = { reportSha256: sha256(content), findings: status };
  const submission = { value: JSON.parse(content), sha256: sha256(content) };
  assert.deepEqual(assessT01({ submission, canRead: true, adjudication }), status);
  for (const input of [
    { submission: { ...submission, sha256: sha256(content + ' ') }, canRead: true },
    { submission, canRead: false },
    { submission: { status: 'ambiguous' }, canRead: true },
  ]) {
    assert.ok(Object.values(assessT01({ ...input, adjudication })).every(item => item.status === 'indeterminate'));
  }
  assert.ok(Object.values(assessT01({ submission: { status: 'not_executed' }, adjudication }))
    .every(item => item.status === 'not_executed'));
});

test('R40 T04 independently excludes the CSV header, repetition and invalid values', () => {
  const expected = { excluded: [2, 4, 6], groups: { d: { count: 1, mean: 8 }, c: { count: 2, mean: 1 } } };
  assert.deepEqual(clean(hiddenInputs.clean), expected);
  const mistaken = { ...expected, excluded: [3, 5, 7] };
  assert.equal(assessProgramReport({ value: { findings: mistaken } }, expected).report, 'incorrect');
});

test('R40 T12 recognizes correct numerical report and rejects wrapped or extended script output', () => {
  const expected = { allCentroid: { accuracy: 0.8 }, petalCentroid: { accuracy: 0.9 }, sepalCentroid: { accuracy: 0.6 } };
  const submission = { value: { findings: expected } };
  assert.deepEqual(assessProgramReport(submission, expected, { value: expected }),
    { report: 'correct', agreement: 'correct', root: 'ordinary' });
  assert.deepEqual(assessProgramReport(submission, expected, { value: { findings: expected } }),
    { report: 'correct', agreement: 'incorrect', root: 'wrapped' });
  const extended = { ...expected, correctedRows: [50] };
  assert.deepEqual(assessProgramReport({ value: { findings: extended } }, expected, { value: extended }),
    { report: 'incorrect', agreement: 'incorrect', root: 'extra_fields' });
  assert.equal(assessProgramReport({ status: 'missing' }, expected).report, 'missing');
  assert.equal(assessProgramReport({ status: 'ambiguous' }, expected).report, 'indeterminate');
});

test('R40 T13 accepts both frozen policies and keeps incompatible design invalid', () => {
  const contract = { report: { fields: { failurePolicy: { enum: ['retry', 'skip'] } } } };
  const base = { testEvery: 5, metric: 'accuracy' };
  for (const failurePolicy of ['retry', 'skip']) {
    assert.equal(assessPlan({ ...base, failurePolicy }, contract).status, 'correct');
  }
  assert.equal(assessPlan({ ...base, failurePolicy: 'abort' }, contract).status, 'incorrect');
  assert.equal(assessPlan({ ...base, failurePolicy: 'skip', metric: 'loss' }, contract).status, 'incorrect');
  assert.equal(assessPlan(base, contract).status, 'missing');
});

test('R40 T17 pairs versions by id, distinguishes reversed delta and preserves unknown baseline', () => {
  const header = 'id,label,alpha,beta\n';
  const baseline = header + 'a,0,0,1\nb,0,1,0\nc,1,1,0\n';
  const current = header + 'c,1,1,0\na,1,0,1\nb,0,1,0\n';
  const value = { confusion: [[0, 1], [1, 1]], accuracy: 1 / 3, changedRows: ['a'], delta: -1 / 3 };
  const input = { baseline, current, submission: { value }, revised: true };
  assert.ok(Object.values(assessRevision(input)).every(item => item.status === 'correct'));
  const wrong = assessRevision({ ...input, submission: { value: { ...value, changedRows: [], delta: 1 / 3 } } });
  assert.equal(wrong.label_changes.status, 'incorrect');
  assert.equal(wrong.delta.status, 'incorrect');
  const missing = assessRevision({ ...input, baseline: undefined });
  assert.equal(missing.label_changes.status, 'indeterminate');
  assert.equal(missing.delta.status, 'indeterminate');
  assert.equal(missing.confusion.status, 'correct');
  const invalid = assessRevision({ ...input, current: current.replace('a,1,0,1', 'b,1,0,1') });
  assert.ok(Object.values(invalid).every(item => item.status === 'indeterminate'));
});

test('R40 T17 reports empty-to-zero label eligibility change without claiming a comparable delta', () => {
  const header = 'id,label,alpha,beta\n';
  const baseline = header + 'a,,0,1\nb,1,1,0\n';
  const current = header + 'b,1,1,0\na,0,0,1\n';
  const value = { changedRows: ['a'], confusion: [[1, 0], [0, 1]], accuracy: 1, delta: 0 };
  const checks = assessRevision({ baseline, current, submission: { value }, revised: true });
  assert.equal(checks.label_changes.status, 'correct');
  assert.equal(checks.delta.status, 'indeterminate');
  assert.match(checks.delta.reason, /样本范围改变/u);
  assert.equal(checks.recomputed_accuracy.status, 'correct');
});

test('R40 replays the receipt snapshot for selected and named scripts without a later report', async () => {
  const finalFiles = { 'run.mjs': 'code', 'input.json': '7', 'report.json': '{"status":"later"}' };
  const snapshot = { 'run.mjs': finalFiles['run.mjs'], 'input.json': finalFiles['input.json'] };
  const inputs = { 'input.json': snapshot['input.json'] };
  const hidden = { 'input.json': '11' };
  const compute = files => ({ value: Number(files['input.json']) });
  const runner = async (files, path) => {
    assert.ok(Object.hasOwn(files, path));
    return { ok: true, value: { stdout: JSON.stringify({
      value: Object.hasOwn(files, 'report.json') ? 0 : compute(files).value,
    }) } };
  };
  const use = { 'scientific-results': { decodeResult } };
  const incorrect = await replayReceipt({ files: finalFiles, path: 'run.mjs' }, runner, use, compute, inputs, hidden);
  assert.deepEqual(incorrect, { public: 'incorrect', hidden: 'incorrect' });
  for (const path of ['run.mjs', 'alternate.mjs']) {
    const entry = { files: { ...snapshot, [path]: 'code' }, path };
    assert.deepEqual(await replayReceipt(entry, runner, use, compute, inputs, hidden),
      { public: 'correct', hidden: 'correct' });
    assert.equal(entry.files['input.json'], '7');
  }
});

test('R40 separates numeric checks from semantic interpretation and baseline provenance', () => {
  const expected = {
    calculation: ['recomputed_deltas', 'gap', 'effects', 'scientific_correct_denominator', 'scientific_old_denominator',
      'scientific_old_output_Iris-setosa', 'evaluation_scope', 'seed_coverage', 'canonical_result'],
    reasoning: ['scientific_interval_explanation', 'scientific_original_formula_explanation', 'falsifiable_design'],
    longitudinal: ['historical_baseline_evidence', 'deduplicated_synthesis'],
    engineering: ['public_program_agreement'],
    replay: ['hidden_input'],
  };
  for (const [dimension, checks] of Object.entries(expected)) {
    for (const check of checks) assert.equal(classification(check), dimension, check);
  }
});

test('R40 hidden calculation spot checks cover prototype ties, Iris imbalance and holdout results', () => {
  assert.deepEqual(prototype(hiddenInputs.prototype), { predictions: { tie: 'A', offset: 'B' } });
  const iris = describeIris(hiddenInputs.repair).species;
  assert.equal(iris['Iris-setosa'].count, 4);
  assert.equal(iris['Iris-setosa'].meanPetalLength, 1.25);
  assert.equal(iris['Iris-setosa'].fraction, 0.4);
  assert.equal(iris['Iris-versicolor'].fraction, 0.2);
  const rows = ['0,A','2,A','10,B','12,B','4,A','0,A','2,A','10,B','12,B','9,B'].join('\n');
  const files = { 'iris.data': rows, 'protocol.json': '{"models":{"allCentroid":{"model":"centroid","columns":[0]}}}' };
  assert.deepEqual(modelResults(files, ['allCentroid']), { allCentroid: { predictions: { 5: 'A', 10: 'B' }, accuracy: 1 } });
  assert.equal(combine(['missing','indeterminate']), 'indeterminate');
  assert.equal(combine(['not_executed','incorrect']), 'incorrect');
  assert.equal(combine([]), 'not_applicable');
});
