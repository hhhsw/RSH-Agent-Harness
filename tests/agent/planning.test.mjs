import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgent } from '../../packages/agent/dist/index.js';

const yes = async () => ({ kind: 'approve', allowed: true });
const answer = text => ({ finishReason: 'stop', text });
const call = (callId, name, args) => ({ callId, name, arguments: args });
const use = (...calls) => ({ finishReason: 'tool-calls', calls });
const plan = (version, status, checks = [{ id: 'run-tests', kind: 'shell-test', command: 'tests', required: true }]) => ({
  expectedVersion: version,
  goal: 'Repair and verify fixture',
  steps: [{ id: 'fix', title: 'Repair code and run the tests', status }],
  checks,
});

async function fixture(t, script, options = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'ah-p5-planning-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const requests = [];
  const events = [];
  const agent = await createAgent({
    workspace,
    writeTrust: 'exclusive',
    interaction: { request: yes },
    commands: { tests: { executable: process.execPath, args: ['--test', 'arithmetic.test.cjs'] } },
    ...options,
    model: {
      async complete(request) {
        requests.push(request);
        const next = script[requests.length - 1];
        if (!next) return answer('draft with no additional progress');
        return typeof next === 'function' ? next(request) : next;
      },
    },
  });
  t.after(() => agent.dispose());
  agent.subscribe(event => events.push(event));
  return { agent, workspace, requests, events };
}

async function testProject(root, { right = false, skip = false } = {}) {
  await writeFile(join(root, 'arithmetic.cjs'), '// keep this note\nexports.add = (a,b) => a ' + (right ? '+' : '-') + ' b;\n');
  await writeFile(join(root, 'arithmetic.test.cjs'), [
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    "const { add } = require('./arithmetic.cjs');",
    "test('addition', {skip: " + skip + "}, () => assert.equal(add(1, 2), 3));",
  ].join('\n'));
}

function lastUser(request) {
  return [...request.messages].reverse().find(message => message.role === 'user')?.content
    .filter(block => block.type === 'text').map(block => block.text).join('');
}

const posix = process.platform === 'linux' || process.platform === 'darwin';

test('simple answers do not generate a plan or a task terminal event', async t => {
  const { agent, events } = await fixture(t, [answer('simple answer')]);
  const completed = await agent.prompt('simple');
  assert.equal(completed.status, 'completed');
  assert.equal(agent.getPlan(), undefined);
  assert.equal(agent.getTaskResult(), undefined);
  assert.ok(!events.some(event => event.type === 'task_end' || event.type === 'plan_updated'));
});

test('version conflicts and removal of required checks preserve the previous plan', async t => {
  const { agent, requests, events } = await fixture(t, [
    use(call('initial', 'todo_write', plan(0, 'running'))),
    use(call('stale', 'todo_write', plan(0, 'done'))),
    use(call('remove', 'todo_write', plan(1, 'done', []))),
    answer('not actually complete'),
    answer('still no verification'),
  ]);
  await agent.prompt('Fix it and verify');
  assert.equal(agent.getPlan().version, 1);
  assert.equal(agent.getPlan().checks[0].required, true);
  assert.match(JSON.stringify(requests[2].messages), /PLAN_CONFLICT/u);
  assert.match(JSON.stringify(requests[3].messages), /PLAN_INVALID/u);
  assert.equal(events.filter(event => event.type === 'plan_updated').length, 1);
  assert.equal(events.filter(event => event.type === 'task_end').length, 1);
  assert.equal(agent.getTaskResult().status, 'blocked');
});

test('todo_write accepts observed provider status aliases and returns only canonical statuses', async t => {
  const initial = {
    expectedVersion: 0,
    goal: 'Update three configuration files',
    steps: [
      { id: 'survey', title: 'List candidate files', status: 'completed' },
      { id: 'identify', title: 'Identify settings to change', status: 'in_progress', dependsOn: ['survey'] },
      { id: 'card', title: 'Update the settings', status: 'pending', dependsOn: ['identify'] },
    ],
  };
  const canonical = ['done', 'running', 'pending'];
  const resultFor = (request, id) => request.messages.flatMap(message => message.content)
    .find(block => block.type === 'tool-result' && block.callId === id);
  const { agent, events } = await fixture(t, [
    request => {
      const schema = request.tools.find(tool => tool.name === 'todo_write').parameters;
      const status = schema.properties.steps.items.properties.status;
      assert.equal(status.type, 'string');
      assert.match(status.description, /pending, running, done, blocked, skipped/u);
      assert.match(status.description, /in_progress and completed/u);
      return use(call('create', 'todo_write', initial));
    },
    request => {
      assert.deepEqual(resultFor(request, 'create').value.steps.map(step => step.status), canonical);
      return use(call('read-plan', 'todo_read', {}));
    },
    request => {
      const current = resultFor(request, 'read-plan').value;
      assert.deepEqual(current.steps.map(step => step.status), canonical);
      return use(call('finish', 'todo_write', {
        expectedVersion: current.version,
        goal: initial.goal,
        steps: initial.steps.map(step => ({ ...step, status: 'completed' })),
      }));
    },
    answer('Three configuration files updated.'),
  ]);
  const outcome = await agent.prompt('更新当前目录的配置文件');
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.trace.modelRounds, 4);
  assert.equal(agent.getPlan().version, 2);
  assert.deepEqual(agent.getPlan().steps.map(step => step.status), ['done', 'done', 'done']);
  assert.equal(agent.getTaskResult().status, 'completed');
  assert.ok(!events.some(event => event.type === 'tool_end' && !event.payload.ok));
});

test('a persisted plan created with status aliases resumes with canonical statuses', async t => {
  const storageDirectory = await mkdtemp(join(tmpdir(), 'ah-plan-alias-resume-'));
  t.after(() => rm(storageDirectory, { recursive: true, force: true }));
  const sessionOptions = { storage: 'local', storageDirectory, sessionId: 'plan-alias' };
  const { agent, workspace } = await fixture(t, [
    use(call('plan', 'todo_write', plan(0, 'in_progress', []))),
    () => assert.fail('the second request must be cancelled before generation'),
  ], sessionOptions);
  agent.subscribe(event => {
    if (event.type === 'model_start' && event.round === 2) void agent.abort();
  });
  assert.equal((await agent.prompt('Review sources')).status, 'cancelled');
  await agent.dispose();

  let round = 0;
  const resumed = await createAgent({
    workspace, ...sessionOptions, resumeOnly: true,
    model: { async complete(request) {
      round += 1;
      if (round === 1) return use(call('read-restored', 'todo_read', {}));
      if (round === 2) {
        const restored = request.messages.flatMap(message => message.content)
          .find(block => block.type === 'tool-result' && block.callId === 'read-restored').value;
        assert.equal(restored.version, 1);
        assert.equal(restored.steps[0].status, 'running');
        return use(call('finish-restored', 'todo_write', plan(restored.version, 'completed', [])));
      }
      return answer('Read and reviewed sources.');
    } },
  });
  t.after(() => resumed.dispose());
  assert.equal((await resumed.resumeTurn()).status, 'completed');
  assert.equal(resumed.getPlan().version, 2);
  assert.equal(resumed.getPlan().steps[0].status, 'done');
});

test('plan errors identify bad status fields and aliases still enforce plan constraints', async t => {
  const change = (statuses, dependency = false) => ({
    expectedVersion: 0,
    goal: 'Review sources',
    steps: [
      { id: 'first', title: 'Read source', status: statuses[0] },
      { id: 'second', title: 'Review results', status: statuses[1], ...(dependency && { dependsOn: ['first'] }) },
    ],
  });
  const { agent, requests } = await fixture(t, [
    use(call('bad-status', 'todo_write', change(['done', 'finished']))),
    use(call('two-active', 'todo_write', change(['in_progress', 'in_progress']))),
    use(call('unfinished-dependency', 'todo_write', change(['pending', 'completed'], true))),
    use(call('invalid-shape', 'todo_write', { expectedVersion: 0, goal: 'Review sources', steps: [{}] })),
    answer('Plan unavailable.'),
  ]);
  await agent.prompt('Review sources');
  const errors = requests.at(-1).messages.flatMap(message => message.content)
    .filter(block => block.type === 'tool-result').map(block => block.error);
  assert.deepEqual(errors.map(e => e.code), ['PLAN_INVALID', 'PLAN_INVALID', 'PLAN_INVALID', 'INVALID_ARGUMENTS']);
  assert.match(errors[0].message, /steps\[1\]\.status.*pending, running, done, blocked, skipped/u);
  assert.match(errors[1].message, /second running step/u);
  assert.match(errors[2].message, /completed dependencies/u);
  assert.match(errors[3].message, /Each step needs string id, title and status/u);
  assert.equal(agent.getPlan(), undefined);
});

test('a completion check preserves planned test findings and does not bypass an approval refusal', async t => {
  const { agent, requests } = await fixture(t, [
    use(call('create', 'todo_write', plan(0, 'done'))),
    use(call('refused', 'write', { path: 'unapproved.txt', content: 'unapproved fixture' })),
    answer('All done.'),
  ], {
    interaction: { request: async () => ({ kind: 'approve', allowed: false }) },
    completionCheck: () => ({ openItems: ['Unverified build'], feedback: 'Verify the build.', summary: 'Partial coverage.' }),
  });
  const outcome = await agent.prompt('Review and verify');
  assert.equal(requests.length, 3);
  assert.match(outcome.output.text, /Partial coverage\.[\s\S]*requires|Partial coverage\.[\s\S]*explicit approval/u);
  assert.equal(agent.getTaskResult().status, 'partial');
  assert.equal(agent.getTaskResult().checks[0].status, 'unknown');
  assert.ok(agent.getTaskResult().openItems.includes('Unverified build'));
});

test('P5 A: a failed test causes revision, one actual edit and a verified second test', { skip: !posix }, async t => {
  const edit = { path: 'arithmetic.cjs', oldText: 'a - b', newText: 'a + b' };
  const { agent, workspace, events, requests } = await fixture(t, [
    use(call('create-plan', 'todo_write', plan(0, 'running'))),
    use(call('first-test', 'shell', { command: 'tests' })),
    answer('Unverified premature success'),
    use(call('repair', 'edit', edit), call('repeat-edit', 'edit', edit)),
    use(call('second-test', 'shell', { command: 'tests' })),
    use(call('finish-plan', 'todo_write', plan(1, 'done'))),
    answer('Fixed arithmetic; the test passed'),
    answer('follow-up'),
  ]);
  await testProject(workspace);
  const outcome = await agent.prompt('Repair addition, run its tests, and report the outcome');
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.output.text, 'Fixed arithmetic; the test passed');
  const task = agent.getTaskResult();
  assert.equal(task.status, 'completed');
  assert.equal(task.checks[0].status, 'passed');
  assert.ok(task.checks[0].refs.includes('second-test'));
  assert.deepEqual(task.artifacts, ['arithmetic.cjs']);
  assert.equal(await readFile(join(workspace, 'arithmetic.cjs'), 'utf8'), '// keep this note\nexports.add = (a,b) => a + b;\n');
  assert.equal(events.filter(event => event.type === 'plan_revised').length, 1);
  assert.equal(events.filter(event => event.type === 'task_end').length, 1);
  assert.equal(events.filter(event => event.type === 'tool_receipt' && event.payload.status === 'completed').length, 1);
  assert.deepEqual(events.filter(event => event.type === 'tool_end' && event.payload.name === 'shell').map(event => event.payload.exitCode), [1, 0]);
  assert.match(JSON.stringify(requests[3].messages), /has not accepted the candidate/u);
  assert.match(JSON.stringify(requests[4].messages), /WRITE_ALREADY_COMMITTED/u);
  await agent.prompt('What changed?');
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /Unverified premature success/u);
});

// 退出码为零可能只说明测试进程正常结束。跳过的测试没有验证目标行为。
test('a skipped test remains unknown even when the command reports exit zero', { skip: !posix }, async t => {
  const { agent, workspace, events } = await fixture(t, [
    use(call('plan', 'todo_write', plan(0, 'done', []))),
    use(call('skip-test', 'shell', { command: 'tests' })),
    answer('unconfirmed test result'),
    answer('no new evidence'),
  ]);
  await testProject(workspace, { right: true, skip: true });
  const outcome = await agent.prompt('Run tests and verify');
  assert.equal(outcome.status, 'completed');
  assert.equal(agent.getTaskResult().status, 'partial');
  assert.equal(agent.getTaskResult().checks[0].status, 'unknown');
  assert.match(outcome.output.text, /counts are missing|skipped/u);
  assert.equal(events.filter(event => event.type === 'task_end').length, 1);
});

test('a successful test alias in a child directory cannot verify the failing root suite', { skip: !posix }, async t => {
  const { agent, workspace, events } = await fixture(t, [
    use(call('plan', 'todo_write', plan(0, 'done'))),
    use(call('root-test', 'shell', { command: 'tests', cwd: './' }),
      call('child-test', 'shell', { command: 'tests', cwd: './sub//' })),
    answer('Both suites verified.'),
    answer('Both suites still verified.'),
  ]);
  await testProject(workspace);
  await mkdir(join(workspace, 'sub'));
  await testProject(join(workspace, 'sub'), { right: true });
  const outcome = await agent.prompt('Verify both suites');
  assert.equal(outcome.status, 'completed');
  assert.equal(agent.getTaskResult().status, 'partial');
  assert.deepEqual(agent.getTaskResult().checks.map(check => [check.id, check.status, check.refs.at(-1)]), [
    ['run-tests', 'failed', 'root-test'], ['test:tests:sub', 'passed', 'child-test'],
  ]);
  const receipts = events.filter(event => event.type === 'tool_end' && event.payload.process).map(event => event.payload.process);
  assert.deepEqual(receipts.map(receipt => receipt.cwd), ['.', 'sub']);
  assert.equal(receipts[0].commandIdentity, receipts[1].commandIdentity);
  assert.notEqual(receipts[0].directoryIdentity, receipts[1].directoryIdentity);
  assert.match(outcome.output.text, /Test command exited with code 1/u);
});

test('a registered test failure yields an unplanned blocked task even without Node test output', { skip: !posix }, async t => {
  const { agent, workspace } = await fixture(t, [
    use(call('test', 'shell', { command: 'tests' })),
    answer('Verified and successful.'),
    answer('Verified and successful.'),
  ], { commands: { tests: { executable: process.execPath, args: ['failing.cjs'], testResult: 'exit-code' } } });
  await writeFile(join(workspace, 'failing.cjs'), 'process.exit(3);');
  const outcome = await agent.prompt('Run the test');
  assert.equal(outcome.status, 'completed');
  assert.equal(agent.getPlan(), undefined);
  const task = agent.getTaskResult();
  assert.equal(task.status, 'blocked');
  assert.equal(task.checks[0].status, 'failed');
  assert.equal(task.checks[0].refs.at(-1), 'test');
  assert.match(outcome.output.text, /exit.*code 3/u);
});

test('an unplanned test with an invalid working directory cannot be reported as verified', { skip: !posix }, async t => {
  const { agent, requests } = await fixture(t, [
    use(call('test-outside', 'shell', { command: 'tests', cwd: '../' })),
    answer('The tests passed.'),
    answer('The tests passed.'),
  ], { interaction: { request() { assert.fail('invalid directory must not reach approval'); } } });
  const outcome = await agent.prompt('Run and verify the tests');
  assert.match(JSON.stringify(requests[1].messages), /PATH_OUTSIDE_ROOT/u);
  assert.equal(outcome.status, 'completed');
  assert.equal(agent.getPlan(), undefined);
  const task = agent.getTaskResult();
  assert.equal(task.status, 'blocked');
  assert.equal(task.checks[0].status, 'unknown');
  assert.equal(task.checks[0].refs.at(-1), 'test-outside');
  assert.match(outcome.output.text, /invalid working directory/u);
});

// 把替换动作放在通过回执产生之后，可发现实现是否误用针对旧可执行目标的证据。
test('a fresh passing receipt cannot verify a replaced executable or working directory', { skip: !posix }, async t => {
  for (const changed of ['executable', 'directory']) {
    await t.test(changed, async child => {
      const programs = await mkdtemp(join(tmpdir(), 'ah-r1-command-'));
      child.after(() => rm(programs, { recursive: true, force: true }));
      const executable = join(programs, 'verify.sh');
      await writeFile(executable, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
      const checks = [{ id: 'sub-suite', kind: 'shell-test', command: 'tests', cwd: './sub/', required: true }];
      let sub;
      const { agent, workspace } = await fixture(child, [
        use(call('plan', 'todo_write', plan(0, 'done', checks))),
        use(call('test', 'shell', { command: 'tests', cwd: './sub' })),
        async () => {
          if (changed === 'executable') await writeFile(executable, '#!/bin/sh\nexit 2\n');
          else {
            await rename(sub, sub + '-old');
            await mkdir(sub);
          }
          return answer('Verified and successful.');
        },
        answer('No new test executed.'),
      ], { commands: { tests: { executable, testResult: 'exit-code' } } });
      sub = join(workspace, 'sub');
      await mkdir(sub);
      await agent.prompt('Verify the subdirectory');
      assert.equal(agent.getPlan().checks[0].cwd, 'sub');
      assert.equal(agent.getTaskResult().status, 'partial');
      assert.equal(agent.getTaskResult().checks[0].status, 'unknown');
      assert.match(agent.getTaskResult().checks[0].observation, /no longer matches/u);
    });
  }
});

test('unknown process cleanup blocks an alternate invocation in both the current and reopened turn', { skip: !posix }, async t => {
  const storageDirectory = await mkdtemp(join(tmpdir(), 'ah-r1-cleanup-'));
  t.after(() => rm(storageDirectory, { recursive: true, force: true }));
  const session = { storage: 'local', storageDirectory, sessionId: 'cleanup-unknown' };
  const commands = { run: { executable: process.execPath, args: ['effect.cjs'] } };
  const kill = process.kill;
  const fault = t.mock.method(process, 'kill', (pid, signal) => {
    if (pid < 0 && signal === 'SIGTERM') {
      throw Object.assign(new Error('simulated process group signalling failure'), { code: 'EPERM' });
    }
    return kill(pid, signal);
  });
  let approvals = 0;
  const approve = async () => { approvals++; return yes(); };
  const { agent, workspace, events } = await fixture(t, [
    use(call('first', 'shell', { command: 'run' })),
    use(call('retry', 'shell', { command: 'run', cwd: './', timeoutMs: 20_000 })),
    answer('Executed successfully.'),
  ], { ...session, commands, interaction: { request: approve } });
  await agent.fork('alternate');
  await agent.checkoutBranch('main');
  await writeFile(join(workspace, 'effect.cjs'), "require('node:fs').appendFileSync('effects.txt', 'executed\\n');");
  const outcome = await agent.prompt('Run the registered operation');
  assert.equal(outcome.status, 'completed');
  assert.equal(agent.getTaskResult().status, 'blocked');
  assert.match(outcome.output.text, /could not be confirmed/u);
  assert.deepEqual(events.filter(event => event.type === 'tool_end').map(event => event.payload.code), [
    'PROCESS_CLEANUP_FAILED', 'TOOL_OUTCOME_UNKNOWN',
  ]);
  fault.mock.restore();
  await agent.dispose();
  let round = 0;
  const reopened = await createAgent({
    ...session, resumeOnly: true, branchId: 'alternate', workspace, commands, interaction: { request: approve },
    model: { async complete() { return round++ === 0
      ? use(call('new-retry', 'shell', { command: 'run', timeoutMs: 10_000 }))
      : answer('Executed successfully.'); } },
  });
  t.after(() => reopened.dispose());
  await reopened.prompt('Try again');
  assert.equal(reopened.getTaskResult().status, 'blocked');
  assert.equal(approvals, 1);
  assert.equal(await readFile(join(workspace, 'effects.txt'), 'utf8'), 'executed\n');
});

test('only tests after a real local file change can confirm completion', { skip: !posix }, async t => {
  for (const changed of [true, false]) {
    await t.test(changed ? 'different bytes' : 'same bytes', async child => {
      const { agent, workspace } = await fixture(child, [
        use(call('plan', 'todo_write', plan(0, 'done'))),
        use(call('old-test', 'shell', { command: 'tests' })),
        use(call('edit', 'edit', { path: 'arithmetic.cjs', oldText: 'a + b', newText: changed ? 'a - b' : 'a + b' })),
        answer('already tested'),
        answer('no further tests'),
      ]);
      await testProject(workspace, { right: true });
      await agent.prompt('Check the test freshness');
      assert.equal(agent.getTaskResult().status, changed ? 'partial' : 'completed');
      const result = agent.getTaskResult().checks[0];
      assert.equal(result.status, changed ? 'unknown' : 'passed');
      if (changed) assert.match(result.observation, /changed after/u);
    });
  }
});

// 在工具组结算前排入两类输入，可检测消息交错是否拆散工具调用和回执。
test('user steering waits for paired tool output and follow-up is FIFO', { timeout: 5_000 }, async t => {
  const waiting = Promise.withResolvers();
  const approve = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const seen = [];
  const { agent, workspace, requests } = await fixture(t, [
    use(call('edit', 'edit', { path: 'notes.md', oldText: 'old', newText: 'new' })),
    request => { seen.push(lastUser(request)); return answer('steered'); },
    request => { seen.push(lastUser(request)); return answer('first follow-up done'); },
    request => { seen.push(lastUser(request)); return answer('second follow-up done'); },
  ], { interaction: { request: (_input, signal) => { waiting.resolve(signal); return approve.promise; } } });
  await writeFile(join(workspace, 'notes.md'), 'old');
  let followUps = 0;
  agent.subscribe(event => {
    if (event.type === 'turn_end' && event.payload.source === 'follow-up' && ++followUps === 2) finished.resolve();
  });
  const initial = agent.prompt('Edit notes');
  await waiting.promise;
  assert.equal(agent.state, 'waiting');
  await agent.steer('only discuss the method');
  await agent.followUp('first queued');
  await agent.followUp('second queued');
  assert.equal(requests.length, 1);
  approve.resolve(await yes());
  assert.equal((await initial).status, 'completed');
  await finished.promise;
  assert.deepEqual(seen, ['only discuss the method', 'first queued', 'second queued']);
  assert.deepEqual(requests[1].messages.slice(-3).map(message => message.role), ['assistant', 'tool', 'user']);
  assert.deepEqual(agent.pendingInputs(), []);
});

test('cancelled approval parks both input queues until explicit resume', { timeout: 5_000 }, async t => {
  const waiting = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const approve = Promise.withResolvers();
  const resumed = Promise.withResolvers();
  const { agent, workspace, requests } = await fixture(t, [
    use(call('edit', 'edit', { path: 'notes.md', oldText: 'old', newText: 'new' })),
    answer('explicitly resumed steer'),
    answer('explicitly resumed follow-up'),
  ], { interaction: { request: (_input, signal) => { waiting.resolve(); signal.addEventListener('abort', stopped.resolve); return approve.promise; } } });
  await writeFile(join(workspace, 'notes.md'), 'old');
  let followUps = 0;
  agent.subscribe(event => {
    if (event.type === 'turn_end' && event.payload.source === 'follow-up' && ++followUps === 2) resumed.resolve();
  });
  const initial = agent.prompt('Edit notes');
  await waiting.promise;
  await agent.steer('queued steer');
  await agent.followUp('queued follow-up');
  await agent.abort();
  await stopped.promise;
  assert.equal((await initial).status, 'cancelled');
  approve.resolve(await yes());
  assert.equal(await readFile(join(workspace, 'notes.md'), 'utf8'), 'old');
  assert.equal(requests.length, 1);
  assert.deepEqual(agent.pendingInputs().map(input => input.text), ['queued steer', 'queued follow-up']);
  await agent.resumeInputs();
  await resumed.promise;
  assert.deepEqual(requests.slice(1).map(lastUser), ['queued steer', 'queued follow-up']);
});
