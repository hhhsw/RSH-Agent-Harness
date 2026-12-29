import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { longFixtures } from '../../evaluations/suite/long-fixtures.mjs';
import { onlineMessages, prepareOnline, replayOnline } from '../../evaluations/suite/long-live.mjs';
import { runLongSuite, runOnlineSuite } from '../../evaluations/suite/long.mjs';

test('跨会话离线覆盖 36 个独立任务，压力实验递增写入真实条目', async () => {
  const result = await runLongSuite({ levels: [4, 8] });
  assert.equal(result.rows.length, 216);
  assert.equal(result.summary.independentFixtures, 36);
  assert.equal(result.rows.filter(row => row.strategy === 'G5' && row.correct).length, 36);
  assert.deepEqual(result.capacity.map(row => row.formalEntriesCommitted), [4, 8]);
  assert.ok(result.capacity.every(row => row.occupiedBytes > 0 && row.projection.selected.length > 0));
  for (const id of ['L08A', 'L08B', 'L08C']) {
    const row = result.rows.find(item => item.id === id && item.strategy === 'G5');
    assert.equal(row.evaluation.metrics.leakage.numerator, 0);
    assert.equal(row.evaluation.history[0].entries.length, 1);
  }
  const selected = result.rows.find(item => item.id === 'L12A' && item.strategy === 'G5');
  assert.equal(selected.answer, 'stir gently');
  assert.equal(selected.evaluation.metrics.forbiddenProjection.numerator, 0);
  assert.equal(result.rows.filter(item => item.capacityCheckpoint).length, 18);
});

test('在线 mock 只发送投影，达到预算后停止并从同一检查点继续', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rsh-long-mock-'));
  try {
    const config = prepareOnline({
      model: 'deepseek-flash', checkpoint: join(root, 'journal'),
      budget: 0.01, maxRequests: 2, concurrency: 2, repeats: 1,
    });
    const requestBodies = [];
    const fetcher = async (url, request) => {
      assert.equal(url, 'https://api.deepseek.com/chat/completions');
      assert.equal(request.headers.authorization, 'Bearer synthetic-mock-key');
      assert.equal(request.redirect, 'error');
      const body = JSON.parse(request.body);
      requestBodies.push(body);
      assert.equal(body.model, 'deepseek-flash');
      assert.equal(body.max_tokens, 64);
      assert.deepEqual(body.thinking, { type: 'disabled' });
      return Response.json({ choices: [{ message: { content: 'UNKNOWN' } }], usage: { prompt_tokens: 20, completion_tokens: 2 } });
    };
    const controls = { key: 'synthetic-mock-key', fetcher };
    const fixtures = [longFixtures[0]];
    const first = await runOnlineSuite(config, controls, fixtures);
    assert.equal(first.summary.attempted, 2);
    assert.equal(first.summary.stopped, 'request-limit');
    assert.ok(first.summary.accountedUsd < first.summary.reservedUsd);
    const plan = await runOnlineSuite(config, { plan: true }, fixtures);
    assert.equal(plan.summary.prefundedJobs, 2);
    assert.equal(plan.summary.planned, 6);
    assert.equal(requestBodies.length, 2);
    assert.ok(requestBodies[0].messages.every(message => !message.content.includes('two-column table')));
    const lowCost = await runOnlineSuite({ ...config, maxRequests: 10, budget: first.summary.reservedUsd }, controls, fixtures);
    assert.equal(lowCost.summary.stopped, 'cost-limit');
    assert.equal(requestBodies.length, 2);
    const resumed = await runOnlineSuite({ ...config, maxRequests: 10 }, controls, fixtures);
    assert.equal(resumed.summary.attempted, 6);
    assert.equal(resumed.summary.completed, 6);
    assert.equal(requestBodies.length, 6);
    const resumeAlias = prepareOnline({
      model: 'deepseek-v4-flash', checkpoint: config.checkpoint, budget: 0.01, maxRequests: 10, repeats: 1,
    });
    await runOnlineSuite(resumeAlias, controls, fixtures);
    assert.equal(requestBodies.length, 6);
    const journal = await readFile(config.checkpoint, 'utf8');
    assert.ok(!journal.includes('synthetic-mock-key'));
    assert.equal(journal.trim().split('\n').length, 13);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('兼容端点必须独立设定凭据变量，超出用量上界停止', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rsh-long-provider-'));
  try {
    const base = {
      model: 'unique-model', endpoint: 'https://example.invalid/v1/chat/completions', input: 1, output: 2,
      checkpoint: join(root, 'journal'), budget: 1, maxRequests: 10, repeats: 2,
    };
    assert.throws(() => prepareOnline({ ...base, keyEnv: 'DEEPSEEK_API_KEY' }), /its own key/u);
    const config = prepareOnline({ ...base, keyEnv: 'CUSTOM_COMPATIBLE_KEY' });
    const messages = onlineMessages({ question: 'Which sample?' }, { memory: 'Sample password: example-private-value' });
    assert.ok(messages.every(message => !message.content.includes('example-private-value')));
    let calls = 0;
    const result = await replayOnline([{ id: 'mock', strategy: 'G5', messages }], config, {
      key: 'custom-mock-value',
      fetcher: async (url, options) => {
        calls++;
        assert.equal(url, base.endpoint);
        assert.equal(JSON.parse(options.body).thinking, undefined);
        return Response.json({ choices: [{ message: { content: 'UNKNOWN' } }], usage: { prompt_tokens: 50, completion_tokens: 65 } });
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.summary.stopped, 'provider-usage-limit');
    assert.equal(result.rows[1].status, 'not-run');
    const mimo = prepareOnline({ model: 'mimo-v2.6-flash', budget: 2, maxRequests: 1, checkpoint: join(root, 'mimo') });
    assert.equal(mimo.endpoint, 'https://api.xiaomimimo.com/v1/chat/completions');
    assert.equal(mimo.disableThinking, true);
    assert.equal(mimo.keyEnv, 'MIMO_API_KEY');
    let mimoCalls = 0;
    const mimoResult = await replayOnline([{ id: 'mock', strategy: 'G5', messages }], mimo, {
      key: 'mimo-mock-key',
      fetcher: async (_url, options) => {
        mimoCalls++;
        const body = JSON.parse(options.body);
        assert.equal(body.max_completion_tokens, 64);
        assert.equal(body.max_tokens, undefined);
        assert.deepEqual(body.thinking, { type: 'disabled' });
        return Response.json({ choices: [{ message: { content: 'UNKNOWN' } }] });
      },
    });
    assert.equal(mimoCalls, 1);
    assert.equal(mimoResult.rows[0].status, 'completed');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('在线 mock 可在独立进程继续使用同一检查点', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rsh-long-resume-'));
  try {
    const journal = join(root, 'journal');
    const execute = promisify(execFile);
    const invoke = async (model, maxRequests) => {
      const { stdout } = await execute(process.execPath, ['--input-type=module', '-e', `
        import { prepareOnline } from './evaluations/suite/long-live.mjs';
        import { runOnlineSuite } from './evaluations/suite/long.mjs';
        const config = prepareOnline({
          model: ${JSON.stringify(model)}, checkpoint: ${JSON.stringify(journal)},
          budget: 1, maxRequests: ${maxRequests}, repeats: 1,
        });
        const rows = await runOnlineSuite(config, {
          key: 'mock-provider-key',
          fetcher: async () => Response.json({ choices: [{ message: { content: 'UNKNOWN' } }] }),
        });
        process.stdout.write(JSON.stringify(rows.summary));
      `]);
      return JSON.parse(stdout);
    };
    assert.equal((await invoke('deepseek-v4-flash', 1)).attempted, 1);
    assert.equal((await invoke('deepseek-flash', 2)).attempted, 2);
    assert.equal((await readFile(journal, 'utf8')).trim().split('\n').length, 5);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('检查点锁不自动回收，写入故障后等待在途请求退出', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rsh-long-journal-failure-'));
  const checkpoint = join(root, 'journal');
  try {
    const config = prepareOnline({ model: 'deepseek-flash', checkpoint, budget: 1, maxRequests: 5, repeats: 3, concurrency: 2 });
    const tasks = [{ id: 'mock', strategy: 'G5', messages: [{ role: 'user', content: 'Synthetic' }] }];
    const controls = { key: 'mock-key', fetcher: async () => { throw new Error('Network was not expected'); } };
    await writeFile(checkpoint + '.lock', '2147483647');
    await assert.rejects(replayOnline(tasks, config, controls), /Checkpoint lock exists/u);
    assert.equal(await readFile(checkpoint + '.lock', 'utf8'), '2147483647');
    await rm(checkpoint + '.lock');

    let calls = 0;
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const breakJournal = Promise.withResolvers();
    const response = () => Response.json({ choices: [{ message: { content: 'UNKNOWN' } }] });
    const active = replayOnline(tasks, config, { ...controls, fetcher: async () => {
      calls++;
      if (calls === 1) {
        // 等待第二个请求已登记，再令第一个完成时的回执写入失败。
        await entered.promise;
        await rename(checkpoint, checkpoint + '.saved');
        await mkdir(checkpoint);
        breakJournal.resolve();
        return response();
      }
      entered.resolve();
      await finish.promise;
      return response();
    } });
    const failed = assert.rejects(active, { code: 'EISDIR' });
    await breakJournal.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(await readFile(checkpoint + '.lock', 'utf8'), String(process.pid));
    await rm(checkpoint, { recursive: true });
    await rename(checkpoint + '.saved', checkpoint);
    finish.resolve();
    await failed;
    assert.equal(calls, 2);
    await assert.rejects(readFile(checkpoint + '.lock'), { code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('后续在线记录保存模型、终止原因并区分空白或截断应答', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rsh-long-online-response-'));
  try {
    const config = prepareOnline({
      model: 'mimo-v2.6-flash', checkpoint: join(root, 'journal'), budget: 1, maxRequests: 3, repeats: 3,
    });
    const responses = [
      { model: 'mimo-v2.6-flash', choices: [{ message: { content: '  ' }, finish_reason: 'stop' }] },
      { model: 'mimo-v2.6-flash', choices: [{ message: { content: 'frag' }, finish_reason: 'length' }] },
      { model: 'mimo-v2.6-flash', choices: [{ message: { content: 'UNKNOWN' }, finish_reason: 'stop' }] },
    ];
    const tasks = [{ id: 'mock', strategy: 'G5', messages: [{ role: 'user', content: 'Synthetic prompt' }] }];
    const result = await replayOnline(tasks, config, {
      key: 'mock-key', fetcher: async () => Response.json(responses.shift()),
    });
    assert.equal(result.summary.completed, 1);
    assert.deepEqual(result.rows.map(row => [row.status, row.finishReason, row.responseModel]), [
      ['empty-response', 'stop', 'mimo-v2.6-flash'],
      ['truncated', 'length', 'mimo-v2.6-flash'],
      ['completed', 'stop', 'mimo-v2.6-flash'],
    ]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
