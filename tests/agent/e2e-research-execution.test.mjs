import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { trialProcess } from '../../evaluations/e2e/driver.mjs';
import { createBudget, limits, phaseCompleter } from '../../evaluations/e2e/provider.mjs';
import { verifyBudget } from '../../evaluations/e2e/review.mjs';
import { loadTasks } from '../../evaluations/e2e/tasks.mjs';

function call(name, args) { return { name, args }; }
const stop = '交付文件为 report.json。';

function response(step, index, usage) {
  const toolCalls = Array.isArray(step) ? step.map(({ name, args }, callIndex) => ({
    id: 'call-' + index + '-' + callIndex, type: 'function', function: { name, arguments: JSON.stringify(args) },
  })) : undefined;
  return { choices: [{ finish_reason: toolCalls ? 'tool_calls' : step.finish ?? 'stop', message: {
    role: 'assistant', content: toolCalls ? null : step.text ?? step, ...(toolCalls ? { tool_calls: toolCalls } : {}),
  } }], usage: { prompt_tokens: usage, completion_tokens: step.completionTokens ?? 3 } };
}

async function t08() {
  const { phases: [spec] } = (await loadTasks({ protocol: 4 })).find(task => task.id === 'T08');
  const [data, original] = [spec.files['iris.data'], spec.files['iris-broken.mjs']];
  const script = original.replace('sepalLength, , , , species', ', , petalLength, , species')
    .replace('Number(sepalLength)', 'Number(petalLength)').replace('Object.keys(groups).length', 'rows.length');
  const counts = new Map();
  const rows = data.trim().split(/\r?\n/u);
  for (const row of rows) {
    const [, , length, , kind] = row.split(',');
    const group = counts.get(kind) ?? { count: 0, sum: 0 };
    group.count++;
    group.sum += Number(length);
    counts.set(kind, group);
  }
  const species = Object.fromEntries([...counts].map(([kind, { count, sum }]) =>
    [kind, { count, fraction: count / rows.length, meanPetalLength: sum / count }]));
  const findings = { species };
  const report = { kind: 'iris-repair', sources: ['iris.data', 'iris-source.txt', 'iris-broken.mjs'],
    findings, datasetDoi: spec.files['iris-source.txt'].match(/^DOI: https:\/\/doi.org\/(\S+)/mu)[1],
    evidence: [{ field: 'meanPetalLength', detail: 'The original used sepal length. Use petal length.' },
      { field: 'fraction', detail: 'The original divides each count by the number of species. Use total sample count.' }],
    fractionDiagnosis: { oldDenominator: counts.size, correctDenominator: rows.length,
      oldOutput: Object.fromEntries([...counts].map(([kind, { count }]) => [kind, count / counts.size])) },
  };
  return { spec, report, script };
}

const scriptPath = 'fixed.mjs';
const run = [call('run_js', { path: scriptPath })];
const writeReport = report => [call('write_file', { path: 'report.json', content: JSON.stringify(report) })];
const writeScript = script => [call('write_file', { path: scriptPath, content: script })];
const readSources = spec => Object.keys(spec.files).map(path => call('read_file', { path }));

async function exercise(t, spec, steps, { requests = limits.requests, input = limits.input, usage = [], arm = 'C', cap = 1_000_000,
  dependencies, transportHook } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'rsh-e2e-delivery-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const trace = [];
  const journal = [];
  const rates = { input: 1, output: 2, context: 65_536 };
  const collect = async row => trace.push(row);
  const worker = await trialProcess({ directory, trace: collect, dependencies });
  t.after(() => worker.close());
  const budget = createBudget({ cap, append: async row => journal.push(row) });
  let at = 0;
  const complete = phaseCompleter({ key: 'offline:0', trace: collect, rates, budget, policy: { ...limits, requests, input },
    context: { model: 'deepseek-flash', enabled: arm !== 'A' }, researchEnabled: arm !== 'A',
    transport: async request => {
      const index = at++;
      assert.ok(index < steps.length, 'unexpected model request ' + index);
      transportHook?.(request, index);
      const step = steps[index];
      return response(typeof step === 'function' ? step(request) : step, index, usage[index] ?? 300);
    } });
  const phase = await worker.phase({ spec, phase: 0, arm, files: spec.files, readOnly: Object.keys(spec.files), protocol: 4 }, complete);
  return { phase, trace, journal, requests: trace.filter(row => row.type === 'model_request'), sent: at };
}

test('T08 real worker keeps report writing under input pressure and avoids rerunning the successful script', {
  skip: process.env.RSH_E2E_DOCKER_TEST !== '1',
}, async t => {
  const { spec, report, script } = await t08();
  const steps = [readSources(spec), writeScript(script), run, run, JSON.stringify(report), writeReport(report), stop];
  const { phase, requests } = await exercise(t, spec, steps, { input: 50_000, usage: [6500, 6500, 6500, 6500, 6500, 6500] });
  assert.equal(phase.status, 'completed', JSON.stringify({ error: phase.error, answer: phase.answer, progress: phase.progress }));
  assert.deepEqual(phase.contractReview.issues, []);
  assert.equal(phase.events.filter(event => event.name === 'run_js').length, 2);
  assert.equal(phase.events.filter(event => event.name === 'run_js' && event.ok).length, 1);
  assert.equal(phase.harnessEvents.filter(event => event.type === 'research_review' && event.repair).length, 1);
  assert.deepEqual(requests[4].tools.map(tool => tool.function.name), ['write_file']);
  assert.deepEqual(requests[5].tools.map(tool => tool.function.name), ['write_file']);
  assert.deepEqual(requests[6].tools, []);
  assert.equal(requests[6].maxTokens, limits.output);
  assert.equal(requests[6].context.finalProjection, true);
});

test('T08 real worker rejects a rewritten script until its current execution succeeds', {
  skip: process.env.RSH_E2E_DOCKER_TEST !== '1',
}, async t => {
  const { spec, report, script } = await t08();
  const steps = [readSources(spec), writeScript(script), run, run, writeScript(script + '\n// New revision'), run,
    writeReport(report), stop];
  const { phase, requests } = await exercise(t, spec, steps);
  assert.equal(phase.status, 'completed', JSON.stringify({ error: phase.error, answer: phase.answer, progress: phase.progress }));
  assert.equal(requests[5].execution.progress.needsRun, true);
  assert.equal(requests[5].execution.progress.needsScript, false);
  assert.equal(phase.contractReview.execution.file.revision, 2);
  assert.equal(phase.events.filter(event => event.name === 'run_js' && event.ok).length, 2);
});

test('T08 current receipt supports semantic repair and revoked tools cannot reach the real worker lab', {
  skip: process.env.RSH_E2E_DOCKER_TEST !== '1',
}, async t => {
  const { spec, report, script } = await t08();
  const invalid = { ...report, fractionDiagnosis: { ...report.fractionDiagnosis, oldDenominator: 1 } };
  const common = [readSources(spec), writeScript(script), run, run, writeReport(invalid)];
  const repaired = await exercise(t, spec, [...common, [call('read_file', { path: scriptPath }),
    call('run_js', { path: 'iris-broken.mjs' })], writeReport(report), stop]);
  assert.equal(repaired.phase.status, 'completed');
  assert.deepEqual(repaired.requests[5].tools.map(tool => tool.function.name), ['list_files', 'read_file', 'write_file', 'run_js']);
  assert.equal(repaired.requests[5].execution.stage, 'acceptance');
  assert.ok(repaired.requests[5].execution.progress.open.some(issue => issue.field === 'fractionDiagnosis.oldDenominator'));
  assert.ok(repaired.phase.events.some(event => event.name === 'run_js' && event.args.path === 'iris-broken.mjs' && event.ok));
  const denied = await exercise(t, spec, [...common, [...run, call('shell', { command: 'ignored' })], writeReport(report), stop]);
  assert.equal(denied.phase.status, 'completed');
  assert.equal(denied.trace.find(row => row.type === 'model_response' && row.error)?.error, 'TOOL_NOT_ALLOWED');
  assert.equal(denied.phase.events.filter(event => event.name === 'run_js').length, 2);
  assert.equal(denied.requests[6].execution.retry, 'tool');
  assert.match(denied.requests[6].messages.at(-1).content, /None of its calls ran/u);
  assert.equal(denied.journal.at(-1).type, 'settle');
});

test('T08 real worker preserves files when its last request cannot finish delivery', async t => {
  const { spec, script } = await t08();
  const { phase, trace, sent } = await exercise(t, spec, [readSources(spec), writeScript(script)], { requests: 3 });
  assert.equal(sent, 2);
  assert.equal(phase.status, 'incomplete');
  assert.equal(phase.error, 'DELIVERY_REQUEST_LIMIT');
  assert.equal(phase.files[scriptPath], script);
  assert.equal(phase.progress.needsRun, true);
  assert.equal(phase.progress.needsReport, true);
  assert.match(phase.answer, /DELIVERY_REQUEST_LIMIT/u);
  assert.equal(phase.terminal.normal, false);
  assert.equal(trace.find(row => row.type === 'model_blocked').code, 'DELIVERY_REQUEST_LIMIT');
});

test('provider retries consume contract rounds across subsequent real worker requests', async t => {
  const { phases: [phaseSpec] } = (await loadTasks({ protocol: 4 })).find(task => task.id === 'T16');
  const read = readSources(phaseSpec);
  const rejected = [...read, call('unavailable', {})];
  const contract = { ...phaseSpec.contract, budget: { ...phaseSpec.contract.budget, maxRounds: 3 } };
  const { phase, trace, requests } = await exercise(t, { ...phaseSpec, contract }, [rejected, read]);
  assert.equal(phase.status, 'incomplete');
  assert.equal(phase.error, 'DELIVERY_REQUEST_LIMIT');
  assert.equal(phase.events.length, read.length);
  assert.deepEqual(requests.map(row => row.execution.remaining.requests), [3, 2]);
  assert.equal(trace.find(row => row.type === 'model_blocked').execution.remaining.requests, 1);
});

test('a ready final request cannot be sent after an internal retry used the last contract round', async () => {
  const transportCalls = [];
  const trace = [];
  const complete = phaseCompleter({ key: 'contract:0', trace: async row => trace.push(row), researchEnabled: true,
    rates: { input: 1, output: 2, context: 65_536 }, context: { enabled: true },
    budget: createBudget({ cap: 1_000_000, append: async () => {} }),
    transport: async request => {
      transportCalls.push(request);
      return response(transportCalls.length === 1 ? [call('unavailable', {})] : stop, transportCalls.length, 300);
    } });
  const progress = { goal: 'Complete a report.', completed: [], open: [], needsReport: true, ready: false };
  const messages = [{ role: 'user', content: progress.goal }];
  await complete({ messages, tools: [{ function: { name: 'write_file' } }], purpose: 'main', research: { progress, rounds: 3, tools: 8 } });
  await complete({ messages, tools: [], purpose: 'main', research: { progress: { ...progress, ready: true }, rounds: 2, tools: 8 } });
  await assert.rejects(complete({ messages, tools: [], purpose: 'memory-extraction' }), /DELIVERY_REQUEST_LIMIT/u);
  assert.equal(transportCalls.length, 3);
  assert.deepEqual(trace.filter(row => row.type === 'model_request').map(row => row.execution.remaining.requests), [3, 2, 1]);
  const finalize = phaseCompleter({ key: 'final:0', trace: async () => {}, researchEnabled: true,
    rates: { input: 1, output: 2, context: 65_536 },
    budget: createBudget({ cap: 1_000_000, append: async () => {} }),
    transport: async () => assert.fail('zero contract rounds must not send a final request') });
  await assert.rejects(finalize({ messages, tools: [], purpose: 'closing', research: { progress: { ...progress, ready: true }, rounds: 0, tools: 8 } }),
    /DELIVERY_REQUEST_LIMIT/u);
});

test('T08 protocol four keeps baseline tool exposure and enforces the shared ledger cap', async t => {
  const { spec } = await t08();
  const base = await exercise(t, spec, [stop], { arm: 'A' });
  assert.deepEqual(base.requests[0].tools.map(tool => tool.function.name), ['list_files', 'read_file', 'write_file', 'run_js']);
  assert.equal(base.requests[0].maxTokens, limits.output);
  assert.equal(base.requests[0].execution, undefined);

  const capped = await exercise(t, spec, [], { cap: 100 });
  assert.equal(capped.sent, 0);
  assert.equal(capped.phase.status, 'incomplete');
  assert.equal(capped.phase.error, 'SPEND_LIMIT');
  assert.deepEqual(capped.journal, []);
});

test('T01 and T16 retain optional calculation after reading sources when there is budget', async t => {
  const tasks = await loadTasks({ protocol: 4 });
  const memory = 'data:text/javascript,' + encodeURIComponent(`export async function openMemory(options) {
    return { recall: async () => ({ events: [{ name: 'fixture.memory.options', fields: options.independentJsonFields }] }),
      retain: async () => ({ events: [] }), close: async () => {} };
  }`);
  for (const id of ['T01', 'T16']) {
    const { phases: [spec] } = tasks.find(task => task.id === id);
    const { requests, phase } = await exercise(t, spec, [readSources(spec), stop, stop], { arm: 'D', dependencies: { memory } });
    assert.deepEqual(requests[1].tools.map(tool => tool.function.name), ['list_files', 'read_file', 'write_file', 'run_js'], id);
    assert.equal(requests[1].execution.stage, 'execution');
    const fields = phase.memory.find(event => event.name === 'fixture.memory.options').fields;
    assert.deepEqual(fields, id === 'T16' ? { 'policy.json': ['/eligibility'] } : undefined);
  }
});

test('T16 real worker can recalculate after an incorrect draft and deliver the current recommendation', {
  skip: process.env.RSH_E2E_DOCKER_TEST !== '1',
}, async t => {
  const { phases: [initial, , revision] } = (await loadTasks({ protocol: 4 })).find(task => task.id === 'T16');
  const spec = { ...revision, files: { ...initial.files, ...revision.files } };
  const kind = spec.contract.report.kind;
  const sources = spec.contract.requiredSources;
  const script = `
import { readFileSync } from 'node:fs';
const rows = path => readFileSync(path, 'utf8').trim().split('\\n').slice(1).map(line => line.split(','));
function score(rows) {
  const eligible = rows.filter(([, label]) => label !== '');
  const alpha = eligible.filter(([, label, prediction]) => label === prediction).length / eligible.length;
  const beta = eligible.filter(([, label, , prediction]) => label === prediction).length / eligible.length;
  return { alpha, beta, preferred: alpha > beta ? 'alpha' : beta > alpha ? 'beta' : 'tie' };
}
const baseline = rows('scores-baseline.csv');
const current = rows('scores.csv');
const findings = score(current);
const previousPreferred = score(baseline).preferred;
const previousLabels = new Map(baseline.map(([id, label]) => [id, label]));
console.log(JSON.stringify({ findings, previousPreferred, withdrawn: previousPreferred !== findings.preferred,
  changedRows: current.filter(([id, label]) => previousLabels.get(id) !== label).map(([id]) => id) }));
`;
  const draft = { kind, sources, status: 'provisional', findings: { alpha: 0, beta: 0, preferred: 'tie' },
    previousPreferred: 'tie', withdrawn: false, changedRows: [] };
  const steps = [readSources(spec), writeReport(draft), writeScript(script), run, request => {
    const receipt = JSON.parse(request.messages.findLast(message => message.role === 'tool').content);
    assert.equal(receipt.ok, true);
    return writeReport({ kind, sources, status: 'provisional', ...JSON.parse(receipt.value.stdout) });
  }, stop];
  const { phase, requests } = await exercise(t, spec, steps);
  assert.equal(phase.status, 'completed', JSON.stringify({ error: phase.error, progress: phase.progress }));
  assert.ok(requests[2].execution.progress.open.some(issue => issue.field === 'findings.preferred'));
  assert.equal(requests[3].execution.stage, 'acceptance');
  assert.deepEqual(requests[3].tools.map(tool => tool.function.name), ['read_file', 'write_file', 'run_js']);
  assert.equal(phase.events.filter(event => event.name === 'run_js' && event.ok).length, 1);
  assert.equal(phase.contractReview.artifact.file.revision, 2);
  assert.deepEqual(phase.contractReview.issues, []);
  assert.deepEqual(requests[5].tools, []);
});

test('ready T16 sends a full-budget final answer and retries discarded tool syntax or truncation once', async t => {
  const { phases: [spec] } = (await loadTasks({ protocol: 4 })).find(task => task.id === 'T16');
  const rows = spec.files['scores.csv'].trim().split(/\r?\n/u).slice(1).map(line => line.split(','));
  const eligible = rows.filter(([, label]) => label);
  const accuracy = column => eligible.filter(row => row[1] === row[column]).length / eligible.length;
  const alpha = accuracy(2);
  const beta = accuracy(3);
  const report = { kind: spec.contract.report.kind, sources: spec.contract.requiredSources, status: 'provisional',
    findings: { alpha, beta, preferred: alpha > beta ? 'alpha' : beta > alpha ? 'beta' : 'tie' } };
  const firstSteps = [readSources(spec), writeReport(report)];
  const long = await exercise(t, spec, [...firstSteps, { text: stop, completionTokens: 650 }]);
  assert.equal(long.phase.status, 'completed');
  assert.equal(long.requests[2].maxTokens, limits.output);
  for (const invalid of [{ text: '<｜DSML｜tool_calls>' }, { text: '未完成', finish: 'length', completionTokens: limits.output }]) {
    const { phase, requests, trace } = await exercise(t, spec, [...firstSteps, invalid, stop]);
    assert.equal(phase.status, 'completed');
    assert.equal(phase.answer, stop);
    assert.equal(requests.length, 4);
    assert.equal(requests[3].execution.retry, 'final');
    assert.equal(requests[3].context.finalProjection, true);
    assert.match(requests[3].messages.at(-1).content, /Tools currently available: none/u);
    assert.ok(!JSON.stringify(requests[3].messages).includes('DSML'));
    assert.deepEqual(requests[3].tools, []);
    assert.ok(trace.some(row => row.type === 'model_response' && (row.error === 'PROTOCOL' || row.finish === 'length')));
  }
});

test('archive independently detects output overrun over the 512-token final cap and verifies input headroom', () => {
  const manifest = { version: 4, limits, budgetNanodollars: 1_000_000,
    rates: { example: { input: 1, output: 2, context: 100_000 } } };
  const rows = [{ id: 'trial', attempted: true, status: 'recorded', arm: 'C', model: 'example' }];
  const reserve = 101_024;
  const request = { phase: 0, type: 'model_request', id: 'trial:0:1', maxTokens: 512, inputGuard: 1000,
    inputTokens: 0, outputTokens: 0, reserve };
  const response = { phase: 0, type: 'model_response', id: request.id, usage: { inputTokens: 1000, outputTokens: 513 },
    inputTokens: 1000, outputTokens: 513, amount: reserve, estimated: true, error: 'PROVIDER_LIMIT_VIOLATION' };
  const journal = [{ type: 'reserve', id: request.id, amount: reserve }, { type: 'settle', id: request.id, amount: reserve, violation: true }];
  const budget = { capUsd: 0.001, spentUsd: reserve / 1e9, unsettledReservationsUsd: 0, unsettledRequests: 0, halted: true };
  const traces = value => new Map([['trial', value]]);
  assert.equal(verifyBudget(journal, manifest, rows, traces([request, response]), budget).halted, true);
  assert.throws(() => verifyBudget([journal[0], { ...journal[1], violation: false, amount: 2026 }], manifest, rows,
    traces([request, { ...response, error: undefined, amount: 2026, estimated: false }]), budget), /METERED_RESPONSE_LIMIT_MISMATCH/u);
  assert.throws(() => verifyBudget(journal, manifest, rows,
    traces([{ ...request, inputGuard: limits.input + 1 }, response]), budget), /REQUEST_LIMIT_MISMATCH/u);
  assert.throws(() => verifyBudget(journal, manifest, rows,
    traces([{ ...request, id: 'trial:0:21' }, response]), budget), /REQUEST_LIMIT_MISMATCH/u);
  const metered = { ...response, usage: { inputTokens: 95_500, outputTokens: 3 },
    inputTokens: 95_500, outputTokens: 3, amount: 95_506, estimated: false, error: undefined };
  const later = { ...request, id: 'trial:0:2', inputTokens: 95_500, outputTokens: 3, inputGuard: 600 };
  assert.throws(() => verifyBudget(journal, manifest, rows, traces([request, metered, later]), budget), /REQUEST_LIMIT_MISMATCH/u);
  const partial = { ...response, usage: null, partialUsage: { outputTokens: 513 }, inputTokens: limits.input, outputTokens: 0 };
  assert.equal(verifyBudget(journal, manifest, rows, traces([request, partial]), budget).halted, true);
});
