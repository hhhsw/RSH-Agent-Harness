import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { governCases } from '../govern-fixtures.mjs';
import { runGovernCase } from '../govern-runner.mjs';
import { scoreGovernCase } from '../govern-score.mjs';
import { runContractTests } from './harness.mjs';
import { lifecycleCases } from './lifecycle-cases.mjs';
import { observeLifecycleProbe } from './lifecycle-probes.mjs';

const legacyCases = new Map(governCases.map(item => [item.id, item]));

async function observeLegacy(id) {
  const spec = legacyCases.get(id);
  if (!spec) return { id, status: 'unverified', reason: 'missing-legacy-spec' };
  const raw = await runGovernCase(spec);
  const score = scoreGovernCase(spec, raw);
  const actual = { ...raw, ...(raw.error && { error: 'sdk-execution-error' }) };
  return { id, stimulus: spec.input, status: score.passed ? 'passed' : 'failed', actual, ...score };
}

export async function runLifecycleCases({ caseId } = {}) {
  const selected = caseId === undefined ? lifecycleCases : lifecycleCases.filter(item => item.id === caseId);
  if (!selected.length) throw new RangeError('未知治理生命周期编号。');
  const contracts = runContractTests(selected.filter(item => item.backend === 'node-test'));
  const scores = new Map();
  // 同一个既有轨迹即使被多个命题关联，也只执行一次，并保留其旧 ID。
  for (const item of selected) {
    if (item.backend === 'node-test') continue;
    if (item.backend === 'sdk-govern') {
      const observations = [];
      for (const id of item.legacyIds) observations.push(await observeLegacy(id));
      const status = observations.every(result => result.status === 'passed') ? 'passed'
        : observations.some(result => result.status === 'failed') ? 'failed' : 'unverified';
      scores.set(item.id, { ...item, status, evidence: observations });
      continue;
    }
    try {
      const actual = await observeLifecycleProbe(item.id);
      scores.set(item.id, { ...item, actual, status: isDeepStrictEqual(actual, item.expected) ? 'passed' : 'failed' });
    } catch (error) {
      scores.set(item.id, { ...item, status: 'unverified', reason: 'probe-execution-error',
        error: { type: error.name, code: error.code } });
    }
  }
  const contractResult = await contracts;
  for (const row of contractResult.rows) scores.set(row.id, row);
  const rows = selected.map(item => scores.get(item.id));
  const count = (status, predicate = () => true) => rows.filter(row => row.status === status && predicate(row)).length;
  return {
    summary: {
      total: rows.length, passed: count('passed'), failed: count('failed'), skipped: count('skipped'),
      unverified: count('unverified'), directPassed: count('passed', row => row.coverage === 'direct'),
      partialPassed: count('passed', row => row.coverage === 'partial'),
      reused: rows.filter(row => row.reused).length,
      distinctLegacyCases: new Set(rows.flatMap(row => row.legacyIds ?? [])).size,
      distinctExistingTests: new Set(rows.filter(row => row.backend === 'node-test').map(row =>
        JSON.stringify([row.evidence.file, row.evidence.name]))).size,
      knownFailures: rows.filter(row => row.evidence?.some?.(observation => observation.knownFailure)).map(row => row.id),
      runnerStatus: contractResult.runnerStatus, runtime: process.version,
    },
    rows,
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [, , option, caseId, ...extra] = process.argv;
  try {
    if (extra.length || (option !== undefined && (option !== '--case' || !caseId))) {
      throw new Error('用法：node evaluations/suite/lifecycle.mjs [--case B01A]');
    }
    const result = await runLifecycleCases({ caseId });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    if (result.summary.passed !== result.summary.total) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 2;
  }
}
