import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ServiceName,
  agentLoopPlugin,
  createAgentFactory,
  createInMemoryAccess,
  memorySessionPlugin,
  recentContextPlugin,
} from '@ah/core';
import { createModelRegistry } from '../../packages/ai/dist/index.js';
import { createAgent } from '../../packages/agent/dist/index.js';

const encoder = new TextEncoder();
const textFrame = content => choiceFrame({ content });
const choiceFrame = (delta, reason = null, usage) => ({
  choices: [{ index: 0, delta, finish_reason: reason }],
  ...(usage ? { usage } : {}),
});
const event = (value, eol = '\n') => `data: ${typeof value === 'string' ? value : JSON.stringify(value)}${eol}${eol}`;
const chunk = (index, id, args, name) => ({
  index,
  ...(id ? { id, type: 'function' } : {}),
  function: { ...(name ? { name } : {}), arguments: args },
});
const modelRequest = { messages: [{ role: 'user', content: [{ type: 'text', text: 'draft' }] }], tools: [] };
const usage = { prompt_tokens: 5, completion_tokens: 0, total_tokens: 5 };
const usageResult = { inputTokens: 5, outputTokens: 0, totalTokens: 5 };
const sseHeaders = { 'Content-Type': 'text/event-stream; charset=utf-8' };

function bytesResponse(frames) {
  const bytes = encoder.encode(frames.map(frame => event(frame, '\r\n')).join(''));
  return new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 1) controller.enqueue(bytes.subarray(i, i + 1));
      controller.close();
    },
  }), { headers: sseHeaders });
}

function fixtureModel(fetch, overrides = {}) {
  const registry = createModelRegistry({
    defaultModelId: 'fixture-model',
    apiKey: 'synthetic',
    baseUrl: 'http://127.0.0.1:1/v1',
    fetch,
    ...overrides,
  });
  return registry.resolve(registry.defaultModelId);
}

async function fixtureAgent(t, model, executions = []) {
  const blueprint = {
    principal: 'local', scopeId: 'stream', sessionId: 'fixture', location: 'conversation',
    profile: { key: 'stream-test', version: 1, rolePrompt: 'Fixture', model: 'default', tools: ['echo'], executionPolicy: { maxTurns: 4 } },
  };
  const tool = {
    name: 'echo',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    async execute(args, context) {
      executions.push({ args, callId: context.callId });
      return args;
    },
  };
  const factory = await createAgentFactory({
    shared: [{
      id: 'fixture.model',
      provides: [ServiceName.model],
      setup: context => { context.provide(ServiceName.model, model); },
    }],
    compose: () => [
      memorySessionPlugin({ branchId: 'active' }),
      recentContextPlugin(),
      {
        id: 'fixture.tools',
        provides: [ServiceName.tools],
        setup: context => {
          context.provide(ServiceName.tools, { list: () => [tool], get: name => name === tool.name ? tool : undefined });
        },
      },
      agentLoopPlugin({ blueprint, access: createInMemoryAccess([blueprint]) }),
    ],
  });
  t.after(() => factory.close());
  const handle = await factory.create(blueprint);
  const messages = async () => {
    const session = handle.getService('session');
    return (await session.read((await session.activeBranch()).headNodeId)).map(node => node.message);
  };
  return { handle, messages };
}

test('official endpoint streams support both usage placement styles and split UTF-8/CRLF', async () => {
  const cases = [
    {
      baseUrl: 'https://api.deepseek.com/v1',
      defaultModelId: 'deepseek-flash',
      tail: [choiceFrame({}, 'stop', usage)],
      endpoint: 'https://api.deepseek.com/v1/chat/completions',
      thinking: { type: 'disabled' },
    },
    {
      baseUrl: 'https://api.openai.com/v1',
      defaultModelId: 'fixture-mini',
      tail: [choiceFrame({}, 'stop'), { choices: [], usage }],
      endpoint: 'https://api.openai.com/v1/chat/completions',
    },
  ];
  for (const { baseUrl, defaultModelId, tail, endpoint, thinking } of cases) {
    const fetch = async (url, init) => {
      assert.equal(url, endpoint);
      assert.equal(init.redirect, 'error');
      const request = JSON.parse(init.body);
      assert.equal(request.model, defaultModelId);
      assert.equal(request.stream, true);
      assert.deepEqual(request.stream_options, { include_usage: true });
      assert.deepEqual(request.thinking, thinking);
      return bytesResponse([
        choiceFrame({ role: 'assistant', reasoning_content: 'fixture private field' }),
        textFrame('筛选'),
        textFrame('标准'),
        ...tail,
        '[DONE]',
      ]);
    };
    const model = fixtureModel(fetch, { baseUrl, defaultModelId });
    const events = [];
    for await (const item of model.stream(modelRequest)) events.push(item);
    assert.deepEqual(events, [
      { type: 'text_delta', text: '筛选' },
      { type: 'text_delta', text: '标准' },
      { type: 'done', output: { finishReason: 'stop', usage: usageResult } },
    ]);
  }
});

// 交错传输让两项调用尚未完整时同处于缓冲中，防止适配器提前派发其中一条。
test('interleaved tool parameters execute only after finish and DONE, with exactly one paired result per tool', { timeout: 3_000 }, async t => {
  let controller;
  let requests = 0;
  const model = fixtureModel(async (_url, init) => {
    const body = JSON.parse(init.body);
    requests += 1;
    assert.equal(body.model, 'fixture-model');
    assert.equal(body.stream, true);
    if (requests === 1) {
      return new Response(new ReadableStream({
        start(ready) {
          controller = ready;
          ready.enqueue(encoder.encode(event(choiceFrame({
            content: '正在核对',
            tool_calls: [chunk(1, 'b', '{"text":', 'echo'), chunk(0, 'a', '{"text":"甲', 'ec')],
          }))));
        },
      }), { headers: sseHeaders });
    }
    const toolMessages = body.messages.filter(message => message.role === 'tool');
    assert.deepEqual(toolMessages.map(message => message.tool_call_id), ['a', 'b']);
    return bytesResponse([textFrame('已'), textFrame('完成'), choiceFrame({}, 'stop'), '[DONE]']);
  });
  const calls = [];
  const { handle, messages } = await fixtureAgent(t, model, calls);
  const sawDelta = Promise.withResolvers();
  const events = [];
  const pending = handle.runTurn({
    text: '复核',
    model: 'fixture-model',
    stream: true,
    onModelEvent(observation) {
      events.push(observation);
      if (observation.type === 'text_delta') sawDelta.resolve();
    },
  });
  await sawDelta.promise;
  assert.deepEqual(calls, []);
  controller.enqueue(encoder.encode(event(choiceFrame({
    tool_calls: [chunk(0, undefined, '"}', 'ho'), chunk(1, undefined, '"乙"}')],
  }, 'tool_calls'))));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, []);
  assert.deepEqual((await messages()).map(message => message.role), ['user']);
  controller.enqueue(encoder.encode(event('[DONE]')));
  controller.close();
  const outcome = await pending;
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.output.text, '已完成');
  assert.equal(outcome.output.usage, undefined);
  assert.deepEqual(calls, [{ args: { text: '甲' }, callId: 'a' }, { args: { text: '乙' }, callId: 'b' }]);
  assert.deepEqual((await messages()).map(message => message.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.deepEqual(events.map(observation => [observation.type, observation.round]), [
    ['model_start', 1], ['text_delta', 1], ['model_end', 1],
    ['model_start', 2], ['text_delta', 2], ['text_delta', 2], ['model_end', 2],
  ]);
  assert.ok(events.every(observation => observation.turnId === outcome.turnId && observation.model === 'fixture-model'));
});

test('incomplete or invalid streams never execute tools or write partial assistants', async t => {
  const validTool = choiceFrame({ tool_calls: [chunk(0, 'a', '{"text":"x"}', 'echo')] });
  const cases = [
    ['duplicate tool IDs', [
      choiceFrame({ tool_calls: [chunk(0, 'a', '{}', 'echo'), chunk(1, 'a', '{}', 'echo')] }),
      choiceFrame({}, 'tool_calls'), '[DONE]',
    ]],
    ['missing final tool fragment', [
      choiceFrame({ tool_calls: [chunk(0, 'a', '{"text":', 'echo')] }),
      choiceFrame({}, 'tool_calls'), '[DONE]',
    ]],
    ['missing DONE', [validTool, choiceFrame({}, 'tool_calls')]],
    ['missing finish reason', [validTool, '[DONE]']],
    ['invalid stream JSON', ['{invalid', '[DONE]']],
  ];
  for (const [name, frames] of cases) {
    await t.test(name, async child => {
      let requests = 0;
      const model = fixtureModel(async () => {
        requests += 1;
        return bytesResponse([textFrame('partial'), ...frames]);
      });
      const calls = [];
      const { handle, messages } = await fixtureAgent(child, model, calls);
      const observations = [];
      const result = await handle.runTurn({ text: 'draft', stream: true, onModelEvent: frame => observations.push(frame) });
      assert.equal(result.status, 'model-error');
      assert.equal(result.error.code, 'PROTOCOL');
      assert.equal(observations[1].text, 'partial');
      assert.equal(observations[2].finishReason, 'error');
      assert.equal(requests, 1);
      assert.deepEqual(calls, []);
      assert.deepEqual((await messages()).map(message => message.role), ['user']);
    });
  }
  await t.test('length termination does not dispatch complete-looking tool data', async child => {
    const model = fixtureModel(async () => bytesResponse([validTool, choiceFrame({}, 'length'), '[DONE]']));
    const calls = [];
    const { handle, messages } = await fixtureAgent(child, model, calls);
    const result = await handle.runTurn({ text: 'draft', stream: true });
    assert.equal(result.status, 'truncated');
    assert.deepEqual(calls, []);
    assert.deepEqual((await messages()).map(message => message.role), ['user']);
  });
  await t.test('connection loss after the tool finish frame does not dispatch', async child => {
    const frames = [validTool, choiceFrame({}, 'tool_calls')];
    const model = fixtureModel(async () => new Response(new ReadableStream({
      pull(controller) {
        const frame = frames.shift();
        if (frame) controller.enqueue(encoder.encode(event(frame)));
        else controller.error(new Error('fixture disconnected before DONE'));
      },
    }), { headers: sseHeaders }));
    const calls = [];
    const { handle, messages } = await fixtureAgent(child, model, calls);
    const outcome = await handle.runTurn({ text: 'draft', stream: true });
    assert.equal(outcome.status, 'model-error');
    assert.equal(outcome.error.code, 'NETWORK');
    assert.deepEqual(calls, []);
    assert.deepEqual((await messages()).map(message => message.role), ['user']);
  });
});

// 测试先让调用结算再释放迟到的响应体，覆盖取消没有传达到传输实现的情况。
test('a transport response arriving after cancellation has its body closed', { timeout: 2000 }, async t => {
  for (const stream of [true, false]) {
    await t.test(stream ? 'stream' : 'complete', async child => {
      const sent = Promise.withResolvers();
      const response = Promise.withResolvers();
      const bodyClosed = Promise.withResolvers();
      const model = fixtureModel(async () => {
        sent.resolve();
        return response.promise;
      });
      const calls = [];
      const { handle, messages } = await fixtureAgent(child, model, calls);
      const turn = handle.runTurn({ text: 'cancel the request', stream });
      await sent.promise;
      handle.cancel();
      const outcome = await turn;
      assert.equal(outcome.status, 'cancelled');
      response.resolve(new Response(new ReadableStream({
        cancel() { bodyClosed.resolve(); },
      }), { headers: sseHeaders }));
      await bodyClosed.promise;
      assert.deepEqual(calls, []);
      assert.deepEqual((await messages()).map(message => message.role), ['user']);
    });
  }
});

test('cancelling during JSON response parsing releases the upstream body', { timeout: 2000 }, async t => {
  for (const stream of [true, false]) {
    await t.test(stream ? 'stream fallback' : 'complete', async child => {
      const readStarted = Promise.withResolvers();
      const bodyClosed = Promise.withResolvers();
      const model = fixtureModel(async () => new Response(new ReadableStream({
        pull(controller) {
          controller.enqueue(encoder.encode('{"choices":['));
          readStarted.resolve();
          return new Promise(() => undefined);
        },
        cancel() { bodyClosed.resolve(); },
      }, { highWaterMark: 0 }), { headers: { 'content-type': 'application/json' } }));
      const { handle, messages } = await fixtureAgent(child, model);
      const turn = handle.runTurn({ text: 'cancel while parsing JSON', stream });
      await readStarted.promise;
      handle.cancel();
      assert.equal((await turn).status, 'cancelled');
      await bodyClosed.promise;
      assert.deepEqual((await messages()).map(message => message.role), ['user']);
    });
  }
});

test('stream abort handling drops pending wire data and does not require a cooperative iterator', { timeout: 3_000 }, async t => {
  await t.test('wire cancellation', async child => {
    const bodyCancelled = Promise.withResolvers();
    let requests = 0;
    const model = fixtureModel(async () => {
      requests += 1;
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(event(textFrame('partial'))));
        },
        cancel() { bodyCancelled.resolve(); },
      }), { headers: sseHeaders });
    });
    const { handle, messages } = await fixtureAgent(child, model);
    const result = await handle.runTurn({
      text: 'cancel',
      stream: true,
      onModelEvent: frame => { if (frame.type === 'text_delta') handle.cancel(); },
    });
    assert.equal(result.status, 'cancelled');
    await bodyCancelled.promise;
    assert.equal(requests, 1);
    assert.deepEqual((await messages()).map(message => message.role), ['user']);
  });
  await t.test('uncooperative stream', async child => {
    const pending = Promise.withResolvers();
    const entered = Promise.withResolvers();
    let released = 0;
    const model = {
      complete: async () => ({ finishReason: 'stop' }),
      stream: () => ({
        [Symbol.asyncIterator]() { return this; },
        next() {
          entered.resolve();
          return pending.promise;
        },
        async return() {
          released += 1;
          return { done: true };
        },
      }),
    };
    const { handle, messages } = await fixtureAgent(child, model);
    const events = [];
    const turn = handle.runTurn({ text: 'cancel', stream: true, onModelEvent: frame => events.push(frame) });
    await entered.promise;
    handle.cancel();
    assert.equal((await turn).status, 'cancelled');
    pending.resolve({ done: false, value: { type: 'text_delta', text: 'late' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(released, 1);
    assert.deepEqual(events.map(frame => frame.type), ['model_start', 'model_end']);
    assert.deepEqual((await messages()).map(message => message.role), ['user']);
  });
});

test('wire errors after a public delta fail without retrying or persisting the text', { timeout: 3_000 }, async t => {
  let requests = 0;
  let source;
  const model = fixtureModel(async () => {
    requests += 1;
    return new Response(new ReadableStream({
      start(controller) {
        source = controller;
        source.enqueue(encoder.encode(event(textFrame('partial'))));
      },
    }), { headers: sseHeaders });
  });
  const { handle, messages } = await fixtureAgent(t, model);
  const outcome = await handle.runTurn({
    text: 'draft',
    stream: true,
    onModelEvent: frame => {
      if (frame.type === 'text_delta') source.error(new Error('fixture transport closed'));
    },
  });
  assert.equal(outcome.status, 'model-error');
  assert.equal(outcome.error.code, 'NETWORK');
  assert.equal(requests, 1);
  assert.deepEqual((await messages()).map(message => message.role), ['user']);
});

test('model registry preserves explicit non-streaming and JSON compatibility with a single request', async t => {
  const bodies = [];
  const fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'answer' } }] });
  };
  const model = fixtureModel(fetch);
  const { handle } = await fixtureAgent(t, model);
  const streamed = await handle.runTurn({ text: 'stream', stream: true });
  const legacy = await handle.runTurn({ text: 'legacy' });
  const explicit = fixtureModel(fetch, { streaming: false });
  assert.equal(explicit.stream, undefined);
  assert.equal((await explicit.complete(modelRequest)).text, 'answer');
  assert.equal(streamed.output.text, 'answer');
  assert.equal(legacy.output.text, 'answer');
  assert.deepEqual(bodies.map(body => body.stream), [true, false, false]);
});

test('a JSON response to a streaming request admits only consistent, complete tool calls', async t => {
  const call = { id: 'call-a', type: 'function', function: { name: 'echo', arguments: '{"text":"fixture"}' } };
  const cases = [
    ['missing finish', undefined, [call], 'model-error'],
    ['unknown finish', 'unexpected', [call], 'model-error'],
    ['normal text finish with calls', 'stop', [call], 'model-error'],
    ['filtered', 'content_filter', [call], 'model-error'],
    ['aborted', 'aborted', [call], 'cancelled'],
    ['truncated', 'length', [call], 'truncated'],
    ['missing calls', 'tool_calls', [], 'model-error'],
    ['missing ID', 'tool_calls', [{ ...call, id: '' }], 'model-error'],
    ['invalid name', 'tool_calls', [{ ...call, function: { ...call.function, name: ' ' } }], 'model-error'],
    ['non-string arguments', 'tool_calls', [{ ...call, function: { ...call.function, arguments: {} } }], 'model-error'],
    ['invalid JSON arguments', 'tool_calls', [{ ...call, function: { ...call.function, arguments: '{' } }], 'model-error'],
    ['duplicate IDs', 'tool_calls', [call, call], 'model-error'],
  ];
  for (const [title, finish_reason, tool_calls, status] of cases) {
    await t.test(title, async child => {
      let requests = 0;
      const model = fixtureModel(async () => {
        requests += 1;
        return Response.json({ choices: [{ finish_reason, message: { tool_calls } }] });
      });
      const calls = [];
      const { handle, messages } = await fixtureAgent(child, model, calls);
      const result = await handle.runTurn({ text: 'fixture', stream: true });
      assert.equal(result.status, status);
      assert.equal(requests, 1);
      assert.deepEqual(calls, []);
      assert.deepEqual((await messages()).map(message => message.role), ['user']);
    });
  }
  await t.test('complete tool call and paired response', async child => {
    let requests = 0;
    const model = fixtureModel(async (_url, init) => {
      if (++requests === 1) {
        return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [call] } }] });
      }
      assert.equal(JSON.parse(init.body).messages.at(-1).tool_call_id, call.id);
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'paired' } }] });
    });
    const calls = [];
    const { handle, messages } = await fixtureAgent(child, model, calls);
    const result = await handle.runTurn({ text: 'fixture', stream: true });
    assert.equal(result.status, 'completed');
    assert.equal(requests, 2);
    assert.deepEqual(calls, [{ args: { text: 'fixture' }, callId: call.id }]);
    assert.deepEqual((await messages()).map(message => message.role), ['user', 'assistant', 'tool', 'assistant']);
  });
});

test('switching from official DeepSeek Flash to Pro preserves reasoning-free tool history', async t => {
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    if (body.thinking?.type !== 'disabled') return new Response('{}', { status: 400 });
    if (bodies.length === 1) {
      return bytesResponse([
        choiceFrame({ tool_calls: [chunk(0, 'flash-echo', '{"text":"fixture"}', 'echo')] }),
        choiceFrame({}, 'tool_calls'), '[DONE]',
      ]);
    }
    return bytesResponse([textFrame('fixture answer'), choiceFrame({}, 'stop'), '[DONE]']);
  });
  const agent = await createAgent({
    workspace: process.cwd(),
    env: {
      AH_LLM_BASE_URL: 'https://api.deepseek.com/v1',
      AH_LLM_MODEL: 'deepseek-flash',
      AH_LLM_API_KEY: 'synthetic',
    },
  });
  t.after(() => agent.dispose());
  assert.equal((await agent.prompt('first')).status, 'completed');
  await agent.setModel('deepseek-v4-pro');
  assert.equal((await agent.prompt('follow-up')).status, 'completed');
  assert.deepEqual(bodies.map(body => body.model), ['deepseek-flash', 'deepseek-flash', 'deepseek-v4-pro']);
  assert.ok(bodies.every(body => body.thinking.type === 'disabled'));
  const history = bodies[2].messages;
  assert.ok(history.some(message => message.role === 'tool' && message.tool_call_id === 'flash-echo'));
  assert.ok(history.every(message => !('reasoning_content' in message)));
});

const dsmlCall = '<| |DSML| | calls><｜DSML｜ invoke name="read">'
  + '<｜DSML｜ parameter name="sourceId" string="true">fixture-source</｜DSML｜ parameter>'
  + '<｜DSML｜ parameter name="versionId" string="true">fixture-version</｜DSML｜ parameter>'
  + '</｜DSML｜ invoke></| |DSML| | calls>';

test('truncation after the DSML label and cancelled requests emit none of the marker prefix', async () => {
  const model = fixtureModel(async () => bytesResponse([
    ...[...'<｜DSML'].map(textFrame), choiceFrame({}, 'length'), '[DONE]',
  ]));
  await assert.rejects(async () => {
    for await (const frame of model.stream(modelRequest)) assert.fail(JSON.stringify(frame));
  }, { code: 'PROTOCOL' });

  const controller = new AbortController();
  const waiting = Promise.withResolvers();
  const aborted = fixtureModel(async () => new Response(new ReadableStream({
    start(stream) {
      stream.enqueue(encoder.encode(event(textFrame('<| |DS'))));
    },
    pull() {
      waiting.resolve();
    },
  }), { headers: sseHeaders }));
  const events = aborted.stream({ ...modelRequest, signal: controller.signal });
  const next = events.next();
  await waiting.promise;
  controller.abort();
  await assert.rejects(next, { code: 'CANCELLED' });
});

test('a split textual DSML call cannot leak details, dispatch a tool, or produce an assistant node', async t => {
  const structured = { tool_calls: [chunk(0, 'fixture-call', '{"text":"would execute"}', 'echo')] };
  const model = fixtureModel(async () => bytesResponse([
    textFrame('检查中。'),
    ...[...dsmlCall].map(textFrame),
    choiceFrame(structured, 'tool_calls'), '[DONE]',
  ]));
  const calls = [];
  const observations = [];
  const { handle, messages } = await fixtureAgent(t, model, calls);
  const result = await handle.runTurn({ text: '继续检查', stream: true, onModelEvent: frame => observations.push(frame) });
  assert.equal(result.status, 'model-error');
  assert.equal(result.error.code, 'PROTOCOL');
  assert.match(result.error.message, /internal tool marker/u);
  assert.equal(observations.filter(frame => frame.type === 'text_delta').map(frame => frame.text).join(''), '检查中。');
  assert.deepEqual(calls, []);
  assert.deepEqual((await messages()).map(message => message.role), ['user']);
});

test('JSON and SSE reject DSML in answer text with the same generic protocol error', async () => {
  const examples = [
    dsmlCall,
    '<｜DSML｜tool_calls>',
    '<|DSML|function_calls>',
    '</ ｜ DSML ｜parameter>',
    '<｜DSML｜',
  ];
  const validate = error => error.code === 'PROTOCOL' && /internal tool marker/u.test(error.message)
    && !error.message.includes('fixture-source');
  for (const content of examples) {
    const json = fixtureModel(async () => Response.json({
      choices: [{ finish_reason: 'stop', message: { content } }],
    }));
    await assert.rejects(json.complete(modelRequest), validate);
    await assert.rejects(async () => {
      for await (const frame of json.stream(modelRequest)) assert.fail(JSON.stringify(frame));
    }, validate);
    const sse = fixtureModel(async () => bytesResponse([
      ...[...content].map(textFrame), choiceFrame({}, 'stop'), '[DONE]',
    ]));
    await assert.rejects(async () => {
      for await (const frame of sse.stream(modelRequest)) assert.fail(JSON.stringify(frame));
    }, validate);
  }
});

// 用合法代码与多语言文本校准文本标记过滤的误拦截边界。
test('ordinary XML, code and multilingual text survive both partial marker matches and trailing angle brackets', async () => {
  const chunks = [
    '中文 <', 'invoke name="echo">', 'ελληνικά</invoke>\n',
    '<DSML><parameter>sourceId</parameter></DSML>\n',
    '```fsharp\nstring <| DSML.test ()\n```\n',
    'Québeçois <|', 'x |> h\n2 < 3\né <',
  ];
  const expected = chunks.join('');
  const model = fixtureModel(async (_url, init) => JSON.parse(init.body).stream
    ? bytesResponse([...chunks.map(textFrame), choiceFrame({}, 'stop'), '[DONE]'])
    : Response.json({ choices: [{ finish_reason: 'stop', message: { content: expected } }] }));
  assert.equal((await model.complete(modelRequest)).text, expected);
  const received = [];
  for await (const item of model.stream(modelRequest)) {
    if (item.type === 'text_delta') received.push(item.text);
  }
  assert.equal(received.join(''), expected);
});

test('old assistant DSML is omitted from new requests while valid tool pairs and ordinary messages are preserved', async () => {
  const model = fixtureModel(async (_url, init) => {
    const { messages } = JSON.parse(init.body);
    assert.deepEqual(messages.map(message => message.role), ['user', 'assistant', 'tool', 'assistant']);
    assert.equal(messages[0].content, 'Continue the task.');
    assert.equal(messages[1].content, null);
    assert.equal(messages[1].tool_calls[0].id, 'old-call');
    assert.equal(messages[2].tool_call_id, 'old-call');
    assert.equal(messages[3].content, '普通 XML <invoke>样例</invoke>');
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'Done.' } }] });
  });
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'Continue the task.' }] },
    { role: 'assistant', content: [
      { type: 'text', text: dsmlCall },
      { type: 'tool-call', callId: 'old-call', name: 'echo', arguments: { text: 'ordinary' } },
    ] },
    { role: 'tool', content: [{ type: 'tool-result', callId: 'old-call', ok: true, value: { text: 'ordinary' } }] },
    { role: 'assistant', content: [{ type: 'text', text: dsmlCall }] },
    { role: 'assistant', content: [{ type: 'text', text: '普通 XML <invoke>样例</invoke>' }] },
  ];
  const original = structuredClone(messages);
  assert.equal((await model.complete({ ...modelRequest, messages })).text, 'Done.');
  assert.deepEqual(messages, original);
});

test('a tool-free request rejects structured calls over SSE and JSON', async () => {
  const call = chunk(0, 'invented', '{}', 'echo');
  const sse = fixtureModel(async () => bytesResponse([choiceFrame({ tool_calls: [call] }, 'tool_calls'), '[DONE]']));
  const json = fixtureModel(async () => Response.json({
    choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [call] } }],
  }));
  const validate = error => error.code === 'PROTOCOL' && /tool-free request/u.test(error.message);
  await assert.rejects(json.complete(modelRequest), validate);
  for (const model of [sse, json]) {
    await assert.rejects(async () => {
      for await (const frame of model.stream(modelRequest)) assert.fail(JSON.stringify(frame));
    }, validate);
  }
});

test('SSE tool indexes and call fields must describe a complete batch', async () => {
  const request = { ...modelRequest, tools: [{ name: 'echo' }] };
  for (const call of [
    chunk(1, 'valid-id', '{}', 'echo'),
    chunk(0, 'bad id', '{}', 'echo'),
    chunk(0, 'valid-id', '{}', 'bad name'),
  ]) {
    const model = fixtureModel(async () => bytesResponse([
      choiceFrame({ tool_calls: [call] }, 'tool_calls'), '[DONE]',
    ]));
    await assert.rejects(async () => {
      for await (const frame of model.stream(request)) assert.fail(JSON.stringify(frame));
    }, { code: 'PROTOCOL' });
  }
});

test('non-successful completions with short marker prefixes publish only safe text', async t => {
  for (const prefix of ['<｜D', '<| |DS', '</ ｜ DSM']) {
    for (const finish of ['length', 'aborted']) {
      const content = '安全内容' + prefix;
      const sse = fixtureModel(async () => bytesResponse([
        textFrame('安全内容'), ...[...prefix].map(textFrame), choiceFrame({}, finish), '[DONE]',
      ]));
      const json = fixtureModel(async () => Response.json({
        choices: [{ finish_reason: finish, message: { content } }],
      }));
      const frames = [];
      for await (const frame of sse.stream(modelRequest)) frames.push(frame);
      const reason = finish === 'length' ? 'length' : 'cancelled';
      assert.deepEqual(frames, [
        { type: 'text_delta', text: '安全内容' },
        { type: 'done', output: { finishReason: reason } },
      ]);
      const output = await json.complete(modelRequest);
      assert.equal(output.finishReason, reason);
      assert.doesNotMatch(output.text ?? '', /[<｜|]/u);
    }
  }
  const custom = {
    complete() { assert.fail('expected streaming'); },
    async *stream() {
      yield { type: 'text_delta', text: '安全内容<' };
      yield { type: 'text_delta', text: '｜DS' };
      yield { type: 'done', output: { finishReason: 'cancelled', text: '安全内容<｜DS' } };
    },
  };
  const { handle, messages } = await fixtureAgent(t, custom);
  const events = [];
  const outcome = await handle.runTurn({ text: 'fixture', stream: true, onModelEvent: event => events.push(event) });
  assert.equal(outcome.status, 'cancelled');
  assert.deepEqual(events.filter(event => event.type === 'text_delta').map(event => event.text), ['安全内容']);
  assert.deepEqual((await messages()).map(message => message.role), ['user']);
});

test('unauthentic message roles and missing tool type fail before a call can execute', async t => {
  const { type, ...withoutType } = chunk(0, 'call-a', '{"text":"fixture"}', 'echo');
  assert.equal(type, 'function');
  const testResponses = [
    () => bytesResponse([choiceFrame({ tool_calls: [withoutType] }, 'tool_calls'), '[DONE]']),
    () => bytesResponse([choiceFrame({ role: 'tool', tool_calls: [{ ...withoutType, type }] }, 'tool_calls'), '[DONE]']),
    () => Response.json({ choices: [{ finish_reason: 'tool_calls', message: {
      role: 'user', tool_calls: [{ ...withoutType, type }],
    } }] }),
  ];
  for (const response of testResponses) {
    const executions = [];
    const { handle, messages } = await fixtureAgent(t, fixtureModel(response), executions);
    const outcome = await handle.runTurn({ text: 'fixture', stream: true });
    assert.equal(outcome.status, 'model-error');
    assert.equal(outcome.error.code, 'PROTOCOL');
    assert.deepEqual(executions, []);
    assert.deepEqual((await messages()).map(message => message.role), ['user']);
  }
});
