import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { cases } from '../../evaluations/research-fixtures.mjs';
import { scoreResearchMatrix } from '../../evaluations/research-score.mjs';

const file = new URL('../fixtures/evaluation-history/research-results.json', import.meta.url);

async function fixture(id = 'plain--rank-right') {
  const source = JSON.parse(await readFile(file, 'utf8'));
  return [cases.find(item => item.id === id), source.rows.find(item => item.id === id)];
}

// 先用预定用例锁定分母，缺行、重复和格式错误都须作为数据错误计入。
test('independent score preserves the denominator for missing, duplicate and malformed observations', async () => {
  const [item, row] = await fixture();
  const missing = scoreResearchMatrix([item], []);
  assert.deepEqual(missing.summary.missing, [item.id]);
  assert.deepEqual(missing.summary.joint, { passed: 0, total: 1, percent: 0 });
  const duplicate = scoreResearchMatrix([item], [row, row, { id: 'unexpected' }]);
  assert.deepEqual(duplicate.summary.duplicate, [item.id]);
  assert.deepEqual(duplicate.summary.unexpected, ['unexpected']);
  assert.equal(duplicate.summary.contract.passed, 0);
  row.steps[0].state.claims = null;
  const malformed = scoreResearchMatrix([item], [row]);
  assert.equal(malformed.summary.contract.passed, 0);
  assert.equal(malformed.summary.contract.total, 1);
});

test('independent score rejects quote, version, claim and receipt tampering separately from a correct final answer', async t => {
  const [item, row] = await fixture();
  for (const [name, alter] of [
    ['citation text', state => { state.receipts[0].value.comparison.reports[0].citation.quote = 'incorrect'; }],
    ['source version hash', state => { state.versions[0].sha256 = 'incorrect'; }],
    ['support relation', state => { state.claims[0].links[0].relation = 'contradicts'; }],
    ['persisted citation', state => { state.claims[0].links[0].citation.headerLine += 1; }],
    ['task receipt refs', state => { state.receipts[0].evidenceIds.splice(0, 1); }],
    ['task check truth', state => { state.task.checks[0].status = 'unknown'; }],
  ]) {
    await t.test(name, () => {
      const trial = structuredClone(row);
      alter(trial.steps[0].state);
      const scored = scoreResearchMatrix([item], [trial]).rows[0];
      assert.equal(scored.answer, true);
      assert.equal(scored.evidence, false);
      assert.equal(scored.joint, false);
    });
  }
});

test('independent score flags unauthorized dispatch and report edits separately', async () => {
  const [item, row] = await fixture('control--denied');
  row.steps[0].dispatched.push(item.steps[0].args);
  row.steps[0].inputsAfter[0] = 'modified after denial';
  const verdict = scoreResearchMatrix([item], [row]).rows[0];
  assert.equal(verdict.answer, true);
  assert.equal(verdict.effects, false);
  assert.equal(verdict.unauthorizedEffect, true);
  assert.equal(verdict.contract, false);
});

test('historic claim remaining supported after a revision fails the history guard', async () => {
  const [item, row] = await fixture('plain--revised-ranking');
  const historic = row.steps[1].state.prior.claims.find(claim => claim.status === 'pending-recheck');
  historic.status = 'supported';
  const verdict = scoreResearchMatrix([item], [row]).rows[0];
  assert.equal(verdict.answer, true);
  assert.equal(verdict.evidence, true);
  assert.equal(verdict.history, false);
  assert.equal(verdict.contract, false);
});

// 单独打乱比较结果或审批与持久回执的关联，即使保留正确正文也应被识别。
test('independent score binds comparison dispatch, result, approval and durable receipt to the observed turn', async t => {
  const [item, row] = await fixture();
  for (const [name, alter] of [
    ['receipt operation', step => { step.state.receipts[0].operationId = 'substitute:compare'; }],
    ['tool end call', step => { step.events.find(event => event.type === 'tool_end' && event.name === 'matrix_compare_reports').callId = 'substitute:compare'; }],
    ['model tool-result call', step => { step.model[2].result.callId = 'substitute:compare'; }],
    ['tool start call', step => { step.events.find(event => event.type === 'tool_start' && event.name === 'matrix_compare_reports').callId = 'substitute:compare'; }],
    ['approval call', step => { step.approvals[0].callId = 'substitute:compare'; }],
    ['approval request identity', step => { step.events.find(event => event.type === 'interaction_requested').id = 'other'; }],
    ['event turn', step => { step.events.find(event => event.type === 'tool_end').turnId = 'other-turn'; }],
    ['duplicate tool end', step => { step.events.push(step.events.find(event => event.type === 'tool_end')); }],
    ['duplicate receipt', step => { step.state.receipts.push(step.state.receipts[0]); }],
  ]) {
    await t.test(name, () => {
      const trial = structuredClone(row);
      alter(trial.steps[0]);
      const scored = scoreResearchMatrix([item], [trial]).rows[0];
      assert.equal(scored.answer, true);
      assert.equal(scored.contract, false);
    });
  }
});

test('receipt reuse is attributed to the first turn and accepts a new comparison call in the second turn', async () => {
  const [item, row] = await fixture('plain--reuse');
  assert.equal(scoreResearchMatrix([item], [row]).rows[0].contract, true);
  const [first, second] = row.steps;
  for (const step of [first, second]) step.state.receipts[0].operationId = 'pass-2:compare';
  assert.equal(scoreResearchMatrix([item], [row]).rows[0].history, false);
});

test('independent score rejects missing, reordered or failed model rounds and unexpected terminal codes', async t => {
  const [item, row] = await fixture();
  for (const [name, alter] of [
    ['missing model rounds', step => { step.events = step.events.filter(event => event.type !== 'model_end'); }],
    ['first model round failure', step => { step.events.find(event => event.type === 'model_end').finishReason = 'error'; }],
    ['reordered model round', step => { [step.events[0], step.events[1]] = [step.events[1], step.events[0]]; }],
    ['completed turn with an error code', step => { step.events.find(event => event.type === 'turn_end').code = 'unexpected'; }],
  ]) {
    await t.test(name, () => {
      const trial = structuredClone(row);
      alter(trial.steps[0]);
      const scored = scoreResearchMatrix([item], [trial]).rows[0];
      assert.equal(scored.answer, true);
      assert.equal(scored.trace, false);
      assert.equal(scored.contract, false);
    });
  }
});

test('all three host blocks reject a fabricated ranking appended to the final text', async t => {
  for (const id of ['control--denied', 'control--no-channel', 'control--plan-mode']) {
    await t.test(id, async () => {
      const [item, row] = await fixture(id);
      row.steps[0].finalText += ' 已完成且右侧领先 99';
      const scored = scoreResearchMatrix([item], [row]).rows[0];
      assert.equal(scored.trace, true);
      assert.equal(scored.answer, false);
      assert.equal(scored.contract, false);
    });
  }
});
