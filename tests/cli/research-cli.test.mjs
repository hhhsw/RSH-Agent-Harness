import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { TaskStore } from '../../packages/agent/dist/index.js';
import { openResearchHost } from '../../packages/research-host/src/host.mjs';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../../apps/cli/src/main.mjs', import.meta.url));
const cliEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('AH_LLM_') && key !== 'NODE_OPTIONS')),
  AH_LLM_MODEL: 'should-not-be-used',
  AH_LLM_BASE_URL: 'http://127.0.0.1:1',
  AH_LLM_API_KEY: 'synthetic-cli-test-credential',
};

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rsh-cli-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, base: join(directory, 'rsh-cli-v1'), run: (args, code = 0, env) => run([...args, '--data-dir', directory], code, env) };
}

async function run(args, expectedCode = 0, env = cliEnv, loader) {
  let result;
  try {
    result = { code: 0, ...await execute(process.execPath, [...(loader ? ['--import', loader] : []), cli, ...args, '--json'], { env, timeout: 10_000 }) };
  } catch (error) {
    result = error;
  }
  assert.equal(result.code, expectedCode, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /synthetic-cli-test-credential/u);
  return { ...result, value: result.stdout ? JSON.parse(result.stdout) : undefined };
}

// 每次命令独立启动进程，后续观测依赖落盘状态，避免用进程内缓存掩盖恢复故障。
test('the CLI replays checked evidence, governed memory and trace across processes', async t => {
  const { run } = await fixture(t);
  const { value: denied } = await run(['compare'], 3);
  assert.equal(denied.status, 'denied');
  assert.equal(denied.research.comparisons.length, 0);
  assert.ok(denied.events.some(event => event.type === 'interaction_resolved' && event.payload.outcome === 'denied'));
  assert.ok(denied.events.some(event => event.type === 'tool_end' && event.payload.code === 'APPROVAL_DENIED'));

  const first = denied.session.id;
  const sameSession = ['--session', first];
  const { value: comparison } = await run(['compare', '--approve', ...sameSession]);
  assert.equal(comparison.mode, 'demo');
  assert.equal(comparison.research.task.status, 'completed');
  assert.deepEqual(comparison.research.task.result.checks.map(check => check.status), ['passed', 'passed', 'passed']);
  const loaded = comparison.events.findIndex(event => event.type === 'skill_loaded' && event.payload.id === 'rsh:research-comparison');
  assert.ok(loaded >= 0 && loaded < comparison.events.findIndex(event =>
    event.type === 'tool_start' && event.payload.name === 'compare_research_reports'));
  const initial = comparison.research.comparisons[0].comparison;
  assert.equal(initial.outcome.kind, 'ranked');
  assert.equal(initial.outcome.difference, '5.2');
  assert.deepEqual(initial.reports.map(report => report.measurement.value), ['80.1', '85.3']);
  const citation = initial.reports[1].citation;
  const { value: version } = await run(['version', citation.version.id]);
  assert.equal(version.sha256, citation.version.sha256);
  assert.equal(version.text.split('\n')[citation.rowLine - 1], citation.quote);

  const { value: declinedMemory } = await run(['retain'], 3);
  assert.equal(declinedMemory.memory.entries.length, 0);
  const { value: retained } = await run(['retain', '--approve', ...sameSession]);
  const oldMemory = retained.memory.entries[0];
  assert.equal(oldMemory.state, 'active');
  assert.equal(oldMemory.verification, 'unverified');
  assert.equal(retained.memory.receipts.at(-1).decision, 'committed');
  assert.ok(retained.events.some(event => event.type === 'memory_extraction' && event.payload.status === 'completed'));
  const { value: recalled } = await run(['retrieve']);
  assert.notEqual(recalled.session.id, first);
  assert.equal(recalled.memory.projection.entries[0].id, oldMemory.id);
  const { value: sessions } = await run(['sessions']);
  assert.equal(sessions.sessions[0].id, recalled.session.id);

  const { value: trace } = await run(['trace', ...sameSession]);
  assert.equal(trace.session.id, first);
  assert.equal(trace.events.filter(event => event.type === 'turn_end').length, 3);
  assert.ok(trace.messages.some(message => /5\.2/u.test(message.text)));
  assert.ok(trace.events.some(event => event.streamId !== trace.cursor.streamId));

  const { value: report } = await run(['report', 'b']);
  await run(['replace', 'b', '--demo-revision', '--expect', report.sha256]);
  await run(['replace', 'b', '--demo-revision', '--expect', report.sha256], 1);
  const { value: stale } = await run(['status']);
  assert.equal(stale.session.id, recalled.session.id);
  assert.equal(stale.research.comparisons[0].current, false);
  assert.equal(stale.research.task.status, 'partial');
  assert.deepEqual(stale.research.task.result.checks.map(check => check.status), ['passed', 'unknown', 'unknown']);
  assert.equal(stale.memory.entries[0].state, 'invalidated');
  assert.equal((await run(['version', version.id])).value.text, version.text);
  assert.equal((await run(['retrieve'])).value.memory.projection.entries.length, 0);

  const { value: rechecked } = await run(['recheck', '--approve']);
  assert.equal(rechecked.research.task.status, 'completed');
  assert.equal(rechecked.research.comparisons.length, 2);
  assert.equal(rechecked.research.comparisons[0].current, true);
  assert.equal(rechecked.research.comparisons[0].comparison.outcome.kind, 'incomparable');
  assert.deepEqual(rechecked.research.comparisons[0].comparison.outcome.differences, ['split']);

  const { value: corrected } = await run(['correct', '--approve']);
  const archived = corrected.memory.entries.find(entry => entry.id === oldMemory.id);
  const newer = corrected.memory.entries.find(entry => entry.previousId === oldMemory.id);
  assert.equal(corrected.memory.receipts.at(-1).reason, 'correction');
  assert.equal(archived.state, 'superseded');
  assert.equal(archived.nextId, newer.id);
  assert.equal(newer.state, 'active');
  assert.equal((await run(['retrieve'])).value.memory.projection.entries[0].id, newer.id);
});

for (const stoppedStatus of ['in-flight', 'stopped-before-replay']) {
  test('recovery of ' + stoppedStatus + ' comparison requires fresh CLI approval', async t => {
    const { base, run } = await fixture(t);
    const { value: initial } = await run(['compare', '--approve']);
    const { id: taskId } = initial.research.task;
    await run(['replace', 'b', '--demo-revision']);

    const tasks = new TaskStore(join(base, 'tasks.sqlite'), { scope: 'project' });
    try {
      const decision = tasks.beginOperation(taskId, 'stopped-comparison', 'research-compare:stopped-test');
      assert.equal(decision.action, 'dispatch');
      if (stoppedStatus === 'stopped-before-replay') {
        tasks.recordReceipt(taskId, {
          operationId: 'stopped-comparison', status: 'failed', reason: 'Stopped comparison reconciled by the host',
        });
      }
    } finally { tasks.close(); }

    const { value: restored } = await run(['status']);
    assert.equal(restored.research.comparisons[0].current, false);
    assert.equal(restored.research.operations.at(-1).status, stoppedStatus === 'in-flight' ? 'in-flight' : 'failed');
    const { value: declined, stderr } = await run(['recheck'], 3);
    assert.match(stderr, /对账并重新核查/u);
    assert.deepEqual(declined.research.operations, restored.research.operations);
    const { value: recovered } = await run(['recheck', '--approve']);
    assert.deepEqual(recovered.research.operations.map(operation => operation.status), ['committed', 'failed', 'committed']);
    assert.equal(recovered.research.task.status, 'completed');
    assert.equal(recovered.research.comparisons[0].comparison.outcome.kind, 'incomparable');
    const { value: again } = await run(['recheck', '--approve']);
    assert.deepEqual(again.research.operations, recovered.research.operations);
  });
}

test('the host preserves its process lease and cancellation revokes an outstanding approval', async t => {
  const { directory, run } = await fixture(t);
  const host = await openResearchHost({ dataDirectory: directory, env: {} });
  try {
    await run(['status'], 1).then(({ stderr }) => assert.match(stderr, /已有本地宿主/u));
    const controller = new AbortController();
    let grant;
    let entered;
    const request = new Promise(resolve => { entered = resolve; });
    const turn = host.run('compare', {
      signal: controller.signal,
      approve(input, signal) {
        assert.equal(input.kind, 'approve');
        return new Promise(resolve => { grant = resolve; entered(signal); });
      },
    });
    const approval = await request;
    controller.abort();
    const cancelled = await turn;
    assert.equal(approval.aborted, true);
    grant(true);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.research.comparisons.length, 0);
  } finally { await host.close(); }
  assert.equal((await run(['status'])).value.lastTurn.status, 'cancelled');
});

test('the CLI validates inputs and returns incomplete for insufficient evidence or extraction', async t => {
  const { directory, run: invoke } = await fixture(t);
  await run(['compare'], 2);
  await invoke(['replace', '../b', '--demo-revision'], 2);
  await invoke(['compare', '--from', 'unused'], 2);
  await invoke(['status', '--session', '../../escape'], 1);
  await invoke(['compare', '--model'], 1, {});
  const { value: missing } = await invoke(['retain', '--approve'], 4);
  assert.equal(missing.memory.entries.length, 0);
  const input = join(directory, 'invalid.md');
  await writeFile(input, Buffer.from([0xff, 0xfe, 0x00]));
  await invoke(['replace', 'b', '--from', input], 1);
  await writeFile(input, Buffer.alloc(49 * 1024, 65));
  await invoke(['replace', 'b', '--from', input], 1);
  await writeFile(input, '# a report with no table\n');
  const alias = join(directory, 'alias.md');
  await symlink(input, alias, 'file');
  await invoke(['replace', 'b', '--from', alias], 1);
  await link(input, join(directory, 'linked.md'));
  await invoke(['replace', 'b', '--from', input], 1);
  await unlink(join(directory, 'linked.md'));
  await invoke(['replace', 'b', '--from', input]);
  const { value: unqualified } = await invoke(['compare', '--approve'], 4);
  assert.equal(unqualified.research.task.status, 'partial');
  assert.equal(unqualified.research.comparisons[0].comparison.outcome.kind, 'unavailable');
});

test('the CLI rejects a redirected case state file', async t => {
  const { directory, base, run } = await fixture(t);
  await mkdir(base, { mode: 0o700 });
  const sentinel = join(directory, 'outside');
  await writeFile(sentinel, 'sentinel');
  await symlink(sentinel, join(base, 'host.sqlite'), 'file');
  await run(['sessions'], 1);
  assert.equal(await readFile(sentinel, 'utf8'), 'sentinel');
});

test('demo reports and resume IDs stay exact with a model credential in the environment', async t => {
  const { run } = await fixture(t);
  const env = { ...cliEnv, AH_LLM_API_KEY: 'a' };
  const { value: report } = await run(['report', 'a'], 0, env);
  const { value: clean } = await run(['report', 'a'], 0, {});
  assert.deepEqual(report, clean);
  assert.equal(report.path, 'report-a.md');
  const { value: compared } = await run(['compare', '--approve'], 0, env);
  const { value: trace } = await run(['trace', '--session', compared.session.id], 0, env);
  assert.equal(trace.session.id, compared.session.id);
});

// 仅使用合成密钥，在输出、历史和记忆存储三个出口检查敏感值。
test('synthetic provider credentials stay out of CLI results, SDK history and System B', async t => {
  const { base, directory, run: invoke } = await fixture(t);
  await invoke(['compare', '--approve']);
  const credential = cliEnv.AH_LLM_API_KEY;
  const fakeProvider = async (url, init) => {
    const token = process.env.AH_LLM_API_KEY;
    const request = JSON.parse(init.body);
    if (!url.startsWith('http://127.0.0.1:1/') || init.headers.authorization !== 'Bearer ' + token || request.stream) {
      throw new Error('unexpected mocked transport request');
    }
    let message = { role: 'assistant', content: 'provider echo ' + token };
    let finish = 'stop';
    if (process.env.RSH_TEST_RESPONSE === 'unsafe-call') {
      finish = 'tool_calls';
      message = { role: 'assistant', tool_calls: [{
        id: token, type: 'function', function: { name: 'compare_research_reports', arguments: '{}' },
      }] };
    }
    if (process.env.RSH_TEST_RESPONSE === 'short-credential') {
      const last = request.messages.flatMap(item => item.tool_calls ?? []).at(-1)?.function.name;
      if (last === 'compare_research_reports') message.content = 'Comparison accepted.';
      else {
        const name = last === 'load_skill' ? 'compare_research_reports' : 'load_skill';
        const args = name === 'load_skill' ? { id: 'rsh:research-comparison' } : {};
        finish = 'tool_calls';
        message = { role: 'assistant', tool_calls: [{
          id: 'call_' + name, type: 'function', function: { name, arguments: JSON.stringify(args) },
        }] };
      }
    }
    if (process.env.RSH_TEST_RESPONSE === 'unsafe-candidate') {
      if (!request.tools) {
        const { sources } = JSON.parse(request.messages.at(-1).content);
        const snippet = JSON.stringify({
          candidates: [{ text: token, type: 'experiment', confidence: 'fact', sourceIds: [sources[0].id] }],
        });
        message.content = snippet.replace(token, '\\u' + token.charCodeAt(0).toString(16).padStart(4, '0') + token.slice(1));
      } else if (!request.messages.some(item => item.role === 'tool')) {
        finish = 'tool_calls';
        message = { role: 'assistant', tool_calls: [{
          id: 'test-memory', type: 'function', function: { name: 'memory_extract', arguments: '{"purpose":"retain"}' },
        }] };
      }
    }
    return Response.json({ choices: [{ finish_reason: finish, message }] });
  };
  const loader = 'data:text/javascript,' + encodeURIComponent('globalThis.fetch = ' + fakeProvider);
  const model = (args, code, response, key = credential) => run(
    [...args, '--data-dir', directory, '--model'], code, { ...cliEnv, AH_LLM_API_KEY: key, RSH_TEST_RESPONSE: response }, loader,
  );
  const { value: shortKey } = await model(['compare', '--approve'], 0, 'short-credential', 'a');
  assert.ok(shortKey.events.some(event => event.type === 'tool_end' && event.payload.name === 'compare_research_reports' && event.payload.ok));
  const { value: realMode } = await model(['retrieve'], 0, 'text');
  assert.equal(realMode.mode, 'model');
  assert.equal(realMode.turn.text, 'provider echo [凭据已隐藏]');
  const { value: trace } = await invoke(['trace', '--session', realMode.session.id], 0, {});
  assert.ok(trace.messages.some(message => message.text === realMode.turn.text));
  const { value: badCall } = await model(['compare', '--approve'], 4, 'unsafe-call');
  assert.ok(badCall.events.every(event => event.type !== 'interaction_requested'));
  const { value: badExtraction } = await model(['retain', '--approve'], 4, 'unsafe-candidate');
  assert.ok(badExtraction.events.some(event => event.type === 'memory_extraction' && event.payload.status === 'failed'));
  assert.equal(badExtraction.memory.entries.length, 0);

  for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const bytes = await readFile(join(entry.parentPath, entry.name));
    assert.equal(bytes.includes(credential), false, entry.name);
  }
});
