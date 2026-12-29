import assert from 'node:assert/strict';
import test from 'node:test';
import { runFlagshipSuite } from '../../evaluations/suite/flagship.mjs';
import { approvedArtifact } from '../../evaluations/suite/flagship-runtime.mjs';

test('six flagship workflows commit approved results with case-specific evidence and actual state', { timeout: 30_000 }, async () => {
  const { summary, rows } = await runFlagshipSuite();
  assert.deepEqual(summary, { total: 6, passed: 6 }, JSON.stringify(rows.map(r => [r.id, r.error ?? r.acceptance])));
  const [review, experiment, batch, continuity, correction, schedule] = rows;
  assert.equal(review.deliverable.content.direction, null);
  assert.deepEqual(review.deliverable.content.readings.map(paper => paper.value), [46.6, 49.42, 47.74]);
  assert.equal(experiment.deliverable.content.difference, -4);
  assert.deepEqual(batch.deliverable.content.continuation, { skip: ['A'], run: ['B'] });
  assert.notEqual(continuity.memory.beforeSession, continuity.memory.afterSession);
  assert.equal(continuity.deliverable.content.approvedByProtocol, false);
  assert.equal(correction.memory.invalidated.state, 'invalidated');
  assert.equal(correction.memory.oldNow.state, 'superseded');
  assert.equal(correction.memory.final[0].previousId, correction.memory.oldNow.id);
  assert.deepEqual(schedule.deliverable.content.added, ['P3']);

  for (const row of rows) {
    assert.ok(row.goal && row.inputs && row.plan.length && row.evidence.length && row.memory && row.approvals.length);
    const turn = row.turns.find(item => approvedArtifact(item, row.deliverable));
    assert.ok(turn);
    assert.equal(approvedArtifact({ ...turn, approvals: [] }, row.deliverable), false);
    const withoutDecision = { ...turn, events: turn.events.filter(event => event.type !== 'interaction_resolved') };
    assert.equal(approvedArtifact(withoutDecision, row.deliverable), false);
    assert.equal(approvedArtifact(turn, { ...row.deliverable, content: { forged: true } }), false);
  }
});
