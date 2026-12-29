import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgent } from '../../packages/agent/dist/index.js';

async function workspaceFor(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'coding-agent-exploration-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await writeFile(join(workspace, 'config.txt'), '项目配置。缓存容量 52。\n');
  return workspace;
}

const call = (callId, name, args) => ({ callId, name, arguments: args });
const use = (...calls) => ({ finishReason: 'tool-calls', calls });
const answer = text => ({ finishReason: 'stop', text });
const instructions = request => request.messages[0].content[0].text;
const results = request => request.messages.flatMap(message => message.content)
  .filter(block => block.type === 'tool-result');

test('a repeated directory lookup can switch to reading the configuration after the reminder', async t => {
  const workspace = await workspaceFor(t);
  const agent = await createAgent({
    workspace,
    model: { async complete(request) {
      const toolResults = results(request);
      if (toolResults.length < 3) {
        const args = [{}, { path: '.', limit: 100 }, { limit: 100, path: '.' }][toolResults.length];
        return use(call('list-' + toolResults.length, 'ls', args));
      }
      if (toolResults.length === 3) {
        assert.match(instructions(request), /Repeated calls to ls returned unchanged results/u);
        return use(call('config', 'read', { path: 'config.txt' }));
      }
      assert.match(toolResults.at(-1).value.lines[0].text, /52/u);
      return answer('config.txt 第 1 行显示缓存容量 52。');
    } },
  });
  t.after(() => agent.dispose());
  const outcome = await agent.prompt('检查当前目录的配置');
  assert.equal(outcome.status, 'completed');
  assert.match(outcome.output.text, /52/u);
  assert.equal(outcome.trace.toolCalls, 4);
  assert.equal(outcome.trace.toolStopReason, undefined);
});

test('streamed settlement keeps early configuration results under pressure from repeated listings', async t => {
  const workspace = await workspaceFor(t);
  await Promise.all(Array.from({ length: 70 }, (_, index) =>
    writeFile(join(workspace, 'directory-entry-' + index + '.txt'), '')));
  let round = 0;
  const events = [];
  const agent = await createAgent({
    workspace, contextChars: 4400,
    model: {
      complete() { assert.fail('expected streaming'); },
      async *stream(request) {
        round += 1;
        if (round === 1) {
          yield { type: 'done', output: use(call('config', 'read', { path: 'config.txt' })) };
          return;
        }
        if (round <= 6) {
          assert.ok(request.tools.some(tool => tool.name === 'ls'));
          yield { type: 'done', output: use(call('list-' + round, 'ls', { path: '.' })) };
          return;
        }
        assert.deepEqual(request.tools, []);
        assert.match(instructions(request), /no new evidence/u);
        assert.match(instructions(request), /omitted or shortened/u);
        const toolResults = results(request);
        assert.deepEqual(toolResults.map(result => result.callId), ['config', 'list-6']);
        assert.match(toolResults[0].value.lines[0].text, /52/u);
        yield { type: 'text_delta', text: 'config.txt 第 1 行显示缓存容量 52。' };
        yield { type: 'done', output: { finishReason: 'stop' } };
      },
    },
  });
  t.after(() => agent.dispose());
  agent.subscribe(event => events.push(event));
  const outcome = await agent.prompt('检查当前目录的配置');
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.trace.toolStopReason, 'no-progress');
  assert.equal(outcome.trace.toolCalls, 6);
  assert.equal(outcome.trace.modelRounds, 7);
  assert.equal(outcome.output.text, 'config.txt 第 1 行显示缓存容量 52。');
  assert.deepEqual(events.filter(event => event.type === 'text_delta').map(event => event.round), [7]);
});

// 把相同读请求、读到的新证据和用户批准后的写操作区分开，避免仅按工具名判定停滞。
test('changing evidence, a different directory, and an approved write keep exploration open', async t => {
  const workspace = await workspaceFor(t);
  await mkdir(join(workspace, 'sub'));
  let round = 0;
  const agent = await createAgent({
    workspace,
    writeTrust: 'exclusive',
    interaction: { request: async () => ({ kind: 'approve', allowed: true }) },
    model: { async complete(request) {
      round += 1;
      assert.ok(request.tools.some(tool => tool.name === 'ls'), 'round ' + round + ' is unexpectedly tool-free');
      if (round === 2) await writeFile(join(workspace, 'new.md'), 'New material.');
      if (round === 4) assert.doesNotMatch(instructions(request), /Repeated calls/u, 'changed result resets count');
      if (round === 5) {
        assert.match(instructions(request), /Repeated calls to ls/u);
        return use(call('repeat-root', 'ls', {}), call('different-dir', 'ls', { path: 'sub' }));
      }
      if (round === 6) return use(
        call('approved-write', 'write', { path: 'new.md', content: 'Revised material.' }),
        call('verify-directory', 'ls', {}),
      );
      if (round > 6) {
        assert.doesNotMatch(instructions(request), /Repeated calls/u, 'write resets even when listing is unchanged');
        if (round === 8) return answer('Directory checked again after an approved write.');
      }
      return use(call('root-' + round, 'ls', {}));
    } },
  });
  t.after(() => agent.dispose());
  const outcome = await agent.prompt('Check the workspace.');
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.trace.toolCalls, 9);
  assert.equal(outcome.trace.toolStopReason, undefined);
});

test('steering resets a pending no-progress stop and retains the original question', async t => {
  const workspace = await workspaceFor(t);
  let round = 0;
  const originalQuestion = '探索当前目录。' + '需要给出可复核的原文出处。'.repeat(100);
  const agent = await createAgent({
    workspace, contextChars: 3300,
    model: { async complete(request) {
      round += 1;
      if (round === 5) await agent.steer('直接读 config.txt');
      if (round <= 5) return use(call('list-' + round, 'ls', {}));
      if (round === 6) {
        assert.ok(request.tools.some(tool => tool.name === 'read'));
        const text = request.messages.filter(message => message.role === 'user')
          .flatMap(message => message.content.map(block => block.text));
        assert.ok(text.includes(originalQuestion));
        assert.ok(text.includes('直接读 config.txt'));
        return use(call('config', 'read', { path: 'config.txt' }));
      }
      return answer('config.txt 第 1 行显示缓存容量 52。');
    } },
  });
  t.after(() => agent.dispose());
  const outcome = await agent.prompt(originalQuestion);
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.trace.toolStopReason, undefined);
  assert.equal(outcome.trace.toolCalls, 6);
});
