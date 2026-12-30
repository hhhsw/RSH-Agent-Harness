import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { cases } from '../../evaluations/paired-fixtures.mjs';
import { runPaired, score } from '../../evaluations/paired.mjs';

test('paired drivers expose the same inputs and return actual comparison receipts in isolation', async () => {
  const model = {
    async complete(request) {
      const result = request.messages.flatMap(message => message.content).find(block => block.type === 'tool-result');
      if (result?.ok) {
        const answer = { ...result.value };
        delete answer.checks;
        return { finishReason: 'stop', text: JSON.stringify(answer), usage: { inputTokens: 100, outputTokens: 30, totalTokens: 130 } };
      }
      return { finishReason: 'tool-calls', calls: [{ callId: 'test-call', name: 'compare_research_reports', arguments: {} }] };
    },
  };
  const report = await runPaired({ model });
  assert.equal(report.results.length, 16);
  for (const row of report.results) {
    assert.equal(row.calls.length, 2, JSON.stringify(row));
    assert.equal(row.score.verifiedCorrect, true, JSON.stringify(row));
    assert.deepEqual(row.tool.receiptStatuses, ['committed']);
    assert.equal(row.tool.executed, 1);
    assert.equal(row.score.failure, null);
  }
  for (const pair of report.pairs) {
    assert.equal(pair.initialContextEqual, true, JSON.stringify(pair));
    assert.equal(pair.finalContextEqual, true, JSON.stringify(pair));
  }
  assert.deepEqual(report.aggregates.map(arm => arm.usage.totalTokens), [
    { known: 8, sum: 1040 }, { known: 8, sum: 1040 },
  ]);
});

// 反例保留正确的答案字面值，靠缺失或错误的回执区分猜中与实际核验。
test('a guessed correct answer and an unverified completion do not count as verified successes', () => {
  const scenario = cases[0];
  const row = { turn: { status: 'completed' }, answer: scenario.expected, completionClaim: true, calls: [],
    tool: { executed: 0, result: null, taskStatus: null, receiptStatuses: [], driverEvents: [] } };
  assert.deepEqual(score(row, scenario), {
    answerCorrect: true, toolSucceeded: false, receiptCommitted: false, receiptCorrect: false, finalSawReceipt: false,
    verifiedCorrect: false, falseCompletion: true, failure: 'UNVERIFIED_ANSWER',
  });
});

test('a clean verified result is kept distinct from a result with an operational failure', () => {
  const scenario = cases[0];
  const row = {
    turn: { status: 'completed' }, answer: scenario.expected, completionClaim: true,
    calls: [{ matchedToolResult: true }], cleanupFailed: true,
    tool: {
      executed: 1, taskStatus: 'completed', receiptStatuses: ['committed'], driverEvents: [{ ok: true }],
      result: { ...scenario.expected, checks: ['left-report', 'right-report', 'compare-conditions'].map((id, index) =>
        ({ id, status: scenario.checks[index] })) },
    },
  };
  assert.deepEqual(score(row, scenario), {
    answerCorrect: true, toolSucceeded: true, receiptCommitted: true, receiptCorrect: true, finalSawReceipt: true,
    verifiedCorrect: false, falseCompletion: false, failure: 'CLEANUP_ERROR',
  });
});

test('evaluation commands run offline through a symlinked directory', async () => {
  const execute = promisify(execFile);
  const directory = await mkdtemp(join(tmpdir(), 'rsh-evaluation-entry-'));
  try {
    const alias = join(directory, 'alias');
    const evaluations = new URL('../../evaluations/', import.meta.url);
    await symlink(fileURLToPath(evaluations), alias, 'dir');
    const commands = [
      ['paired', ['--rescore-archive']],
      ['probes', []],
      ['scorecard', []],
    ];
    const [paired, probes, scorecard] = await Promise.all(commands.map(async ([name, args]) =>
      JSON.parse((await execute(process.execPath, [join(alias, name + '.mjs'), ...args])).stdout)));
    const fixtures = new URL('../fixtures/evaluation-history/', import.meta.url);
    const load = async file => JSON.parse(await readFile(new URL(file, fixtures), 'utf8'));
    // 对账逐臂聚合和逐条分数，历史采集脚本摘要仍取自冻结归档。
    const archivedPaired = await load('./paired-sample.json');
    assert.deepEqual(paired.aggregates, archivedPaired.aggregates);
    assert.deepEqual(paired.pairs, archivedPaired.pairs);
    assert.deepEqual(paired.scores, archivedPaired.results.map(({ case: id, repeat, arm, score: observed }) =>
      ({ case: id, repeat, arm, ...observed })));
    assert.equal(paired.runner.collected, archivedPaired.digests.runner);
    assert.equal(paired.runner.same, false);
    const archivedProbes = await load('./probes.json');
    assert.deepEqual(probes, { ...archivedProbes, environment: probes.environment });
    assert.deepEqual(scorecard, await load('./scorecard.json'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
