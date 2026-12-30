import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runProbes, verifyComparisonLinks } from '../../evaluations/probes.mjs';

const archiveUrl = new URL('../fixtures/evaluation-history/probes.json', import.meta.url);

test('SDK probes reproduce the archived evidence, isolation and availability observations', async () => {
  const archive = JSON.parse(await readFile(archiveUrl, 'utf8'));
  const actual = await runProbes();
  // 逐条对账除平台环境以外的全部观测，不允许新运行只匹配总分。
  assert.deepEqual(actual, { ...archive, environment: actual.environment });
  assert.deepEqual(actual.metrics.trialsWithUnexpectedFailures, { observed: 0, total: 21 });
  assert.deepEqual(actual.metrics.trialsWithExpectationMisses, { observed: 6, total: 21 });
  for (const id of ['unrelated-prose', 'table-reflow']) {
    const [{ repeats, result }] = actual.cases[id];
    assert.deepEqual(repeats, [1, 2, 3]);
    assert.equal(result.expected.historicalRankingAvailable, true);
    assert.equal(result.checks.historicalAvailability, false);
    assert.equal(result.checks.currentResult, true);
    assert.equal(result.checks.evidence, true);
    assert.equal(result.checks.explicitReapproval, true);
    assert.equal(result.conservativeRecheck, true);
  }
});

test('probe evidence requires persisted task, receipt and exact current claim links', () => {
  const left = { id: 'left-citation', version: { id: 'left-version', path: 'a.md', current: true }, rowLine: 5, quote: 'left row' };
  const right = { id: 'right-citation', version: { id: 'right-version', path: 'b.md', current: true }, rowLine: 5, quote: 'right row' };
  const claimIds = ['left', 'right', 'rank'];
  const comparison = {
    reports: [left, right].map((citation, index) => ({ path: citation.version.path, status: 'verified', claimId: claimIds[index], citation })),
    outcome: { kind: 'ranked', claimId: 'rank' }, claimIds,
  };
  const stored = {
    task: { requirements: { version: 1 }, result: {
      checks: ['left-report', 'right-report', 'compare-conditions'].map((id, index) => ({ id, refs: [claimIds[index]] })),
    } },
    receipts: [{ status: 'committed', operationId: 'current-compare', taskVersion: 1, evidenceIds: claimIds }],
    claims: {
      left: { status: 'supported', links: [{ relation: 'supports', citation: left }] },
      right: { status: 'supported', links: [{ relation: 'supports', citation: right }] },
      rank: { status: 'supported', links: [left, right].map(citation => ({ relation: 'supports', citation })) },
    },
  };
  function check(data) {
    const evidence = {
      getClaim: id => data.claims[id],
      currentVersion: path => path === 'a.md' ? left.version : right.version,
    };
    const tasks = { get: () => data.task, receipts: () => data.receipts };
    return verifyComparisonLinks({ evidence, tasks }, { comparison }, 'current');
  }
  assert.equal(check(stored), true);

  const missingCheckRef = structuredClone(stored);
  missingCheckRef.task.result.checks[2].refs = [];
  assert.equal(check(missingCheckRef), false);

  const incompleteReceipt = structuredClone(stored);
  incompleteReceipt.receipts[0].evidenceIds = ['left', 'right'];
  assert.equal(check(incompleteReceipt), false);

  const unrelatedCurrentRow = structuredClone(stored);
  unrelatedCurrentRow.claims.rank.links[1].citation = { ...right, id: 'other-citation', rowLine: 7 };
  assert.equal(check(unrelatedCurrentRow), false);
});
