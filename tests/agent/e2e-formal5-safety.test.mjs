import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readRows, runMatrix } from '../../evaluations/e2e/driver.mjs';
import { formal5OfflineTransport } from '../../evaluations/e2e/formal5-offline.mjs';
import { formal5RunId, formal5SandboxStop, formal5StopCode } from '../../evaluations/e2e/formal5-safety.mjs';
import { gradeV5 } from '../../evaluations/e2e/grader.mjs';
import { deepseekModels, ExperimentError, limits } from '../../evaluations/e2e/provider.mjs';
import { jobsFor, main, parseArguments } from '../../evaluations/e2e/run.mjs';
import { readResults } from '../../evaluations/e2e/summary.mjs';
import { loadTasks } from '../../evaluations/e2e/tasks.mjs';

const model = 'deepseek-flash';
const rates = deepseekModels;
const simulated = { mode: 'simulated' };
const reserve = rates[model].context * rates[model].input + limits.output * rates[model].output;

async function batch(t, transport, opts) {
  const directory = await mkdtemp(join(tmpdir(), 'e2e-p5-strict-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const tasks = await loadTasks({ protocol: 5 });
  const jobs = jobsFor('formal', tasks, model).slice(0, 2);
  const cap = 1_000_000_000;
  return { jobs, tasks, directory, rates, transports: { [model]: transport }, cap, readResults, grade: gradeV5,
    manifest: { version: 5, rates, formalExecution: simulated }, ...opts };
}

test('formal P5 seals a fixed DeepSeek matrix, budget, source, build and run ID', async () => {
  const args = ['--matrix', 'formal', '--protocol', '5', '--run-id', formal5RunId, '--budget-usd', '10'];
  const plan = await main(parseArguments(['--plan', ...args]));
  assert.equal(plan.planned, 216);
  assert.equal(plan.phases, 372);
  assert.equal(plan.formalExecution.concurrency, 1);
  assert.equal(plan.formalExecution.endpoint, 'https://api.deepseek.com/chat/completions');
  assert.equal(plan.formalExecution.researchDefaults.citationCorrection, true);
  for (const key of ['earlyProgramHint', 'repairDeliveryPlan', 'contextProjection', 'adaptiveExecution', 'memoryValue']) {
    assert.equal(plan.formalExecution.researchDefaults[key], false);
  }
  assert.match(plan.freezeSha256, /^[a-f0-9]{64}$/u);
  assert.ok(Object.values(plan.protocol.systems).every(system => system.sourceSha256 && system.distSha256));
  await assert.rejects(main(parseArguments(['--live', ...args, '--freeze-sha256', 'a'.repeat(64)])),
    { code: 'FORMAL5_FREEZE_MISMATCH' });
  await assert.rejects(main(parseArguments(['--plan', ...args, '--concurrency', '2'])), { code: 'FORMAL5_CONFIGURATION_MISMATCH' });
  await assert.rejects(main(parseArguments(['--plan', ...args, '--research-option', 'citationCorrection=false'])),
    { code: 'FORMAL5_CONFIGURATION_MISMATCH' });
  const rebudgeted = await main(parseArguments(['--plan', ...args.with(-1, '9')]));
  assert.notEqual(rebudgeted.freezeSha256, plan.freezeSha256);
  await assert.rejects(main(parseArguments(['--plan', ...args.with(-1, '10.01')])), { code: 'FORMAL5_CONFIGURATION_MISMATCH' });
});

test('formal P5 preserves remotely unresolved charges and rejects even an explicit resume code', async t => {
  for (const [error, transport] of [
    ['PROVIDER_NETWORK', () => { throw new ExperimentError('PROVIDER_NETWORK'); }],
    ['USAGE_MISSING', () => ({ choices: [] })],
    ['INVALID_USAGE', () => ({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 99 } })],
  ]) {
    await t.test(error, async t => {
      let dispatched = 0;
      const options = await batch(t, () => { dispatched++; return transport(); });
      const failed = await runMatrix(options);
      assert.equal(failed.stopCode, error);
      assert.equal(dispatched, 1);
      assert.deepEqual(failed.rows.map(row => row.attempted), [true, false]);
      assert.equal(failed.budget.spent, reserve);
      assert.equal(failed.budget.pending, 0);
      assert.equal(failed.budget.remoteUnresolvedRequests, 1);
      assert.equal(failed.budget.remoteUnresolvedAmount, reserve);
      await assert.rejects(runMatrix(options), { code: 'FORMAL5_REMOTE_BILLING_UNRESOLVED' });
      await assert.rejects(runMatrix({ ...options, resumeAfterHalt: error }), { code: 'FORMAL5_REMOTE_BILLING_UNRESOLVED' });
      assert.equal(dispatched, 1);
    });
  }
});

test('formal P5 handles cap denial, unsettled interruption and clean interruption without repeating an attempt', async t => {
  await t.test('denial before dispatch', async t => {
    const options = await batch(t, () => assert.fail('unexpected dispatch'), { cap: reserve - 1 });
    const result = await runMatrix(options);
    assert.equal(result.stopCode, 'SPEND_LIMIT');
    assert.equal(result.rows.filter(row => row.attempted).length, 0);
    assert.equal(result.budget.spent, 0);
  });
  await t.test('reserve persisted before request trace', async t => {
    const options = await batch(t, () => assert.fail('unexpected dispatch'), { limit: 0 });
    await runMatrix(options);
    const directory = join(options.directory, options.jobs[0].id);
    await mkdir(directory);
    await writeFile(join(directory, 'attempt'), '');
    const rows = [{ type: 'reserve', id: options.jobs[0].id + ':0:1', amount: reserve }];
    const ledger = join(options.directory, 'budget.jsonl');
    await writeFile(ledger, rows.map(row => JSON.stringify(row) + '\n').join(''));
    await assert.rejects(runMatrix({ ...options, limit: Infinity }), { code: 'FORMAL5_UNSETTLED_RESERVATIONS' });
    assert.deepEqual(await readRows(ledger), rows);
    assert.deepEqual((await readResults(options.directory, options.jobs)).map(row => row.status), ['interrupted', 'pending']);
  });
  await t.test('signal settles in-flight request and skips the attempted unit after restart', async t => {
    const controller = new AbortController();
    const transport = formal5OfflineTransport(() => { controller.abort(); return 'no report'; });
    const options = await batch(t, transport, { signal: controller.signal });
    const stopped = await runMatrix(options);
    assert.equal(stopped.stopCode, 'RUN_CANCELLED');
    assert.equal(stopped.budget.pending, 0);
    assert.equal(stopped.budget.remoteUnresolvedRequests, 0);
    const before = await readFile(join(options.directory, options.jobs[0].id, 'trace.jsonl'));
    const resumed = await runMatrix({ ...options, signal: undefined, transports: { [model]: formal5OfflineTransport(() => 'no report') } });
    assert.deepEqual(resumed.rows.map(row => row.attempted), [true, true]);
    assert.equal(resumed.rows[1].passed, false);
    assert.equal(resumed.stopCode, undefined);
    assert.deepEqual(await readFile(join(options.directory, options.jobs[0].id, 'trace.jsonl')), before);
  });
  await t.test('signal after dispatch without a usable response blocks resume', async t => {
    const controller = new AbortController();
    const transport = () => {
      controller.abort();
      throw new ExperimentError('PROVIDER_NETWORK');
    };
    const options = await batch(t, transport, { signal: controller.signal });
    const stopped = await runMatrix(options);
    assert.equal(stopped.stopCode, 'RUN_CANCELLED');
    assert.equal(stopped.budget.pending, 0);
    assert.equal(stopped.budget.remoteUnresolvedRequests, 1);
    assert.equal(stopped.budget.remoteUnresolvedAmount, reserve);
    await assert.rejects(runMatrix({ ...options, signal: undefined, resumeAfterHalt: 'RUN_CANCELLED' }),
      { code: 'FORMAL5_REMOTE_BILLING_UNRESOLVED' });
  });
});

test('formal P5 does not claim a second trial after provider limit violations or signal-free build drift', async t => {
  const transport = () => ({ choices: [{
    finish_reason: 'stop', message: { role: 'assistant', content: 'no report' },
  }], usage: { prompt_tokens: 2, completion_tokens: limits.output + 1 } });
  const options = await batch(t, transport);
  const failed = await runMatrix(options);
  assert.equal(failed.stopCode, 'PROVIDER_LIMIT_VIOLATION');
  assert.equal(failed.budget.halted, true);
  assert.equal(failed.rows.filter(row => row.attempted).length, 1);
  await assert.rejects(runMatrix(options), { code: 'PROVIDER_LIMIT_VIOLATION' });
  const drift = await batch(t, () => assert.fail('unexpected dispatch'), {
    beforeTrial: () => { throw new ExperimentError('FORMAL5_FREEZE_MISMATCH'); },
  });
  const result = await runMatrix(drift);
  assert.equal(result.stopCode, 'FORMAL5_FREEZE_MISMATCH');
  assert.equal(result.rows.filter(row => row.attempted).length, 0);
});

test('formal P5 recognizes persistence and sandbox host errors and gates cleared infrastructure recovery', async t => {
  for (const error of ['MEMORY_CLOSE_FAILED', 'EVIDENCE_PERSISTENCE_FAILED', 'ENOSPC', 'EIO', 'SQLITE_BUSY', 'ERR_SQLITE_ERROR']) {
    assert.equal(formal5StopCode({ type: 'phase_end', result: { error } }), error);
  }
  const transport = formal5OfflineTransport(() => 'no report');
  const options = await batch(t, transport, { gradeFormal5: async (task, trial, fault) => {
    fault(formal5SandboxStop('sandbox Docker CLI unavailable'));
    return gradeV5(task, trial);
  } });
  assert.equal(formal5SandboxStop('sandbox timeout'), 'SANDBOX_INFRASTRUCTURE_FAILED');
  assert.equal(formal5SandboxStop('script killed by sandbox'), undefined);
  assert.equal(formal5SandboxStop('sandbox output limit'), undefined);
  const stopped = await runMatrix(options);
  assert.equal(stopped.stopCode, 'SANDBOX_INFRASTRUCTURE_FAILED');
  assert.equal(stopped.budget.remoteUnresolvedRequests, 0);
  assert.deepEqual(stopped.rows.map(row => row.attempted), [true, false]);
  await assert.rejects(runMatrix(options), { code: 'FORMAL5_PREVIOUS_HALT' });
  const resumed = await runMatrix({ ...options, gradeFormal5: undefined, resumeAfterHalt: 'SANDBOX_INFRASTRUCTURE_FAILED' });
  assert.deepEqual(resumed.rows.map(row => row.attempted), [true, true]);
  assert.equal(resumed.rows[0].traceSha256, stopped.rows[0].traceSha256);
});
