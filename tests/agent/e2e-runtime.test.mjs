import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBudget, makeOpenAiTransport, phaseCompleter, apiResult, limits } from '../../evaluations/e2e/provider.mjs';
import { readRows, runMatrix, withRunLock } from '../../evaluations/e2e/driver.mjs';
import { jobsFor, parseArguments } from '../../evaluations/e2e/run.mjs';
import { paired, readResults, summarize, toolRepetition } from '../../evaluations/e2e/summary.mjs';

const rates = { input: 300, output: 1200, context: 1_048_576 };
const bill = { prompt_tokens: 120, completion_tokens: 24 };
const baselineTask = {
  id: 'T01', phases: [
    { prompt: 'Stage 0: read the source and produce a JSON artifact.', files: { 'source.csv': 'n\n1\n' } },
    { prompt: 'Stage 1: read the updated source and update the JSON artifact.', files: { 'source.csv': 'n\n2\n' } },
    { prompt: 'Stage 2: read the updated source and update the JSON artifact.', files: { 'source.csv': 'n\n3\n' }, restart: true },
  ],
};

function reply(content, invocation) {
  return {
    choices: [{ finish_reason: invocation ? 'tool_calls' : 'stop', message: {
      role: 'assistant', content, reasoning_content: 'model-private-test-marker',
      ...(invocation ? { tool_calls: [invocation] } : {}),
    } }],
    usage: bill,
  };
}

function invoke(id, name, args) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

function recordedTransport(observations) {
  return async ({ messages, tools }) => {
    const userIndex = messages.findLastIndex(message => message.role === 'user');
    const prompt = messages[userIndex].content;
    if (!tools.length) {
      assert.match(messages[0].content, /Extract long-term memory candidates/u);
      observations.extractions++;
      return reply(JSON.stringify({ candidates: [{ text: 'The historical measurement was 1.', type: 'finding',
        confidence: 'inferred', sourceIds: ['file:source.csv'] }] }));
    }
    observations.schemas.push(tools);
    const stage = Number(/Stage (\d)/u.exec(prompt)[1]);
    const receipts = messages.slice(userIndex).filter(message => message.role === 'tool');
    if (!receipts.length) return reply(null, invoke(`phase-${stage}-read`, 'read_file', { path: 'source.csv' }));
    if (receipts.length === 1) {
      assert.deepEqual(JSON.parse(receipts[0].content), { ok: true, value: `n\n${stage + 1}\n` });
      return reply(null, invoke(`phase-${stage}-write`, 'write_file', { path: 'report.json', content: JSON.stringify({ stage }) }));
    }
    assert.equal(JSON.parse(receipts[1].content).ok, true);
    return reply(stage ? 'Done' : 'Done\nMEMORY: The historical measurement was 1.');
  };
}

test('矩阵编排保持计数、固定首项和显式付费选择', () => {
  const tasks = Array.from({ length: 18 }, (_, index) => ({ id: `T${String(index + 1).padStart(2, '0')}` }));
  for (const [matrix, count] of [['pilot', 24], ['formal', 216], ['cross', 144], ['ablation', 108]]) {
    const jobs = jobsFor(matrix, tasks);
    assert.equal(jobs.length, count);
    assert.equal(new Set(jobs.map(job => job.id)).size, count);
  }
  assert.equal(jobsFor('pilot', tasks)[0].arm, 'A');
  assert.equal(parseArguments([]).mode, 'plan');
  assert.equal(parseArguments(['--live', '--limit', '1']).limit, 1);
  assert.deepEqual([limits.requests, limits.output, limits.input], [20, 4096, 96000]);
  assert.throws(() => parseArguments(['--live', '--matrix', 'formal']), /EXPLICIT_BUDGET_REQUIRED/u);
  assert.throws(() => parseArguments(['--live', '--budget-usd', '10.01']), /INVALID_BUDGET/u);
  assert.throws(() => parseArguments(['--concurrency', '5']), /INVALID_CONCURRENCY_OR_LIMIT/u);
});

test('真实 SDK、本地 IPC 重启、A-D 相同工具与可续跑账本', async t => {
  const directory = await mkdtemp(join(realpathSync(tmpdir()), 'rsh-e2e-runtime-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const observations = { schemas: [], extractions: 0 };
  const jobs = ['A', 'B', 'C', 'D'].map(arm => ({ id: `pilot_T01_mock_${arm}_1`, task: 'T01', arm, repeat: 1, model: 'mock' }));
  const args = { jobs, tasks: [baselineTask], directory, rates: { mock: rates }, transports: { mock: recordedTransport(observations) },
    cap: 10_000_000_000, grade: async (task, trial) => ({ passed: trial.phases.length === task.phases.length &&
      trial.phases.every(phase => !phase.error && JSON.parse(phase.files['report.json']).stage === phase.phase && phase.answer === 'Done'),
    checks: { 'phase1.source:source.csv': true }, metrics: { probes: 4 }, private: '/tmp/raw-score-data' }), readResults };
  const first = await runMatrix({ ...args, concurrency: 1, limit: 1 });
  assert.equal(first.rows.filter(row => row.attempted).length, 1);
  assert.equal(first.rows[0].passed, true);
  const second = await runMatrix({ ...args, concurrency: 2 });
  assert.deepEqual(second.rows.map(row => row.passed), [true, true, true, true]);
  assert.deepEqual(second.rows.map(row => row.modelRequests), [9, 9, 9, 10]);
  assert.equal(observations.extractions, 1);
  assert.deepEqual(observations.schemas[0].map(tool => tool.function.name), ['list_files', 'read_file', 'write_file', 'run_js']);
  for (const schema of observations.schemas) assert.deepEqual(schema, observations.schemas[0]);
  for (const row of second.rows) {
    const log = await readFile(join(directory, row.id, 'trace.jsonl'), 'utf8');
    assert.doesNotMatch(log, /model-private-test-marker/u);
    assert.ok(!log.includes(directory));
    assert.equal(row.checks['phase1.source:source.csv'], true);
    const trace = await readRows(join(directory, row.id, 'trace.jsonl'));
    const phases = trace.filter(event => event.type === 'phase_end').map(event => event.result);
    assert.equal(phases[0].pid, phases[1].pid);
    assert.notEqual(phases[1].pid, phases[2].pid);
    assert.equal(typeof phases[0].sessionId, 'string');
    assert.equal(phases[0].sessionId, phases[1].sessionId);
    assert.notEqual(phases[1].sessionId, phases[2].sessionId);
    if (row.arm !== 'A') {
      assert.ok(phases[0].harnessEvents.some(event => event.type === 'completion_review' && event.evidence.length === 2));
    }
    assert.equal(phases[2].startedFiles['report.json'], '{"stage":1}');
    assert.equal(phases[2].startedFiles['source.csv'], 'n\n3\n');
    assert.doesNotMatch(JSON.stringify(row), /raw-score-data|historic|report\.json|MEMORY:/u);
  }
  const third = await runMatrix(args);
  assert.deepEqual(third, second);
  const lockPort = 49353;
  await withRunLock(async () => assert.rejects(withRunLock(async () => {}, lockPort), /E2E_RUN_LOCKED/u), lockPort);
});

test('半途中断跳过该项，未结算的费用仍占预算', async t => {
  const directory = await mkdtemp(join(realpathSync(tmpdir()), 'rsh-e2e-abort-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const job = { id: 'first', task: 'T01', arm: 'A', repeat: 1, model: 'mock' };
  const trial = join(directory, job.id);
  await mkdir(trial);
  await writeFile(join(trial, 'attempt'), '');
  await writeFile(join(directory, 'budget.jsonl'), '{"type":"reserve","id":"first:0:1","amount":30000}\n');
  const result = await runMatrix({ jobs: [job], tasks: [baselineTask], directory, rates: { mock: rates },
    transports: { mock: async () => assert.fail('checkpoint must be skipped') }, cap: 1_000_000_000, readResults });
  assert.equal(result.budget.reserved, 30_000);
  assert.equal(result.rows[0].status, 'interrupted');
});

test('预算在请求前排他预留，缺失用量时使用最保守支出', async () => {
  const journal = [];
  const traces = [];
  const small = { input: 5, output: 10, context: 1920 };
  const policy = { input: 1000, requests: 2, output: 40 };
  const budget = createBudget({ cap: 10_000, append: async row => journal.push(row) });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const options = { rates: small, policy, budget, trace: async row => traces.push(row) };
  const first = phaseCompleter({ key: 'first', ...options, transport: async () => { await gate; return reply('done'); } });
  const second = phaseCompleter({ key: 'second', ...options, transport: async () => assert.fail('budget was already reserved') });
  const request = { messages: [{ role: 'user', content: 'sample' }], tools: [], purpose: 'main' };
  const ongoing = first(request);
  await assert.rejects(second(request), /SPEND_LIMIT/u);
  release();
  await ongoing;
  assert.deepEqual(journal.map(row => row.type), ['reserve', 'settle']);
  assert.equal(budget.snapshot().spent, 840);
  assert.equal(traces[0].type, 'model_request');
  const missing = createBudget({ cap: 10_000, append: async () => {} });
  await assert.rejects(phaseCompleter({ ...options, key: 'missing', budget: missing,
    transport: async () => ({ ...reply('done'), usage: undefined }) })(request), /USAGE_MISSING/u);
  assert.equal(missing.snapshot().spent, 10_000);
});

test('畸形工具响应保留终止原因和计量，同时丢弃内容和整批调用', async () => {
  for (const finish of ['length', 'tool_calls']) {
    const trace = [];
    const journal = [];
    const cap = 1_000_000_000;
    const budget = createBudget({ cap, append: async row => journal.push(row) });
    const transport = async () => {
      const replyData = reply('private-text', invoke('write1', 'write_file', { path: 'report.json', content: 'valid' }));
      replyData.choices[0].finish_reason = finish;
      replyData.choices[0].message.tool_calls.push({ ...invoke('write2', 'write_file', {}),
        function: { name: 'write_file', arguments: '{ "private-truncated' } });
      return replyData;
    };
    const complete = phaseCompleter({ key: finish, transport, rates, budget, trace: async row => trace.push(row) });
    await assert.rejects(complete({ messages: [], tools: [{ function: { name: 'write_file' } }], purpose: 'main' }), /INVALID_TOOL_ARGUMENTS/u);
    const response = trace.find(row => row.type === 'model_response');
    assert.equal(response.finish, finish);
    assert.equal(response.usage.outputTokens, 24);
    assert.equal(response.estimated, false);
    assert.equal(response.validationError, 'INVALID_TOOL_ARGUMENTS');
    assert.equal(budget.snapshot().spent, 64_800);
    assert.doesNotMatch(JSON.stringify(response), /private|tool_calls"\s*:/u);
    assert.deepEqual(createBudget({ cap, existing: journal }).snapshot(), budget.snapshot());
  }
});

test('输出越限冻结预算，累计输入超限、部分用量与未知终止值均拒绝响应', async () => {
  const cases = [
    { id: 'output', usage: { ...bill, completion_tokens: 4097 }, error: 'PROVIDER_LIMIT_VIOLATION', halted: true },
    { id: 'input', usage: { ...bill, prompt_tokens: 96001 }, error: 'INPUT_LIMIT_EXCEEDED' },
    { id: 'partial', usage: { prompt_tokens: 120 }, error: 'USAGE_MISSING', partial: true },
    { id: 'inconsistent-zero', usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 300 }, error: 'INVALID_USAGE', partial: true, input: 0 },
    { id: 'inconsistent-total', usage: { ...bill, total_tokens: 300 }, error: 'INVALID_USAGE', partial: true },
    { id: 'finish', usage: bill, finish: 'private-reason', error: 'INVALID_RESPONSE' },
  ];
  for (const item of cases) {
    const cap = 1_000_000_000;
    const journal = [];
    const trace = [];
    const budget = createBudget({ cap, append: async row => journal.push(row) });
    const transport = async () => {
      const result = reply('private-text');
      result.usage = item.usage;
      if (item.finish) result.choices[0].finish_reason = item.finish;
      return result;
    };
    const complete = phaseCompleter({ key: item.id, transport, rates, budget, trace: async row => trace.push(row) });
    await assert.rejects(complete({ messages: [], tools: [], purpose: 'main' }), { code: item.error });
    const row = trace.find(entry => entry.type === 'model_response');
    assert.equal(row.error, item.error);
    assert.equal(row.finish, item.finish ? 'other' : 'stop');
    assert.equal(row.partialUsage?.inputTokens, item.partial ? item.input ?? 120 : undefined);
    if (item.error === 'INVALID_USAGE') {
      assert.equal(row.estimated, true);
      assert.equal(budget.snapshot().spent, rates.context * rates.input + limits.output * rates.output);
    }
    assert.doesNotMatch(JSON.stringify(row), /private/u);
    if (item.halted) {
      assert.equal(budget.snapshot().halted, true);
      await assert.rejects(budget.reserve('later', 1), /PROVIDER_LIMIT_VIOLATION/u);
      assert.throws(() => createBudget({ cap, existing: journal }), /PROVIDER_LIMIT_VIOLATION/u);
    }
  }
});

test('汇总计入失败费用并保留旧归档未知项，重复工具区分恢复与重复成功', () => {
  const tools = toolRepetition([[{ name: 'run_js', args: { path: 'x.js' }, ok: false },
    { name: 'run_js', args: { path: 'x.js' }, ok: true }, { name: 'run_js', args: { path: 'x.js' }, ok: true }],
  [{ name: 'run_js', args: { path: 'x.js' }, ok: true }]]);
  assert.deepEqual([tools.executed, tools.successful, tools.repeated, tools.repeatedAfterSuccess, tools.recoveredAfterFailure], [4, 3, 2, 1, 1]);
  const metering = { missingUsage: 1, errors: { INVALID_RESPONSE: 1 }, finishReasons: { length: 1 }, meteredCostUsd: 0.25, estimatedCostUsd: 0.25 };
  const base = { arm: 'A', status: 'recorded', attempted: true, model: 'm', costUsd: 0.5, toolRepetition: tools, requestDiagnostics: metering };
  const group = summarize([{ ...base, task: 'T01', repeat: 1, passed: true },
    { ...base, task: 'T01', repeat: 2, passed: false, errors: ['INVALID_RESPONSE'] }]).groups[0];
  assert.deepEqual([group.costPerSuccessUsd, group.missingUsageTotal, group.requestErrors.INVALID_RESPONSE, group.tools.repeatedRate], [1, 2, 2, 0.5]);
  assert.equal(group.failedTaskReasons.INVALID_RESPONSE, 1);
  const historical = summarize([{ ...base, task: 'T01', passed: false, requestDiagnostics: undefined, toolRepetition: undefined }]).groups[0];
  assert.equal(historical.costPerSuccessUsd, null);
  assert.equal(historical.tools, null);
  assert.equal(historical.requestErrors, null);
});

test('兼容端点关闭思考并限制输出，公开统计按任务配对', async () => {
  let sent;
  const transport = makeOpenAiTransport({ endpoint: 'https://provider.test/v1', apiKey: 'fake-key', model: 'fake-model',
    thinkingDisabled: true, fetchImpl: async (url, request) => {
      sent = { url: url.href, body: JSON.parse(request.body) };
      return new Response(JSON.stringify(reply('done')));
    } });
  const raw = await transport({ messages: [{ role: 'user', content: 'sample' }], tools: [], maxTokens: 1200 });
  assert.equal(sent.url, 'https://provider.test/v1/chat/completions');
  assert.equal(sent.body.max_tokens, 1200);
  assert.deepEqual(sent.body.thinking, { type: 'disabled' });
  assert.deepEqual(apiResult(raw, []).message, { role: 'assistant', content: 'done' });
  const rows = [['T01', 'A', 1, false], ['T01', 'A', 2, false], ['T01', 'B', 1, true], ['T01', 'B', 2, true],
    ['T02', 'A', 1, true], ['T02', 'B', 1, false], ['T03', 'B', 1, true]]
    .map(([task, arm, repeat, passed]) => ({ task, arm, repeat, passed, model: 'm' }));
  const result = paired(rows, row => row.arm === 'B', row => row.arm === 'A');
  assert.equal(result.pairs, 3);
  assert.equal(result.tasks, 2);
  assert.equal(result.difference, 0);
  assert.deepEqual(result.interval95, [-1, 1]);
});
