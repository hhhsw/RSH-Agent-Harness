import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { digest } from '../../evaluations/e2e/driver.mjs';
import { scriptedStep } from '../../evaluations/e2e/r45-fixtures.mjs';
import { strictRows } from '../../evaluations/e2e/r45-ledger.mjs';
import { runR46Controlled } from '../../evaluations/e2e/r46-controlled.mjs';

const authorization = 'authorized-local-simulation';
const moduleUrl = new URL('../../evaluations/e2e/r46-controlled.mjs', import.meta.url).href;
const candidateRoot = new URL('../../', import.meta.url);
const response = (content = 'synthetic model answer', finish_reason = 'stop', usage = { prompt_tokens: 22, completion_tokens: 14 }) => ({
  choices: [{ finish_reason, message: { role: 'assistant', content } }], usage,
});
const send = (out, body) => out.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
const probe = id => ({ id, kind: 'probe' });

async function fixture(t, handler, jobs, overrides = {}) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'r46-controlled-'));
  const requests = [];
  const server = createServer(async (request, out) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const id = request.headers['x-rsh-request-id'];
      assert.equal(request.url, '/v1/chat/completions');
      assert.equal(request.method, 'POST');
      assert.equal(request.headers.authorization, undefined);
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.equal(input.model, 'local-model-simulation');
      assert.equal(input.stream, false);
      requests.push({ id, input });
      await handler(id, input, out);
    } catch (error) { out.writeHead(500).end(); t.diagnostic(error.stack); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const plan = { version: 1, port: server.address().port, timeoutMs: 5_000, concurrency: 1,
    capNanodollars: 1_500_000_000, jobs, ...overrides };
  const spec = { authorization, directory, plan };
  return { directory, requests, spec, run: (action = 'run') => runR46Controlled({ ...spec, action }) };
}

test('controlled transport settles successful, truncated, rejected and empty local responses once', async t => {
  const outcomes = {
    normal: out => send(out, response()),
    truncate: out => send(out, response('partial', 'length')),
    deny: out => out.writeHead(403).end(),
    empty: out => send(out, response('')),
    filtered: out => send(out, response(null, 'content_filter')),
    redirect: out => out.writeHead(307, { location: 'http://127.0.0.1:1/unexpected' }).end(),
    invalid: out => out.writeHead(200).end('not-json'),
    noBody: out => out.writeHead(200).end(),
  };
  const { run, requests, directory } = await fixture(t, (id, _input, out) => outcomes[id.split(':')[0]](out),
    Object.keys(outcomes).map(probe), { concurrency: 3 });
  const runResult = await run();
  assert.equal(runResult.mode, 'local-transport-simulation');
  assert.equal(runResult.externalRequests, 0);
  assert.equal(runResult.actualCostUsd, 0);
  assert.deepEqual(runResult.rows.map(row => row.errors), [[], ['MODEL_TRUNCATED'], ['PROVIDER_HTTP_403'], ['MODEL_EMPTY'],
    ['INVALID_RESPONSE'], ['PROVIDER_HTTP_307'], ['PROVIDER_INVALID_JSON'], ['PROVIDER_INVALID_JSON']]);
  assert.deepEqual(await run(), runResult);
  assert.deepEqual(await run('review'), runResult);
  assert.equal(requests.length, 8);
  const events = await strictRows(join(directory, 'budget.jsonl'));
  assert.equal(events.length, 8 * 3);
  const settlement = events.filter(row => row.type === 'settle');
  assert.equal(new Set(settlement.map(row => row.id)).size, 8);
  assert.equal(runResult.budget.spent, settlement.reduce((sum, row) => sum + row.amount, 0));
  assert.equal(settlement.find(row => row.id === 'normal:0:1').amount, 22 * 300 + 14 * 1200);
  assert.equal(settlement.find(row => row.id === 'deny:0:1').amount, events.find(row => row.id === 'deny:0:1').amount);
});

test('unknown, invalid or over-limit usage stops new dispatch and survives restart', async t => {
  const cases = [
    [{ ...response(), usage: undefined }, 'USAGE_MISSING'],
    [response('bad counts', 'stop', { prompt_tokens: 22, completion_tokens: 14, total_tokens: 42 }), 'INVALID_USAGE'],
    [response('too much output', 'stop', { prompt_tokens: 22, completion_tokens: 4097 }), 'PROVIDER_LIMIT_VIOLATION'],
  ];
  for (const [body, code] of cases) {
    await t.test(code, async sub => {
      const { run, requests } = await fixture(sub, (_id, _input, out) => send(out, body), [probe('usage'), probe('blocked')]);
      const result = await run();
      assert.equal(result.usageHalt, true);
      assert.deepEqual(result.rows.map(row => row.status), ['failed', 'not-dispatched']);
      assert.ok(result.rows[0].errors.includes(code));
      assert.equal(result.budget.spent, 1_048_576 * 300 + 4096 * 1200);
      assert.equal(result.budget.pending, 0);
      assert.deepEqual(await run(), result);
      assert.equal(requests.length, 1);
    });
  }
});

test('timeout and socket loss keep failed units and conservatively settle each attempted request', async t => {
  const { run, requests } = await fixture(t, (id, _input, out) => {
    if (id.startsWith('reset:')) out.destroy();
  }, [probe('timeout'), probe('reset')], { timeoutMs: 150, concurrency: 2 });
  const result = await run();
  assert.deepEqual(result.rows.map(row => row.errors), [['PROVIDER_TIMEOUT'], ['PROVIDER_NETWORK']]);
  assert.equal(result.budget.pending, 0);
  assert.equal(result.budget.spent, 2 * (1_048_576 * 300 + 4096 * 1200));
  assert.deepEqual(await run('reconcile'), result);
  assert.equal(requests.length, 2);
});

test('process kill after real loopback dispatch forces explicit reconciliation before remaining work', async t => {
  let notify;
  const observed = new Promise(resolve => { notify = resolve; });
  const { run, spec, requests, directory } = await fixture(t, (id, _input, out) => {
    if (id.startsWith('interrupted:')) notify();
    else send(out, response());
  }, [probe('interrupted'), probe('next')]);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { runR46Controlled } from ${JSON.stringify(moduleUrl)};
    await runR46Controlled(${JSON.stringify({ ...spec, action: 'run' })});
  `], { env: {}, stdio: 'ignore' });
  const exited = once(child, 'exit');
  t.after(() => child.kill('SIGKILL'));
  await Promise.race([observed, exited.then(status => assert.fail(`Child exited before dispatch: ${status}`))]);
  await assert.rejects(run('review'), /R46_RUN_LOCKED/u);
  child.kill('SIGKILL');
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  const prior = await run('review');
  assert.equal(prior.budget.pending, 1);
  assert.equal(prior.budget.dispatches, 1);
  assert.deepEqual(prior.rows.map(row => row.status), ['active', 'not-dispatched']);
  await assert.rejects(run(), /R46_RECONCILIATION_REQUIRED/u);
  const reconciled = await run('reconcile');
  assert.equal(reconciled.budget.spent, prior.budget.reserved);
  assert.deepEqual(reconciled.rows[0].errors, ['INTERRUPTED_UNKNOWN']);
  assert.deepEqual(await run('reconcile'), reconciled);
  const completed = await run();
  assert.equal(completed.budget.pending, 0);
  assert.deepEqual(completed.rows.map(row => row.status), ['interrupted', 'completed']);
  assert.deepEqual(requests.map(row => row.id), ['interrupted:0:1', 'next:0:1']);
  const events = await strictRows(join(directory, 'budget.jsonl'));
  assert.equal(events.find(row => row.type === 'settle' && row.id === 'interrupted:0:1').reconciliation, 'conservative-reservation');
});

test('a traced response with interrupted settlement is recovered at metered cost without repeating the request', async t => {
  const { run, requests, directory } = await fixture(t, (_id, _input, out) => send(out, response()), [probe('trace')]);
  await run();
  const budgetPath = join(directory, 'budget.jsonl');
  const batchPath = join(directory, 'batch.jsonl');
  const events = await strictRows(budgetPath);
  const batch = await strictRows(batchPath);
  await writeFile(budgetPath, events.slice(0, -1).map(row => JSON.stringify(row) + '\n').join(''));
  await writeFile(batchPath, JSON.stringify(batch[0]) + '\n');
  await rm(join(directory, 'trace', 'result.json'));
  const after = await run('reconcile');
  assert.equal(after.budget.spent, 22 * 300 + 14 * 1200);
  assert.equal(after.rows[0].status, 'interrupted');
  assert.equal((await strictRows(budgetPath)).at(-1).reconciliation, 'trace-response');
  assert.deepEqual(await run(), after);
  assert.equal(requests.length, 1);
});

test('authorization, malformed or changed plans, shared cap, and corrupt evidence fail closed', async t => {
  const cap = 1_048_576 * 300 + 4096 * 1200;
  const { run, spec, requests, directory } = await fixture(t, (_id, _input, out) => send(out, response()),
    [probe('sameA'), probe('sameB')], { concurrency: 2, capNanodollars: cap });
  await assert.rejects(runR46Controlled({ ...spec, action: 'run', authorization: 'paid' }), /R46_SIMULATION_AUTHORIZATION_REQUIRED/u);
  await assert.rejects(runR46Controlled({ ...spec, action: 'run', plan: { ...spec.plan, url: 'https://example.invalid/' } }), /INVALID_R46_PLAN/u);
  await assert.rejects(runR46Controlled({ ...spec, action: 'run', plan: { ...spec.plan, jobs: [probe('dup'), probe('dup')] } }), /INVALID_R46_JOB/u);
  await chmod(directory, 0o755);
  await assert.rejects(run(), /R46_PRIVATE_OUTPUT_REQUIRED/u);
  await chmod(directory, 0o700);
  const result = await run();
  assert.equal(result.budget.dispatches, 1);
  assert.deepEqual(result.rows.map(row => row.status).sort(), ['completed', 'failed']);
  assert.ok(result.rows.some(row => row.errors.includes('SPEND_LIMIT')));
  assert.equal(requests.length, 1);
  await assert.rejects(runR46Controlled({ ...spec, action: 'run', plan: { ...spec.plan, concurrency: 1 } }), /R46_MANIFEST_DRIFT/u);
  await appendFile(join(directory, 'budget.jsonl'), '{"type":"settle"');
  await assert.rejects(run('reconcile'), /INCOMPLETE_R45_JOURNAL/u);
  assert.equal(requests.length, 1);
});

test('bootstrap recovers empty prepared journals, while missing sealed journals or a dispatched trace prevent recovery', async t => {
  await t.test('empty early bootstrap', async sub => {
    const { run, directory, requests } = await fixture(sub, (_id, _input, out) => send(out, response()), [probe('fresh')]);
    await writeFile(join(directory, 'budget.jsonl'), '', { mode: 0o600 });
    assert.equal((await run()).rows[0].status, 'completed');
    assert.equal(requests.length, 1);
  });
  for (const missing of ['budget.jsonl', 'batch.jsonl', 'fresh/trace.jsonl', 'fresh/result.json']) {
    await t.test(missing, async sub => {
      const { run, directory, requests } = await fixture(sub, (_id, _input, out) => send(out, response()),
        [probe('fresh'), probe('remaining')], { capNanodollars: 319_488_000 });
      await run();
      await rm(join(directory, missing));
      for (const action of ['run', 'review', 'reconcile']) {
        await assert.rejects(run(action), /R46_JOURNAL_MISSING|R46_TRACE_MISSING|R46_TERMINAL_DRIFT/u);
      }
      assert.equal(requests.length, 1);
    });
  }
});

async function nativeSide(protocol) {
  // The optional roots are used only to verify the exact pair from the existing frozen rehearsal.
  const frozen = process.env[`R46_TEST_P${protocol}_ROOT`];
  const root = frozen ? pathToFileURL(frozen + '/') : candidateRoot;
  const file = name => new URL(`evaluations/e2e/${name}.mjs`, root);
  const [driver, tasks, grader, provider] = await Promise.all(['driver', 'tasks', 'grader', 'provider'].map(name => import(file(name))));
  const [bindingParts, loadedTasks] = await Promise.all([
    Promise.all(['driver', 'tasks', 'grader', 'provider'].map(name => readFile(file(name)))), tasks.loadTasks({ protocol }),
  ]);
  return { runTrial: driver.runTrial, tasks: loadedTasks, grade: grader[`gradeV${protocol}`],
    rates: provider.deepseekModels, binding: digest(Buffer.concat(bindingParts)) };
}

test('an over-limit response shuts the dispatch gate before settlement while two other requests are in flight', { timeout: 15_000 }, async t => {
  const native = await nativeSide(5);
  let reportViolation;
  const violationObserved = new Promise(resolve => { reportViolation = resolve; });
  let releaseSettlement;
  const settlementGate = new Promise(resolve => { releaseSettlement = resolve; });
  const side = {
    ...native,
    runTrial: input => native.runTrial({
      ...input,
      budget: { ...input.budget, async settle(id, amount, violation) {
        if (violation) {
          reportViolation();
          await settlementGate;
        }
        return input.budget.settle(id, amount, violation);
      } },
    }),
  };
  const jobs = [{ id: 'violation', kind: 'trial', protocol: 5, task: 'T01', repeat: 1 }, ...['left', 'right', 'queued'].map(probe)];
  const active = new Map();
  let allInFlight;
  const inFlight = new Promise(resolve => { allInFlight = resolve; });
  const { spec, requests, directory } = await fixture(t, (id, input, out) => {
    if (id.startsWith('queued:')) return send(out, response());
    active.set(id.split(':')[0], { input, out });
    if (active.size === 3) allInFlight();
  }, jobs, { concurrency: 3 });
  const running = runR46Controlled({ ...spec, action: 'run', sides: { 5: side } });
  const batchPath = join(directory, 'batch.jsonl');
  try {
    await inFlight;
    const { input, out } = active.get('violation');
    send(out, response('over limit', 'stop', { prompt_tokens: 12, completion_tokens: input.max_tokens + 1 }));
    await violationObserved;
    send(active.get('left').out, response());
    for (let remaining = 100; remaining > 0; remaining--) {
      const events = await strictRows(batchPath);
      if (events.some(row => row.type === 'end' && row.id === 'left')) break;
      if (remaining === 1) assert.fail('Metered in-flight request did not settle');
      await delay(10);
    }
    const events = await strictRows(batchPath);
    assert.ok(events.some(row => row.type === 'usage-halt'));
    assert.ok(!events.some(row => row.type === 'start' && row.id === 'queued'));
    assert.equal(requests.length, 3);
    send(active.get('right').out, response());
  } finally { releaseSettlement(); }
  const result = await running;
  assert.deepEqual(result.rows.map(row => row.status), ['failed', 'completed', 'completed', 'not-dispatched']);
  assert.equal(result.budget.dispatches, 3);
  assert.equal(result.budget.pending, 0);
});

test('a protocol 4/5 B pair completes whole native T01 trials through the same mock HTTP server and budget', async t => {
  const jobs = [4, 5].map(protocol => ({ id: `t01_p${protocol}`, kind: 'trial', protocol, task: 'T01', repeat: 1 }));
  const sides = Object.fromEntries(await Promise.all([4, 5].map(async protocol => [protocol, await nativeSide(protocol)])));
  const { spec, requests, directory } = await fixture(t, (id, { messages, tools = [], max_tokens }, out) => {
    const [key, phase] = id.split(':');
    const step = scriptedStep({ task: 'T01', protocol: Number(key.at(-1)), phase: Number(phase), messages, tools });
    const calls = Array.isArray(step) ? step.map(({ name, arguments: args }, index) => ({
      id: `${id}-${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) },
    })) : undefined;
    const message = { role: 'assistant', content: calls ? null : step, ...(calls && { tool_calls: calls }) };
    const inputTokens = Math.ceil(Buffer.byteLength(JSON.stringify({ messages, tools })) / 4);
    const outputTokens = Math.ceil(Buffer.byteLength(JSON.stringify(message)) / 4);
    assert.ok(outputTokens <= max_tokens);
    send(out, { choices: [{ finish_reason: calls ? 'tool_calls' : 'stop', message }],
      usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens } });
  }, jobs, { concurrency: 2 });
  const result = await runR46Controlled({ ...spec, action: 'run', sides });
  assert.deepEqual(result.rows.map(row => row.status), ['completed', 'completed']);
  assert.equal(result.budget.pending, 0);
  assert.equal(result.budget.dispatches, requests.length);
  assert.ok(result.budget.dispatches >= 6);
  assert.equal(new Set(requests.map(row => row.id)).size, requests.length);
  t.diagnostic(`Native trials 2/2 passed, ${requests.length} loopback requests, ${result.budget.spent} synthetic nanodollars, ${result.budget.pending} unsettled`);
  assert.deepEqual(await runR46Controlled({ ...spec, action: 'review', sides }), result);
  for (const job of jobs) {
    const row = JSON.parse(await readFile(join(directory, job.id, 'result.json'), 'utf8'));
    assert.equal(row.passed, true);
    const trace = await strictRows(join(directory, job.id, 'trace.jsonl'));
    assert.equal(trace[0].job.protocol, job.protocol);
    assert.ok(row.phases.length > 0);
  }
});
