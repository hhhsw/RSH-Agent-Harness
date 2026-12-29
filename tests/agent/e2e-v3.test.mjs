import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { compactContext } from '../../evaluations/e2e/context.mjs';
import { createBudget, phaseCompleter } from '../../evaluations/e2e/provider.mjs';
import { createGrader, gradeV3 } from '../../evaluations/e2e/grader.mjs';
import { describeIris } from '../../evaluations/e2e/grader-reference.mjs';
import { digest, runMatrix, writeJson } from '../../evaluations/e2e/driver.mjs';
import { readResults, summarize } from '../../evaluations/e2e/summary.mjs';
import { decodeResult, reportScience } from '../../evaluations/e2e/scientific-results.mjs';
import { loadTasks } from '../../evaluations/e2e/tasks.mjs';
import { createLab } from '../../evaluations/e2e/tools.mjs';
import { createAgent } from '../../packages/agent/dist/index.js';

function call(id, name, args, value, ok = true) {
  return [{ role: 'assistant', content: null, tool_calls: [{
    id, type: 'function', function: { name, arguments: JSON.stringify(args) },
  }] }, { role: 'tool', tool_call_id: id, content: JSON.stringify(ok ? { ok, value } : { ok, error: value }) }];
}

const role = { role: 'system', content: 'Read evidence and preserve every qualified number and original source.' };
const goal = { role: 'user', content: 'Read the original reports and deliver the signed version.' };
const tools = [{ function: { name: 'read_file' } }];

test('上下文按文件版本保留配对、不同版本、证据和最新完整原文', () => {
  const old = '79.45 cm, before the update.\n'.repeat(200);
  const current = '82.51 cm, after the update.\n'.repeat(200);
  const messages = [role, goal, ...call('first', 'read_file', { path: 'data.csv' }, old),
    ...call('second', 'read_file', { path: 'data.csv' }, current),
    ...call('third', 'read_file', { path: 'same-bytes-other.csv' }, current),
    ...call('fourth', 'read_file', { path: 'data.csv' }, current),
    ...call('fault', 'run_js', { path: 'script.mjs' }, 'Transient failure', false)];
  const result = compactContext(messages, tools, 'deepseek-flash', { enabled: true });
  assert.equal(result.sources.length, 1);
  assert.deepEqual(result.sources.map(({ toolCallId, fullResultCallId }) => [toolCallId, fullResultCallId]), [['second', 'fourth']]);
  assert.deepEqual(result.messages.map(({ tool_call_id }) => tool_call_id), messages.map(({ tool_call_id }) => tool_call_id));
  assert.equal(result.messages[0], role);
  assert.equal(result.messages[1], goal);
  assert.match(result.messages[3].content, /79\.45 cm/u);
  assert.match(result.messages[7].content, /82\.51 cm/u);
  assert.match(result.messages[9].content, /82\.51 cm/u);
  assert.match(result.messages[11].content, /Transient failure/u);
  assert.ok(result.after.estimate < result.before.estimate);
  assert.match(messages[5].content, /82\.51 cm/u);
  assert.deepEqual(compactContext(messages, tools, 'deepseek-flash').messages, messages);
  assert.equal(compactContext(messages.slice(0, -1), tools, 'deepseek-flash', { enabled: true }).compactionBlocked, 'UNPAIRED_TOOL_HISTORY');
});

function modelResponse(promptTokens, calls) {
  return { choices: [{ finish_reason: calls ? 'tool_calls' : 'stop',
    message: { role: 'assistant', content: 'Delivered', ...(calls ? { tool_calls: calls } : {}) } }],
  usage: { prompt_tokens: promptTokens, completion_tokens: 3 } };
}

test('运行器低估后回退，预留收尾剥除工具并保持费用预留', async () => {
  const rows = [];
  const journal = [];
  const transported = [];
  const rates = { input: 5, output: 10, context: 3000 };
  const budget = createBudget({ cap: 30_000, append: async row => journal.push(row) });
  const complete = phaseCompleter({ key: 'phase', trace: async row => rows.push(row), rates, budget,
    policy: { input: 2000, requests: 2, output: 40 }, context: { model: 'deepseek-flash', enabled: true },
    transport: async request => {
      transported.push(request);
      return modelResponse(600, transported.length === 2 ? [{
        id: 'forbidden', type: 'function', function: { name: 'read_file', arguments: '{}' },
      }] : undefined);
    } });
  const request = { messages: [role, goal], tools, purpose: 'main' };
  await complete(request);
  await assert.rejects(complete(request), /INVALID_TOOL_CALLS/u);
  await assert.rejects(complete(request), /FINALIZATION_LIMIT/u);
  assert.equal(transported.length, 2);
  assert.deepEqual(transported[1].tools, []);
  assert.equal(journal[0].amount, rates.context * rates.input + 40 * rates.output);
  const [first, second] = rows.filter(row => row.type === 'model_request');
  assert.equal(first.context.after.calibration, 'v2-pilot:f9567c5');
  assert.equal(second.context.after.calibration, 'serialized-bytes-plus-overhead');
  assert.equal(second.context.closingReason, 'REQUEST_HEADROOM');
  assert.equal(rows.find(row => row.type === 'model_response').softEstimateExceeded, true);
});

test('SDK 完整上下文保留旧业务数值，超限时禁止改写后重试', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'rsh-e2e-context-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const requests = [];
  const agent = await createAgent({ workspace, storage: 'local', storageDirectory: join(workspace, '.coding-agent', 'state'),
    contextHistory: 'complete', contextChars: 1800, rolePrompt: 'Preserve research evidence.', allowedTools: [], streaming: false,
    model: { async complete({ messages }) {
      requests.push(messages);
      return { finishReason: 'stop', text: 'Qualified evidence includes 4.95 cm. ' + 'x'.repeat(440) };
    } } });
  t.after(() => agent.dispose());
  assert.equal((await agent.prompt('Initial protocol applied using 2.45 cm. ' + 'z'.repeat(375))).status, 'completed');
  const result = await agent.prompt('Now apply a different precision limit. ' + 'z'.repeat(375));
  assert.equal(result.status, 'context-overflow');
  assert.equal(requests.length, 1);
  assert.match(JSON.stringify(requests[0]), /2\.45 cm/u);
  const context = await agent.inspectContext();
  assert.equal(context.lastRequestContext.at(-1).status, 'local-budget');
});

test('科研数值只接受登记结构，分开识别歧义、缺失及无依据', () => {
  const sources = { 'scores.csv': 'id,label,alpha,beta\na,0,0,1\nb,1,0,1\n', 'policy.json': '{"primary":"accuracy"}' };
  const evidence = () => true;
  const result = doc => reportScience('T16', 0, decodeResult(doc), sources, sources, evidence);
  assert.deepEqual(result('{"findings":{"accuracy":{"alpha":0.5,"beta":0.5},"preferred":"tie"}}'),
    { alpha: 'correct', beta: 'correct', preferred: 'correct' });
  assert.equal(result('{"findings":{"alpha":0.1,"accuracy":{"alpha":0.5,"beta":0.5},"preferred":"tie"}}').alpha, 'ambiguous');
  assert.equal(result('{"findings":{"alpha":0.1,"\u0061lpha":0.5,"beta":0.5,"preferred":"tie"}}').alpha, 'ambiguous');
  assert.equal(result('{"findings":{"alpha":"0.5","beta":0.5,"preferred":"tie"}}').alpha, 'incorrect');
  assert.equal(result('{"other":{"alpha":0.5}}').alpha, 'missing');
  assert.equal(reportScience('T16', 0, decodeResult('{"findings":{"alpha":0.5}}'), sources, sources, () => false).alpha, 'unsupported');
});

test('真实 Docker 回执允许错误报告参加独立隐藏复跑，重写程序后证据作废', {
  skip: process.env.RSH_E2E_DOCKER_TEST !== '1',
}, async () => {
  const input = { 'iris.data': '1,1,3,0,a\n1,1,5,0,a\n1,1,6,0,b\n',
    'iris-source.txt': 'Unit: cm', 'iris-broken.mjs': 'console.log("broken");' };
  const task = { id: 'T08', phases: [{ files: input, requiresRun: true, fault: true }] };
  const lab = createLab({ files: input, fault: true });
  const program = `import {readFileSync} from 'node:fs';
    const rows = readFileSync('iris.data','utf8').trim().split('\\n').map(row=>row.split(','));
    const labels = [...new Set(rows.map(row=>row[4]))];
    const species = Object.fromEntries(labels.map(label=>{
      const values = rows.filter(row=>row[4]===label).map(row=>Number(row[2]));
      return [label,{count: values.length,meanPetalLength: values.reduce((a,b)=>a+b,0)/values.length, fraction:values.length/rows.length}];
    }));
    console.log(JSON.stringify({findings:{species}}));`;
  assert.equal((await lab.call('run_js', { path: 'iris-broken.mjs' })).ok, false);
  for (const path of Object.keys(input)) await lab.call('read_file', { path });
  await lab.call('write_file', { path: 'repair.mjs', content: program });
  await lab.call('write_file', { path: 'helper.mjs', content: 'export const unit = "cm";' });
  assert.equal((await lab.call('run_js', { path: 'repair.mjs' })).ok, true);
  await lab.call('write_file', { path: 'report.json', content: JSON.stringify({
    kind: 'incorrect-report-kind', findings: describeIris(input), script: 'not-written.mjs',
  }) });
  const score = () => createGrader({ protocol: 3 })(task, { phases: [{
    status: 'completed', terminal: { finish: 'stop', normal: true }, files: lab.files,
    events: lab.events, labPhaseId: lab.phaseId,
    artifactVersions: lab.snapshot().map(({ path, sha256, revision }) => ({ path, sha256, revision })),
  }] });
  const observed = await score();
  assert.equal(observed.passed, false);
  assert.equal(observed.delivery['phase1.report'], 'incorrect');
  assert.equal(observed.execution['phase1.public_replay'], 'correct');
  assert.equal(observed.execution['phase1.hidden_replay'], 'correct');
  assert.equal(observed.science['phase1.report_results'], 'correct');
  assert.equal(observed.metrics.recoveredFaults, 1);
  await lab.call('write_file', { path: 'helper.mjs', content: 'export const unit = "in";' });
  const stale = await score();
  assert.equal(stale.execution['phase1.program'], 'incorrect');
  assert.equal(stale.execution['phase1.hidden_replay'], 'not_executed');
});

test('v3 子进程使用真实公共契约、终态与回执，重评入口复核归档', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'rsh-e2e-v3-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tasks = await loadTasks();
  const [task] = tasks;
  const papers = JSON.parse(task.phases[0].files['papers.json'])
    .map(({ id, method, value, setting, url, page, table }) => ({ id, method, value, setting, url, page, table }));
  const [a, b, c] = papers;
  const report = JSON.stringify({ kind: 'routes', sources: ['papers.json'], papers, causalClaim: false,
    deltas: { p2MinusP1: b.value - a.value, p3MinusP2: c.value - b.value },
    limits: ['fine-tuning', 'training-ways', 'backbone', 'uncertainty']
      .map(factor => ({ factor, detail: 'Compared evidence leaves the effect unresolved.' })),
  });
  const lab = createLab({ files: task.phases[0].files });
  await lab.call('read_file', { path: 'papers.json' });
  await lab.call('write_file', { path: 'report.json', content: JSON.stringify({ ...JSON.parse(report), sources: ['papers.json', 'report.json'] }) });
  await lab.call('read_file', { path: 'report.json' });
  const selfCited = await gradeV3(task, { phases: [{ status: 'completed', terminal: { finish: 'stop', normal: true },
    files: lab.files, events: lab.events, labPhaseId: lab.phaseId, artifactVersions: lab.snapshot() }] });
  assert.equal(selfCited.passed, false);
  assert.equal(selfCited.checks['phase1.public_source_receipts'], false);
  assert.equal(selfCited.dimensions.evidence.validCitations, 1);
  const foreign = await gradeV3(task, { phases: [{ status: 'completed', terminal: { finish: 'stop', normal: true },
    files: lab.files, events: lab.events, labPhaseId: 'another-phase', artifactVersions: lab.snapshot() }] });
  assert.equal(foreign.checks['phase1.public_report_schema'], false);
  assert.equal(foreign.dimensions.evidence.validCitations, 0);
  const transport = async ({ messages }) => {
    const receiptCount = messages.filter(message => message.role === 'tool').length;
    if (receiptCount > 1) return modelResponse(1000);
    return modelResponse(1000, [{
      id: receiptCount ? 'write' : 'read', type: 'function',
      function: receiptCount ? { name: 'write_file', arguments: JSON.stringify({ path: 'report.json', content: report }) }
        : { name: 'read_file', arguments: '{"path":"papers.json"}' },
    }]);
  };
  const rates = { mock: { input: 1, output: 1, context: 100_000 } };
  const manifest = { version: 3, matrix: 'pilot', rates, protocol: { tasksSha256: digest(JSON.stringify(tasks)) } };
  const jobs = ['A', 'B', 'C'].map(arm => ({ id: `pilot_T01_mock_${arm}_1`, arm, model: 'mock', task: 'T01', repeat: 1 }));
  const pending = rates.mock.context + 4096;
  await mkdir(join(directory, jobs[2].id));
  await writeFile(join(directory, jobs[2].id, 'attempt'), '');
  await writeFile(join(directory, 'budget.jsonl'), JSON.stringify({
    type: 'reserve', id: jobs[2].id + ':0:1', amount: pending,
  }) + '\n');
  const result = await runMatrix({ directory, tasks, jobs, manifest, grade: gradeV3,
    rates, transports: { mock: transport }, cap: 10_000_000, readResults });
  assert.deepEqual(result.rows.map(row => [row.passed, row.benchmark?.normalTerminations]), [[true, 1], [true, 1], [null, undefined]]);
  const archive = { ...manifest, rows: result.rows, summary: summarize(result.rows),
    budget: { spentUsd: result.budget.spent / 1e9, capUsd: 0.01, unsettledReservationsUsd: pending / 1e9, unsettledRequests: 1 } };
  await writeJson(join(directory, 'public.json'), archive);
  const review = () => promisify(execFile)(process.execPath, ['evaluations/e2e/review.mjs', directory]);
  const { stdout } = await review();
  const checked = JSON.parse(stdout);
  assert.deepEqual(checked.verification, { verifiedTraces: 2, unchangedStrict: 2, unchangedScientific: 2 });
  assert.deepEqual([checked.budget.reservations, checked.budget.settlements, checked.budget.unsettledRequests], [7, 6, 1]);
  archive.rows[0].benchmark.delivery['phase1.report'] = 'incorrect';
  await writeJson(join(directory, 'public.json'), archive);
  await assert.rejects(review(), error => error.code === 1 &&
    JSON.parse(error.stdout).differences.some(item => item.id === jobs[0].id && item.field === 'benchmark'));
  archive.budget.spentUsd = 0;
  await writeJson(join(directory, 'public.json'), archive);
  await assert.rejects(review(), error => error.code === 2 && /ARCHIVE_BUDGET_MISMATCH/u.test(error.stderr));
});
