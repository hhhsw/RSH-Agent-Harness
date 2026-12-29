import assert from 'node:assert/strict';
import test from 'node:test';
import { Schedule } from '../../packages/agent/dist/index.js';

// 使用宿主提供的确定性时钟，在同一到期点制造重叠触发来区分幂等执行与偶然串行。
test('the host clock triggers exactly once at the due boundary, including overlapping and repeated ticks', async () => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let runs = 0;
  const schedule = new Schedule({ id: 'one', dueAt: 50, async run({ id, signal }) {
    runs++;
    started.resolve({ id, signal });
    return finish.promise;
  } });

  assert.deepEqual(await schedule.tick(49), { status: 'pending' });
  assert.equal(runs, 0);
  const first = schedule.tick(50);
  const overlapping = schedule.tick(51);
  assert.equal(first, overlapping);
  assert.deepEqual(schedule.state, { status: 'running' });
  const execution = await started.promise;
  assert.equal(execution.id, 'one');
  assert.equal(execution.signal.aborted, false);
  assert.equal(schedule.tick(10), first);
  finish.resolve('checked');
  assert.deepEqual(await first, { status: 'completed', value: 'checked' });
  assert.equal(await schedule.tick(60), schedule.state);
  assert.equal(schedule.cancel(), schedule.state);
  assert.ok(Object.isFrozen(schedule.state));
  assert.equal(runs, 1);
});

test('cancelling before a dispatch keeps the operation from starting', async () => {
  for (const tickFirst of [false, true]) {
    let runs = 0;
    const schedule = new Schedule({ id: 'cancel', dueAt: 0, async run() { runs++; } });
    const pending = tickFirst ? schedule.tick(0) : undefined;
    assert.equal(schedule.cancel().status, tickFirst ? 'cancelling' : 'cancelled');
    if (pending) assert.equal((await pending).status, 'cancelled');
    assert.deepEqual(await schedule.tick(100), { status: 'cancelled' });
    assert.equal(runs, 0);
  }
});

test('running cancellation aborts the callback and waits for late settlement without reporting success', async () => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let aborts = 0;
  const schedule = new Schedule({ id: 'cancel-running', dueAt: 5, async run({ signal }) {
    signal.addEventListener('abort', () => { aborts++; });
    started.resolve();
    await finish.promise;
    return 'late value';
  } });
  const running = schedule.tick(5);
  await started.promise;
  assert.equal(schedule.cancel().status, 'cancelling');
  assert.equal(schedule.cancel().status, 'cancelling');
  assert.equal(schedule.tick(50), running);
  assert.equal(aborts, 1);
  finish.resolve();
  assert.deepEqual(await running, { status: 'cancelled' });
  assert.equal(await schedule.tick(100), schedule.state);
});

test('a rejected operation retains its original cause and does not retry', async () => {
  const error = new Error('Host operation failed');
  let runs = 0;
  const schedule = new Schedule({ id: 'failure', dueAt: 5, async run() { runs++; throw error; } });
  const first = await schedule.tick(7);
  assert.deepEqual(first, { status: 'failed', cause: error });
  assert.equal(first.cause, error);
  assert.equal(schedule.cancel(), first);
  assert.equal(await schedule.tick(10), first);
  assert.equal(runs, 1);
});

test('malformed inputs never dispatch', async () => {
  const run = async () => assert.fail('Schedule must remain pending');
  assert.throws(() => new Schedule({ id: ' ', dueAt: 0, run }), TypeError);
  assert.throws(() => new Schedule({ id: 'check', dueAt: 0, run: null }), TypeError);
  for (const dueAt of [NaN, Infinity, 1.5, '0', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => new Schedule({ id: 'check', dueAt, run }), RangeError);
    const schedule = new Schedule({ id: 'check', dueAt: 0, run });
    assert.throws(() => schedule.tick(dueAt), RangeError);
    assert.deepEqual(schedule.state, { status: 'pending' });
  }
});
