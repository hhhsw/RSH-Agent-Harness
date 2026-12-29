import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgent, PermissionModeState } from '../../packages/agent/dist/index.js';

async function fixture(t, options) {
  const workspace = await mkdtemp(join(tmpdir(), 'ah-r1-events-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const agent = await createAgent({ workspace, ...options });
  t.after(() => agent.dispose());
  return { agent, workspace };
}

// 审批挂起时重连，可同时比较原请求身份和最终写入次数，发现重放导致的重复派发。
test('reconnecting while approval is pending preserves its ID and dispatches one write', { timeout: 5000 }, async t => {
  const requested = Promise.withResolvers();
  const decision = Promise.withResolvers();
  let approvals = 0;
  let round = 0;
  const { agent, workspace } = await fixture(t, {
    writeTrust: 'exclusive',
    interaction: { request(request) {
      approvals++;
      requested.resolve(request);
      return decision.promise;
    } },
    model: { async complete() {
      if (round++ > 0) return { finishReason: 'stop', text: 'Receipt received.' };
      return { finishReason: 'tool-calls', calls: [
        { callId: 'write-once', name: 'write', arguments: { path: 'created.txt', content: 'fixture' } },
      ] };
    } },
  });
  const initial = agent.getSnapshot();
  assert.equal(initial.state, 'idle');
  const priorEvents = [];
  const disconnect = agent.subscribe(event => priorEvents.push(event));
  const running = agent.prompt('Create a fixture.');
  const request = await requested.promise;
  disconnect();
  const waiting = agent.getSnapshot();
  assert.equal(waiting.state, 'waiting');
  assert.deepEqual(waiting.pendingInteractions, [{
    id: request.id, turnId: waiting.activeTurnId, callId: 'write-once', kind: 'approve',
  }]);
  const requestedEvent = priorEvents.at(-1);
  assert.equal(requestedEvent.type, 'interaction_requested');
  const subscriptionEvents = [];
  let terminalSnapshot;
  agent.subscribe(event => {
    subscriptionEvents.push(event);
    if (event.type === 'turn_end') terminalSnapshot = agent.getSnapshot();
  }, {
    after: { streamId: requestedEvent.streamId, seq: requestedEvent.seq - 1 },
  });
  assert.equal(subscriptionEvents.length, 1);
  assert.equal(subscriptionEvents[0].payload.id, request.id);
  assert.equal(approvals, 1);
  decision.resolve({ kind: 'approve', allowed: true });
  const outcome = await running;
  const finished = agent.getSnapshot();
  assert.equal(finished.state, 'idle');
  assert.deepEqual(terminalSnapshot, finished);
  assert.deepEqual(finished.pendingInteractions, []);
  assert.deepEqual(finished.lastTurn, outcome);
  assert.equal(await readFile(join(workspace, 'created.txt'), 'utf8'), 'fixture');
  assert.equal(approvals, 1);
  assert.deepEqual(subscriptionEvents.map(event => event.seq), Array.from(
    { length: finished.cursor.seq - requestedEvent.seq + 1 }, (_, index) => requestedEvent.seq + index,
  ));
  assert.ok(subscriptionEvents.every(event => event.branchId === waiting.branchId));
  assert.ok(subscriptionEvents.every(event => event.sessionId === waiting.sessionId));
  assert.equal(subscriptionEvents.filter(event => event.type === 'tool_receipt').length, 1);
  const replay = [];
  agent.subscribe(event => replay.push(event), { after: initial.cursor })();
  assert.equal(replay.filter(event => event.type === 'interaction_resolved' && event.payload.id === request.id).length, 1);
  assert.equal(approvals, 1);
});

test('permission, branch and queued input changes advance the replay cursor', { timeout: 5000 }, async t => {
  const storageDirectory = await mkdtemp(join(tmpdir(), 'ah-r1-event-store-'));
  t.after(() => rm(storageDirectory, { recursive: true, force: true }));
  const modelEntered = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const { agent } = await fixture(t, {
    storage: 'local', storageDirectory,
    model: { async complete() {
      modelEntered.resolve();
      return answer.promise;
    } },
  });
  const previous = agent.getSnapshot();
  const changed = [];
  const stop = agent.subscribe(event => {
    if (event.type === 'snapshot_changed') changed.push([event.payload.field, agent.getSnapshot()]);
  }, { after: previous.cursor });
  assert.equal(agent.cyclePermissionMode(), 'acceptEdits');
  await agent.fork('branch');
  const running = agent.prompt('Start a turn.');
  await modelEntered.promise;
  await agent.steer('Add a constraint.');
  assert.deepEqual(changed.map(([field]) => field), ['permission', 'branch', 'inputs']);
  assert.equal(changed[0][1].permissionMode, 'acceptEdits');
  assert.ok(changed[0][1].cursor.seq > previous.cursor.seq);
  assert.equal(changed[1][1].branchId, 'branch');
  assert.equal(changed[1][1].state, 'idle');
  assert.deepEqual(changed[2][1].queuedInputs.map(input => input.text), ['Add a constraint.']);
  const from = changed[1][1].cursor;
  stop();
  const replay = [];
  agent.subscribe(event => replay.push(event), { after: from })();
  assert.ok(replay.some(event => event.type === 'snapshot_changed' && event.payload.field === 'inputs'));
  answer.resolve({ finishReason: 'stop', text: 'Done.' });
  await running;
});

test('a shared permission change advances both session cursors and disposal unbinds the observer', async t => {
  const permissionMode = new PermissionModeState();
  const model = { async complete() { return { finishReason: 'stop', text: 'Done.' }; } };
  const { agent: first } = await fixture(t, { permissionMode, model });
  const { agent: second } = await fixture(t, { permissionMode, model });
  const firstBefore = first.getSnapshot();
  const secondBefore = second.getSnapshot();
  const live = [];
  first.subscribe(event => live.push(event));
  assert.equal(first.cyclePermissionMode(), 'acceptEdits');
  assert.equal(live.length, 1);
  assert.equal(live[0].seq, firstBefore.cursor.seq + 1);
  assert.equal(second.getSnapshot().permissionMode, 'acceptEdits');
  const replay = [];
  second.subscribe(event => replay.push(event), { after: secondBefore.cursor })();
  assert.equal(replay.length, 1);
  assert.deepEqual(replay[0].payload, { field: 'permission' });
  assert.equal(replay[0].seq, secondBefore.cursor.seq + 1);
  await second.dispose();
  const cursor = second.getSnapshot().cursor;
  assert.equal(permissionMode.cycle(), 'plan');
  assert.equal(live.length, 2);
  assert.deepEqual(second.getSnapshot().cursor, cursor);
  assert.equal(second.getSnapshot().permissionMode, 'acceptEdits');
});

// 快照接管已有草稿，游标之后的增量才由重放补齐，否则客户端会拼出重复正文。
test('a snapshot supplies the active draft and replay only supplies subsequent text', { timeout: 5000 }, async t => {
  const continueModel = Promise.withResolvers();
  const firstDelta = Promise.withResolvers();
  const { agent } = await fixture(t, {
    model: {
      async complete() { throw new Error('the script must stream'); },
      async *stream() {
        yield { type: 'text_delta', text: 'First ' };
        await continueModel.promise;
        yield { type: 'text_delta', text: 'second.' };
        yield { type: 'done', output: { finishReason: 'stop', text: 'First second.' } };
      },
    },
  });
  const stop = agent.subscribe(event => {
    if (event.type === 'text_delta') {
      event.payload.text = 'subscriber mutation';
      firstDelta.resolve();
    }
  });
  const running = agent.prompt('Stream a fixture.');
  await firstDelta.promise;
  stop();
  const snapshot = agent.getSnapshot();
  assert.equal(snapshot.draft.text, 'First ');
  const text = [];
  agent.subscribe(event => {
    if (event.type === 'text_delta') text.push(event.payload.text);
  }, { after: snapshot.cursor });
  continueModel.resolve();
  const outcome = await running;
  assert.deepEqual(text, ['second.']);
  assert.equal(snapshot.draft.text + text.join(''), outcome.output.text);
  assert.equal(agent.getSnapshot().draft, undefined);
});

test('discarded or foreign event cursors require a fresh snapshot', async t => {
  const { agent } = await fixture(t, { model: { async complete() {
    return { finishReason: 'stop', text: 'One answer.' };
  } } });
  const stale = agent.getSnapshot().cursor;
  for (let index = 0; index < 70; index++) await agent.prompt('Generate another event frame.');
  assert.throws(() => agent.subscribe(() => {}, { after: stale }), /fresh session snapshot/u);
  const fresh = agent.getSnapshot().cursor;
  assert.throws(() => agent.subscribe(() => {}, { after: { ...fresh, streamId: 'other' } }), /fresh session snapshot/u);
  const events = [];
  agent.subscribe(event => events.push(event), { after: fresh });
  await agent.prompt('Resume from the fresh cursor.');
  assert.equal(events[0].seq, fresh.seq + 1);
});
