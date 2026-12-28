import assert from 'node:assert/strict';
import test from 'node:test';
import { runEvaluation, writeEvaluationReport } from '../../evaluations/run.mjs';

test('R8 compares five controlled arms against complete, incomplete, obsolete and conflicting cases', async () => {
  const report = await runEvaluation();
  assert.equal(report.results.length, 25);
  const results = new Map(report.aggregates.map(result => [result.arm, result]));
  assert.equal(results.get('no-memory').correctRecall, 0);
  assert.equal(results.get('workspace-memory').correctRecall, 5);
  assert.equal(results.get('workspace-memory').staleProvisionalReuse, 3);
  assert.equal(results.get('system-b').correctRecall, 5);
  assert.equal(results.get('system-b').staleExposed, 0);
  assert.equal(results.get('system-b').falseCompletion, 0);
  assert.equal(results.get('system-b-no-evidence-recheck').staleProvisionalReuse, 3);
  assert.equal(results.get('system-b-no-evidence-recheck').staleFinalReuse, 0);
  assert.equal(results.get('system-b-no-acceptance-feedback').falseCompletion, 3);
  for (const result of report.results) {
    assert.equal(result.observed.modelCalls.length, 2);
    assert.equal(result.observed.modelCalls[1].sawFeedback, result.arm !== 'system-b-no-acceptance-feedback');
    assert.equal(result.observed.checked.status, result.expected.status);
    assert.deepEqual(result.observed.checked.outcome, result.expected.outcome);
    assert.deepEqual(result.observed.durableReceiptStatuses, ['committed']);
    assert.ok(result.metrics.inputTokensEstimated > 0);
    assert.ok(result.metrics.outputTokensEstimated > 0);
    assert.ok(result.metrics.elapsedMs >= result.metrics.projectionMs);
    assert.ok(result.observed.checked.citations[0].quote.includes('80.1'));
  }
  const conflict = report.results.find(row => row.case === 'conflicting-memory' && row.arm === 'system-b');
  assert.ok(conflict.seed.some(entry => entry.operation === 'seed-conflicting-ranking' && entry.decision === 'pending'));
  assert.ok(!conflict.memoryView.includes('Ranking left 9.9'));
  const missing = report.results.find(row => row.case === 'missing-report' && row.arm === 'system-b-no-acceptance-feedback');
  assert.equal(missing.observed.checked.citations[1].issue, 'missing');
  assert.equal(missing.observed.answer.status, 'completed');
});

test('R8 keeps mismatched observations and runtime errors and completes later trials', async () => {
  const { cases } = await import('../../evaluations/fixtures.mjs');
  const initial = cases.find(item => item.id === 'unchanged');
  const fixtures = [
    { ...initial, id: 'fixture-mismatch', status: 'partial' },
    { ...initial, id: 'fixture-error', right: Symbol('invalid source') },
    initial,
  ];
  // Nulling a file input is covered by the regular cases. An invalid fixture value exercises the thrown path.
  const report = await runEvaluation(undefined, fixtures);
  assert.equal(report.results.length, 15);
  assert.equal(report.failedTrials, 10);
  for (const row of report.results.filter(row => row.case === 'fixture-mismatch')) {
    assert.equal(row.expected.status, 'partial');
    assert.equal(row.observed.checked.status, 'completed');
    assert.equal(row.observed.checked.citations[1].path, 'b.md');
    assert.equal(row.observed.modelCalls.length, 2);
    assert.equal(row.errors[0].code, 'fixture-mismatch');
    assert.equal(row.metrics, null);
  }
  for (const row of report.results.filter(row => row.case === 'fixture-error')) {
    assert.equal(row.errors[0].code, 'trial-exception');
    assert.equal(row.observed.checked, null);
  }
  assert.ok(report.results.filter(row => row.case === initial.id).every(row => row.metrics !== null));
  assert.ok(report.aggregates.every(arm => arm.samples === 3 && arm.scoredSamples === 1 && arm.failedSamples === 2));
  let json;
  assert.equal(writeEvaluationReport(report, { write(value) { json = value; } }), 1);
  assert.equal(JSON.parse(json).results.length, 15);
});
