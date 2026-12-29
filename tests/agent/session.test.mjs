import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import {
  agentLoopPlugin,
  createAgentFactory,
  createInMemoryAccess,
  deterministicModelPlugin,
  exampleToolsPlugin,
  memorySessionPlugin,
  recentContextPlugin,
  userTextMessage,
} from '@ah/core';
import { AgentConfigError, createAgent } from '../../packages/agent/dist/index.js';

const fixture = JSON.parse(await readFile(new URL('../fixtures/agent/build-history.json', import.meta.url), 'utf8'));
const workspace = process.cwd();
const finished = { finishReason: 'stop', text: 'done' };

test('the public session retains exactly one complete build history and isolates new sessions', async t => {
  const requests = [];
  const script = [...fixture.script.initial, ...fixture.script.followUp, ...fixture.script.freshSession];
  const model = {
    async complete(request) {
      requests.push(request);
      assert.ok(script.length, 'unexpected model request');
      return script.shift();
    },
  };
  const first = await createAgent({ workspace, model, sessionId: 'same-id' });
  t.after(() => first.dispose());

  const initial = await first.prompt(fixture.prompts.initial);
  assert.equal(initial.status, 'completed');
  assert.equal(initial.trace.toolCalls, fixture.expected.toolExecutionCount);
  const followUp = await first.prompt(fixture.prompts.followUp);
  assert.equal(followUp.status, 'completed');
  assert.equal(followUp.trace.toolCalls, 0);

  const history = requests[2].messages.slice(1, -1);
  assert.deepEqual(history.map(message => message.role), fixture.expected.priorMessageRoles);
  assert.equal(history[0].content[0].text, fixture.prompts.initial);
  const toolCall = history[1].content.find(block => block.type === 'tool-call');
  const toolResult = history[2].content.find(block => block.type === 'tool-result');
  assert.equal(toolCall.callId, fixture.expected.toolCallId);
  assert.equal(toolResult.callId, toolCall.callId);
  assert.equal(toolResult.ok, true);
  assert.deepEqual(toolResult.value, {
    text: toolCall.arguments.text,
    chars: toolCall.arguments.text.length,
  });
  assert.ok(fixture.expected.followUpFacts.every(fact => followUp.output.text.includes(fact)));

  const fresh = await createAgent({ workspace, model, sessionId: first.id });
  t.after(() => fresh.dispose());
  assert.equal((await fresh.prompt(fixture.prompts.freshSession)).status, 'completed');
  assert.deepEqual(requests[3].messages.map(message => message.role), ['system', 'user']);
  const freshRequest = JSON.stringify(requests[3].messages);
  assert.ok(fixture.expected.freshSessionAbsent.every(fact => !freshRequest.includes(fact)));
  assert.equal(script.length, 0);
});

test('active memory branches isolate nodes and reject a stale append version', async t => {
  const blueprint = {
    principal: 'local', scopeId: 'workspace-A', sessionId: 'same-id', location: 'conversation',
    profile: { key: 'test', version: 1, rolePrompt: 'Synthetic test', model: 'fixture', tools: [], executionPolicy: { maxTurns: 1 } },
  };
  const factory = await createAgentFactory({
    shared: [deterministicModelPlugin({ respond: () => finished })],
    compose: agent => [
      memorySessionPlugin({ branchId: 'main' }),
      exampleToolsPlugin({ tools: [] }),
      recentContextPlugin(),
      agentLoopPlugin({ blueprint: agent, access: createInMemoryAccess([agent]) }),
    ],
  });
  t.after(() => factory.close());
  const first = (await factory.create(blueprint)).getService('session');
  const second = (await factory.create({ ...blueprint, scopeId: 'workspace-B' })).getService('session');
  const initial = await first.activeBranch();
  assert.deepEqual(initial, { branchId: 'main', headNodeId: null, version: 0 });
  const receipt = await first.append(null, userTextMessage('first'), { branchId: 'main', expectedVersion: 0 });
  const active = await first.activeBranch();
  assert.deepEqual(active, { branchId: 'main', headNodeId: receipt.nodeId, version: 1 });
  assert.deepEqual(await first.branchForNode(receipt.nodeId), active);
  await assert.rejects(first.append(receipt.nodeId, userTextMessage('stale'), {
    branchId: 'main', expectedVersion: 0,
  }), { code: 'SESSION_CONFLICT' });
  await assert.rejects(first.append(null, userTextMessage('stale parent'), {
    branchId: 'main', expectedVersion: 1,
  }), { code: 'SESSION_CONFLICT' });
  assert.deepEqual(await first.activeBranch(), active);
  assert.equal(await second.branchForNode(receipt.nodeId), null);
  await assert.rejects(second.read(receipt.nodeId), /unknown session node/);
});

test('a concurrent prompt is busy, cancellation ends only the current turn, and disposal is shared', async t => {
  const entered = Promise.withResolvers();
  let requests = 0;
  let signal;
  const agent = await createAgent({
    workspace,
    model: {
      async complete(request) {
        requests += 1;
        if (requests > 1) return finished;
        signal = request.signal;
        const aborted = Promise.withResolvers();
        signal.addEventListener('abort', () => aborted.resolve({ finishReason: 'cancelled' }), { once: true });
        entered.resolve();
        return aborted.promise;
      },
    },
  });
  t.after(() => agent.dispose());
  const events = [];
  agent.subscribe(() => { throw new Error('failed subscriber'); });
  agent.subscribe(async () => { throw new Error('failed async subscriber'); });
  agent.subscribe(event => events.push(event));
  await assert.rejects(agent.prompt('  '), /blank/);
  assert.equal(requests, 0);
  assert.deepEqual(events, []);

  const pending = agent.prompt('cancel this');
  await entered.promise;
  assert.equal(agent.state, 'running');
  assert.deepEqual(await agent.prompt('still busy'), { status: 'busy' });
  await agent.abort();
  assert.equal(signal.aborted, true);
  const cancelled = await pending;
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(agent.state, 'idle');
  const next = await agent.prompt('next request');
  assert.equal(next.status, 'completed');
  const turnEvents = events.filter(event => event.type === 'turn_start' || event.type === 'turn_end');
  assert.deepEqual(turnEvents.map(event => [event.seq, event.type, event.turnId]), [
    [1, 'turn_start', cancelled.turnId],
    [4, 'turn_end', cancelled.turnId],
    [5, 'turn_start', next.turnId],
    [8, 'turn_end', next.turnId],
  ]);
  assert.equal(turnEvents[1].payload.outcome.status, 'cancelled');
  const modelEvents = events.filter(event => event.type === 'model_start' || event.type === 'model_end');
  assert.deepEqual(modelEvents.map(event => [event.type, event.payload.streaming ?? event.payload.finishReason]), [
    ['model_start', false], ['model_end', 'cancelled'], ['model_start', false], ['model_end', 'stop'],
  ]);

  const firstDisposal = agent.dispose();
  assert.equal(firstDisposal, agent.dispose());
  await firstDisposal;
  assert.deepEqual(await agent.prompt('closed'), { status: 'disposed' });
  assert.equal(events.length, 8);
});

// 模型故意不处理取消信号，以验证会话自身能结束等待和释放忙状态。
test('abort and disposal settle even when the injected model ignores its signal', { timeout: 2_000 }, async () => {
  const firstEntered = Promise.withResolvers();
  const lastEntered = Promise.withResolvers();
  const firstReply = Promise.withResolvers();
  const lastReply = Promise.withResolvers();
  let calls = 0;
  let recoveryRequest;
  const agent = await createAgent({
    workspace,
    model: {
      async complete(request) {
        calls += 1;
        if (calls === 1) {
          firstEntered.resolve(request.signal);
          return firstReply.promise;
        }
        if (calls === 2) {
          recoveryRequest = request;
          return finished;
        }
        lastEntered.resolve(request.signal);
        return lastReply.promise;
      },
    },
  });

  const pending = agent.prompt('first request');
  const firstSignal = await firstEntered.promise;
  await agent.abort();
  assert.equal((await pending).status, 'cancelled');
  assert.equal(firstSignal.aborted, true);
  assert.deepEqual(getEventListeners(firstSignal, 'abort'), []);

  firstReply.resolve({ finishReason: 'stop', text: 'late assistant reply' });
  assert.equal((await agent.prompt('second request')).status, 'completed');
  assert.doesNotMatch(JSON.stringify(recoveryRequest.messages), /late assistant reply/);

  const closingTurn = agent.prompt('third request');
  const lastSignal = await lastEntered.promise;
  await agent.dispose();
  assert.equal((await closingTurn).status, 'cancelled');
  assert.equal(lastSignal.aborted, true);
  assert.deepEqual(getEventListeners(lastSignal, 'abort'), []);
  lastReply.reject(new Error('late provider rejection'));
  await new Promise(resolve => setImmediate(resolve));
});

test('real mode requires explicit configuration and keeps supplied values out of diagnostics', async () => {
  const endpoint = 'http://127.0.0.1:1';
  await assert.rejects(createAgent({ workspace, env: {} }), {
    name: AgentConfigError.name, message: /AH_LLM_MODEL/,
  });
  await assert.rejects(createAgent({ workspace, env: { AH_LLM_MODEL: 'fixture' } }), /AH_LLM_BASE_URL/);
  await assert.rejects(createAgent({
    workspace,
    env: { AH_LLM_MODEL: 'fixture', AH_LLM_BASE_URL: endpoint },
  }), /AH_LLM_API_KEY/);
  await assert.rejects(createAgent({
    workspace,
    env: {
      AH_LLM_MODEL: 'fixture',
      AH_LLM_BASE_URL: 'https://example:credential-marker@example.invalid/',
      AH_LLM_API_KEY: 'secret-marker',
    },
  }), error => {
    assert.ok(error instanceof AgentConfigError);
    assert.doesNotMatch(error.message, /credential-marker|secret-marker/);
    return true;
  });
});

test('a stalled real HTTP response is aborted at the deadline', { timeout: 5_000 }, async t => {
  const closed = Promise.withResolvers();
  const server = createServer((_request, response) => {
    response.once('close', () => closed.resolve());
    response.writeHead(200, { 'content-type': 'application/json' });
    response.flushHeaders();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const agent = await createAgent({
    workspace,
    timeoutMs: 500,
    env: {
      AH_LLM_MODEL: 'fixture',
      AH_LLM_BASE_URL: `http://127.0.0.1:${server.address().port}`,
      AH_LLM_API_KEY: 'synthetic',
    },
  });
  t.after(() => agent.dispose());
  const outcome = await agent.prompt('timeout test');
  assert.equal(outcome.status, 'deadline');
  await closed.promise;
  assert.equal(agent.state, 'idle');
});

// 用本机响应模拟重定向，核查原始请求不会带着提示内容转发到另一端点。
test('a configured model cannot redirect a prompt to a different endpoint', async t => {
  const paths = [];
  const server = createServer((request, response) => {
    paths.push(request.url);
    if (request.url === '/chat/completions') {
      response.writeHead(307, { location: '/redirected' }).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message: { content: 'unexpected' }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const agent = await createAgent({
    workspace,
    env: {
      AH_LLM_MODEL: 'fixture',
      AH_LLM_BASE_URL: `http://127.0.0.1:${server.address().port}`,
      AH_LLM_API_KEY: 'synthetic',
    },
  });
  t.after(() => agent.dispose());
  const outcome = await agent.prompt('synthetic prompt');
  assert.equal(outcome.status, 'model-error');
  assert.equal(outcome.error.code, 'NETWORK');
  assert.deepEqual(paths, ['/chat/completions']);
});

test('only the supported official DeepSeek targets disable thinking for the paired tool request', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, body });
    if (requests.length === 1) {
      return Response.json({
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            content: null,
            reasoning_content: 'fixture-only',
            tool_calls: [{
              id: 'echo-deepseek',
              type: 'function',
              function: { name: 'echo', arguments: '{"text":"R17"}' },
            }],
          },
        }],
      });
    }
    return Response.json({ choices: [{ message: { content: 'R17' }, finish_reason: 'stop' }] });
  });

  const cases = [
    ['https://api.deepseek.com', 'deepseek-flash', true],
    ['https://api.deepseek.com/v1/', 'deepseek-v4-flash', true],
    ['https://api.deepseek.com', 'deepseek-v4-pro', true],
    ['https://api.deepseek.com.example.invalid', 'deepseek-flash', false],
    ['http://127.0.0.1:1/v1', 'deepseek-flash', false],
  ];
  for (const [baseUrl, modelId, disabled] of cases) {
    const agent = await createAgent({
      workspace,
      streaming: false,
      env: { AH_LLM_BASE_URL: baseUrl, AH_LLM_MODEL: modelId, AH_LLM_API_KEY: 'synthetic' },
    });
    try {
      assert.equal((await agent.prompt('echo R17')).status, 'completed');
      assert.deepEqual(requests.at(-1).body.thinking, disabled ? { type: 'disabled' } : undefined);
    } finally {
      await agent.dispose();
    }
  }
  const { url, body } = requests[1];
  assert.equal(url, 'https://api.deepseek.com/chat/completions');
  assert.equal(body.stream, false);
  assert.deepEqual(body.thinking, { type: 'disabled' });
  const [assistant, tool] = body.messages.slice(-2);
  assert.equal(assistant.tool_calls[0].id, 'echo-deepseek');
  assert.equal(tool.tool_call_id, 'echo-deepseek');
  assert.ok(!('reasoning_content' in assistant));
});
