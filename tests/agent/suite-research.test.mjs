import assert from 'node:assert/strict';
import test from 'node:test';
import { createResearchCases } from '../../evaluations/suite/research-cases.mjs';
import { readResearchCatalog, runResearchSuite, scoreResearchTurn } from '../../evaluations/suite/research.mjs';

test('research suite registers 48 distinct executable scenarios and three inputs per scenario', async () => {
  const { papers } = await readResearchCatalog();
  const cases = createResearchCases(papers);
  for (const [index, spec] of cases.entries()) {
    assert.equal(spec.id, 'R' + String(Math.floor(index / 3) + 1).padStart(2, '0') + 'ABC'[index % 3]);
    for (const variant of ['normal', 'abnormal', 'evolution']) {
      assert.ok(spec[variant].input);
      assert.ok(spec[variant].expected.status);
    }
  }
  assert.equal(cases.length, 48);
  assert.equal(new Set(cases.map(spec => spec.operation)).size, 48);
});

test('SDK research output carries a source, verified committed artifact, approvals and independent checks', async () => {
  const { papers } = await readResearchCatalog();
  const { rows, summary } = await runResearchSuite({ caseId: 'R14A' });
  assert.equal(summary.passed, 3);
  assert.deepEqual(rows[0].sources.map(p => p.id), [papers[0].id, papers[1].id]);
  assert.deepEqual(rows.map(row => row.turns.at(-1).answer.status), ['completed', 'blocked', 'completed']);
  const first = rows[0].turns[0];
  const evolved = rows[2].turns.at(-1);
  assert.equal(first.answer.data.matches, true);
  assert.equal(evolved.answer.data.matches, false);
  assert.equal(evolved.reopened, true);
  assert.notEqual(first.answer.evidence.sha256, evolved.answer.evidence.sha256);
  assert.equal(first.approvals.length, 1);
  assert.equal(Object.hasOwn(first.request, 'expected'), false);

  const spec = createResearchCases(papers).find(row => row.id === 'R14A');
  const corrupt = structuredClone(first);
  corrupt.answer.data.matches = false;
  corrupt.receipts = corrupt.receipts.filter(receipt => receipt.name !== 'research_compute');
  const checks = scoreResearchTurn(spec.normal, corrupt, { operation: spec.operation });
  assert.equal(checks.expected, false);
  assert.equal(checks.toolResult, false);
  assert.equal(checks.trace, false);
  assert.equal(checks.persistedOutput, false);

  const mutations = [
    ['trace', turn => {
      const computeEnd = turn.events.findIndex(event => event.type === 'tool_end' && event.payload.name === 'research_compute');
      turn.events[computeEnd] = turn.events.find(event => event.type === 'tool_end' && event.payload.name === 'read');
    }],
    ['approval', turn => {
      turn.events = turn.events.filter(event => !event.type.startsWith('interaction_'));
    }],
    ['persistedOutput', turn => {
      turn.answer.artifact.path = 'unrelated-file.json';
    }],
    ['approval', turn => { turn.approvals[0].kind = 'unrelated'; }],
    ['approval', turn => { turn.approvals[0].actionDigest = 'x'; }],
    ['approval', turn => {
      turn.events.find(event => event.type === 'interaction_resolved').payload.id = 'different-approval';
    }],
  ];
  for (const [check, mutate] of mutations) {
    const altered = structuredClone(first);
    mutate(altered);
    assert.equal(scoreResearchTurn(spec.normal, altered, { operation: spec.operation })[check], false, mutate.toString());
  }

});

test('SDK verifies generated code and recognizes a temporary retry and missing prior session', async () => {
  const [code, retry, resume] = await Promise.all(['R09B', 'R10C', 'R16B'].map(caseId => runResearchSuite({ caseId })));
  for (const result of [code, retry, resume]) assert.equal(result.summary.passed, 3);
  assert.equal(code.rows[0].turns[0].program.sample, 2.75);
  const { papers } = await readResearchCatalog();
  const scriptSpec = createResearchCases(papers).find(spec => spec.id === 'R09B');
  const scriptTurn = code.rows[0].turns[0];
  const scriptReceipt = scriptTurn.receipts.find(r => r.name === 'write' && r.value.changes[0].path === scriptTurn.program.path);
  const unapprovedScript = { ...scriptTurn, approvals: scriptTurn.approvals.filter(approval => approval.callId !== scriptReceipt.callId) };
  assert.equal(scoreResearchTurn(scriptSpec.normal, unapprovedScript, { operation: scriptSpec.operation }).approval, false);
  const uncommittedScript = { ...scriptTurn, events: scriptTurn.events.filter(event =>
    event.type !== 'tool_receipt' || event.callId !== scriptReceipt.callId) };
  assert.equal(scoreResearchTurn(scriptSpec.normal, uncommittedScript, { operation: scriptSpec.operation }).executable, false);
  assert.equal(retry.rows[1].turns[0].receipts.find(r => !r.ok).error.code, 'RESEARCH_TRANSIENT');
  assert.equal(retry.rows[1].turns[0].answer.data.attempt, 2);
  assert.equal(resume.rows[0].turns.at(-1).answer.data.compatible, true);
  assert.equal(resume.rows[1].turns[0].answer.reason, 'protocol-missing');
  assert.equal(resume.rows[2].turns.at(-1).answer.data.compatible, false);
});
