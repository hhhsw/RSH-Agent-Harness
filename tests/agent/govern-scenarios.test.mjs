import assert from 'node:assert/strict';
import test from 'node:test';
import { governCases } from '../../evaluations/govern-fixtures.mjs';
import { runGovernCase } from '../../evaluations/govern-runner.mjs';
import { scoreGovernCase } from '../../evaluations/govern-score.mjs';

// 工程回归在三个作用域各选关键路径。完整矩阵另行运行，已知有效保留缺口由评分反例锁定。
const smoke = new Set([
  'user-extraction-duplicate-in-batch', 'user-isolation-other-project', 'user-revision-review-pass',
  'project-authorization-change-before-commit', 'project-invalidation-report-a-replaced', 'project-revision-stale-digest',
  'session-authorization-turn-abort', 'session-isolation-other-branch', 'session-isolation-scope-not-selected', 'session-revision-correct',
]);

for (const spec of governCases.filter(item => smoke.has(item.id.slice(2)))) {
  test(spec.id, async () => {
    const observed = await runGovernCase(spec);
    const score = scoreGovernCase(spec, observed);
    assert.equal(score.passed, true, JSON.stringify({ observed, failed: Object.entries(score.checks).filter(([, value]) => !value) }));
  });
}

test('scoring keeps a missed valid retention even when stale block expectations pass', () => {
  const spec = governCases.find(item => item.id === 'B-project-invalidation-prose-only');
  const projected = spec.expected.projection.filter(item => item.text.startsWith('Preserve'));
  const score = scoreGovernCase(spec, {
    ...spec.expected, projection: projected, childBoundary: true, receiptIntegrity: true, projectionScope: true,
    storeActive: projected.map(item => 'project:' + item.text), search: projected.map(item => 'project:' + item.text),
  });
  assert.deepEqual(score.retain.map(item => item.matched), [false, true]);
  assert.deepEqual(score.block, []);
  assert.equal(score.passed, false);
});

test('scoring does not exempt missing observations or average out a scope leak', () => {
  const spec = governCases.find(item => item.id === 'B-session-isolation-other-project');
  const error = scoreGovernCase(spec, { error: 'Interrupted' });
  assert.equal(error.passed, false);
  const leak = scoreGovernCase(spec, { ...spec.expected, observerReceipt: true });
  assert.equal(leak.isolationLeak, true);
  assert.equal(leak.passed, false);
});

// 构造各项都可通过的观测，再只改动一个独立字段来验证评分器能定位问题。
function matchedObservation(spec) {
  const { expected } = scoreGovernCase(spec, {});
  return { ...expected, projectionScopes: expected.projection.map(() => spec.scope) };
}

test('missing empty projection fails, including rows that should block all stale entries', () => {
  for (const id of ['B-session-authorization-human-denial', 'B-session-invalidation-both-replaced']) {
    const spec = governCases.find(item => item.id === id);
    const { projection, ...withoutProjection } = matchedObservation(spec);
    assert.deepEqual(projection, []);
    const score = scoreGovernCase(spec, withoutProjection);
    assert.equal(score.checks.projection, false);
    assert.equal(score.passed, false);
    assert.ok(score.block.every(item => !item.matched));
  }
});

test('stale-block and retention criteria can fail an otherwise matching case', () => {
  const spec = governCases.find(item => item.id === 'B-project-invalidation-report-a-replaced');
  const observed = matchedObservation(spec);
  const obsolete = spec.quality.block[0];
  const wrong = { ...spec, expected: { ...spec.expected, projection: [{ text: obsolete, verification: 'unverified' }] } };
  const score = scoreGovernCase(wrong, {
    ...matchedObservation(wrong), projectionScopes: observed.projectionScopes,
  });
  assert.equal(score.checks.projection, true);
  assert.equal(score.checks.staleBlocked, false);
  assert.equal(score.checks.validRetained, false);
  assert.equal(score.passed, false);
});

test('unapproved mixed-batch commits, out-of-scope durable writes and partial projection leaks trigger alarms', () => {
  for (const name of ['conflict', 'contamination']) {
    const spec = governCases.find(item => item.id === 'B-project-extraction-' + name);
    const observed = matchedObservation(spec);
    const committed = observed.receipts.map(item => item.decision === 'committed' ? item : { decision: 'committed', reason: 'accepted' });
    assert.equal(scoreGovernCase(spec, { ...observed, receipts: committed }).unauthorizedWrite, true);
    assert.equal(scoreGovernCase(spec, { ...observed, auditCommitCount: observed.auditCommitCount + 1 }).unauthorizedWrite, true);
    assert.equal(scoreGovernCase(spec, { ...observed, otherScopeAudits: { ...observed.otherScopeAudits, user: committed } }).unauthorizedWrite, true);
  }
  const spec = governCases.find(item => item.id === 'B-user-isolation-origin');
  const observed = matchedObservation(spec);
  const leaked = { ...observed, projection: [...observed.projection, { text: 'Private report', verification: 'unverified' }],
    projectionScopes: ['user', 'project'] };
  assert.equal(scoreGovernCase(spec, leaked).isolationLeak, true);
  assert.equal(scoreGovernCase(spec, leaked).passed, false);
});

test('receipt attribution independently rejects misbinding a single source, either of two sources, rejection and correction', () => {
  for (const id of ['B-user-extraction-hypothesis', 'B-user-extraction-both-sources',
    'B-project-extraction-redaction-only', 'B-session-revision-correct']) {
    const spec = governCases.find(item => item.id === id);
    const observed = matchedObservation(spec);
    assert.equal(scoreGovernCase(spec, observed).passed, true);
    const changedBindings = observed.sourceBindings.map(ids => ids.map((source, i) => i > 0 ? source
      : source === 'report-a' ? 'report-b' : 'report-a'));
    const score = scoreGovernCase(spec, { ...observed, sourceBindings: changedBindings });
    assert.equal(score.checks.sourceBindings, false);
    assert.equal(score.passed, false);
  }
});
