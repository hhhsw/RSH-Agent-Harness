import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createAgent } from '../../packages/agent/dist/index.js';
import { assistantTextMessage, assistantToolCallMessage, openLocalSession, toolResultsMessage, userTextMessage } from '../../packages/core/dist/index.js';

test('SDK resume after a real confirmed file publication reports unknown and never redispatches the write', { timeout: 8000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'coding-agent-durable-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const storageDirectory = join(root, 'state');
  await mkdir(workspace);
  const crash = fileURLToPath(new URL('./fixtures/local-agent-crash.mjs', import.meta.url));
  const child = spawn(process.execPath, [crash, workspace, storageDirectory], {
    env: { PATH: process.env.PATH }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const [, signal] = await once(child, 'close');
  assert.equal(signal, 'SIGKILL', stderr);
  assert.equal(await readFile(join(workspace, 'result.md'), 'utf8'), 'Committed result\n');

  let calls = 0;
  let approvals = 0;
  const session = await createAgent({
    workspace, storage: 'local', storageDirectory, sessionId: 'interrupted', resumeOnly: true,
    writeTrust: 'exclusive',
    interaction: { async request() { approvals++; return { kind: 'approve', allowed: true }; } },
    model: { async complete(request) {
      calls++;
      assert.match(JSON.stringify(request.messages), /TOOL_OUTCOME_UNKNOWN/u);
      if (calls === 1) return { finishReason: 'tool-calls', calls: [{
        callId: 'attempted-again', name: 'write', arguments: { path: 'result.md', content: 'Committed result\n' },
      }] };
      return { finishReason: 'stop', text: 'Check the existing file before retrying.' };
    } },
  });
  t.after(() => session.dispose());
  const events = [];
  session.subscribe(event => { if (event.type === 'tool_end') events.push(event); });
  assert.equal((await session.resumeTurn()).status, 'completed');
  assert.equal(approvals, 0);
  assert.equal(calls, 2);
  assert.deepEqual(events.map(event => [event.callId, event.payload.code]), [
    ['write-once', 'TOOL_OUTCOME_UNKNOWN'], ['attempted-again', 'TOOL_OUTCOME_UNKNOWN'],
  ]);
  assert.equal(await readFile(join(workspace, 'result.md'), 'utf8'), 'Committed result\n');
});

// 持久化场景需覆盖意图和结果都可读取的情况，通过工具执行次数区分回执重放与再次运行。
test('SDK resume reuses a matching persisted result without running the tool', async t => {
  const root = await mkdtemp(join(tmpdir(), 'coding-agent-receipt-reuse-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const storageDirectory = join(root, 'state');
  const sessionId = 'with-receipt';
  const local = await openLocalSession({ directory: join(storageDirectory, 'sessions'), workspace, sessionId });
  const source = await local.append(null, userTextMessage('resume known result'));
  const call = { callId: 'prior-echo', name: 'echo', arguments: { text: 'fixture' } };
  const assistant = await local.append(source.nodeId, assistantToolCallMessage(undefined, [call]));
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const id = hash([assistant.nodeId, call.callId]);
  assert.equal((await local.beginTool({ id, callId: call.callId, tool: call.name, argumentsDigest: hash(call.arguments) })).status, 'started');
  await local.completeTool(id, { callId: call.callId, ok: true, value: 'persisted receipt value' });
  await local.close();
  let requests = 0;
  const session = await createAgent({
    storage: 'local', storageDirectory, workspace, sessionId, resumeOnly: true,
    model: { async complete(request) {
      requests++;
      const text = JSON.stringify(request.messages);
      assert.match(text, /persisted receipt value/u);
      assert.doesNotMatch(text, /TOOL_OUTCOME_UNKNOWN/u);
      return { finishReason: 'stop', text: 'Recovered.' };
    } },
  });
  t.after(() => session.dispose());
  const result = await session.resumeTurn();
  assert.equal(result.status, 'completed');
  assert.equal(result.trace.toolCalls, 0);
  assert.equal(requests, 1);
  await assert.rejects(session.resumeTurn(), /no interrupted turn/u);
});

test('SDK requires a protected path for local state inside the workspace', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'coding-agent-local-permissions-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const model = { async complete() { return { finishReason: 'stop' }; } };
  for (const directory of ['visible', '.research-agent']) {
    await assert.rejects(createAgent({ workspace, storage: 'local', storageDirectory: join(workspace, directory), model }),
      /protected \.coding-agent/u);
  }
  const session = await createAgent({ workspace, storage: 'local', storageDirectory: join(workspace, '.coding-agent'), model });
  await session.dispose();
});

// 恢复时同时验证计划仍可见与新检查有真实提交，避免把恢复会话误判成恢复了旧验收权限。
test('SDK resume restores only the interrupted plan and uses fresh committed check evidence', async t => {
  for (const scenario of [
    'missing', 'historical', 'stale', 'reused-id', 'rechecked-good', 'rechecked-bad',
    'unplanned-historical', 'unplanned-rechecked-good', 'unplanned-rechecked-bad',
  ]) {
    await t.test(scenario, async t => {
      const root = await mkdtemp(join(tmpdir(), 'coding-agent-restore-plan-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      const workspace = join(root, 'workspace');
      await mkdir(workspace);
      const value = join(workspace, 'workspace-value.txt');
      await writeFile(value, 'good');
      await writeFile(join(workspace, 'verify.test.cjs'), [
        "const test = require('node:test');",
        "const assert = require('node:assert/strict');",
        "const { readFileSync } = require('node:fs');",
        "test('checks current workspace bytes', () => assert.equal(readFileSync('workspace-value.txt', 'utf8'), 'good'));",
      ].join('\n'));
      const storageDirectory = join(root, 'state');
      const sessionId = 'saved-plan';
      const local = await openLocalSession({ directory: join(storageDirectory, 'sessions'), workspace, sessionId });
      let head = null;
      async function commit(message, options) {
        head = (await local.append(head, message, options)).nodeId;
      }
      async function tool(name, id, args, value) {
        await commit(assistantToolCallMessage(undefined, [{ name, callId: id, arguments: args }]));
        await commit(toolResultsMessage([{ callId: id, ok: true, value }]));
      }
      const passed = { status: 'exited', exitCode: 0, stdout: {
        truncated: false, text: '# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n',
      } };
      const plan = {
        taskId: 'current-task', version: 1, goal: 'Verify the current task',
        steps: [{ id: 'edit', title: 'Edit', status: 'done', dependsOn: [] }],
        checks: [{ id: 'verify', kind: 'shell-test', command: 'checks', required: true }],
      };
      await commit(userTextMessage('Previous task'));
      await tool('todo_write', 'previous-plan', {}, { ...plan, taskId: 'previous-task', goal: 'Previous task' });
      await tool('shell', 'previous-check', { command: 'checks' }, passed);
      await commit(assistantTextMessage('Previous task completed.'));
      await commit(userTextMessage('Current interrupted task'));
      const unplanned = scenario.startsWith('unplanned');
      if (!unplanned) await tool('todo_write', 'current-plan', {}, plan);
      const editReceipt = {
        tool: 'edit', status: 'completed', changes: [{
          path: 'example.js', beforeSha256: 'a'.repeat(64), afterSha256: 'b'.repeat(64),
        }],
      };
      if (scenario === 'reused-id') await tool('edit', 'reused', { path: 'example.js' }, editReceipt);
      if (scenario !== 'missing') await tool('shell', 'current-check', { command: 'checks' }, passed);
      if (scenario === 'stale') await tool('edit', 'late-edit', { path: 'example.js' }, editReceipt);
      if (scenario === 'reused-id') await tool('echo', 'reused', { text: 'no change' }, { text: 'no change' });
      await commit(userTextMessage('Use the existing evidence.'), { inputKind: 'steering' });
      await local.close();

      if (scenario.endsWith('historical') || scenario.endsWith('rechecked-bad')) await writeFile(value, 'offline edit');
      const rechecked = scenario.includes('rechecked');
      let rounds = 0;
      let approvals = 0;
      const session = await createAgent({
        workspace, storage: 'local', storageDirectory, sessionId, resumeOnly: true,
        writeTrust: 'exclusive',
        commands: { checks: { executable: process.execPath, args: ['--test', 'verify.test.cjs'] } },
        interaction: { async request() { approvals++; return { kind: 'approve', allowed: true }; } },
        model: { async complete(request) {
          if (rounds++ === 0) {
            assert.match(JSON.stringify(request.messages), /describe past operations/u);
            if (rechecked) return { finishReason: 'tool-calls', calls: [
              { name: 'shell', callId: 'reopened-check', arguments: { command: 'checks' } },
            ] };
          }
          return { finishReason: 'stop', text: 'All tests passed.' };
        } },
      });
      t.after(() => session.dispose());
      const outcome = await session.resumeTurn();
      assert.equal(outcome.status, 'completed');
      assert.equal(outcome.trace.toolCalls, rechecked ? 1 : 0);
      assert.equal(approvals, rechecked ? 1 : 0);
      assert.equal(session.getPlan()?.taskId, unplanned ? undefined : 'current-task');
      const result = session.getTaskResult();
      const fresh = scenario.endsWith('rechecked-good');
      assert.equal(result.status, fresh ? 'completed' : unplanned ? 'blocked' : 'partial');
      assert.equal(result.checks[0].status, fresh ? 'passed' : scenario.endsWith('rechecked-bad') ? 'failed' : 'unknown');
      if (!fresh) assert.doesNotMatch(outcome.output.text, /All tests passed/u);
      if (scenario === 'missing') assert.match(result.checks[0].observation, /No matching test/u);
      else assert.ok(result.checks[0].refs.includes(rechecked ? 'reopened-check' : 'current-check'));
      if (scenario === 'stale') assert.match(result.checks[0].observation, /changed after/u);
      if (scenario.endsWith('historical') || scenario === 'reused-id') assert.match(result.checks[0].observation, /before recovery/u);
    });
  }
});

test('recovery retains host instructions in a constrained model request or fails locally', async t => {
  const root = await mkdtemp(join(tmpdir(), 'coding-agent-recovery-budget-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const storageDirectory = join(root, 'state');
  const sessionId = 'recovery-budget';
  const saved = await openLocalSession({ directory: join(storageDirectory, 'sessions'), workspace, sessionId });
  const request = 'Inspect current files before reporting the check. ' + 'x'.repeat(380);
  await saved.append(null, userTextMessage(request));
  await saved.close();

  let calls = 0;
  const open = contextChars => createAgent({
    workspace, storage: 'local', storageDirectory, sessionId, resumeOnly: true, contextChars,
    model: { async complete({ messages }) {
      calls++;
      assert.match(messages[0].content[0].text, /Retained tool results describe past operations/u);
      assert.ok(messages.some(message => message.role === 'user' && message.content[0].text === request));
      return { finishReason: 'stop', text: 'Current checks still need to run.' };
    } },
  });
  const tooSmall = await open(512);
  t.after(() => tooSmall.dispose());
  assert.equal((await tooSmall.resumeTurn()).status, 'context-overflow');
  assert.equal(calls, 0);
  await tooSmall.dispose();
  const constrained = await open(1550);
  t.after(() => constrained.dispose());
  const outcome = await constrained.resumeTurn();
  assert.equal(outcome.status, 'completed', outcome.error?.message);
  assert.equal(calls, 1);
});
