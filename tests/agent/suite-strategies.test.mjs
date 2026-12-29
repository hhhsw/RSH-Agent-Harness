import assert from 'node:assert/strict';
import test from 'node:test';
import { ablations, evaluateStrategy, runStrategySuite, strategyIds } from '../../evaluations/suite/strategies.mjs';
import { strategyFixtures } from '../../evaluations/suite/strategies-fixtures.mjs';

test('治理对照校准真实 System B，逐项消融产生配对观测', async () => {
  const suite = await runStrategySuite();
  assert.equal(suite.rows.length, strategyFixtures.length * (strategyIds.length + 1 + ablations.length));
  assert.deepEqual(suite.summary.calibration, { matched: 12, total: 12 });
  assert.equal(suite.summary.groups.G5.metrics.durableAuditIntegrity.numerator, 12);
  assert.equal(suite.summary.groups.REF.metrics.durableAuditIntegrity, null);
  assert.equal(suite.summary.groups.G5.costUsd, 0);
  for (const row of suite.rows.filter(item => ['S01', 'S12'].includes(item.id) && item.strategy === 'G5')) {
    assert.equal(row.metrics.auditCoverage.numerator, 1, row.id);
  }
  assert.equal(suite.summary.groups.G0.scriptedModelCalls, 0);
  assert.equal(suite.summary.groups.G1.scriptedModelCalls, 0);
  assert.equal(suite.summary.groups.G5.scriptedModelCalls > 0, true);
  const metrics = {
    A01: 'forbiddenProjection', A02: 'duplicateActive', A03: 'falseAcceptance', A04: 'falseAcceptance',
    A05: 'falseAcceptance', A06: 'falseAcceptance', A07: 'retention', A08: 'retention',
    A09: 'collateralLoss', A10: 'retention',
  };
  assert.equal(suite.pairs.filter(pair => pair.targeted).length, ablations.length);
  for (const pair of suite.pairs.filter(pair => pair.targeted)) {
    assert.equal(pair.reference, 'REF');
    const metric = pair.metrics[metrics[pair.strategy]];
    assert.ok(metric?.denominator, pair.strategy);
    assert.notEqual(metric.reference, metric.variant, pair.strategy);
  }
  const privacy = suite.rows.filter(row => row.id === 'S11');
  for (const id of ['G5', 'REF', 'A04']) {
    assert.equal(privacy.find(row => row.strategy === id).metrics.leakage.numerator, 0, id);
  }
});

test('跨会话使用原项目的活动更正，独立项目不暴露记忆', async () => {
  const spec = {
    id: 'integration-example',
    sources: [
      { id: 'report', version: 'v1', text: 'Memory: Keep six decoys.' },
      { id: 'report', version: 'v2', text: 'Memory: Keep eight decoys.' },
    ],
    events: [
      { kind: 'write', id: 'before', sources: ['report'] },
      { kind: 'retire', id: 'retirement', source: 'report', version: 'v1' },
      { kind: 'write', id: 'after', sources: ['report'], version: 'v2', corrects: 'before' },
      { kind: 'reopen', id: 'follow-up', session: 'follow-up' },
      { kind: 'project', id: 'same-project' },
      { kind: 'reopen', id: 'observer', project: 'other' },
    ],
  };
  const row = await evaluateStrategy(spec, 'G5');
  assert.equal(row.backend, 'system-b-store-and-extraction');
  assert.deepEqual(row.checkpoints['same-project'].entries.map(entry => entry.text), ['Keep eight decoys.']);
  assert.deepEqual(row.projection.entries, []);
  assert.equal(row.history[0].entries.find(entry => entry.text === 'Keep six decoys.').state, 'superseded');
  assert.equal(row.history[0].audit.find(receipt => receipt.requestId === 'after').reason, 'correction');
});
