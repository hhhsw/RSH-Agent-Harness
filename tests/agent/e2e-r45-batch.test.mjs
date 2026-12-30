import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { executeOfflineBatch } from '../../evaluations/e2e/r45-batch.mjs';
import { openR45Ledger, strictRows } from '../../evaluations/e2e/r45-ledger.mjs';

const jobs = [1, 2].map(order => ({ id: 'r45_probe_' + order, task: 'T01', phases: 1, protocol: 5,
  arm: 'B', model: 'deepseek-flash', repeat: 1, pair: 'probe', order }));
const rates = { 'deepseek-flash': { input: 300, output: 1200, context: 1_048_576 } };
const manifest = { jobs, rates, capNanodollars: 900_000_000 };
const brief = ({ round }) => round === 0
  ? [{ name: 'read_file', arguments: { path: 'papers.json' } }]
  : 'A deliberately incomplete report.';

const driverURL = new URL('../../evaluations/e2e/driver.mjs', import.meta.url).href;
const tasksURL = new URL('../../evaluations/e2e/tasks.mjs', import.meta.url).href;
const graderURL = new URL('../../evaluations/e2e/grader.mjs', import.meta.url).href;
const batchURL = new URL('../../evaluations/e2e/r45-batch.mjs', import.meta.url).href;
const { runTrial } = await import(driverURL);
const { loadTasks } = await import(tasksURL);
const { gradeV5 } = await import(graderURL);
const tasks = await loadTasks({ protocol: 5 });
const sideFor = () => ({ runTrial, tasks, grade: gradeV5 });

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'r45-batch-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('R45 shares a hard cap across trials and preserves the unmatched version', async t => {
  const directory = await fixture(t);
  const small = { ...manifest, capNanodollars: 250_000_000 };
  let dispatched = 0;
  const summary = await executeOfflineBatch({ directory, manifest: small, sideFor, script: () => { dispatched++; } });
  assert.equal(dispatched, 0);
  assert.equal(summary.recorded, 1);
  assert.equal(summary.pairsRecorded, 0);
  assert.deepEqual(summary.rows[0].errors, ['SPEND_LIMIT']);
  assert.equal(summary.rows[1].phaseCoverage[0].error, 'SPEND_LIMIT');
  assert.equal(summary.budget.spent, 0);
});

test('R45 restores a committed result, rejects missing evidence and refuses manifest drift', async t => {
  const directory = await fixture(t);
  const spec = { directory, manifest, sideFor, script: brief };
  const first = await executeOfflineBatch(spec);
  assert.equal(first.recorded, 2);
  assert.equal(first.pairsRecorded, 1);
  assert.equal(first.nativePassed, 0);
  assert.ok(first.budget.dispatches > 0);
  const journalPath = join(directory, 'batch.jsonl');
  const events = await strictRows(journalPath);
  assert.equal(events.at(-1).type, 'recorded');
  await writeFile(journalPath, events.slice(0, -1).map(event => JSON.stringify(event) + '\n').join(''));
  const second = await executeOfflineBatch({ ...spec, sideFor: () => assert.fail('Already settled job was rerun') });
  assert.deepEqual(second.rows, first.rows);
  assert.deepEqual(second.budget, first.budget);
  await assert.rejects(executeOfflineBatch({ ...spec, manifest: { ...manifest, capNanodollars: 1 } }), /R45_MANIFEST_DRIFT/u);
  await unlink(join(directory, jobs[1].id, 'result.json'));
  await assert.rejects(executeOfflineBatch(spec), /R45_LEDGER_TRACE_DRIFT|R45_RECORDED_EVIDENCE_MISSING_OR_CHANGED/u);
});

test('R45 stops across process death with a dispatched pending request and reconciles before proceeding', async t => {
  const directory = await fixture(t);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { executeOfflineBatch } from ${JSON.stringify(batchURL)};
    import { runTrial } from ${JSON.stringify(driverURL)};
    import { loadTasks } from ${JSON.stringify(tasksURL)};
    import { gradeV5 } from ${JSON.stringify(graderURL)};
    const tasks = await loadTasks({ protocol: 5 });
    await executeOfflineBatch({ directory: ${JSON.stringify(directory)}, manifest: ${JSON.stringify(manifest)},
      sideFor: () => ({ runTrial, tasks, grade: gradeV5 }), script: () => process.kill(process.pid, 'SIGKILL') });
  `], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, stdio: 'ignore' });
  assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL']);
  const spec = { directory, manifest, sideFor, script: brief };
  const prior = await executeOfflineBatch({ ...spec, mode: 'review' });
  assert.equal(prior.budget.pending, 1);
  assert.equal(prior.budget.dispatches, 1);
  assert.equal(prior.rows[0].status, 'active');
  await assert.rejects(executeOfflineBatch(spec), /R45_RECONCILIATION_REQUIRED/u);
  const reconciled = await executeOfflineBatch({ ...spec, mode: 'reconcile' });
  assert.equal(reconciled.budget.pending, 0);
  assert.equal(reconciled.budget.spent, prior.budget.reserved);
  assert.equal(reconciled.rows[0].status, 'interrupted');
  assert.deepEqual(reconciled.rows[0].errors, ['INTERRUPTED_UNKNOWN']);
  const path = join(directory, 'budget.jsonl');
  const rows = await strictRows(path);
  const settled = rows.at(-1);
  assert.equal(settled.reconciliation, 'conservative-reservation');
  for (const [tampered, code] of [
    [[...rows.slice(0, -1), { ...settled, amount: 0 }], /INVALID_R45_SETTLEMENT/u],
    [[...rows.slice(0, -1), { ...settled, amount: 0, reconciliation: 'trace-response' }], /R45_LEDGER_TRACE_DRIFT/u],
    [rows.slice(0, -1), /R45_INTERRUPTED_EVIDENCE_CHANGED/u],
  ]) {
    await writeFile(path, tampered.map(row => JSON.stringify(row) + '\n').join(''));
    for (const mode of ['run', 'review', 'reconcile']) {
      await assert.rejects(executeOfflineBatch({ ...spec, mode }), code);
    }
  }
  await writeFile(path, rows.map(row => JSON.stringify(row) + '\n').join(''));
  const resumed = await executeOfflineBatch(spec);
  assert.equal(resumed.recorded, 1);
  assert.equal(resumed.pairsRecorded, 0);
  assert.equal(resumed.rows[0].traceSha256, prior.rows[0].traceSha256);
  assert.equal(resumed.rows[1].status, 'recorded');
});

test('R45 ledger refuses duplicate reserve and dispatch, invalid settlement and damage', async t => {
  const directory = await fixture(t);
  const path = join(directory, 'budget.jsonl');
  const ledger = await openR45Ledger(path, jobs, 500);
  const id = jobs[0].id + ':0:1';
  await ledger.reserve(id, 300);
  await assert.rejects(ledger.reserve(id, 300), /DUPLICATE_OR_INVALID_R45_RESERVE/u);
  await ledger.dispatch(id);
  await assert.rejects(ledger.dispatch(id), /INVALID_R45_DISPATCH/u);
  await assert.rejects(ledger.settle(id, 301), /INVALID_R45_SETTLEMENT/u);
  await assert.rejects(ledger.reserve(jobs[1].id + ':0:1', 201), /SPEND_LIMIT/u);
  await ledger.settle(id, 200);
  assert.equal((await openR45Ledger(path, jobs, 500)).snapshot().spent, 200);
  await appendFile(path, '{"type":"reserve"');
  await assert.rejects(openR45Ledger(path, jobs, 500), /INCOMPLETE_R45_JOURNAL/u);
});

test('R45 review leaves an existing directory untouched and does not create a missing directory', async t => {
  const directory = await fixture(t);
  const empty = join(directory, 'missing');
  await assert.rejects(executeOfflineBatch({ directory: empty, manifest, mode: 'review' }), { code: 'ENOENT' });
  assert.deepEqual(await readdir(directory), []);
  const spec = { directory, manifest, sideFor, script: brief };
  await executeOfflineBatch(spec);
  await unlink(join(directory, 'run-lock.sqlite'));
  const names = await readdir(directory);
  const prior = await readFile(join(directory, 'summary.json'));
  const summary = await executeOfflineBatch({ ...spec, mode: 'review' });
  assert.equal(summary.recorded, jobs.length);
  assert.deepEqual(await readdir(directory), names);
  assert.deepEqual(await readFile(join(directory, 'summary.json')), prior);
});

test('R45 private execution entry rejects a forged ancestral sandbox marker', async () => {
  const entry = new URL('../../evaluations/e2e/r45-paired.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { runR45Sandboxed } from ${JSON.stringify(entry)};
    try { await runR45Sandboxed([]); }
    catch (error) {
      if (error.message === 'R45_OFFLINE_ENVIRONMENT_REQUIRED') process.exit(23);
      throw error;
    }
  `], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', RSH_R45_OFFLINE_SANDBOX: '1' },
    stdio: 'ignore',
  });
  assert.deepEqual(await once(child, 'exit'), [23, null]);
});
