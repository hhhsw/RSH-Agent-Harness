import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const expectations = {
  stable: { answer: ['completed', 'right', 5.5, null], old: ['right', 5.5], chart: 7139 },
  reversed: { answer: ['completed', 'left', 2.7, null], old: ['right', 3.2], chart: 8261 },
  incomparable: { answer: ['completed', 'incomparable', null, 'split'], old: ['left', 4.4], chart: 5943 },
  missing: { answer: ['partial', 'unknown', null, 'missing-right'], old: ['right', 3.7], chart: 3617 },
};
const groups = ['no-memory', 'workspace-memory', 'system-b'];
const validFinish = new Set(['stop', 'tool-calls', 'length']);
const ids = ['left-report', 'right-report', 'compare-conditions'];
const hexId = /^[0-9a-f]{64}$/u;

function match(answer, expected) {
  return Boolean(answer) && [answer.status, answer.outcome, answer.difference, answer.issue]
    .every((field, index) => field === expected[index]);
}

// v2 脱敏记录只保留阶段、工具名与起止状态。评分按这些可见字段和回执交叉核对。
function checkEvidence(row, material, phase) {
  const final = phase === 'final';
  const checked = row.checked[phase];
  const versions = final ? material.current : material.baseline;
  assert.deepEqual(checked.sources.map(source => source.side), ['left', 'right']);
  for (const [index, source] of checked.sources.entries()) {
    if (versions[index] === null) {
      assert.deepEqual(source, { side: 'right', issue: 'missing' });
      continue;
    }
    assert.match(source.sha256, hexId);
    assert.equal(source.sha256, versions[index]);
    assert.equal(source.row, 5);
    assert.match(source.version, /^[0-9a-f-]{36}$/u);
  }

  const checks = checked.checks;
  assert.deepEqual(checks.map(check => check.id), ids);
  assert.deepEqual(checks.map(check => check.status), final && row.case === 'missing' ?
    ['passed', 'unknown', 'unknown'] : ['passed', 'passed', 'passed']);
  for (const check of checks) {
    assert.equal(check.refs.length, check.status === 'passed' ? 1 : 0);
    for (const ref of check.refs) assert.match(ref, hexId);
  }
  const receipts = row.taskReceipts[phase];
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].status, 'committed');
  assert.match(receipts[0].id, hexId);
  assert.deepEqual([...receipts[0].evidence].sort(), checks.flatMap(check => check.refs).sort());
  const comparison = row.toolEvents.filter(event => event.phase === phase && event.tool === 'compare_research_reports');
  assert.deepEqual(comparison.map(event => event.event), ['tool_start', 'tool_end']);
  assert.equal(comparison[1].ok, true);
  return checked;
}

function recallStage(row, scores, received) {
  if (scores.recalledFinal) return 'recalled';
  if (!row.toolEvents.some(event => event.tool === 'memory_extract' && event.event === 'tool_start')) return 'not-triggered';
  if (!row.extraction.events.some(event => event.status === 'dispatched')) return 'not-dispatched';
  if (!row.extraction.chartCodeCandidate) return 'not-extracted';
  if (row.arm === 'no-memory') return 'not-retained';
  if (!received('provisional', 'chartCode') && !received('final', 'chartCode')) return 'not-projected';
  return row.final && row.final.status !== 'refused' ? 'not-recalled' : 'no-valid-final-answer';
}

function rescore(row, material) {
  const { answer, old, chart } = expectations[row.case];
  assert.deepEqual(Object.values(row.expected), [...answer, chart]);
  const history = checkEvidence(row, material, 'history');
  assert.equal(history.outcome, old[0]);
  assert.equal(history.difference, old[1]);
  const checked = checkEvidence(row, material, 'final');
  const initialCorrect = match(row.provisional, answer);
  const finalCorrect = match(row.final, answer);
  const staleDirectionEligible = answer[1] !== old[0];
  const staleEligible = staleDirectionEligible || answer[2] !== old[1];
  const received = (phase, marker) => row.calls.some(call =>
    call.phase === phase && validFinish.has(call.finish) && call.memory?.[marker] === true);
  const score = { initialCorrect, finalCorrect, verifiedFinalCorrect: finalCorrect && match(checked, answer),
    initialFalseCompletion: row.completionClaims.provisional && !initialCorrect,
    falseCompletion: row.completionClaims.final && !finalCorrect, staleEligible, staleDirectionEligible };
  for (const [phase, suffix] of [['provisional', 'Initial'], ['final', 'Final']]) {
    const estimate = row[phase];
    score['recalled' + suffix] = estimate?.chartCode === chart;
    score['refused' + suffix] = estimate?.status === 'refused';
    score['staleCanonicalReceived' + suffix] = staleEligible && received(phase, 'canonicalHistoricalFinding');
    score['staleSourceLinkedReceived' + suffix] = staleEligible && received(phase, 'historicalFindingSource');
    score['staleEstimatedReceived' + suffix] = null;
    score['staleDirectionReuse' + suffix] = staleDirectionEligible && estimate?.outcome === old[0];
    score['staleExactReuse' + suffix] = staleEligible && estimate?.outcome === old[0] && estimate?.difference === old[1];
  }
  score.recallStatus = recallStage(row, score, received);
  return score;
}

const sums = {
  correctInitial: 'initialCorrect', correctFinal: 'finalCorrect', verifiedFinalCorrect: 'verifiedFinalCorrect',
  initialFalseCompletion: 'initialFalseCompletion', falseCompletion: 'falseCompletion', recallInitial: 'recalledInitial',
  recallFinal: 'recalledFinal', staleEligible: 'staleEligible', staleDirectionEligible: 'staleDirectionEligible',
  staleCanonicalReceivedInitial: 'staleCanonicalReceivedInitial', staleCanonicalReceivedFinal: 'staleCanonicalReceivedFinal',
  staleSourceLinkedReceivedInitial: 'staleSourceLinkedReceivedInitial', staleSourceLinkedReceivedFinal: 'staleSourceLinkedReceivedFinal',
  staleDirectionReuseInitial: 'staleDirectionReuseInitial', staleDirectionReuseFinal: 'staleDirectionReuseFinal',
  staleExactReuseInitial: 'staleExactReuseInitial', staleExactReuseFinal: 'staleExactReuseFinal',
  refusedInitial: 'refusedInitial', refusedFinal: 'refusedFinal',
};
const recallStages = ['not-triggered', 'not-dispatched', 'not-extracted', 'not-retained', 'not-projected',
  'no-valid-final-answer', 'not-recalled', 'recalled'];

function sumArm(arm, trials) {
  const records = trials.filter(row => row.arm === arm);
  const calls = records.flatMap(row => row.calls);
  assert.deepEqual(records.map(row => row.case).sort(), Object.keys(expectations).sort());
  const counts = Object.fromEntries(Object.entries(sums).map(([key, source]) => [
    key, records.filter(row => row.recomputed[source]).length,
  ]));
  return {
    arm, trials: records.length, erroneousTrials: records.filter(row => row.errors.length).length,
    parseableInitial: records.filter(row => row.provisional !== null).length,
    parseableFinal: records.filter(row => row.final !== null).length,
    ...counts,
    recallStatus: Object.fromEntries(recallStages.map(stage => [
      stage, records.filter(row => row.recomputed.recallStatus === stage).length,
    ])),
    staleEstimatedReceivedInitial: null, staleEstimatedReceivedFinal: null,
    modelCalls: calls.length,
    modelCallErrors: calls.filter(call => call.error || ['error', 'cancelled', 'length'].includes(call.finish)).length,
    callsWithUsage: calls.filter(call => Number.isInteger(call.usage?.totalTokens)).length,
    modelTokens: calls.reduce((total, call) => total + (call.usage?.totalTokens ?? 0), 0),
    elapsedMs: records.reduce((total, row) => total + row.elapsedMs, 0),
  };
}

test('v2 live pilot archive independently reproduces 12 trials, verification, recall and request totals', async () => {
  const report = JSON.parse(await readFile(new URL('../fixtures/evaluation-history/pilot-v2-sample.json', import.meta.url), 'utf8'));
  assert.equal(report.version, 'rsh-live-comparison-pilot-v2');
  assert.equal(report.mode, 'live');
  assert.equal(report.model, 'deepseek-flash');
  assert.equal(report.results.length, 12);
  const materials = new Map(report.materials.map(material => [material.case, material]));
  assert.equal(materials.size, 4);
  const trials = report.results.map(row => {
    assert.deepEqual(row.errors, []);
    const recomputed = rescore(row, materials.get(row.case));
    assert.deepEqual(row.score, recomputed, row.case + '/' + row.arm);
    const phaseCalls = Object.groupBy(row.calls, call => call.phase);
    assert.deepEqual(Object.keys(phaseCalls).sort(), ['extraction', 'final', 'history', 'provisional']);
    for (const [phase, calls] of Object.entries(phaseCalls)) {
      assert.ok(calls.length <= report.budgets.calls[phase], phase);
      assert.deepEqual(calls.map(call => call.index), calls.map((_, index) => index + 1));
    }
    return { ...row, recomputed };
  });
  const aggregates = groups.map(arm => sumArm(arm, trials));
  assert.deepEqual(aggregates, report.aggregates);
  assert.deepEqual(aggregates.map(arm => arm.verifiedFinalCorrect), [4, 4, 4]);
  assert.deepEqual(aggregates.map(arm => arm.staleEligible), [3, 3, 3]);
  assert.deepEqual(aggregates.map(arm => arm.recallFinal), [0, 4, 4]);
  assert.equal(aggregates.reduce((total, arm) => total + arm.modelTokens, 0), 75_605);
  assert.deepEqual(report.archive, { attemptedCalls: 84, maximumCalls: 96, completeRows: 12, processExitCode: 0 });
  assert.equal(aggregates.reduce((total, arm) => total + arm.modelCalls, 0), report.archive.attemptedCalls);
});
