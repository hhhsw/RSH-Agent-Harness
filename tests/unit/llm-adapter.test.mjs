import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ServiceName,
  agentLoopPlugin,
  createAgentFactory,
  createInMemoryAccess,
  createOpenAiCompatibleModel,
  memorySessionPlugin,
  openAiCompatibleModelPlugin,
  recentContextPlugin,
} from '@ah/core';
import { makeBlueprint, materialToolsPlugin } from '../support/material.mjs';

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function materials(sampleCount) {
  return [{
    scopeId: 'project-a',
    materialId: 'material-a',
    text: `A 项目材料。样本数：${sampleCount} 份。`,
    sourceId: 'source-a',
  }];
}

async function createAdapterFactory({ fetchImpl, materialData }) {
  const executions = [];
  const factory = await createAgentFactory({
    shared: [openAiCompatibleModelPlugin({
      apiKey: 'test-key',
      baseUrl: 'https://llm.example/v1',
      fetch: fetchImpl,
    })],
    compose: agent => [
      memorySessionPlugin(),
      materialToolsPlugin({
        tools: agent.profile.tools,
        materials: materialData,
        onExecute: (args, execution) => executions.push({ args, execution }),
      }),
      recentContextPlugin(),
      agentLoopPlugin({
        blueprint: agent,
        access: createInMemoryAccess([{
          principal: agent.principal,
          scopeId: agent.scopeId,
          sessionId: agent.sessionId,
        }]),
      }),
    ],
  });
  return { factory, executions };
}

test('the OpenAI-compatible adapter maps tool calls and paired tool results', async () => {
  const sampleCount = 1000 + Math.floor(Math.random() * 9000);
  const requests = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, body, headers: init.headers });
    if (requests.length === 1) {
      return jsonResponse({
        choices: [{
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'call-openai-1',
              type: 'function',
              function: {
                name: 'material_read',
                arguments: JSON.stringify({ materialId: 'material-a' }),
              },
            }],
          },
          finish_reason: 'tool_calls',
        }],
      });
    }
    return jsonResponse({
      choices: [{
        message: { role: 'assistant', content: `样本数是 ${sampleCount} 份` },
        finish_reason: 'stop',
      }],
    });
  };

  const { factory, executions } = await createAdapterFactory({
    fetchImpl,
    materialData: materials(sampleCount),
  });
  try {
    const handle = await factory.create(makeBlueprint({ model: 'adapter-model' }));
    const outcome = await handle.runTurn({ text: '这份材料的样本数是多少？' });

    assert.equal(outcome.status, 'completed');
    assert.match(outcome.output.text, new RegExp(String(sampleCount)));
    assert.equal(executions.length, 1);
    assert.equal(executions[0].execution.callId, 'call-openai-1');
    assert.equal(requests.length, 2);

    assert.equal(requests[0].url, 'https://llm.example/v1/chat/completions');
    assert.equal(requests[0].body.model, 'adapter-model');
    assert.equal(requests[0].headers.authorization, 'Bearer test-key');
    assert.equal(requests[0].body.tools[0].function.name, 'material_read');
    assert.equal(requests[0].body.messages[0].role, 'system');

    const secondMessages = requests[1].body.messages;
    const assistant = secondMessages.find(message => message.role === 'assistant');
    const tool = secondMessages.find(message => message.role === 'tool');
    assert.equal(assistant.tool_calls[0].id, 'call-openai-1');
    assert.equal(tool.tool_call_id, 'call-openai-1');
    const payload = JSON.parse(tool.content);
    assert.equal(payload.ok, true);
    assert.ok(payload.value.text.includes(String(sampleCount)));

    await handle.dispose();
  } finally {
    await factory.close();
  }
});

// 用合成错误分别核对结构化状态和可见诊断，避免原始响应内容泄漏到模型或日志。
test('the adapter reports auth, rate limit and protocol failures', async () => {
  async function runOutcome(fetchImpl) {
    const { factory, executions } = await createAdapterFactory({
      fetchImpl,
      materialData: materials(3),
    });
    try {
      const handle = await factory.create(makeBlueprint({ model: 'adapter-model' }));
      const outcome = await handle.runTurn({ text: '读取材料' });
      assert.equal(executions.length, 0);
      await handle.dispose();
      return outcome;
    } finally {
      await factory.close();
    }
  }

  const auth = await runOutcome(async () => jsonResponse({ error: 'unauthorized' }, 401));
  assert.equal(auth.status, 'model-error');
  assert.equal(auth.error.code, 'AUTH');
  assert.ok(!auth.error.message.includes('test-key'));

  const limited = await runOutcome(async () => jsonResponse({ error: 'slow down' }, 429));
  assert.equal(limited.status, 'model-error');
  assert.equal(limited.error.code, 'RATE_LIMIT');

  const protocol = await runOutcome(async () => jsonResponse({
    choices: [{
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call-bad-json',
          type: 'function',
          function: { name: 'material_read', arguments: 'not-json' },
        }],
      },
      finish_reason: 'tool_calls',
    }],
  }));
  assert.equal(protocol.status, 'model-error');
  assert.equal(protocol.error.code, 'PROTOCOL');

  const truncated = await runOutcome(async () => jsonResponse({
    choices: [{
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call-cut',
          type: 'function',
          function: { name: 'material_read', arguments: '{"materialId":"material-a"' },
        }],
      },
      finish_reason: 'length',
    }],
  }));
  assert.equal(truncated.status, 'truncated');

  let fetchCalls = 0;
  const dottedTools = {
    id: 'dotted-tools',
    provides: [ServiceName.tools],
    setup(context) {
      context.provide(ServiceName.tools, {
        list: () => [{ name: 'bad.tool', description: 'invalid provider name', parameters: { type: 'object' } }],
        get: () => undefined,
      });
    },
  };
  const factory = await createAgentFactory({
    shared: [openAiCompatibleModelPlugin({
      apiKey: 'test-key',
      baseUrl: 'https://llm.example/v1',
      fetch: async () => {
        fetchCalls += 1;
        return jsonResponse({});
      },
    })],
    compose: agent => [
      memorySessionPlugin(),
      dottedTools,
      recentContextPlugin(),
      agentLoopPlugin({
        blueprint: agent,
        access: createInMemoryAccess([{
          principal: agent.principal,
          scopeId: agent.scopeId,
          sessionId: agent.sessionId,
        }]),
      }),
    ],
  });
  try {
    const handle = await factory.create(makeBlueprint({ model: 'adapter-model', tools: ['bad.tool'] }));
    const outcome = await handle.runTurn({ text: '调用带点的工具名' });
    assert.equal(outcome.status, 'model-error');
    assert.equal(outcome.error.code, 'CONFIG');
    assert.equal(fetchCalls, 0);
    await handle.dispose();
  } finally {
    await factory.close();
  }
});

test('the adapter keeps query parameters on the completions path', async () => {
  const requests = [];
  const respond = async url => {
    requests.push(String(url));
    return jsonResponse({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
  };
  const complete = baseUrl => createOpenAiCompatibleModel({ apiKey: 'test-key', baseUrl, fetch: respond }).complete({
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    tools: [],
    model: 'stub',
  });

  const output = await complete('https://llm.example/v1?marker=demo');
  assert.equal(output.finishReason, 'stop');
  await complete('https://llm.example/v1?marker=demo/');
  await complete('https://llm.example/v1/?marker=demo');
  assert.deepEqual(requests, [
    'https://llm.example/v1/chat/completions?marker=demo',
    'https://llm.example/v1/chat/completions?marker=demo/',
    'https://llm.example/v1/chat/completions?marker=demo',
  ]);
});
