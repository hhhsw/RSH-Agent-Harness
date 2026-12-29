import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgent } from '../../packages/agent/dist/index.js';

const workspace = process.cwd();

test('stream events arrive before terminal outcome in a single ordered turn', { timeout: 2000 }, async t => {
  const deltaSeen = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const agent = await createAgent({
    workspace,
    model: {
      complete() { assert.fail('streaming model was sent a blocking request'); },
      async *stream() {
        yield { type: 'text_delta', text: '初步' };
        await finish.promise;
        yield { type: 'text_delta', text: '筛选' };
        yield {
          type: 'done',
          output: {
            finishReason: 'stop',
            text: '初步筛选',
            usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
          },
        };
      },
    },
  });
  t.after(() => { finish.resolve(); return agent.dispose(); });
  const events = [];
  agent.subscribe(() => { throw new Error('broken subscriber'); });
  agent.subscribe(event => {
    events.push(event);
    if (event.type === 'text_delta') deltaSeen.resolve();
  });

  const pending = agent.prompt('请给出筛选条件。');
  await deltaSeen.promise;
  assert.equal(agent.state, 'running');
  assert.deepEqual(events.map(event => event.type), ['turn_start', 'model_start', 'text_delta']);
  await assert.rejects(agent.setModel('while-running'), /idle/u);
  finish.resolve();

  const outcome = await pending;
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.output.text, '初步筛选');
  assert.deepEqual(events.map(event => event.type), [
    'turn_start', 'model_start', 'text_delta', 'text_delta', 'model_end', 'turn_end',
  ]);
  assert.deepEqual(events.map(event => event.seq), [1, 2, 3, 4, 5, 6]);
  assert.ok(events.every(event => event.turnId === outcome.turnId && event.sessionId === agent.id));
  const modelEvents = events.slice(1, -1);
  assert.ok(modelEvents.every(event => event.round === modelEvents[0].round && event.payload.model === agent.modelId));
  assert.equal(events[2].payload.text + events[3].payload.text, outcome.output.text);
  assert.deepEqual(events[4].payload.usage, { inputTokens: 3, outputTokens: 4, totalTokens: 7 });
  await assert.rejects(agent.setModel('incompatible'), /injected/u);
});

test('aborting an uncooperative stream settles the turn and ignores late chunks', { timeout: 2000 }, async t => {
  const firstDelta = Promise.withResolvers();
  const releaseLate = Promise.withResolvers();
  let rounds = 0;
  let signal;
  const agent = await createAgent({
    workspace,
    model: {
      complete() { assert.fail('streaming model was sent a blocking request'); },
      async *stream(request) {
        if (++rounds === 1) {
          signal = request.signal;
          yield { type: 'text_delta', text: 'interrupted' };
          await releaseLate.promise;
          yield { type: 'text_delta', text: 'must be ignored' };
        } else {
          yield { type: 'text_delta', text: 'recovered' };
        }
        yield { type: 'done', output: { finishReason: 'stop' } };
      },
    },
  });
  t.after(() => { releaseLate.resolve(); return agent.dispose(); });
  const events = [];
  agent.subscribe(event => {
    events.push(event);
    if (event.type === 'text_delta') firstDelta.resolve();
  });

  const pending = agent.prompt('first');
  await firstDelta.promise;
  await agent.abort();
  const aborted = await pending;
  assert.equal(aborted.status, 'cancelled');
  assert.equal(signal.aborted, true);
  releaseLate.resolve();

  const recovered = await agent.prompt('second');
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.output.text, 'recovered');
  assert.deepEqual(events.filter(event => event.turnId === aborted.turnId).map(event => event.type), [
    'turn_start', 'model_start', 'text_delta', 'model_end', 'turn_end',
  ]);
  assert.deepEqual(events.filter(event => event.type === 'text_delta').map(event => event.payload.text), [
    'interrupted', 'recovered',
  ]);
});

// 控制上一回合答复延迟到下一回合已开始，检查过期输出不会污染新草稿或历史。
test('a non-stream completion arriving during the next turn is ignored', { timeout: 3000 }, async t => {
  const firstSent = Promise.withResolvers();
  const secondSent = Promise.withResolvers();
  const late = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const requests = [];
  const agent = await createAgent({
    workspace,
    model: {
      async complete(request) {
        requests.push(request);
        if (requests.length === 1) {
          firstSent.resolve();
          return late.promise;
        }
        secondSent.resolve();
        return answer.promise;
      },
    },
  });
  t.after(() => { late.resolve(); answer.resolve(); return agent.dispose(); });
  const events = [];
  agent.subscribe(event => events.push(event));

  const first = agent.prompt('cancel me');
  await firstSent.promise;
  await agent.abort();
  const cancelled = await first;
  assert.equal(cancelled.status, 'cancelled');
  const next = agent.prompt('fresh request');
  await secondSent.promise;
  late.resolve({
    finishReason: 'tool-calls', text: 'late model text', usage: { totalTokens: 9000 },
    calls: [{ callId: 'late-call', name: 'echo', arguments: { text: 'late tool arguments' } }],
  });
  await new Promise(resolve => setImmediate(resolve));
  answer.resolve({ finishReason: 'stop', text: 'fresh answer' });
  assert.equal((await next).output.text, 'fresh answer');
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /late model|late-call/u);
  assert.deepEqual(events.filter(event => event.turnId === cancelled.turnId).map(event => event.type),
    ['turn_start', 'model_start', 'model_end', 'turn_end']);
  assert.equal(events.filter(event => event.type === 'tool_start').length, 0);
});

// 执行端脱离后的副作用没有终态可核验，因此后续请求须保留未知回执并禁止自动重放。
test('detached SDK tools keep an unknown receipt and cannot replay on a later request', { timeout: 5000 }, async t => {
  for (const storage of ['memory', 'local']) {
    await t.test(storage, async child => {
      const root = await mkdtemp(join(tmpdir(), 'ah-tool-cancel-'));
      const workspace = join(root, 'workspace');
      await mkdir(workspace);
      const entered = Promise.withResolvers();
      const late = Promise.withResolvers();
      const requests = [];
      const call = callId => ({ callId, name: 'slow_fixture', arguments: { id: 'same operation' } });
      let dispatches = 0;
      const options = {
        workspace, storage, sessionId: 'late-tool',
        ...(storage === 'local' && { storageDirectory: join(root, 'state') }),
        toolSources: () => [{
          id: 'mcp.unconnected', version: '1', async dispose() {},
          async list() {
            return [{
              name: 'slow_fixture', description: 'fixture tool',
              async execute(_args, context) {
                dispatches++;
                entered.resolve(context.signal);
                return late.promise;
              },
            }];
          },
        }],
        model: {
          async complete(request) {
            requests.push(request.messages);
            if (requests.length === 1) {
              return { finishReason: 'tool-calls', calls: [
                call('initial-call'),
                { callId: 'skipped-call', name: 'echo', arguments: { text: 'must not dispatch' } },
              ] };
            }
            if (requests.length === 3) return { finishReason: 'tool-calls', calls: [call('new-call-id')] };
            return { finishReason: 'stop', text: 'read-only reply' };
          },
        },
      };
      let agent = await createAgent(options);
      child.after(async () => {
        late.resolve();
        await agent.dispose();
        await rm(root, { recursive: true, force: true });
      });
      const events = [];
      agent.subscribe(event => events.push(event));
      const first = agent.prompt('run SDK tool');
      const signal = await entered.promise;
      await agent.abort();
      const outcome = await first;
      assert.equal(outcome.status, 'cancelled');
      assert.equal(signal.aborted, true);
      assert.equal((await agent.prompt('continue while SDK still runs')).status, 'completed');
      const paired = requests[1].flatMap(message => message.content).filter(block => block.type === 'tool-result');
      assert.deepEqual(paired.map(result => [result.callId, result.error.code]), [
        ['initial-call', 'TOOL_OUTCOME_UNKNOWN'], ['skipped-call', 'CANCELLED'],
      ]);
      const eventCount = events.length;
      if (storage === 'local') {
        await agent.dispose();
        agent = await createAgent({ ...options, resumeOnly: true });
        late.reject(new Error('late SDK rejection'));
      } else late.resolve({ text: 'late SDK value must be ignored' });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(events.length, eventCount);
      assert.equal((await agent.prompt('check conservative replay protection')).status, 'completed');
      assert.equal(dispatches, 1);
      assert.equal(requests.length, 4);
      assert.doesNotMatch(JSON.stringify(requests), /late SDK value|late SDK rejection/u);
      const retry = requests[3].flatMap(message => message.content).find(block =>
        block.type === 'tool-result' && block.callId === 'new-call-id');
      assert.equal(retry.error.code, 'TOOL_OUTCOME_UNKNOWN');
      assert.deepEqual(events.filter(event => event.type === 'tool_start').map(event => event.callId),
        storage === 'local' ? ['initial-call'] : ['initial-call', 'new-call-id']);
    });
  }
});

test('cancelling approval records a known cancellation and an explicit retry asks again', { timeout: 5000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'ah-cancel-approval-'));
  const requested = Promise.withResolvers();
  const lateApproval = Promise.withResolvers();
  const approvalIds = [];
  const requests = [];
  const agent = await createAgent({
    workspace, storage: 'local', storageDirectory: join(workspace, '.coding-agent'),
    writeTrust: 'exclusive',
    interaction: {
      async request(request, signal) {
        approvalIds.push(request.id);
        if (approvalIds.length === 1) {
          requested.resolve(signal);
          return lateApproval.promise;
        }
        return { kind: 'approve', allowed: true };
      },
    },
    model: {
      async complete(request) {
        requests.push(request.messages);
        if (requests.length > 2) return { finishReason: 'stop', text: 'wrote on retry' };
        return { finishReason: 'tool-calls', calls: [{
          callId: 'attempt-' + requests.length, name: 'write',
          arguments: { path: 'result.txt', content: 'approved value' },
        }] };
      },
    },
  });
  t.after(async () => {
    lateApproval.resolve({ kind: 'approve', allowed: true });
    await agent.dispose();
    await rm(workspace, { recursive: true, force: true });
  });
  const first = agent.prompt('write the file');
  const signal = await requested.promise;
  await agent.abort();
  assert.equal((await first).status, 'cancelled');
  assert.ok(signal.aborted);
  lateApproval.resolve({ kind: 'approve', allowed: true });
  await assert.rejects(readFile(join(workspace, 'result.txt')), { code: 'ENOENT' });

  const retry = await agent.prompt('explicitly retry the same write');
  assert.equal(retry.status, 'completed');
  assert.equal(approvalIds.length, 2);
  assert.notEqual(approvalIds[0], approvalIds[1]);
  assert.equal(await readFile(join(workspace, 'result.txt'), 'utf8'), 'approved value');
  const prior = requests[1].flatMap(message => message.content).find(block => block.type === 'tool-result');
  assert.equal(prior.error.code, 'CANCELLED');
});

test('switching models keeps history and reports the new model in the next turn', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json({ choices: [{ message: { content: 'fixture response' }, finish_reason: 'stop' }] });
  });
  const agent = await createAgent({
    workspace,
    env: {
      AH_LLM_BASE_URL: 'http://127.0.0.1:1/v1',
      AH_LLM_MODEL: 'before-switch',
      AH_LLM_API_KEY: 'fixture-key',
    },
  });
  t.after(() => agent.dispose());
  const modelStarts = [];
  agent.subscribe(event => {
    if (event.type === 'model_start') modelStarts.push(event);
  });

  await agent.prompt('keep this context');
  await agent.setModel('after-switch');
  await assert.rejects(agent.setModel('invalid id'), /Invalid model ID/u);
  const next = await agent.prompt('read history');
  assert.equal(agent.modelId, 'after-switch');
  assert.equal(next.status, 'completed');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].model, 'before-switch');
  assert.equal(requests[1].model, 'after-switch');
  assert.deepEqual(requests[1].messages.slice(-3).map(message => message.content), [
    'keep this context', 'fixture response', 'read history',
  ]);
  assert.equal(modelStarts[1].payload.model, 'after-switch');
  assert.equal(modelStarts[1].turnId, next.turnId);
});
