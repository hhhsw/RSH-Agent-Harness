import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HarnessError,
  ServiceName,
  createAgentFactory,
  deterministicModelPlugin,
  echoLoopPlugin,
  memorySessionPlugin,
  parseBlueprint,
  parseProfile,
  probeToolsPlugin,
} from '@ah/core';

function blueprint(key, tools, principal = `agent-${key}`) {
  return {
    profile: {
      key,
      version: 1,
      rolePrompt: `role for ${key}`,
      model: 'deterministic',
      tools,
      executionPolicy: { maxTurns: 3 },
    },
    location: 'conversation',
    principal,
    scopeId: 'project-1',
    sessionId: `session-${key}`,
  };
}

function standardComposition() {
  return {
    shared: [deterministicModelPlugin()],
    compose: agent => [
      memorySessionPlugin(),
      probeToolsPlugin({ instanceId: agent.principal, tools: agent.profile.tools }),
      echoLoopPlugin(),
    ],
  };
}

function toolNames(handle) {
  return handle.getService('tools').list().map(tool => tool.name);
}

function isHarnessError(code, fragment) {
  return error => error instanceof HarnessError
    && error.code === code
    && (fragment === undefined || error.message.includes(fragment));
}

test('assembles isolated agents and exposes the model, session, tools and loop ports', async () => {
  const factory = await createAgentFactory(standardComposition());
  try {
    const a = await factory.create(blueprint('a', ['probe.alpha']));
    const b = await factory.create(blueprint('b', ['probe.beta']));

    assert.deepEqual(toolNames(a), ['probe.alpha']);
    assert.deepEqual(toolNames(b), ['probe.beta']);

    const session = a.getService('session');
    assert.deepEqual(await session.read(null), []);
    const first = await session.append(null, { role: 'user', content: [{ type: 'text', text: 'hello' }] });
    const second = await session.append(first.nodeId, { role: 'assistant', content: [{ type: 'text', text: 'world' }] });
    const history = await session.read(second.nodeId);
    assert.deepEqual(history.map(node => node.nodeId), [first.nodeId, second.nodeId]);

    const model = a.getService('model');
    const output = await model.complete({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
      tools: [],
    });
    assert.equal(output.finishReason, 'stop');
    assert.equal(output.text, 'ping');

    const outcome = await a.runTurn({ text: 'question' });
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.output.text, 'question');

    await a.dispose();
    await b.dispose();
  } finally {
    await factory.close();
  }
});

test('same-named tool providers stay isolated and survive a sibling disposal', async () => {
  const factory = await createAgentFactory({
    shared: [deterministicModelPlugin()],
    compose: agent => [
      memorySessionPlugin(),
      probeToolsPlugin({ instanceId: agent.principal, tools: ['probe.shared'] }),
      echoLoopPlugin(),
    ],
  });
  try {
    const a = await factory.create(blueprint('a', ['probe.shared'], 'agent-a'));
    const b = await factory.create(blueprint('b', ['probe.shared'], 'agent-b'));

    const toolA = a.getService('tools').get('probe.shared');
    const toolB = b.getService('tools').get('probe.shared');
    assert.deepEqual(await toolA.execute({ from: 'a' }), {
      instanceId: 'agent-a',
      tool: 'probe.shared',
      arguments: { from: 'a' },
    });
    assert.deepEqual(await toolB.execute({ from: 'b' }), {
      instanceId: 'agent-b',
      tool: 'probe.shared',
      arguments: { from: 'b' },
    });

    const disposal = a.dispose();
    assert.equal(a.dispose(), disposal);
    await disposal;
    assert.equal(a.disposed, true);
    assert.throws(() => a.getService('tools'), isHarnessError('AGENT_DISPOSED'));
    assert.deepEqual(await a.runTurn({ text: 'ignored' }), { status: 'disposed' });

    assert.deepEqual(await toolB.execute({ from: 'b-again' }), {
      instanceId: 'agent-b',
      tool: 'probe.shared',
      arguments: { from: 'b-again' },
    });
    const outcome = await b.runTurn({ text: 'still working' });
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.output.text, 'still working');

    await b.dispose();
  } finally {
    await factory.close();
  }
});

test('invalid assemblies fail before publishing a handle and the factory stays usable', async () => {
  await assert.rejects(
    createAgentFactory({
      shared: [{ id: 'needs-service', requires: ['missing.service'], setup() {} }],
      compose: () => [],
    }),
    isHarnessError('MISSING_SERVICE', 'missing.service'),
  );
  await assert.rejects(
    createAgentFactory({
      shared: [
        { id: 'one', provides: ['shared.service'], setup() {} },
        { id: 'two', provides: ['shared.service'], setup() {} },
      ],
      compose: () => [],
    }),
    isHarnessError('DUPLICATE_SERVICE', 'shared.service'),
  );

  const factory = await createAgentFactory({
    shared: [deterministicModelPlugin()],
    compose: agent => {
      switch (agent.profile.key) {
        case 'missing':
          return [
            memorySessionPlugin(),
            probeToolsPlugin({ instanceId: agent.principal, tools: [] }),
            echoLoopPlugin(),
            { id: 'needs-service', requires: ['no.such.service'], setup() {} },
          ];
        case 'duplicate':
          return [
            memorySessionPlugin(),
            probeToolsPlugin({ instanceId: agent.principal, tools: [] }),
            echoLoopPlugin(),
            { id: 'one', provides: ['shared.service'], setup() {} },
            { id: 'two', provides: ['shared.service'], setup() {} },
          ];
        case 'cycle':
          return [
            memorySessionPlugin(),
            probeToolsPlugin({ instanceId: agent.principal, tools: [] }),
            echoLoopPlugin(),
            { id: 'p1', requires: ['service.two'], provides: ['service.one'], setup() {} },
            { id: 'p2', requires: ['service.one'], provides: ['service.two'], setup() {} },
          ];
        case 'duplicate-id':
          return [{ id: 'same', setup() {} }, { id: 'same', setup() {} }];
        case 'shuffled':
          return [
            echoLoopPlugin(),
            probeToolsPlugin({ instanceId: agent.principal, tools: ['probe.alpha'] }),
            memorySessionPlugin(),
          ];
        default:
          return [
            memorySessionPlugin(),
            probeToolsPlugin({ instanceId: agent.principal, tools: agent.profile.tools }),
            echoLoopPlugin(),
          ];
      }
    },
  });
  try {
    await assert.rejects(factory.create(blueprint('missing', [])), isHarnessError('MISSING_SERVICE', 'no.such.service'));
    await assert.rejects(factory.create(blueprint('duplicate', [])), isHarnessError('DUPLICATE_SERVICE', 'shared.service'));
    await assert.rejects(factory.create(blueprint('cycle', [])), isHarnessError('PLUGIN_CYCLE', 'p1'));
    await assert.rejects(factory.create(blueprint('duplicate-id', [])), isHarnessError('DUPLICATE_PLUGIN', 'same'));

    const shuffled = await factory.create(blueprint('shuffled', ['probe.alpha']));
    assert.deepEqual(toolNames(shuffled), ['probe.alpha']);
    const outcome = await shuffled.runTurn({ text: 'ordered' });
    assert.equal(outcome.status, 'completed');
    await shuffled.dispose();
  } finally {
    await factory.close();
  }
});

// 故意在部分资源已注册后触发失败。复用同一个工厂可发现失败清理是否遗留状态。
test('mid-assembly failure releases listeners and earlier resources, and a fixed config can be recreated', async () => {
  const state = { cleanups: 0, listeners: 0, retryCleanups: 0, retryListeners: 0 };
  let removeFailingListener;
  const resource = counter => ({
    id: 'resource',
    provides: ['test.resource'],
    setup(context) {
      context.provide('test.resource', {});
      context.effect(() => () => {
        state[counter] += 1;
      });
    },
  });
  const failing = {
    id: 'listener-throws',
    setup(context) {
      removeFailingListener = context.on('harness:test', () => {
        state.listeners += 1;
      });
      throw new Error('boom');
    },
  };
  const retried = {
    id: 'listener-retry',
    setup(context) {
      context.on('harness:test', () => {
        state.retryListeners += 1;
      });
    },
  };
  const factory = await createAgentFactory({
    shared: [deterministicModelPlugin()],
    compose: agent => {
      if (agent.profile.key === 'failing') {
        return [
          memorySessionPlugin(),
          probeToolsPlugin({ instanceId: agent.principal, tools: [] }),
          echoLoopPlugin(),
          resource('cleanups'),
          failing,
        ];
      }
      return [
        memorySessionPlugin(),
        probeToolsPlugin({ instanceId: agent.principal, tools: [] }),
        echoLoopPlugin(),
        resource('retryCleanups'),
        retried,
      ];
    },
  });
  try {
    await assert.rejects(factory.create(blueprint('failing', [])), isHarnessError('PLUGIN_STARTUP_FAILED', 'listener-throws'));
    assert.equal(state.cleanups, 1);
    assert.equal(removeFailingListener(), false);
    factory.broadcast('harness:test');
    assert.equal(state.listeners, 0);

    const retry = await factory.create(blueprint('retry', []));
    assert.equal(state.cleanups, 1);
    factory.broadcast('harness:test');
    assert.equal(state.retryListeners, 1);
    assert.equal(state.listeners, 0);
    await retry.dispose();
    assert.equal(state.retryCleanups, 1);
    factory.broadcast('harness:test');
    assert.equal(state.retryListeners, 1);
  } finally {
    await factory.close();
  }
});

test('one turn at a time and cancellation release the busy state', async () => {
  const blockingLoop = {
    id: 'test.blocking-loop',
    provides: [ServiceName.loop],
    setup(context) {
      context.provide(ServiceName.loop, {
        run: ({ signal }) => new Promise(resolve => {
          if (signal.aborted) {
            resolve({ status: 'cancelled' });
            return;
          }
          signal.addEventListener('abort', () => resolve({ status: 'cancelled' }), { once: true });
        }),
      });
    },
  };
  const factory = await createAgentFactory({
    shared: [deterministicModelPlugin()],
    compose: agent => [
      memorySessionPlugin(),
      probeToolsPlugin({ instanceId: agent.principal, tools: [] }),
      blockingLoop,
    ],
  });
  try {
    const handle = await factory.create(blueprint('busy', []));
    const first = handle.runTurn({ text: 'first' });
    assert.deepEqual(await handle.runTurn({ text: 'second' }), { status: 'busy' });

    handle.cancel();
    const cancelled = await first;
    assert.equal(cancelled.status, 'cancelled');

    const third = handle.runTurn({ text: 'third' });
    handle.cancel();
    assert.equal((await third).status, 'cancelled');
    handle.cancel();
    await handle.dispose();
  } finally {
    await factory.close();
  }
});

test('a failing cleanup still lets the remaining resources be released', async () => {
  const state = { throwing: 0, other: 0 };
  const throwing = {
    id: 'throwing-cleanup',
    setup(context) {
      context.effect(() => () => {
        state.throwing += 1;
        throw new Error('cleanup failed');
      });
    },
  };
  const other = {
    id: 'other-cleanup',
    setup(context) {
      context.effect(() => () => {
        state.other += 1;
      });
    },
  };
  const factory = await createAgentFactory({
    shared: [deterministicModelPlugin()],
    compose: agent => [
      memorySessionPlugin(),
      probeToolsPlugin({ instanceId: agent.principal, tools: [] }),
      echoLoopPlugin(),
      throwing,
      other,
    ],
  });
  try {
    const handle = await factory.create(blueprint('cleanup-error', []));
    await handle.dispose();
    assert.equal(state.throwing, 1);
    assert.equal(state.other, 1);
    assert.equal(handle.disposed, true);
  } finally {
    await factory.close();
  }
});

test('shutdown interleaves with creation and cancels an in-flight turn', async () => {
  let releaseSetup;
  const gate = new Promise(resolve => {
    releaseSetup = resolve;
  });
  const state = { listeners: 0 };
  let removeSlowListener;
  const slow = {
    id: 'slow-setup',
    setup(context) {
      removeSlowListener = context.on('harness:test', () => {
        state.listeners += 1;
      });
      return gate;
    },
  };
  const factory = await createAgentFactory({
    shared: [deterministicModelPlugin()],
    compose: agent => [
      memorySessionPlugin(),
      probeToolsPlugin({ instanceId: agent.principal, tools: [] }),
      echoLoopPlugin(),
      slow,
    ],
  });
  const creation = factory.create(blueprint('slow', []));
  const creationAssertion = assert.rejects(creation, isHarnessError('HOST_CLOSED'));
  const closing = factory.close();
  assert.equal(factory.close(), closing);
  releaseSetup();
  await creationAssertion;
  await closing;
  assert.equal(removeSlowListener(), false);
  factory.broadcast('harness:test');
  assert.equal(state.listeners, 0);
  await assert.rejects(factory.create(blueprint('after-close', [])), isHarnessError('HOST_CLOSED'));

  const blockingLoop = {
    id: 'test.blocking-loop',
    provides: [ServiceName.loop],
    setup(context) {
      context.provide(ServiceName.loop, {
        run: ({ signal }) => new Promise(resolve => {
          signal.addEventListener('abort', () => resolve({ status: 'cancelled' }), { once: true });
        }),
      });
    },
  };
  const secondFactory = await createAgentFactory({
    shared: [deterministicModelPlugin()],
    compose: agent => [
      memorySessionPlugin(),
      probeToolsPlugin({ instanceId: agent.principal, tools: [] }),
      blockingLoop,
    ],
  });
  const handle = await secondFactory.create(blueprint('closing-turn', []));
  const turn = handle.runTurn({ text: 'in flight' });
  const secondClosing = secondFactory.close();
  assert.equal(secondFactory.close(), secondClosing);
  await secondClosing;
  assert.equal((await turn).status, 'cancelled');
  assert.equal(handle.disposed, true);
  assert.throws(() => handle.getService('tools'), isHarnessError('AGENT_DISPOSED'));
  assert.deepEqual(await handle.runTurn({ text: 'late' }), { status: 'disposed' });
});

test('custom instance services are isolated per agent while root services stay shared', async () => {
  const sharedExtra = {
    id: 'shared-extra',
    provides: ['extra.shared'],
    setup(context) {
      context.provide('extra.shared', { owner: 'root' });
    },
  };
  const instanceExtra = principal => ({
    id: 'instance-extra',
    provides: ['extra.instance'],
    setup(context) {
      context.provide('extra.instance', { owner: principal });
    },
  });
  const factory = await createAgentFactory({
    shared: [deterministicModelPlugin(), sharedExtra],
    compose: agent => [
      instanceExtra(agent.principal),
      memorySessionPlugin(),
      probeToolsPlugin({ instanceId: agent.principal, tools: [] }),
      echoLoopPlugin(),
    ],
  });
  try {
    const a = await factory.create(blueprint('a', [], 'agent-a'));
    const b = await factory.create(blueprint('b', [], 'agent-b'));
    assert.deepEqual(a.getService('extra.instance'), { owner: 'agent-a' });
    assert.deepEqual(b.getService('extra.instance'), { owner: 'agent-b' });
    assert.deepEqual(a.getService('extra.shared'), { owner: 'root' });
    assert.deepEqual(b.getService('extra.shared'), { owner: 'root' });

    await a.dispose();
    assert.deepEqual(b.getService('extra.instance'), { owner: 'agent-b' });
    const outcome = await b.runTurn({ text: 'still alive' });
    assert.equal(outcome.status, 'completed');
    await b.dispose();
  } finally {
    await factory.close();
  }
});

test('instance events stay scoped and the host has an explicit broadcast', async () => {
  const counts = { root: 0, a: 0, b: 0 };
  let emitA;
  const rootListener = {
    id: 'root-listener',
    setup(context) {
      context.on('harness:test', () => {
        counts.root += 1;
      });
    },
  };
  const listener = key => ({
    id: `listener-${key}`,
    setup(context) {
      context.on('harness:test', () => {
        counts[key] += 1;
      });
      if (key === 'a') {
        emitA = () => context.emit('harness:test');
      }
    },
  });
  const factory = await createAgentFactory({
    shared: [deterministicModelPlugin(), rootListener],
    compose: agent => [
      memorySessionPlugin(),
      probeToolsPlugin({ instanceId: agent.principal, tools: [] }),
      echoLoopPlugin(),
      listener(agent.profile.key),
    ],
  });
  try {
    const a = await factory.create(blueprint('a', []));
    const b = await factory.create(blueprint('b', []));

    emitA();
    assert.deepEqual(counts, { root: 0, a: 1, b: 0 });

    factory.broadcast('harness:test');
    assert.deepEqual(counts, { root: 1, a: 2, b: 1 });

    await a.dispose();
    factory.broadcast('harness:test');
    assert.deepEqual(counts, { root: 2, a: 2, b: 2 });

    await b.dispose();
  } finally {
    await factory.close();
  }
});

test('create rejects when an instance lacks its own runtime services and cleans up', async () => {
  let cleanups = 0;
  const counter = {
    id: 'cleanup-counter',
    setup(context) {
      context.effect(() => () => {
        cleanups += 1;
      });
    },
  };
  const simpleLoop = {
    id: 'simple-loop',
    provides: [ServiceName.loop],
    setup(context) {
      context.provide(ServiceName.loop, {
        run: async () => ({ status: 'completed', output: { finishReason: 'stop', text: 'ok' } }),
      });
    },
  };
  const factory = await createAgentFactory({
    shared: [],
    compose: agent => {
      switch (agent.profile.key) {
        case 'empty':
          return [];
        case 'no-loop':
          return [memorySessionPlugin(), probeToolsPlugin({ instanceId: agent.principal, tools: [] })];
        case 'no-tools':
          return [memorySessionPlugin(), deterministicModelPlugin(), echoLoopPlugin()];
        case 'no-model':
          return [counter, memorySessionPlugin(), probeToolsPlugin({ instanceId: agent.principal, tools: [] }), simpleLoop];
        default:
          return [
            memorySessionPlugin(),
            probeToolsPlugin({ instanceId: agent.principal, tools: [] }),
            deterministicModelPlugin(),
            echoLoopPlugin(),
          ];
      }
    },
  });
  try {
    await assert.rejects(
      factory.create(blueprint('empty', [])),
      error => error instanceof HarnessError
        && error.code === 'MISSING_SERVICE'
        && ['harness.session', 'harness.tools', 'harness.loop'].every(name => error.message.includes(name)),
    );
    await assert.rejects(
      factory.create(blueprint('no-loop', [])),
      error => error instanceof HarnessError
        && error.code === 'MISSING_SERVICE'
        && error.message.includes('harness.loop'),
    );
    await assert.rejects(
      factory.create(blueprint('no-tools', [])),
      error => error instanceof HarnessError
        && error.code === 'MISSING_SERVICE'
        && error.message.includes('harness.tools'),
    );
    await assert.rejects(
      factory.create(blueprint('no-model', [])),
      error => error instanceof HarnessError
        && error.code === 'MISSING_SERVICE'
        && error.message.includes('harness.model'),
    );
    assert.equal(cleanups, 1);

    const complete = await factory.create(blueprint('complete', []));
    const outcome = await complete.runTurn({ text: 'contract satisfied' });
    assert.equal(outcome.status, 'completed');
    await complete.dispose();
  } finally {
    await factory.close();
  }
});

test('shared plugins cannot provide session, tools or loop', async () => {
  const sharedLoop = {
    id: 'shared-loop',
    provides: [ServiceName.loop],
    setup(context) {
      context.provide(ServiceName.loop, {
        run: async () => ({ status: 'completed', output: { finishReason: 'stop', text: 'ok' } }),
      });
    },
  };
  await assert.rejects(
    createAgentFactory({ shared: [memorySessionPlugin()], compose: () => [] }),
    error => error instanceof HarnessError
      && error.code === 'INVALID_COMPOSITION'
      && error.message.includes(ServiceName.session),
  );
  await assert.rejects(
    createAgentFactory({ shared: [probeToolsPlugin({ instanceId: 'shared', tools: [] })], compose: () => [] }),
    error => error instanceof HarnessError
      && error.code === 'INVALID_COMPOSITION'
      && error.message.includes(ServiceName.tools),
  );
  await assert.rejects(
    createAgentFactory({ shared: [sharedLoop], compose: () => [] }),
    error => error instanceof HarnessError
      && error.code === 'INVALID_COMPOSITION'
      && error.message.includes(ServiceName.loop),
  );
});

test('instances own their session and tool view across scopes', async () => {
  const factory = await createAgentFactory({
    shared: [deterministicModelPlugin()],
    compose: agent => [
      memorySessionPlugin(),
      probeToolsPlugin({ instanceId: agent.principal, tools: agent.profile.tools }),
      echoLoopPlugin(),
    ],
  });
  try {
    const a = await factory.create({ ...blueprint('a', ['probe.alpha'], 'agent-a'), scopeId: 'project-a' });
    const b = await factory.create({ ...blueprint('b', [], 'agent-b'), scopeId: 'project-b' });

    const receipt = await a.getService('session').append(null, {
      role: 'user',
      content: [{ type: 'text', text: 'only for scope a' }],
    });
    await assert.rejects(b.getService('session').read(receipt.nodeId), /unknown session node/);
    assert.equal(b.getService('tools').get('probe.alpha'), undefined);
    assert.deepEqual(toolNames(b), []);
    assert.deepEqual(toolNames(a), ['probe.alpha']);
    assert.equal((await a.getService('session').read(receipt.nodeId)).length, 1);

    await a.dispose();
    await b.dispose();
  } finally {
    await factory.close();
  }
});

test('nested plugins inherit the instance event scope', async () => {
  const counts = { a: 0, b: 0 };
  let emitNestedA;
  const child = key => ({
    name: `child-${key}`,
    apply(context) {
      context.on('harness:nested', () => {
        counts[key] += 1;
      });
      if (key === 'a') {
        emitNestedA = () => context.emit('harness:nested');
      }
    },
  });
  const parent = key => ({
    id: `parent-${key}`,
    setup: async context => {
      const fiber = context.use(child(key));
      await fiber;
    },
  });
  const factory = await createAgentFactory({
    shared: [deterministicModelPlugin()],
    compose: agent => [
      memorySessionPlugin(),
      probeToolsPlugin({ instanceId: agent.principal, tools: [] }),
      echoLoopPlugin(),
      parent(agent.profile.key),
    ],
  });
  try {
    const a = await factory.create(blueprint('a', []));
    const b = await factory.create(blueprint('b', []));

    emitNestedA();
    assert.deepEqual(counts, { a: 1, b: 0 });

    factory.broadcast('harness:nested');
    assert.deepEqual(counts, { a: 2, b: 1 });

    await a.dispose();
    factory.broadcast('harness:nested');
    assert.deepEqual(counts, { a: 2, b: 2 });

    await b.dispose();
  } finally {
    await factory.close();
  }
});

// 除顶层插件外还观察 use() 返回的上下文，确保嵌套的事件监听也有实例作用域。
test('the fiber.ctx returned by use() inherits the instance event scope', async () => {
  const counts = { a: 0, b: 0 };
  let emitViaFiberA;
  const parent = key => ({
    id: `fiber-parent-${key}`,
    setup: async context => {
      const fiber = context.use({ name: `fiber-child-${key}`, apply: () => undefined });
      await fiber;
      fiber.ctx.on('harness:fiber', () => {
        counts[key] += 1;
      });
      if (key === 'a') {
        emitViaFiberA = () => fiber.ctx.emit('harness:fiber');
      }
    },
  });
  const factory = await createAgentFactory({
    shared: [deterministicModelPlugin()],
    compose: agent => [
      memorySessionPlugin(),
      probeToolsPlugin({ instanceId: agent.principal, tools: [] }),
      echoLoopPlugin(),
      parent(agent.profile.key),
    ],
  });
  try {
    const a = await factory.create(blueprint('a', []));
    const b = await factory.create(blueprint('b', []));

    emitViaFiberA();
    assert.deepEqual(counts, { a: 1, b: 0 });

    factory.broadcast('harness:fiber');
    assert.deepEqual(counts, { a: 2, b: 1 });

    await a.dispose();
    factory.broadcast('harness:fiber');
    assert.deepEqual(counts, { a: 2, b: 2 });

    await b.dispose();
  } finally {
    await factory.close();
  }
});

test('a failing async onError handler does not leak or block other handlers', async () => {
  const reported = [];
  let asyncCalls = 0;
  const factory = await createAgentFactory({
    shared: [deterministicModelPlugin()],
    compose: agent => [
      memorySessionPlugin(),
      probeToolsPlugin({ instanceId: agent.principal, tools: [] }),
      echoLoopPlugin(),
      {
        id: 'throwing-listener',
        setup(context) {
          context.on('harness:reporter', () => {
            throw new Error('listener failed');
          });
        },
      },
    ],
  });
  factory.onError(async () => {
    asyncCalls += 1;
    throw new Error('reporter failed');
  });
  const unsubscribe = factory.onError(failure => reported.push(failure));
  const unhandled = [];
  const onUnhandled = reason => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const handle = await factory.create(blueprint('reporter', []));
    factory.broadcast('harness:reporter');
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(asyncCalls, 1);
    assert.equal(reported.length, 1);
    assert.equal(reported[0].error.message, 'listener failed');
    assert.equal(unhandled.length, 0);

    await handle.dispose();
  } finally {
    process.off('unhandledRejection', onUnhandled);
    unsubscribe();
    await factory.close();
  }
});

test('listener failures are reported to the host without unhandled rejections', async () => {
  const failures = [];
  let received = 0;
  const factory = await createAgentFactory({
    shared: [deterministicModelPlugin()],
    compose: agent => {
      const base = [
        memorySessionPlugin(),
        probeToolsPlugin({ instanceId: agent.principal, tools: [] }),
        echoLoopPlugin(),
      ];
      if (agent.profile.key === 'a') {
        return [
          ...base,
          {
            id: 'sync-throw',
            setup(context) {
              context.on('harness:error', () => {
                throw new Error('sync listener failed');
              });
            },
          },
          {
            id: 'async-throw',
            setup(context) {
              context.on('harness:error', async () => {
                throw new Error('async listener failed');
              });
            },
          },
        ];
      }
      return [
        ...base,
        {
          id: 'counting',
          setup(context) {
            context.on('harness:error', () => {
              received += 1;
            });
          },
        },
      ];
    },
  });
  const unsubscribe = factory.onError(failure => failures.push(failure));
  const unhandled = [];
  const onUnhandled = reason => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const a = await factory.create(blueprint('a', []));
    const b = await factory.create(blueprint('b', []));

    factory.broadcast('harness:error');
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(received, 1);
    assert.equal(unhandled.length, 0);
    const syncFailure = failures.find(failure => failure.error?.message === 'sync listener failed');
    const asyncFailure = failures.find(failure => failure.error?.message === 'async listener failed');
    assert.ok(syncFailure);
    assert.ok(asyncFailure);
    assert.equal(syncFailure.agentId, a.id);
    assert.equal(asyncFailure.agentId, a.id);
    assert.equal(syncFailure.event, 'harness:error');

    await a.dispose();
    await b.dispose();
  } finally {
    process.off('unhandledRejection', onUnhandled);
    unsubscribe();
    await factory.close();
  }
});

test('cancellation outcomes do not depend on how the loop reacts to abort', async () => {
  const sessionAndTools = agent => [
    memorySessionPlugin(),
    probeToolsPlugin({ instanceId: agent.principal, tools: [] }),
  ];
  const returningLoop = {
    id: 'returning-loop',
    provides: [ServiceName.loop],
    setup(context) {
      context.provide(ServiceName.loop, {
        run: ({ signal }) => new Promise(resolve => {
          signal.addEventListener('abort', () => resolve({ status: 'cancelled' }), { once: true });
        }),
      });
    },
  };
  const rejectingLoop = {
    id: 'rejecting-loop',
    provides: [ServiceName.loop],
    setup(context) {
      context.provide(ServiceName.loop, {
        run: ({ signal }) => new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
      });
    },
  };
  const failingLoop = {
    id: 'failing-loop',
    provides: [ServiceName.loop],
    setup(context) {
      context.provide(ServiceName.loop, {
        run: async () => {
          throw new Error('execution failed');
        },
      });
    },
  };
  const factory = await createAgentFactory({
    shared: [deterministicModelPlugin()],
    compose: agent => [
      ...sessionAndTools(agent),
      agent.profile.key === 'returning' ? returningLoop : agent.profile.key === 'rejecting' ? rejectingLoop : failingLoop,
    ],
  });
  try {
    for (const key of ['returning', 'rejecting']) {
      const handle = await factory.create(blueprint(key, []));
      const turn = handle.runTurn({ text: key });
      handle.cancel();
      handle.cancel();
      const outcome = await turn;
      assert.equal(outcome.status, 'cancelled');
      assert.equal(typeof outcome.turnId, 'string');

      const again = handle.runTurn({ text: 'again' });
      handle.cancel();
      assert.equal((await again).status, 'cancelled');
      await handle.dispose();
    }

    const failing = await factory.create(blueprint('failing', []));
    await assert.rejects(failing.runTurn({ text: 'boom' }), /execution failed/);
    await assert.rejects(failing.runTurn({ text: 'boom again' }), /execution failed/);
    await failing.dispose();
  } finally {
    await factory.close();
  }
});

test('profile and blueprint validation report field paths', async () => {
  assert.throws(
    () => parseProfile({ version: 1, rolePrompt: 'role', model: 'm', tools: [], executionPolicy: { maxTurns: 1 } }),
    isHarnessError('INVALID_PROFILE', 'profile.key'),
  );
  assert.throws(
    () => parseProfile({
      key: 'a',
      version: 1,
      rolePrompt: 'role',
      model: 'm',
      tools: ['probe.alpha', 'probe.alpha'],
      executionPolicy: { maxTurns: 1 },
    }),
    isHarnessError('INVALID_PROFILE', 'duplicate tool'),
  );
  assert.throws(
    () => parseBlueprint({ ...blueprint('a', []), location: 'somewhere' }),
    isHarnessError('INVALID_BLUEPRINT', 'location'),
  );
});
