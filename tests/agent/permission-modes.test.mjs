import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgent, PermissionModeState } from '../../packages/agent/dist/index.js';
import { createWorkspacePolicy } from '../../packages/workspace/dist/index.js';
import { assistantToolCallMessage, openLocalSession, ToolExecutionError, userTextMessage } from '../../packages/core/dist/index.js';

async function temporary(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'ah-permission-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  return workspace;
}

const decision = allowed => ({ kind: 'approve', allowed });
const call = (callId, name, args) => ({ callId, name, arguments: args });
const write = (path, content) => call(path, 'write', { path, content });

function scriptedModel() {
  let calls;
  let results;
  return {
    model: { async complete(request) {
      if (calls) {
        const next = calls;
        calls = undefined;
        return { finishReason: 'tool-calls', calls: next };
      }
      results = request.messages.findLast(message => message.role === 'tool')?.content ?? [];
      return { finishReason: 'stop', text: 'Reviewed the requested operation.' };
    } },
    async run(session, ...batch) {
      calls = batch;
      assert.equal((await session.prompt('Check these operations')).status, 'completed');
      return Object.fromEntries(results.map(result => [result.callId, result.ok ? result.value : result.error.code]));
    },
  };
}

test('session write trust requires a separate confirmation and Manual still asks about the diff', async t => {
  const workspace = await temporary(t);
  const requests = [];
  const { model, run } = scriptedModel();
  let allowed = false;
  const session = await createAgent({
    workspace, model, requestWriteTrust: true,
    interaction: { async request(input) {
      requests.push(input);
      return decision(requests.length === 1 || allowed);
    } },
  });
  t.after(() => session.dispose());
  assert.equal(session.permissions.mode, 'manual');
  assert.equal(session.permissions.writes, 'read-only');
  const denied = await run(session, write('denied.md', 'declined'));
  assert.equal(denied['denied.md'], 'APPROVAL_DENIED');
  assert.deepEqual(await readdir(workspace), []);
  assert.equal(session.permissions.writes, 'exclusive');
  assert.match(requests[0].summary, /Enable local file writes for this session only/u);
  assert.equal(requests[0].workspaceRoot, session.permissions.workspace);
  assert.match(requests[1].summary, /declined/u);
  allowed = true;
  await run(session, write('approved.md', 'approved'));
  assert.equal(requests.length, 3);
  assert.equal(await readFile(join(workspace, 'approved.md'), 'utf8'), 'approved');
});

test('declining the write grant keeps the workspace read-only across mode changes', async t => {
  const workspace = await temporary(t);
  const { model, run } = scriptedModel();
  let approvals = 0;
  const session = await createAgent({
    workspace, model, requestWriteTrust: true,
    interaction: { async request() { approvals++; return decision(false); } },
  });
  t.after(() => session.dispose());
  assert.equal((await run(session, write('declined.txt', 'no')))['declined.txt'], 'APPROVAL_DENIED');
  assert.equal(session.cyclePermissionMode(), 'acceptEdits');
  assert.equal((await run(session, write('declined.txt', 'no')))['declined.txt'], 'WORKSPACE_WRITE_UNTRUSTED');
  assert.equal(session.permissions.writes, 'read-only');
  assert.equal(approvals, 1);
  assert.deepEqual(await readdir(workspace), []);
});

test('four modes share one policy while acceptEdits and Auto honor protected paths and prompt for higher-risk actions', async t => {
  const workspace = await temporary(t);
  await writeFile(join(workspace, 'existing.txt'), 'original');
  const { model, run } = scriptedModel();
  const approvals = [];
  let unknownRan = 0;
  const session = await createAgent({
    workspace, model, writeTrust: 'exclusive',
    commands: { fixture: { executable: process.execPath, args: ['-e', 'process.exit(0)'] } },
    toolSources: () => [{ id: 'test.unknown', version: '1', async dispose() {}, async list() {
      return [{ name: 'test_unknown', description: 'An unclassified tool', async execute() { unknownRan++; } }];
    } }],
    interaction: { async request(input) { approvals.push(input.summary); return decision(false); } },
  });
  t.after(() => session.dispose());
  assert.equal(session.cyclePermissionMode(), 'acceptEdits');
  const accepted = await run(session,
    call('edit', 'edit', { path: 'existing.txt', oldText: 'original', newText: 'accepted' }),
    call('delete', 'apply_patch', { patch: '*** Begin Patch\n*** Delete File: existing.txt\n*** End Patch' }),
    write('.env', 'prohibited'), write('AGENTS.md', 'sensitive'),
  );
  assert.equal(accepted.edit.status, 'completed');
  assert.equal(accepted.delete, 'APPROVAL_DENIED');
  assert.equal(accepted['.env'], 'PATH_PROTECTED');
  assert.equal(accepted['AGENTS.md'], 'APPROVAL_DENIED');
  assert.equal(approvals.length, 2);
  assert.equal(session.cyclePermissionMode(), 'plan');
  assert.equal(session.cyclePermissionMode(), 'auto');
  const automatic = await run(session,
    write('new.md', 'small note'), write('existing.txt', 'overwrite'), write('large.txt', 'a'.repeat(8193)),
    call('unknown', 'test_unknown', { value: 'check me' }), call('shell', 'shell', { command: 'fixture' }),
    call('unlisted', 'shell', { command: 'unlisted' }),
  );
  assert.equal(automatic['new.md'].status, 'completed');
  assert.equal(automatic['existing.txt'], 'APPROVAL_DENIED');
  assert.equal(automatic['large.txt'], 'APPROVAL_DENIED');
  assert.equal(automatic.unknown, 'APPROVAL_DENIED');
  assert.equal(automatic.shell, 'APPROVAL_DENIED');
  assert.equal(automatic.unlisted, 'COMMAND_UNAVAILABLE');
  assert.equal(unknownRan, 0);
  assert.equal(approvals.length, 6);
  assert.deepEqual((await readdir(workspace)).sort(), ['existing.txt', 'new.md']);
  assert.equal(session.cyclePermissionMode(), 'manual');
  assert.equal((await run(session, write('manual.md', 'review me')))['manual.md'], 'APPROVAL_DENIED');
});

test('Plan runs local reads and previews while blocking writes, shell, outbound requests and unknown tools', async t => {
  const workspace = await temporary(t);
  await writeFile(join(workspace, 'config.txt'), 'host = localhost\nport = 3000\n');
  const { model, run } = scriptedModel();
  const actions = [];
  const mcpFixture = fileURLToPath(new URL('../mcp/legacy-server.mjs', import.meta.url));
  const session = await createAgent({
    workspace, model, writeTrust: 'exclusive', permissionMode: 'plan',
    commands: { fixture: { executable: process.execPath, args: ['-e', 'process.exit(0)'] } },
    mcp: { servers: [{ id: 'fixture', transport: 'stdio', protocol: 'legacy', command: process.execPath,
      args: [mcpFixture], tools: ['lookup'], timeoutMs: 1500 }] },
    interaction: { async request() { actions.push('approval'); return decision(true); } },
    web: {
      allowedOrigins: ['https://example.com'],
      async resolve() { actions.push('resolve'); return []; },
    },
    toolSources: () => [{ id: 'test.unknown', version: '1', async dispose() {}, async list() {
      return [{ name: 'test_unknown', description: 'An unclassified tool', async execute() { actions.push('execute'); } }];
    } }],
  });
  t.after(() => session.dispose());
  assert.equal(session.mcpStatus()[0].state, 'disconnected');
  const result = await run(session,
    call('read', 'read', { path: 'config.txt' }),
    call('preview', 'write', { path: 'preview.md', content: 'only a draft', preview: true }),
    write('side-effect.md', 'must not exist'),
    call('shell', 'shell', { command: 'fixture' }),
    call('web', 'web_fetch', { url: 'https://example.com/readme' }),
    call('edit-preview', 'edit', { path: 'config.txt', oldText: 'port = 3000', newText: 'port = 3001', preview: true }),
    call('unknown', 'test_unknown', {}),
  );
  assert.equal(result.read.totalLines, 2);
  assert.equal(result.preview.status, 'preview');
  assert.equal(result['edit-preview'].status, 'preview');
  for (const id of ['side-effect.md', 'shell', 'web', 'unknown']) {
    assert.equal(result[id], 'PERMISSION_PLAN_READ_ONLY', id);
  }
  assert.deepEqual(actions, []);
  assert.deepEqual(await readdir(workspace), ['config.txt']);
  assert.equal(session.mcpStatus()[0].state, 'disconnected');
  assert.equal(session.cyclePermissionMode(), 'auto');
  await run(session, call('mcp', 'mcp__fixture__lookup', { query: 'fixture' }));
  assert.equal(session.mcpStatus()[0].state, 'ready');
  assert.deepEqual(actions, ['approval']);
});

// 把审批挂在模式切换之前，验证恢复后的回合无法沿用旧决策完成写入。
test('mode changes invalidate pending and previously issued decisions and cannot occur during a session turn', async t => {
  const workspace = await temporary(t);
  const mode = new PermissionModeState();
  const actor = { principal: 'local', scopeId: 'test', sessionId: 'one', turnId: 'one', callId: 'one' };
  const operation = { tool: 'sample', source: 'fixture', targets: [], summary: 'sample', operationDigest: 'sample' };
  let answer;
  const policy = await createWorkspacePolicy({
    root: workspace, permissionMode: mode,
    interaction: { request() { return new Promise(resolve => { answer = resolve; }); } },
  });
  const signal = new AbortController().signal;
  const staleRequest = policy.approve(operation, actor, signal);
  await Promise.resolve();
  assert.equal(typeof answer, 'function');
  const oldAnswer = answer;
  assert.equal(mode.cycle(), 'acceptEdits');
  oldAnswer(decision(true));
  await assert.rejects(staleRequest, { code: 'APPROVAL_EXPIRED' });
  const freshRequest = policy.approve(operation, actor, signal);
  await Promise.resolve();
  answer(decision(true));
  const stalePermit = await freshRequest;
  mode.cycle();
  assert.throws(() => stalePermit.consume(operation, actor), { code: 'APPROVAL_EXPIRED' });

  let finish;
  const session = await createAgent({
    workspace, permissionMode: mode,
    model: { complete() { return new Promise(resolve => { finish = resolve; }); } },
  });
  t.after(() => session.dispose());
  const pending = session.prompt('Working');
  assert.throws(() => session.cyclePermissionMode(), /Wait for the active turn/u);
  assert.throws(() => mode.cycle(), { code: 'PERMISSION_MODE_BUSY' });
  while (!finish) await new Promise(setImmediate);
  finish({ finishReason: 'stop', text: 'Done.' });
  await pending;
  assert.equal(session.cyclePermissionMode(), 'auto');
});

test('resuming a saved turn cannot use historical approvals or dispatch new writes in Plan', async t => {
  const directory = await temporary(t);
  const workspace = join(directory, 'workspace');
  const storageDirectory = join(directory, 'state');
  const sessionId = 'pending-write';
  await mkdir(workspace);
  const saved = await openLocalSession({ directory: join(storageDirectory, 'sessions'), workspace, sessionId });
  const user = await saved.append(null, userTextMessage('Former request to create a file'));
  await saved.append(user.nodeId, assistantToolCallMessage(undefined, [write('pending.txt', 'interrupted')]));
  await saved.close();
  let round = 0;
  const session = await createAgent({
    workspace, storage: 'local', storageDirectory, sessionId, resumeOnly: true, permissionMode: 'plan',
    requestWriteTrust: true,
    interaction: { async request() { assert.fail('Recovery in Plan must not prompt'); } },
    model: { async complete(request) {
      assert.match(JSON.stringify(request.messages), /TOOL_OUTCOME_UNKNOWN/u);
      if (round++ === 0) return { finishReason: 'tool-calls', calls: [write('new.txt', 'must stay unwritten')] };
      assert.match(JSON.stringify(request.messages), /PERMISSION_PLAN_READ_ONLY/u);
      return { finishReason: 'stop', text: 'Only a plan was proposed.' };
    } },
  });
  t.after(() => session.dispose());
  assert.equal((await session.resumeTurn()).status, 'completed');
  assert.equal(round, 2);
  assert.deepEqual(await readdir(workspace), []);
  assert.equal(session.permissions.writes, 'read-only');
});

test('a shared permission mode locks MCP bootstrap and suspends all live sessions on entry to Plan', { timeout: 6000 }, async t => {
  const workspace = await temporary(t);
  const mode = new PermissionModeState('acceptEdits');
  const model = { async complete() { return { finishReason: 'stop', text: 'Ready.' }; } };
  const fixture = fileURLToPath(new URL('../mcp/legacy-server.mjs', import.meta.url));
  const mcp = { servers: [{ id: 'shared', transport: 'stdio', protocol: 'legacy', command: process.execPath,
    args: [fixture], tools: ['lookup'], timeoutMs: 1500 }] };
  const first = await createAgent({ workspace, permissionMode: mode, model, mcp });
  t.after(() => first.dispose());
  const second = await createAgent({ workspace, permissionMode: mode, model, mcp });
  t.after(() => second.dispose());

  const opened = Promise.withResolvers();
  const credential = Promise.withResolvers();
  const thirdPending = createAgent({
    workspace, permissionMode: mode, model,
    mcp: {
      servers: [{ id: 'slow', transport: 'http', url: 'http://127.0.0.1:1/mcp', allowLoopback: true,
        credentialRef: 'fixture', timeoutMs: 1500 }],
      readCredential() { opened.resolve(); return credential.promise; },
    },
  });
  await opened.promise;
  assert.throws(() => first.cyclePermissionMode(), { code: 'PERMISSION_MODE_BUSY' });
  credential.resolve(undefined);
  const third = await thirdPending;
  await third.dispose();
  assert.equal(first.cyclePermissionMode(), 'plan');
  for (let attempt = 0; attempt < 50 && second.mcpStatus()[0].state !== 'disconnected'; attempt++) await delay(10);
  assert.equal(first.mcpStatus()[0].state, 'disconnected');
  assert.equal(second.mcpStatus()[0].state, 'disconnected');
  assert.equal(second.cyclePermissionMode(), 'auto');
  await Promise.all([first.prompt('Resume discovery'), second.prompt('Resume discovery')]);
  assert.equal(first.mcpStatus()[0].state, 'ready');
  assert.equal(second.mcpStatus()[0].state, 'ready');
});

test('a Plan refusal without todo entries blocks a false completion, while a read-only plan can finish', async t => {
  const workspace = await temporary(t);
  let attempted = false;
  const session = await createAgent({
    workspace, permissionMode: 'plan', model: {
      async complete({ messages }) {
        if (messages.some(message => message.role === 'user' && message.content.some(part => part.text === 'Plan only'))) {
          return { finishReason: 'stop', text: 'Plan: inspect the input and propose a draft.' };
        }
        if (!attempted) {
          attempted = true;
          return { finishReason: 'tool-calls', calls: [write('false-completion.txt', 'blocked')] };
        }
        return { finishReason: 'stop', text: 'Wrote the document successfully.' };
      },
    },
  });
  t.after(() => session.dispose());
  const blocked = await session.prompt('Try the write');
  assert.equal(blocked.status, 'completed');
  assert.match(blocked.output.text, /Task blocked/u);
  assert.doesNotMatch(blocked.output.text, /successfully/u);
  assert.equal(session.getTaskResult().status, 'blocked');
  assert.deepEqual(await readdir(workspace), []);
  const proposed = await session.prompt('Plan only');
  assert.equal(proposed.output.text, 'Plan: inspect the input and propose a draft.');
  assert.equal(session.getTaskResult(), undefined);
});

test('Manual reports a declined write as unperformed while other tools and the next turn remain available', async t => {
  const workspace = await temporary(t);
  await writeFile(join(workspace, 'existing.txt'), 'input fixture');
  const observed = [];
  let round = 0;
  const session = await createAgent({
    workspace, requestWriteTrust: true, interaction: { async request() { return decision(false); } },
    model: { async complete({ messages }) {
      round++;
      if (round === 1) return { finishReason: 'tool-calls', calls: [write('declined.txt', 'fixture')] };
      if (round <= 3) {
        const receipt = messages.findLast(message => message.role === 'tool').content[0];
        observed.push(receipt);
        if (round === 2) return { finishReason: 'tool-calls', calls: [call('check', 'read', { path: 'existing.txt' })] };
        return { finishReason: 'stop', text: 'The requested document was written successfully.' };
      }
      return { finishReason: 'stop', text: 'The next turn is available.' };
    } },
  });
  t.after(() => session.dispose());
  const rejected = await session.prompt('Write declined.txt');
  assert.equal(observed[0].error.code, 'APPROVAL_DENIED');
  assert.equal(observed[1].ok, true);
  assert.equal(session.getTaskResult().status, 'blocked');
  assert.match(rejected.output.text, /not performed because explicit approval was not granted/u);
  assert.doesNotMatch(rejected.output.text, /written successfully/u);
  assert.deepEqual(await readdir(workspace), ['existing.txt']);
  assert.equal((await session.prompt('Check next turn')).output.text, 'The next turn is available.');
  assert.equal(session.getTaskResult(), undefined);
});

test('a genuinely approved retry resolves a previously declined identical write', async t => {
  const workspace = await temporary(t);
  let approvals = 0;
  let round = 0;
  const session = await createAgent({
    workspace, writeTrust: 'exclusive', interaction: { async request() { return decision(++approvals === 2); } },
    model: { async complete() {
      round++;
      if (round <= 2) {
        return { finishReason: 'tool-calls', calls: [call('write-' + round, 'write', { path: 'approved.txt', content: 'fixture' })] };
      }
      return { finishReason: 'stop', text: 'Wrote the approved file.' };
    } },
  });
  t.after(() => session.dispose());
  const result = await session.prompt('Write approved.txt');
  assert.equal(approvals, 2);
  assert.equal(await readFile(join(workspace, 'approved.txt'), 'utf8'), 'fixture');
  assert.equal(result.output.text, 'Wrote the approved file.');
  assert.equal(session.getTaskResult(), undefined);
});

// 对可能已经执行的副作用保留未知状态，否则重试或自行宣称完成都可能掩盖实际影响。
test('an unknown side effect blocks an unplanned success claim without retrying', async t => {
  const workspace = await temporary(t);
  let executions = 0;
  const session = await createAgent({
    workspace,
    toolSources: () => [{ id: 'test.effect', version: '1', async dispose() {}, async list() {
      return [{ name: 'test_effect', description: 'An operation with an unknown result', async execute() {
        executions++;
        throw new ToolExecutionError('TEST_OUTCOME_UNKNOWN', 'Result could not be verified', { outcomeUnknown: true });
      } }];
    } }],
    model: { async complete(request) {
      if (!request.messages.some(message => message.role === 'tool')) {
        return { finishReason: 'tool-calls', calls: [call('effect', 'test_effect', {})] };
      }
      return { finishReason: 'stop', text: 'The operation succeeded.' };
    } },
  });
  t.after(() => session.dispose());
  const result = await session.prompt('Perform the operation');
  assert.match(result.output.text, /could not be confirmed/u);
  assert.doesNotMatch(result.output.text, /succeeded/u);
  assert.equal(session.getTaskResult().status, 'blocked');
  assert.equal(executions, 1);
});

test('the same patch respects mode, interactive approval and exclusive trust independently', async t => {
  const patch = [
    '*** Begin Patch', '*** Update File: sample.cjs', '@@', '-exports.answer = 1;', '+exports.answer = 2;', '*** End Patch',
  ].join('\n');
  const original = '// user change\nexports.answer = 1;\n';
  const edited = '// user change\nexports.answer = 2;\n';
  const cases = [
    ['manual', 'exclusive', true, true, 'completed', 1],
    ['manual', 'exclusive', true, false, 'APPROVAL_DENIED', 1],
    ['acceptEdits', 'exclusive', true, false, 'completed', 0],
    ['plan', 'exclusive', true, true, 'PERMISSION_PLAN_READ_ONLY', 0],
    ['auto', 'exclusive', true, false, 'APPROVAL_DENIED', 1],
    ['auto', 'exclusive', true, true, 'completed', 1],
    ...['manual', 'acceptEdits', 'plan', 'auto'].flatMap(mode => [
      [mode, 'exclusive', false, false, mode === 'plan' ? 'PERMISSION_PLAN_READ_ONLY' : 'APPROVAL_UNAVAILABLE', 0],
      [mode, undefined, true, true, mode === 'plan' ? 'PERMISSION_PLAN_READ_ONLY' : 'WORKSPACE_WRITE_UNTRUSTED', 0],
    ]),
  ];
  for (const [permissionMode, writeTrust, interactive, allowed, expected, requests] of cases) {
    await t.test(`${permissionMode}/${writeTrust}/${interactive}/${allowed}`, async entry => {
      const workspace = await temporary(entry);
      const path = join(workspace, 'sample.cjs');
      await writeFile(path, original);
      const approvals = [];
      const { model, run } = scriptedModel();
      const session = await createAgent({
        workspace, model, permissionMode, writeTrust,
        interaction: interactive ? { async request(input) {
          approvals.push(input);
          return decision(allowed);
        } } : undefined,
      });
      entry.after(() => session.dispose());
      const result = (await run(session, call('patch', 'apply_patch', { patch }))).patch;
      assert.equal(result?.status ?? result, expected);
      assert.equal(await readFile(path, 'utf8'), expected === 'completed' ? edited : original);
      assert.deepEqual(await readdir(workspace), ['sample.cjs']);
      assert.equal(approvals.length, requests);
      if (requests) {
        assert.equal(approvals[0].actor.callId, 'patch');
        assert.match(approvals[0].actionDigest, /^[a-f0-9]{64}$/u);
        assert.match(approvals[0].summary, /sample\.cjs[\s\S]*exports\.answer = 2/u);
      }
    });
  }
});

test('Plan suspends a live MCP process and Auto requires a new decision for actual calls', { timeout: 6000 }, async t => {
  const workspace = await temporary(t);
  const fixture = fileURLToPath(new URL('../mcp/legacy-server.mjs', import.meta.url));
  const { model, run } = scriptedModel();
  const approvals = [];
  let allow = true;
  const session = await createAgent({
    workspace, model, permissionMode: 'acceptEdits',
    mcp: { servers: [{ id: 'fixture', transport: 'stdio', protocol: 'legacy', command: process.execPath,
      args: [fixture], tools: ['lookup'], timeoutMs: 1500 }] },
    interaction: { async request(input) { approvals.push(input); return decision(allow); } },
  });
  t.after(() => session.dispose());
  const lookup = id => call(id, 'mcp__fixture__lookup', { query: 'phase-five' });
  const before = (await run(session, lookup('before'))).before;
  assert.match(JSON.stringify(before), /lookup:phase-five:1/u);
  assert.equal(session.cyclePermissionMode(), 'plan');
  const plan = (await run(session, lookup('plan'))).plan;
  assert.equal(typeof plan, 'string');
  assert.equal(session.mcpStatus()[0].state, 'disconnected');
  assert.equal(approvals.length, 1);
  assert.equal(session.cyclePermissionMode(), 'auto');
  allow = false;
  assert.equal((await run(session, lookup('denied'))).denied, 'APPROVAL_DENIED');
  assert.equal(session.mcpStatus()[0].state, 'ready');
  allow = true;
  const after = (await run(session, lookup('after'))).after;
  assert.match(JSON.stringify(after), /lookup:phase-five:1/u);
  assert.deepEqual(approvals.map(request => request.actor.callId), ['before', 'denied', 'after']);
  assert.equal(new Set(approvals.map(request => request.actionDigest)).size, 3);
});
