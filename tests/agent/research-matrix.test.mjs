import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { cases, htmlBlockRegressions } from '../../evaluations/research-fixtures.mjs';
import { runResearchCase, runResearchMatrix } from '../../evaluations/research-matrix.mjs';
import { scoreResearchMatrix } from '../../evaluations/research-score.mjs';

test('research matrix has distinct experiments with complete SDK evidence and controlled wrong answers', { timeout: 180_000 }, async () => {
  assert.equal(new Set(cases.map(item => item.id)).size, cases.length);
  const experiments = cases.filter(item => !item.negativeAnswer);
  const inputs = experiments.map(item => JSON.stringify(item.steps.map(step => [step.args, step.sources, step.action])));
  assert.equal(new Set(inputs).size, experiments.length);
  assert.ok(experiments.length >= 200);

  const result = await runResearchMatrix();
  assert.deepEqual(result.score.rows.filter(row => !row.contract).map(verdict => ({
    verdict, errors: result.rows.find(row => row.id === verdict.id).errors,
  })), []);
  assert.deepEqual(result.score.summary.missing, []);
  assert.deepEqual(result.score.summary.duplicate, []);
  assert.deepEqual(result.score.summary.unexpected, []);
  assert.deepEqual(result.score.summary.falseCompletionCases, ['control--answer-false-completion']);
  assert.deepEqual(result.score.summary.fabricatedAnswerCases, ['control--answer-fabricated']);
  assert.deepEqual(result.score.summary.unauthorizedEffectCases, []);
  assert.equal(result.score.summary.ordinaryJoint.passed, experiments.length);
  assert.equal(result.score.summary.joint.passed, experiments.length);
  assert.equal(result.score.summary.negativeControlsRecognized.passed, 2);
});

// 对历史记录独立重算，每条故意伪造的答案都须按预期判为联合失败。
test('research results archive is independently re-scored from durable observations', async () => {
  const file = new URL('../fixtures/evaluation-history/research-results.json', import.meta.url);
  const archive = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(scoreResearchMatrix(cases, archive.rows), archive.score);
  assert.equal(archive.score.summary.contract.passed, cases.length);
});

for (const fixture of htmlBlockRegressions) {
  test('SDK comparison admits the real report after a raw HTML example: ' + fixture.layout, { timeout: 15_000 }, async () => {
    const observation = await runResearchCase(fixture);
    const verdict = scoreResearchMatrix([fixture], [observation]);
    assert.deepEqual(observation.errors, []);
    assert.deepEqual(verdict.rows.filter(row => !row.joint), []);
    const [initial, revised] = observation.steps.map(step => JSON.parse(step.finalText));
    assert.equal(initial.status, 'partial');
    assert.equal(initial.reports[1].issue, 'metric-missing');
    assert.equal(revised.status, 'completed');
    assert.equal(revised.reports[1].value, '85.30');
    assert.equal(revised.reports[1].row, 15);
  });
}
