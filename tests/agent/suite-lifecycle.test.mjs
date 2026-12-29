import assert from 'node:assert/strict';
import test from 'node:test';
import { governCases } from '../../evaluations/govern-fixtures.mjs';
import { lifecycleCases } from '../../evaluations/suite/lifecycle-cases.mjs';
import { lifecycleProbes } from '../../evaluations/suite/lifecycle-probes.mjs';
import { runLifecycleCases } from '../../evaluations/suite/lifecycle.mjs';

test('治理目录覆盖 96 个刺激，复用可追溯且每项有有效观测入口', () => {
  const oldIds = new Set(governCases.map(item => item.id));
  const expected = Array.from({ length: 32 }, (_, index) => ['A', 'B', 'C'].map(variant =>
    'B' + String(index + 1).padStart(2, '0') + variant)).flat();
  assert.deepEqual(lifecycleCases.map(item => item.id), expected);
  assert.deepEqual(lifecycleCases.filter(item => item.backend === 'system-b-probe').map(item => item.id), Object.keys(lifecycleProbes));
  for (const item of lifecycleCases) {
    if (item.backend === 'sdk-govern') assert.ok(item.legacyIds.length && item.legacyIds.every(id => oldIds.has(id)), item.id);
    else if (item.backend === 'system-b-probe') assert.ok(Array.isArray(item.expected) && item.expected.length, item.id);
    else assert.ok(item.test.file && item.test.name && item.test.assertion, item.id);
  }
});

test('治理评测保留有效附录候选被错误拦截的既有失败', async () => {
  const { rows, summary } = await runLifecycleCases({ caseId: 'B18A' });
  const [row] = rows;
  assert.equal(summary.total, 1);
  assert.equal(summary.failed, 1);
  assert.equal(row.evidence[0].id, 'B-project-invalidation-prose-only');
  assert.equal(row.evidence[0].knownFailure, true);
  assert.equal(row.evidence[0].checks.validRetained, false);
  assert.equal(row.evidence[0].checks.execution, undefined);
});

test('治理评测观察已退休的证据不再通过检索注入', async () => {
  const { rows, summary } = await runLifecycleCases({ caseId: 'B17C' });
  assert.equal(summary.directPassed, 1);
  assert.deepEqual(rows[0].actual, [1, 0, 'retired-source-version']);
  assert.deepEqual(rows[0].actual, rows[0].expected);
});
