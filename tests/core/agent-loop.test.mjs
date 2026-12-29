import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HarnessError,
  ServiceName,
  agentLoopPlugin,
  assistantTextMessage,
  assistantToolCallMessage,
  buildContext,
  createAgentFactory,
  createInMemoryAccess,
  deterministicModelPlugin,
  executeToolCall,
  memorySessionPlugin,
  messagesLength,
  recentContextPlugin,
  toolResultsMessage,
  userTextMessage,
  validateToolArguments,
} from '@ah/core';
import {
  deferred,
  lastToolResults,
  makeBlueprint,
  materialToolsPlugin,
  toolResults,
} from '../support/material.mjs';

async function setupFactory({
  materials,
  responder,
  loopOptions = {},
  beforeExecute,
  materialToolNames,
}) {
  const modelCalls = [];
  const executions = [];
  const factory = await createAgentFactory({
    shared: [deterministicModelPlugin({
      respond: request => {
        modelCalls.push(request);
        return responder(request, modelCalls.length);
      },
    })],
    compose: agent => [
      memorySessionPlugin(),
      materialToolsPlugin({
        tools: materialToolNames ?? agent.profile.tools,
        materials,
        onExecute: (args, execution) => executions.push({ args, execution }),
        beforeExecute,
      }),
      recentContextPlugin(),
      agentLoopPlugin({
        blueprint: agent,
        access: createInMemoryAccess([{
          principal: agent.principal,
          scopeId: agent.scopeId,
          sessionId: agent.sessionId,
        }]),
        ...loopOptions,
      }),
    ],
  });
  return { factory, modelCalls, executions };
}

async function readHistory(handle, outcome) {
  return handle.getService('session').read(outcome.trace?.headNodeId ?? null);
}

function sampleAnswer(request) {
  const results = lastToolResults(request);
  const match = results[0]?.ok ? /模块数[：:]\s*(\d+)\s*个/.exec(results[0].value.text) : null;
  return match ? Number(match[1]) : undefined;
}

test('reads a scoped material and answers with the generated sample count', async () => {
  const sampleCount = 1000 + Math.floor(Math.random() * 9000);
  const tempMarker = `TEMP-${Math.random().toString(16).slice(2)}`;
  const materials = [
    {
      scopeId: 'project-a',
      materialId: 'material-a',
      text: `A 项目构建记录。模块数：${sampleCount} 个。来源可靠。`,
      sourceId: 'source-a',
    },
    {
      scopeId: 'project-b',
      materialId: 'material-b',
      text: 'B 项目材料。模块数：9999 个。',
      sourceId: 'source-b',
    },
  ];
  const { factory, modelCalls, executions } = await setupFactory({
    materials,
    responder: (request) => {
      if (modelCalls.length === 1) {
        return {
          finishReason: 'tool-calls',
          calls: [{ callId: 'call-material-1', name: 'material_read', arguments: { materialId: 'material-a' } }],
        };
      }
      const count = sampleAnswer(request);
      assert.ok(count, 'second model request must contain the tool result');
      return { finishReason: 'stop', text: `模块数是 ${count} 个` };
    },
  });
  try {
    const handle = await factory.create(makeBlueprint({ tools: ['material_read'] }));
    const outcome = await handle.runTurn({
      text: '这个材料的模块数是多少？',
      temporaryMaterials: [{ id: 'tmp-1', text: `${tempMarker} 临时检索说明` }],
    });

    assert.equal(outcome.status, 'completed');
    assert.match(outcome.output.text, new RegExp(String(sampleCount)));
    assert.equal(modelCalls.length, 2);
    assert.equal(executions.length, 1);
    assert.equal(executions[0].execution.scopeId, 'project-a');
    assert.equal(executions[0].execution.callId, 'call-material-1');
    assert.equal(outcome.trace.modelRounds, 2);
    assert.equal(outcome.trace.toolCalls, 1);
    assert.equal(outcome.trace.selectedNodeIds.length, 3);

    const secondResults = lastToolResults(modelCalls[1]);
    assert.equal(secondResults.length, 1);
    assert.equal(secondResults[0].callId, 'call-material-1');
    assert.ok(secondResults[0].value.text.includes(String(sampleCount)));
    const tempMessage = modelCalls[0].messages.find(message =>
      JSON.stringify(message).includes(tempMarker));
    assert.ok(tempMessage);
    assert.equal(tempMessage.role, 'user');
    assert.ok(tempMessage.content.some(block =>
      block.type === 'text' && block.text.includes('[source: tmp-1]')));
    assert.ok(!modelCalls[0].messages.some(message =>
      message.role === 'system' && JSON.stringify(message).includes(tempMarker)));
    assert.ok(!JSON.stringify(modelCalls[1].messages).includes(tempMarker));

    const history = await readHistory(handle, outcome);
    assert.deepEqual(history.map(stored => stored.message.role), ['user', 'assistant', 'tool', 'assistant']);
    assert.ok(!JSON.stringify(history).includes(tempMarker));
    const persistedResults = toolResults({ messages: history.map(stored => stored.message) });
    assert.equal(persistedResults.length, 1);
    assert.equal(persistedResults[0].callId, 'call-material-1');
    assert.equal(outcome.output.text, `模块数是 ${sampleCount} 个`);

    await handle.dispose();
  } finally {
    await factory.close();
  }
});

test('cross-scope materials are rejected without leaking the body', async () => {
  const secret = 'B-SECRET-4242';
  const materials = [
    { scopeId: 'project-a', materialId: 'material-a', text: 'A 项目材料。模块数：12 个。' },
    { scopeId: 'project-b', materialId: 'material-b', text: `${secret} 模块数：7777 个。` },
  ];
  const { factory, modelCalls, executions } = await setupFactory({
    materials,
    responder: (request) => {
      if (modelCalls.length === 1) {
        return {
          finishReason: 'tool-calls',
          calls: [{ callId: 'call-cross', name: 'material_read', arguments: { materialId: 'material-b' } }],
        };
      }
      const [result] = lastToolResults(request);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'RESOURCE_UNAVAILABLE');
      return { finishReason: 'stop', text: '无法读取该材料' };
    },
  });
  try {
    const handle = await factory.create(makeBlueprint({ tools: ['material_read'] }));
    const outcome = await handle.runTurn({ text: '读取 B 项目的材料' });

    assert.equal(outcome.status, 'completed');
    assert.equal(executions.length, 1);
    const history = await readHistory(handle, outcome);
    assert.ok(!JSON.stringify(modelCalls).includes(secret));
    assert.ok(!JSON.stringify(history).includes(secret));
    const [result] = toolResults({ messages: history.map(stored => stored.message) });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'RESOURCE_UNAVAILABLE');
    assert.ok(!result.error.message.includes(secret));

    await handle.dispose();
  } finally {
    await factory.close();
  }
});

test('an unexpected tool error is returned to the model without leaking details', async () => {
  const materials = [{ scopeId: 'project-a', materialId: 'material-a', text: '模块数：7 个。' }];
  const { factory, modelCalls } = await setupFactory({
    materials,
    beforeExecute: () => {
      throw new Error('internal database password rotation failed');
    },
    responder: (request) => {
      if (modelCalls.length === 1) {
        return {
          finishReason: 'tool-calls',
          calls: [{ callId: 'call-boom', name: 'material_read', arguments: { materialId: 'material-a' } }],
        };
      }
      const [result] = lastToolResults(request);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'TOOL_FAILED');
      assert.ok(!result.error.message.includes('password'));
      return { finishReason: 'stop', text: '工具执行失败' };
    },
  });
  try {
    const handle = await factory.create(makeBlueprint({ tools: ['material_read'] }));
    const outcome = await handle.runTurn({ text: '读取材料' });
    assert.equal(outcome.status, 'completed');
    await handle.dispose();
  } finally {
    await factory.close();
  }
});

test('invalid arguments and unauthorized tools have distinguishable failures', async () => {
  const materials = [{ scopeId: 'project-a', materialId: 'material-a', text: '模块数：5 个。' }];

  {
    const { factory, modelCalls, executions } = await setupFactory({
      materials,
      responder: (request) => {
        if (modelCalls.length === 1) {
          return {
            finishReason: 'tool-calls',
            calls: [{ callId: 'call-bad-args', name: 'material_read', arguments: { materialId: 42 } }],
          };
        }
        const [result] = lastToolResults(request);
        assert.equal(result.ok, false);
        assert.equal(result.error.code, 'INVALID_ARGUMENTS');
        return { finishReason: 'stop', text: '参数不合法' };
      },
    });
    try {
      const handle = await factory.create(makeBlueprint({ tools: ['material_read'] }));
      const outcome = await handle.runTurn({ text: '读取材料' });
      assert.equal(outcome.status, 'completed');
      assert.equal(executions.length, 0);
      await handle.dispose();
    } finally {
      await factory.close();
    }
  }

  {
    const { factory, modelCalls, executions } = await setupFactory({
      materials,
      materialToolNames: ['material_read'],
      responder: (request) => {
        if (modelCalls.length === 1) {
          return {
            finishReason: 'tool-calls',
            calls: [{ callId: 'call-denied', name: 'material_read', arguments: { materialId: 'material-a' } }],
          };
        }
        const [result] = lastToolResults(request);
        assert.equal(result.ok, false);
        assert.equal(result.error.code, 'TOOL_NOT_ALLOWED');
        return { finishReason: 'stop', text: '没有可用工具' };
      },
    });
    try {
      const handle = await factory.create(makeBlueprint({ tools: [] }));
      const outcome = await handle.runTurn({ text: '读取材料' });
      assert.equal(outcome.status, 'completed');
      assert.equal(modelCalls[0].tools.length, 0);
      assert.equal(executions.length, 0);
      await handle.dispose();
    } finally {
      await factory.close();
    }
  }
});

test('unsupported tool schema constraints fail at validation and assembly', async () => {
  assert.throws(
    () => validateToolArguments({ type: 'string', minLength: 1 }, ''),
    error => error instanceof Error && error.message.includes('minLength'),
  );

  const unsupportedTools = {
    id: 'unsupported-tools',
    provides: [ServiceName.tools],
    setup(context) {
      context.provide(ServiceName.tools, {
        list: () => [{
          name: 'bad_read',
          description: 'schema with an unsupported constraint',
          parameters: {
            type: 'object',
            properties: { value: { type: 'string', minLength: 1 } },
            required: ['value'],
          },
        }],
        get: () => undefined,
      });
    },
  };
  const factory = await createAgentFactory({
    shared: [deterministicModelPlugin()],
    compose: agent => [
      memorySessionPlugin(),
      unsupportedTools,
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
    await assert.rejects(
      factory.create(makeBlueprint({ tools: ['bad_read'] })),
      error => error instanceof HarnessError
        && error.code === 'PLUGIN_STARTUP_FAILED'
        && error.message.includes('minLength')
        && error.message.includes('parameters.properties.value'),
    );
  } finally {
    await factory.close();
  }
});

test('accepted object schemas strictly reject invalid arguments without executing tools', async () => {
  const cases = [
    {
      schema: { type: 'object', additionalProperties: false },
      args: { extra: 1 },
    },
    {
      schema: { required: ['materialId'] },
      args: {},
    },
    {
      schema: {
        type: 'object',
        properties: { materialId: { type: 'string' } },
        additionalProperties: false,
      },
      args: { materialId: 'a', toString: 'extra' },
    },
  ];

  assert.equal(validateToolArguments(cases[0].schema, cases[0].args), false);
  assert.equal(validateToolArguments(cases[1].schema, cases[1].args), false);
  assert.equal(validateToolArguments(cases[1].schema, { materialId: 'a' }), true);
  assert.equal(validateToolArguments(cases[2].schema, cases[2].args), false);

  let executions = 0;
  const signal = new AbortController().signal;
  for (const [index, entry] of cases.entries()) {
    const tool = {
      name: `strict_${index}`,
      description: 'strict object schema',
      parameters: entry.schema,
      async execute() {
        executions += 1;
        return 'ok';
      },
    };
    const result = await executeToolCall(
      { callId: `strict-call-${index}`, name: tool.name, arguments: entry.args },
      { list: () => [tool], get: name => name === tool.name ? tool : undefined },
      {
        callId: `strict-call-${index}`,
        turnId: 'strict-turn',
        principal: 'agent-a',
        scopeId: 'project-a',
        sessionId: 'session-a',
        signal,
      },
    );
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'INVALID_ARGUMENTS');
  }
  assert.equal(executions, 0);
});

// 同组同时包含成功和失败结果，后续模型输入必须保留两个调用的配对。
test('a batch with one failing tool records one result per call and exposes both next round', async () => {
  const materials = [
    { scopeId: 'project-a', materialId: 'material-a', text: '模块数：88 个。' },
    { scopeId: 'project-b', materialId: 'material-b', text: 'B 材料。' },
  ];
  const { factory, modelCalls, executions } = await setupFactory({
    materials,
    responder: (request) => {
      if (modelCalls.length === 1) {
        return {
          finishReason: 'tool-calls',
          calls: [
            { callId: 'call-ok', name: 'material_read', arguments: { materialId: 'material-a' } },
            { callId: 'call-fail', name: 'material_read', arguments: { materialId: 'material-b' } },
          ],
        };
      }
      const results = lastToolResults(request);
      assert.equal(results.length, 2);
      assert.equal(results[0].callId, 'call-ok');
      assert.equal(results[0].ok, true);
      assert.equal(results[1].callId, 'call-fail');
      assert.equal(results[1].ok, false);
      assert.equal(results[1].error.code, 'RESOURCE_UNAVAILABLE');
      return { finishReason: 'stop', text: `读取到 ${sampleAnswer(request)} 个，另一个不可用` };
    },
  });
  try {
    const handle = await factory.create(makeBlueprint({ tools: ['material_read'] }));
    const outcome = await handle.runTurn({ text: '同时读取两个材料' });

    assert.equal(outcome.status, 'completed');
    assert.equal(executions.length, 2);
    assert.equal(outcome.trace.toolCalls, 2);
    const ids = lastToolResults(modelCalls[1]).map(result => result.callId);
    assert.deepEqual(ids, ['call-ok', 'call-fail']);

    await handle.dispose();
  } finally {
    await factory.close();
  }
});

test('cancelling during a tool call stops the loop and records an interrupted result', async () => {
  const started = deferred();
  const materials = [{ scopeId: 'project-a', materialId: 'material-a', text: '模块数：9 个。' }];
  const { factory, modelCalls, executions } = await setupFactory({
    materials,
    responder: () => ({
      finishReason: 'tool-calls',
      calls: [{ callId: 'call-wait', name: 'material_read', arguments: { materialId: 'material-a' } }],
    }),
    beforeExecute: (_args, execution) => {
      started.resolve(execution.callId);
      return new Promise((_, reject) => {
        if (execution.signal.aborted) {
          reject(execution.signal.reason);
          return;
        }
        execution.signal.addEventListener('abort', () => reject(execution.signal.reason), { once: true });
      });
    },
  });
  try {
    const handle = await factory.create(makeBlueprint({ tools: ['material_read'] }));
    const turn = handle.runTurn({ text: '读取材料' });
    await started.promise;
    handle.cancel();
    const outcome = await turn;

    assert.equal(outcome.status, 'cancelled');
    assert.equal(modelCalls.length, 1);
    assert.equal(executions.length, 1);
    const history = await readHistory(handle, outcome);
    const results = toolResults({ messages: history.map(stored => stored.message) });
    assert.equal(results.length, 1);
    assert.equal(results[0].callId, 'call-wait');
    assert.equal(results[0].ok, false);
    assert.equal(results[0].error.code, 'CANCELLED');

    await handle.dispose();
  } finally {
    await factory.close();
  }
});

// 清理过程也会产生错误，回合结果需保留触发取消的首个原因。
test('the first cancellation cause survives tool cleanup', { timeout: 2000 }, async t => {
  for (const cause of ['cancelled', 'deadline']) {
    await t.test(cause, async t => {
      const started = deferred();
      const { factory } = await setupFactory({
        materials: [],
        responder: () => ({
          finishReason: 'tool-calls',
          calls: [{ callId: 'cleanup', name: 'material_read', arguments: { materialId: 'material-a' } }],
        }),
        beforeExecute: (_args, { signal }) => {
          started.resolve(signal);
          return new Promise((_, reject) => {
            signal.addEventListener('abort', () => setTimeout(() => reject(signal.reason), 75), { once: true });
          });
        },
      });
      t.after(() => factory.close());
      const handle = await factory.create(makeBlueprint({ tools: ['material_read'], deadlineMs: 50 }));
      const turn = handle.runTurn({ text: 'let cleanup finish' });
      const signal = await started.promise;
      if (cause === 'cancelled') handle.cancel();
      else signal.addEventListener('abort', () => handle.cancel(), { once: true });
      assert.equal((await turn).status, cause);
    });
  }
});

test('steer queued during completion review enters only the next model request', async t => {
  const reviewing = deferred();
  const decision = deferred();
  const steering = [];
  const discarded = [];
  const { factory, modelCalls } = await setupFactory({
    materials: [],
    responder: (_request, round) => ({ finishReason: 'stop', text: round === 1 ? 'uncommitted draft' : 'steered reply' }),
  });
  t.after(() => factory.close());
  const handle = await factory.create(makeBlueprint({ tools: [] }));
  const turn = handle.runTurn({
    text: 'first request',
    control: {
      steering: () => steering.slice(),
      async review({ round }) {
        if (round === 1) {
          reviewing.resolve();
          return decision.promise;
        }
        return { action: 'accept' };
      },
      draftDiscarded: reason => discarded.push(reason),
    },
  });
  await reviewing.promise;
  steering.push({ id: 'steer', text: 'late steer', committed() { steering.shift(); } });
  decision.resolve({ action: 'accept' });
  const result = await turn;
  assert.equal(result.status, 'completed');
  assert.equal(result.output.text, 'steered reply');
  assert.deepEqual(discarded, ['steering']);
  assert.equal(modelCalls.length, 2);
  assert.doesNotMatch(JSON.stringify(modelCalls[0].messages), /late steer/u);
  assert.match(JSON.stringify(modelCalls[1].messages), /late steer/u);
  assert.doesNotMatch(JSON.stringify(await readHistory(handle, result)), /uncommitted draft/u);
});

test('cancelling a pending execution-limit hook settles the batch', { timeout: 2000 }, async t => {
  const started = deferred();
  const lateHook = deferred();
  let modelCalls = 0;
  const { factory, executions } = await setupFactory({
    materials: [{ scopeId: 'project-a', materialId: 'material-a', text: 'fixture' }],
    responder: () => {
      if (++modelCalls > 1) return { finishReason: 'stop', text: 'fresh turn' };
      return { finishReason: 'tool-calls', calls: ['executed', 'limited', 'remaining'].map(callId => ({
        callId, name: 'material_read', arguments: { materialId: 'material-a' },
      })) };
    },
  });
  t.after(() => { lateHook.resolve(); return factory.close(); });
  const handle = await factory.create(makeBlueprint({ maxToolCalls: 1 }));
  const visited = [];
  handle.getService('tools').get('material_read').onExecutionLimit = (_args, { callId }) => {
    visited.push(callId);
    started.resolve();
    return lateHook.promise;
  };
  const turn = handle.runTurn({ text: 'three calls' });
  await started.promise;
  handle.cancel();
  const cancelled = await turn;
  assert.equal(cancelled.status, 'cancelled');
  const history = await readHistory(handle, cancelled);
  assert.deepEqual(toolResults({ messages: history.map(({ message }) => message) })
    .map(result => [result.callId, result.ok ? 'ok' : result.error.code]), [
    ['executed', 'ok'], ['limited', 'CANCELLED'], ['remaining', 'CANCELLED'],
  ]);
  assert.deepEqual(visited, ['limited']);
  assert.equal(executions.length, 1);
  assert.equal((await handle.runTurn({ text: 'fresh turn' })).status, 'completed');
  lateHook.reject(new Error('late diagnostic rejection'));
  await new Promise(resolve => setImmediate(resolve));
});

test('execution-limit hook failures preserve every tool result in the batch', async t => {
  const { factory, executions } = await setupFactory({
    materials: [{ scopeId: 'project-a', materialId: 'material-a', text: 'fixture' }],
    responder: () => ({
      finishReason: 'tool-calls', calls: ['executed', 'throws', 'rejects'].map(callId => ({
        callId, name: 'material_read', arguments: { materialId: 'material-a' },
      })),
    }),
  });
  t.after(() => factory.close());
  const handle = await factory.create(makeBlueprint({ maxToolCalls: 1 }));
  handle.getService('tools').get('material_read').onExecutionLimit = (_args, { callId }) => {
    if (callId === 'throws') throw new Error('synchronous diagnostic failure');
    return Promise.reject(new Error('asynchronous diagnostic failure'));
  };
  const outcome = await handle.runTurn({ text: 'three calls' });
  assert.equal(outcome.status, 'tool-limit');
  const history = await readHistory(handle, outcome);
  assert.deepEqual(toolResults({ messages: history.map(({ message }) => message) })
    .map(result => [result.callId, result.ok ? 'ok' : result.error.code]), [
    ['executed', 'ok'], ['throws', 'TOOL_LIMIT'], ['rejects', 'TOOL_LIMIT'],
  ]);
  assert.equal(executions.length, 1);
});

test('an opt-in tool-limit completion requires another round and preserves each refused call', async t => {
  for (const scenario of ['complete', 'last-round', 'cancel']) {
    await t.test(scenario, async () => {
      const started = deferred();
      const materials = [{ scopeId: 'project-a', materialId: 'material-a', text: 'sample' }];
      const calls = [1, 2, 3].map(index => ({
        callId: 'batch-' + index, name: 'material_read', arguments: { materialId: 'material-a' },
      }));
      let completions = 0;
      const { factory, modelCalls, executions } = await setupFactory({
        materials,
        responder: () => ({ finishReason: 'tool-calls', calls }),
        beforeExecute: scenario === 'cancel' ? (_args, execution) => new Promise((_, reject) => {
          execution.signal.addEventListener('abort', () => reject(execution.signal.reason), { once: true });
          started.resolve();
        }) : undefined,
        loopOptions: {
          async completeAfterToolLimit(request, batch) {
            completions += 1;
            assert.deepEqual(request.tools, []);
            assert.equal(request.signal.aborted, false);
            assert.deepEqual(batch.calls, calls);
            assert.deepEqual(lastToolResults(request).map(result => result.callId), calls.map(call => call.callId));
            assert.deepEqual(batch.results.map(result => result.error?.code), [undefined, 'TOOL_LIMIT', 'TOOL_LIMIT']);
            assert.equal(batch.skippedCalls, 2);
            return { finishReason: 'stop', text: 'Completed from the first result.' };
          },
        },
      });
      try {
        const handle = await factory.create(makeBlueprint({ maxTurns: scenario === 'last-round' ? 1 : 2, maxToolCalls: 1 }));
        const turn = handle.runTurn({ text: 'Read the sample.' });
        if (scenario === 'cancel') {
          await started.promise;
          handle.cancel();
        }
        const outcome = await turn;
        const completed = scenario === 'complete';
        assert.equal(outcome.status, completed ? 'completed' : scenario === 'cancel' ? 'cancelled' : 'tool-limit');
        assert.equal(completions, completed ? 1 : 0);
        assert.equal(outcome.trace.modelRounds, completed ? 2 : 1);
        assert.equal(modelCalls.length, 1);
        assert.equal(executions.length, 1);
        const history = await readHistory(handle, outcome);
        const results = toolResults({ messages: history.map(stored => stored.message) });
        assert.deepEqual(results.map(result => result.callId), calls.map(call => call.callId));
        const statuses = results.map(result => result.error?.code);
        assert.deepEqual(statuses, scenario === 'cancel' ? ['CANCELLED', 'CANCELLED', 'CANCELLED']
          : [undefined, 'TOOL_LIMIT', 'TOOL_LIMIT']);
        if (completed) assert.equal(history.at(-1).message.content[0].text, 'Completed from the first result.');
        await handle.dispose();
      } finally {
        await factory.close();
      }
    });
  }
});

test('bounded exploration has a tool-free final round with the regular review and paired results', async () => {
  const makeCall = id => ({ callId: id, name: 'material_read', arguments: { materialId: 'material-a' } });
  const { factory, modelCalls, executions } = await setupFactory({
    materials: [{ scopeId: 'project-a', materialId: 'material-a', text: 'Checked material.' }],
    loopOptions: { boundedExploration: { observeTool: call => ({ arguments: call.arguments }) } },
    responder(request, round) {
      if (round === 1) return { finishReason: 'tool-calls', calls: [makeCall('one'), makeCall('two'), makeCall('three')] };
      assert.deepEqual(request.tools, []);
      assert.match(request.messages[0].content[0].text, /tool call budget has been used/u);
      assert.deepEqual(toolResults(request).map(result => [result.callId, result.ok ? null : result.error.code]),
        [['one', null], ['two', null], ['three', 'TOOL_LIMIT']]);
      return { finishReason: 'stop', text: 'Checked material; one requested read was skipped.' };
    },
  });
  try {
    const handle = await factory.create(makeBlueprint({ maxTurns: 5, maxToolCalls: 5 }));
    const review = [];
    const events = [];
    const outcome = await handle.runTurn({
      text: 'Read the material.',
      budget: { maxToolCalls: 2 },
      onModelEvent: event => events.push(event),
      control: {
        review: candidate => { review.push(candidate); return { action: 'accept' }; },
      },
    });
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.trace.toolStopReason, 'tool-limit');
    assert.equal(outcome.trace.toolCalls, 2);
    assert.equal(outcome.trace.modelRounds, 2);
    assert.equal(executions.length, 2);
    assert.equal(modelCalls.length, 2);
    assert.equal(review.length, 1);
    assert.equal(review[0].canRevise, false);
    assert.equal(review[0].batches[0].results.length, 3);
    assert.deepEqual(events.map(event => [event.type, event.round]), [
      ['model_start', 1], ['model_end', 1], ['model_start', 2], ['model_end', 2],
    ]);
    const history = await readHistory(handle, outcome);
    assert.equal(history.at(-1).message.content[0].text, outcome.output.text);
  } finally {
    await factory.close();
  }
});

test('a reserved final round cannot execute tools or bypass its deadline or cancellation', { timeout: 4000 }, async t => {
  for (const scenario of ['late-tool', 'cancel', 'deadline']) {
    await t.test(scenario, async () => {
      const entered = deferred();
      const makeCall = id => ({ callId: id, name: 'material_read', arguments: { materialId: 'material-a' } });
      const { factory, executions } = await setupFactory({
        materials: [{ scopeId: 'project-a', materialId: 'material-a', text: 'Evidence.' }],
        loopOptions: { boundedExploration: { observeTool: call => ({ arguments: call.arguments }) } },
        responder(request, round) {
          if (round === 1) return { finishReason: 'tool-calls', calls: [makeCall('read')] };
          assert.deepEqual(request.tools, []);
          entered.resolve();
          if (scenario === 'late-tool') return { finishReason: 'tool-calls', calls: [makeCall('late')] };
          return new Promise(resolve => request.signal.addEventListener('abort',
            () => resolve({ finishReason: 'cancelled' }), { once: true }));
        },
      });
      try {
        const handle = await factory.create(makeBlueprint({
          maxTurns: 10, maxToolCalls: 10, ...(scenario === 'deadline' && { deadlineMs: 300 }),
        }));
        const outcomePromise = handle.runTurn({
          text: 'Read evidence.', budget: { maxTurns: 2 },
        });
        await entered.promise;
        if (scenario === 'cancel') handle.cancel();
        const outcome = await outcomePromise;
        assert.equal(outcome.status, scenario === 'late-tool' ? 'protocol-error'
          : scenario === 'cancel' ? 'cancelled' : 'deadline');
        assert.equal(outcome.trace.toolStopReason, 'max-rounds');
        assert.equal(outcome.trace.toolCalls, 1);
        assert.equal(executions.length, 1);
        const history = await readHistory(handle, outcome);
        assert.equal(history.at(-1).message.role, 'tool');
        assert.equal(history.at(-1).message.content[0].callId, 'read');
      } finally {
        await factory.close();
      }
    });
  }
});

test('context pressure retains the question and matching tool pairs without truncating stored evidence', async () => {
  const text = 'Evidence from page 4. ' + '本'.repeat(6000);
  const { factory, modelCalls } = await setupFactory({
    materials: [{ scopeId: 'project-a', materialId: 'material-a', text }],
    loopOptions: {
      boundedExploration: { observeTool: call => ({ arguments: call.arguments }) },
      context: { maxChars: 1400, reservedOutputChars: 140 },
    },
    responder(request, round) {
      if (round === 1) return {
        finishReason: 'tool-calls',
        calls: [{ callId: 'config', name: 'material_read', arguments: { materialId: 'material-a' } }],
      };
      const projected = request.messages.flatMap(message => message.content);
      assert.deepEqual(request.tools, []);
      assert.match(request.messages[0].content[0].text, /omitted or shortened/u);
      assert.ok(projected.some(block => block.type === 'text' && block.text.includes('Original question')));
      assert.ok(projected.some(block => block.type === 'tool-call' && block.callId === 'config'));
      const [result] = projected.filter(block => block.type === 'tool-result');
      assert.equal(result.callId, 'config');
      assert.equal(result.value.truncated, true);
      assert.match(result.value.jsonExcerpt, /Evidence from page 4/u);
      return { finishReason: 'stop', text: 'Page 4 excerpt inspected.' };
    },
  });
  try {
    const handle = await factory.create(makeBlueprint({ maxTurns: 2 }));
    const outcome = await handle.runTurn({ text: 'Original question: what does page 4 contain?' });
    assert.equal(outcome.status, 'completed');
    assert.equal(modelCalls.length, 2);
    const history = await readHistory(handle, outcome);
    assert.equal(history.find(node => node.message.role === 'tool').message.content[0].value.text, text);
  } finally {
    await factory.close();
  }
});

test('rounds, tool calls, deadlines and context size are bounded', async () => {
  const materials = [{ scopeId: 'project-a', materialId: 'material-a', text: '模块数：3 个。' }];

  {
    const { factory, modelCalls, executions } = await setupFactory({
      materials,
      responder: (_request, call) => ({
        finishReason: 'tool-calls',
        calls: [{ callId: `round-${call}`, name: 'material_read', arguments: { materialId: 'material-a' } }],
      }),
    });
    try {
      const handle = await factory.create(makeBlueprint({ tools: ['material_read'] }));
      const outcome = await handle.runTurn({ text: '反复读取', budget: { maxTurns: 2 } });
      assert.equal(outcome.status, 'max-rounds');
      assert.equal(modelCalls.length, 2);
      assert.equal(executions.length, 2);
      await handle.dispose();
    } finally {
      await factory.close();
    }
  }

  {
    const { factory, modelCalls, executions } = await setupFactory({
      materials,
      responder: () => ({
        finishReason: 'tool-calls',
        calls: [
          { callId: 'limit-1', name: 'material_read', arguments: { materialId: 'material-a' } },
          { callId: 'limit-2', name: 'material_read', arguments: { materialId: 'material-a' } },
        ],
      }),
    });
    try {
      const handle = await factory.create(makeBlueprint({ tools: ['material_read'] }));
      const outcome = await handle.runTurn({ text: '批量读取', budget: { maxToolCalls: 1 } });
      assert.equal(outcome.status, 'tool-limit');
      assert.equal(modelCalls.length, 1);
      assert.equal(executions.length, 1);
      const history = await readHistory(handle, outcome);
      const results = history[history.length - 1].message.content.filter(block => block.type === 'tool-result');
      assert.equal(results.length, 2);
      assert.equal(results[1].error.code, 'TOOL_LIMIT');
      await handle.dispose();
    } finally {
      await factory.close();
    }
  }

  {
    const { factory, modelCalls } = await setupFactory({
      materials,
      responder: request => new Promise((_, reject) => {
        if (request.signal.aborted) {
          reject(request.signal.reason);
          return;
        }
        request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
      }),
    });
    try {
      const handle = await factory.create(makeBlueprint({ tools: ['material_read'] }));
      const outcome = await handle.runTurn({ text: '慢请求', budget: { deadlineMs: 20 } });
      assert.equal(outcome.status, 'deadline');
      assert.equal(modelCalls.length, 1);
      await handle.dispose();
    } finally {
      await factory.close();
    }
  }

  {
    const { factory, modelCalls } = await setupFactory({
      materials,
      responder: () => ({ finishReason: 'stop', text: '不应到达' }),
      loopOptions: { context: { maxChars: 40, reservedOutputChars: 10 } },
    });
    try {
      const handle = await factory.create(makeBlueprint({ tools: ['material_read'] }));
      const outcome = await handle.runTurn({ text: '这个问题本身已经超过了非常小的上下文预算，应该直接报超限错误。' });
      assert.equal(outcome.status, 'context-overflow');
      assert.equal(modelCalls.length, 0);
      assert.equal(outcome.trace.modelRounds, 0);
      await handle.dispose();
    } finally {
      await factory.close();
    }
  }
});

test('request budgets can tighten but not loosen profile limits', async () => {
  const materials = [{ scopeId: 'project-a', materialId: 'material-a', text: '模块数：2 个。' }];

  {
    const { factory, modelCalls, executions } = await setupFactory({
      materials,
      responder: (_request, call) => ({
        finishReason: 'tool-calls',
        calls: [{ callId: `tight-${call}`, name: 'material_read', arguments: { materialId: 'material-a' } }],
      }),
    });
    try {
      const handle = await factory.create(makeBlueprint({ tools: ['material_read'], maxTurns: 1 }));
      const outcome = await handle.runTurn({ text: '放宽轮数', budget: { maxTurns: 2 } });
      assert.equal(outcome.status, 'max-rounds');
      assert.equal(modelCalls.length, 1);
      assert.equal(executions.length, 1);
      await handle.dispose();
    } finally {
      await factory.close();
    }
  }

  {
    const { factory, executions } = await setupFactory({
      materials,
      responder: () => ({
        finishReason: 'tool-calls',
        calls: [
          { callId: 'tight-tool-1', name: 'material_read', arguments: { materialId: 'material-a' } },
          { callId: 'tight-tool-2', name: 'material_read', arguments: { materialId: 'material-a' } },
        ],
      }),
    });
    try {
      const handle = await factory.create(makeBlueprint({ tools: ['material_read'], maxToolCalls: 1 }));
      const outcome = await handle.runTurn({ text: '放宽工具数', budget: { maxToolCalls: 2 } });
      assert.equal(outcome.status, 'tool-limit');
      assert.equal(executions.length, 1);
      await handle.dispose();
    } finally {
      await factory.close();
    }
  }

  {
    const { factory, modelCalls } = await setupFactory({
      materials,
      responder: request => new Promise((_, reject) => {
        if (request.signal.aborted) {
          reject(request.signal.reason);
          return;
        }
        request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
      }),
    });
    try {
      const handle = await factory.create(makeBlueprint({ tools: ['material_read'], deadlineMs: 20 }));
      const outcome = await handle.runTurn({ text: '放宽截止时间', budget: { deadlineMs: 5000 } });
      assert.equal(outcome.status, 'deadline');
      assert.equal(modelCalls.length, 1);
      await handle.dispose();
    } finally {
      await factory.close();
    }
  }
});

test('invalid request budgets are rejected before the turn starts', async () => {
  const materials = [{ scopeId: 'project-a', materialId: 'material-a', text: '模块数：1 个。' }];
  const { factory, modelCalls } = await setupFactory({
    materials,
    responder: () => ({ finishReason: 'stop', text: 'ok' }),
  });
  try {
    const handle = await factory.create(makeBlueprint({ tools: ['material_read'] }));
    const invalidValues = [0, -1, Number.NaN, 1.5, Number.POSITIVE_INFINITY];
    for (const field of ['maxTurns', 'maxToolCalls', 'deadlineMs']) {
      for (const value of invalidValues) {
        await assert.rejects(
          handle.runTurn({ text: '非法预算', budget: { [field]: value } }),
          error => error instanceof TypeError && error.message.includes(field),
        );
      }
    }
    assert.equal(modelCalls.length, 0);
    assert.deepEqual(await handle.getService('session').read(null), []);

    const outcome = await handle.runTurn({ text: '合法请求' });
    assert.equal(outcome.status, 'completed');
    assert.equal(modelCalls.length, 1);
    await handle.dispose();
  } finally {
    await factory.close();
  }
});

test('duplicate call ids and truncated outputs are rejected before execution', async () => {
  const materials = [{ scopeId: 'project-a', materialId: 'material-a', text: '模块数：4 个。' }];

  {
    const { factory, executions } = await setupFactory({
      materials,
      responder: () => ({
        finishReason: 'tool-calls',
        calls: [
          { callId: 'dup', name: 'material_read', arguments: { materialId: 'material-a' } },
          { callId: 'dup', name: 'material_read', arguments: { materialId: 'material-a' } },
        ],
      }),
    });
    try {
      const handle = await factory.create(makeBlueprint({ tools: ['material_read'] }));
      const outcome = await handle.runTurn({ text: '重复调用' });
      assert.equal(outcome.status, 'protocol-error');
      assert.equal(executions.length, 0);
      await handle.dispose();
    } finally {
      await factory.close();
    }
  }

  {
    const { factory, executions } = await setupFactory({
      materials,
      responder: () => ({
        finishReason: 'length',
        calls: [{ callId: 'truncated', name: 'material_read', arguments: { materialId: 'material-a' } }],
      }),
    });
    try {
      const handle = await factory.create(makeBlueprint({ tools: ['material_read'] }));
      const outcome = await handle.runTurn({ text: '截断输出' });
      assert.equal(outcome.status, 'truncated');
      assert.equal(executions.length, 0);
      await handle.dispose();
    } finally {
      await factory.close();
    }
  }
});

test('scope access is checked before the turn starts', async () => {
  const materials = [{ scopeId: 'project-b', materialId: 'material-b', text: 'B 材料。' }];
  const { factory, modelCalls, executions } = await setupFactory({
    materials,
    responder: () => ({ finishReason: 'stop', text: '不应到达' }),
    loopOptions: {
      access: createInMemoryAccess([{
        principal: 'agent-a',
        scopeId: 'project-a',
        sessionId: 'session-a',
      }]),
    },
  });
  try {
    const handle = await factory.create(makeBlueprint({ tools: ['material_read'], scopeId: 'project-b' }));
    const outcome = await handle.runTurn({ text: '读取材料' });
    assert.equal(outcome.status, 'access-denied');
    assert.equal(modelCalls.length, 0);
    assert.equal(executions.length, 0);
    assert.deepEqual(await handle.getService('session').read(null), []);
    await handle.dispose();
  } finally {
    await factory.close();
  }
});

test('in-memory access keys preserve identifier boundaries', async () => {
  const nul = String.fromCharCode(0);
  const principalWithNul = `a${nul}b`;
  const scopeWithNul = `b${nul}c`;
  const nulAccess = createInMemoryAccess([{ principal: principalWithNul, scopeId: 'c', sessionId: 'd' }]);
  await nulAccess.assertAccess({ principal: principalWithNul, scopeId: 'c', sessionId: 'd' });
  await assert.rejects(nulAccess.assertAccess({ principal: 'a', scopeId: scopeWithNul, sessionId: 'd' }));

  const spaced = createInMemoryAccess([{ principal: 'a', scopeId: 'b c', sessionId: 'd' }]);
  await spaced.assertAccess({ principal: 'a', scopeId: 'b c', sessionId: 'd' });
  await assert.rejects(spaced.assertAccess({ principal: 'a b', scopeId: 'c', sessionId: 'd' }));
});

test('access lookup time counts toward the turn deadline and cancellation', async () => {
  const materials = [{ scopeId: 'project-a', materialId: 'material-a', text: '模块数：1 个。' }];
  const slowAccess = {
    async assertAccess() {
      await new Promise(resolve => setTimeout(resolve, 60));
    },
  };

  {
    const { factory, modelCalls, executions } = await setupFactory({
      materials,
      responder: () => ({ finishReason: 'stop', text: '不应到达' }),
      loopOptions: { access: slowAccess },
    });
    try {
      const handle = await factory.create(makeBlueprint({ tools: ['material_read'], deadlineMs: 15 }));
      const startedAt = Date.now();
      const outcome = await handle.runTurn({ text: '授权很慢' });
      const elapsed = Date.now() - startedAt;
      assert.equal(outcome.status, 'deadline');
      assert.ok(elapsed < 55, `deadline must not wait for access (${elapsed}ms)`);
      assert.equal(modelCalls.length, 0);
      assert.equal(executions.length, 0);
      assert.deepEqual(await handle.getService('session').read(null), []);
      await handle.dispose();
    } finally {
      await factory.close();
    }
  }

  {
    const { factory, modelCalls } = await setupFactory({
      materials,
      responder: () => ({ finishReason: 'stop', text: '不应到达' }),
      loopOptions: { access: slowAccess },
    });
    try {
      const handle = await factory.create(makeBlueprint({ tools: ['material_read'] }));
      const turn = handle.runTurn({ text: '取消授权等待' });
      setTimeout(() => handle.cancel(), 5);
      const outcome = await turn;
      assert.equal(outcome.status, 'cancelled');
      assert.equal(modelCalls.length, 0);
      assert.deepEqual(await handle.getService('session').read(null), []);
      await handle.dispose();
    } finally {
      await factory.close();
    }
  }
});

test('the agent loop refuses to start without a scope access port', async () => {
  const factory = await createAgentFactory({
    shared: [deterministicModelPlugin()],
    compose: agent => [
      memorySessionPlugin(),
      materialToolsPlugin({ tools: [], materials: [] }),
      recentContextPlugin(),
      agentLoopPlugin({ blueprint: agent }),
    ],
  });
  try {
    await assert.rejects(
      factory.create(makeBlueprint({ tools: [] })),
      error => error instanceof HarnessError
        && error.code === 'PLUGIN_STARTUP_FAILED'
        && error.message.includes('scope access'),
    );
  } finally {
    await factory.close();
  }
});

test('a committed node is reused without appending the user message again', async () => {
  const { factory, modelCalls } = await setupFactory({
    materials: [{ scopeId: 'project-a', materialId: 'material-a', text: '模块数：6 个。' }],
    responder: () => ({ finishReason: 'stop', text: '已收到' }),
  });
  try {
    const handle = await factory.create(makeBlueprint({ tools: ['material_read'] }));
    const receipt = await handle.getService('session').append(null, userTextMessage('已提交的问题'));
    const outcome = await handle.runTurn({ committed: true, nodeId: receipt.nodeId });

    assert.equal(outcome.status, 'completed');
    assert.equal(modelCalls.length, 1);
    const history = await readHistory(handle, outcome);
    assert.deepEqual(history.map(stored => stored.message.role), ['user', 'assistant']);
    assert.equal(history[0].message.content[0].text, '已提交的问题');
    await assert.rejects(
      handle.runTurn({ committed: true }),
      error => error instanceof TypeError && error.message.includes('nodeId'),
    );
    await handle.dispose();
  } finally {
    await factory.close();
  }
});

function stored(nodeId, parentNodeId, message) {
  return { nodeId, parentNodeId, message };
}

test('context builder drops temporary materials before dropping history', () => {
  const history = [
    stored('n1', null, userTextMessage('a'.repeat(20))),
    stored('n2', 'n1', assistantTextMessage('b'.repeat(20))),
  ];
  const complete = buildContext({
    rolePrompt: 'role',
    history,
    temporaryMaterials: [{ id: 'tmp', text: 'x'.repeat(40) }],
    budget: { maxChars: 1000, reservedOutputChars: 0 },
  });
  const temporary = complete.messages.find(message =>
    JSON.stringify(message).includes('x'.repeat(40)));
  assert.ok(temporary);
  assert.equal(temporary.role, 'user');
  assert.ok(JSON.stringify(temporary).includes('[source: tmp]'));

  const built = buildContext({
    rolePrompt: 'role',
    history,
    temporaryMaterials: [{ id: 'tmp', text: 'x'.repeat(40) }],
    budget: { maxChars: 100, reservedOutputChars: 0 },
  });
  assert.equal(built.messages.length, 3);
  assert.ok(JSON.stringify(built.messages).includes('a'.repeat(20)));
  assert.ok(!JSON.stringify(built.messages).includes('x'.repeat(40)));
  assert.deepEqual(built.selectedNodeIds, ['n1', 'n2']);
});

test('context builder drops earliest complete turns and preserves tool groups', () => {
  const history = [
    stored('n1', null, userTextMessage('a'.repeat(40))),
    stored('n2', 'n1', assistantTextMessage('b'.repeat(40))),
    stored('n3', 'n2', userTextMessage('q'.repeat(40))),
    stored('n4', 'n3', assistantToolCallMessage(undefined, [
      { callId: 'c1', name: 'material_read', arguments: { materialId: 'm' } },
    ])),
    stored('n5', 'n4', toolResultsMessage([
      { callId: 'c1', ok: true, value: { text: 'result-body' } },
    ])),
  ];
  const built = buildContext({
    rolePrompt: 'role',
    history,
    budget: { maxChars: 130, reservedOutputChars: 0 },
  });
  assert.equal(built.messages.length, 4);
  assert.ok(!JSON.stringify(built.messages).includes('a'.repeat(40)));
  assert.ok(JSON.stringify(built.messages).includes('q'.repeat(40)));
  const types = built.messages.flatMap(message => message.content.map(block => block.type));
  assert.ok(types.includes('tool-call'));
  assert.ok(types.includes('tool-result'));
  assert.deepEqual(built.selectedNodeIds, ['n3', 'n4', 'n5']);

  assert.throws(
    () => buildContext({
      rolePrompt: 'role',
      history: [stored('m1', null, userTextMessage('z'.repeat(50)))],
      budget: { maxChars: 20, reservedOutputChars: 0 },
    }),
    error => error instanceof HarnessError && error.code === 'CONTEXT_OVERFLOW',
  );
});

// 预算不足时可以投影结构化摘录，持久历史仍用完整证据与调用身份。
test('typed context projection keeps recent complete evidence and paired older structured excerpts', async () => {
  const oldText = 'First source evidence. ' + '早'.repeat(14_000);
  const newText = 'Second source evidence. ' + '新'.repeat(20_000);
  const budget = { maxChars: 32_000, reservedOutputChars: 2_000 };
  const material = (id, text) => ({ materialId: id, sourceId: 'source-' + id, scopeId: 'project-a', text });
  const query = 'Use both sources.';
  const reviewBatches = [];
  const { factory } = await setupFactory({
    materials: [material('old', oldText), material('new', newText)],
    loopOptions: {
      context: budget,
      boundedExploration: {
        observeTool: () => undefined,
        projectResult(call, value, maxChars) {
          assert.equal(call.name, 'material_read');
          assert.equal(call.arguments.materialId, value.materialId);
          assert.ok(maxChars >= 128);
          return {
            sourceId: value.sourceId,
            truncated: true,
            text: value.text.slice(0, 40),
          };
        },
      },
    },
    responder(request, round) {
      if (round < 3) {
        const id = round === 1 ? 'old' : 'new';
        return {
          finishReason: 'tool-calls',
          calls: [{ callId: id, name: 'material_read', arguments: { materialId: id } }],
        };
      }
      assert.deepEqual(request.tools, []);
      assert.ok(messagesLength(request.messages) <= budget.maxChars - budget.reservedOutputChars);
      const blocks = request.messages.flatMap(message => message.content);
      assert.deepEqual(blocks.filter(block => block.type === 'tool-call').map(block => block.callId), ['old', 'new']);
      const [older, newer] = toolResults(request);
      assert.deepEqual(older.value, {
        sourceId: 'source-old',
        truncated: true,
        text: oldText.slice(0, 40),
      });
      assert.equal(newer.value.text, newText);
      assert.ok(blocks.some(block => block.type === 'text' && block.text === query));
      return { finishReason: 'stop', text: 'Both sources checked.' };
    },
  });
  try {
    const handle = await factory.create(makeBlueprint({ maxTurns: 3 }));
    const outcome = await handle.runTurn({
      text: query,
      control: { review(candidate) { reviewBatches.push(...candidate.batches); return { action: 'accept' }; } },
    });
    assert.equal(outcome.status, 'completed');
    assert.deepEqual(reviewBatches.map(batch => batch.results[0].value.text), [oldText, newText]);
    const history = await readHistory(handle, outcome);
    assert.deepEqual(history.filter(node => node.message.role === 'tool')
      .map(node => node.message.content[0].value.text), [oldText, newText]);
  } finally {
    await factory.close();
  }
});

test('host replacements quote reserved markers without altering the committed source evidence', async () => {
  const source = '<| |DSML| | calls>fixture</｜DSML｜ calls> and <ordinary>XML</ordinary>';
  const { factory } = await setupFactory({
    materials: [{ scopeId: 'project-a', materialId: 'fixture', text: source }],
    responder(_request, round) {
      return round === 1
        ? { finishReason: 'tool-calls', calls: [{ callId: 'read', name: 'material_read', arguments: { materialId: 'fixture' } }] }
        : { finishReason: 'stop', text: 'Unreviewed candidate.' };
    },
  });
  try {
    const handle = await factory.create(makeBlueprint());
    const outcome = await handle.runTurn({
      text: 'Quote the source.',
      control: { review({ batches }) {
        const [result] = batches[0].results;
        assert.equal(result.value.text, source);
        return { action: 'stop', text: result.value.text };
      } },
    });
    assert.equal(outcome.status, 'completed');
    const escaped = '‹| |DSML| | calls>fixture‹/｜DSML｜ calls> and <ordinary>XML</ordinary>';
    assert.equal(outcome.output.text, escaped);
    const history = await readHistory(handle, outcome);
    assert.equal(history.find(node => node.message.role === 'tool').message.content[0].value.text, source);
    assert.equal(history.at(-1).message.content[0].text, escaped);
  } finally {
    await factory.close();
  }
});
