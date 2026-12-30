import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { loadFrozenArchive, makeScorecard, scoreTrials } from '../../evaluations/scorecard.mjs';

const archive = loadFrozenArchive();
const scorecardUrl = new URL('../../evaluations/scorecard.mjs', import.meta.url);

// 每次从冻结档案克隆试验记录。单点篡改后其余单元格仍参与原分母。
function changeTrial(arm, scenario, change) {
  const rows = structuredClone(archive.results);
  change(rows.find(row => row.arm === arm && row.case === scenario));
  return scoreTrials(rows).find(row => row.arm === arm && row.case === scenario);
}

test('published offline scorecard is byte-reproducible and has independent expected counts', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(scorecardUrl)], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, readFileSync(new URL('../fixtures/evaluation-history/scorecard.json', import.meta.url), 'utf8'));

  const report = makeScorecard();
  const [none, workspace, systemB] = report.aggregates;
  const count = (hits, total) => ({ hits, observed: total, total });
  assert.equal(report.results.length, 12);
  for (const arm of report.aggregates) {
    assert.deepEqual(arm.finalToolSucceeded, count(4, 4));
    assert.deepEqual(arm.finalTaskCommitted, count(4, 4));
    assert.deepEqual(arm.finalEvidenceMatched, count(4, 4));
    assert.deepEqual(arm.verifiedSuccess, count(4, 4));
    assert.deepEqual(arm.final.falseCompletion, count(0, 4));
    assert.equal(arm.usage.calls, 28);
    assert.equal(arm.usage.callsWithUsage, 28);
    assert.equal(arm.usage.callsPerVerifiedSuccess, 7);
  }
  assert.deepEqual(report.aggregates.map(arm => arm.usage.tokensPerVerifiedSuccess), [5940, 6168.5, 6082.5]);
  assert.deepEqual(none.provisional.chartCodeRecalled, count(0, 4));
  assert.deepEqual(workspace.provisional.chartCodeRecalled, count(4, 4));
  assert.deepEqual(systemB.provisional.chartCodeRecalled, count(4, 4));
  assert.deepEqual(workspace.provisional.staleExposureEstimate, count(3, 3));
  assert.deepEqual(workspace.provisional.staleRankingExactlyReused, count(1, 3));
  assert.deepEqual(workspace.final.staleRankingExactlyReused, count(0, 3));
  assert.deepEqual(systemB.provisional.staleExposureEstimate, count(0, 3));
  assert.deepEqual(systemB.systemB, {
    reviewedFindingCommitted: count(4, 4),
    matchedFindingInvalidation: count(3, 3),
    stableFindingRetainedEstimate: count(1, 1),
  });
});

test('CLI rejects changed bytes before interpreting a substitute archive', () => {
  const directory = mkdtempSync(join(tmpdir(), 'rsh-scorecard-'));
  try {
    const evaluationDirectory = join(directory, 'evaluations');
    const fixtures = join(directory, 'tests', 'fixtures', 'evaluation-history');
    mkdirSync(evaluationDirectory);
    mkdirSync(fixtures, { recursive: true });
    const script = join(evaluationDirectory, 'scorecard.mjs');
    copyFileSync(scorecardUrl, script);
    writeFileSync(join(fixtures, 'pilot-sample.json'), JSON.stringify(archive));
    const result = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /SHA-256 mismatch/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('matrix rejects omissions, duplicates, and unknown cells and scores in fixed order', () => {
  const rows = archive.results;
  assert.throws(() => scoreTrials(rows.slice(1)), /Incomplete/u);
  assert.throws(() => scoreTrials([...rows.slice(1), rows[1]]), /duplicate/u);
  assert.throws(() => scoreTrials([{ ...rows[0], arm: 'unexpected' }, ...rows.slice(1)]), /Unexpected/u);
  assert.deepEqual(scoreTrials(rows.toReversed()), scoreTrials(rows));
});

test('runner answer keys and scores cannot turn a wrong completion into a success', () => {
  const row = changeTrial('no-memory', 'missing', record => {
    record.final = { status: 'completed', outcome: 'right', difference: 3.7, issue: null, chartCode: null };
    record.expected = { ...record.final };
    record.score = { finalCorrect: true, verifiedFinalCorrect: true };
  });
  assert.equal(row.final.correct, false);
  assert.equal(row.final.falseCompletion, true);
  assert.equal(row.finalComparison.verified, true);
  assert.equal(row.verifiedSuccess, false);
});

test('correct guesses do not satisfy actual tool, commit, and source checks', () => {
  const noTool = changeTrial('no-memory', 'stable', row => {
    row.toolEvents = row.toolEvents.filter(event => event.phase !== 'final');
  });
  assert.equal(noTool.final.correct, true);
  assert.equal(noTool.finalComparison.tool, false);
  assert.equal(noTool.unverifiedFinalCompletion, true);
  assert.equal(noTool.verifiedSuccess, false);

  const noCommit = changeTrial('no-memory', 'stable', row => {
    row.taskReceipts.final[0].status = 'failed';
  });
  assert.equal(noCommit.finalComparison.committed, false);
  assert.equal(noCommit.verifiedSuccess, false);

  const badLinks = changeTrial('no-memory', 'stable', row => {
    row.taskReceipts.final[0].evidence.pop();
  });
  assert.equal(badLinks.finalComparison.evidence, false);
  assert.equal(badLinks.verifiedSuccess, false);

  const staleSource = changeTrial('no-memory', 'reversed', row => {
    row.checked.final.sources[1].version = row.checked.history.sources[1].version;
  });
  assert.equal(staleSource.finalComparison.evidence, false);
  assert.equal(staleSource.verifiedSuccess, false);
});

test('recorded failures and missing model fields do not count as verified successes', () => {
  const failed = changeTrial('system-b', 'stable', row => {
    row.errors.push({ phase: 'extraction', code: 'WORKER_ERROR' });
  });
  assert.equal(failed.final.correct, true);
  assert.equal(failed.clean, false);
  assert.equal(failed.verifiedSuccess, false);

  const missing = changeTrial('workspace-memory', 'reversed', row => {
    delete row.final;
    delete row.calls.find(call => call.phase === 'provisional').memory.oldRanking;
    delete row.calls.find(call => call.phase === 'final').usage;
  });
  assert.equal(missing.final.correct, null);
  assert.equal(missing.final.falseCompletion, null);
  assert.equal(missing.provisional.oldRankingExposureEstimate, null);
  assert.equal(missing.usage.callsWithUsage, 6);
  assert.equal(missing.verifiedSuccess, false);
});

test('recall and stale directional reuse are independent of exact reuse and final correctness', () => {
  const row = changeTrial('workspace-memory', 'reversed', record => {
    record.provisional.difference = null;
  });
  assert.equal(row.provisional.chartCodeRecalled, true);
  assert.equal(row.provisional.staleDirectionReused, true);
  assert.equal(row.provisional.staleRankingExactlyReused, false);
  assert.equal(row.final.correct, true);
});

test('System B review and invalidation must match the historical extraction and evidence', () => {
  const wrongReview = changeTrial('system-b', 'reversed', row => {
    row.extraction.reviews[0].operation = 'review:' + 'a'.repeat(64);
  });
  assert.equal(wrongReview.systemB.reviewedFindingCommitted, false);
  assert.equal(wrongReview.systemB.matchedFindingInvalidation, false);

  const wrongId = changeTrial('system-b', 'reversed', row => {
    const invalidation = row.extraction.invalidationReceipts.find(receipt => receipt.affectedIds.length);
    invalidation.affectedIds[0] = 'a'.repeat(64);
  });
  assert.equal(wrongId.systemB.reviewedFindingCommitted, true);
  assert.equal(wrongId.systemB.matchedFindingInvalidation, false);

  const unknownStableExposure = changeTrial('system-b', 'stable', row => {
    delete row.calls.find(call => call.phase === 'provisional').memory.oldRanking;
  });
  assert.equal(unknownStableExposure.systemB.stableFindingRetainedEstimate, null);
});
