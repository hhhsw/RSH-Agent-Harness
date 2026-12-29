import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspectResearchTask, renderResearchTaskContract, researchTaskPromptVersion } from '../../packages/agent/dist/index.js';
import { gradeV3 } from '../../evaluations/e2e/grader.mjs';
import { loadTasks } from '../../evaluations/e2e/tasks.mjs';
import { openMemory as openBenchmarkMemory } from '../../evaluations/e2e/memory.mjs';
import { createLab, runIsolated } from '../../evaluations/e2e/tools.mjs';
import { makeWorker } from '../../evaluations/e2e/worker.mjs';
import { apiResult, makeOpenAiTransport } from '../../evaluations/e2e/provider.mjs';

const tasks = await loadTasks();
const task = id => tasks.find(item => item.id === id);
const inspect = (spec, lab, events = lab.events) => inspectResearchTask({
  contract: spec.contract, phaseId: lab.phaseId, startedFiles: lab.startedVersions, files: lab.snapshot(),
  receipts: events.flatMap(event => event.receipt ? [event.receipt] : []),
});
const read = (lab, path) => lab.call('read_file', { path });
const write = (lab, path, value) => lab.call('write_file', { path, content: typeof value === 'string' ? value : JSON.stringify(value) });
const run = (lab, path) => lab.call('run_js', { path });
const reports = spec => JSON.parse(spec.files['papers.json']);
function routes(spec) {
  const [first, second, third] = reports(spec);
  return { kind: 'routes', sources: ['papers.json'], papers: [first, second, third],
    deltas: { p2MinusP1: second.value - first.value, p3MinusP2: third.value - second.value },
    limits: ['fine-tuning', 'training-ways', 'backbone', 'uncertainty'].map(factor => ({ factor, detail: 'Review the source limitations.' })),
    causalClaim: false };
}
const findings = { species: { 'Iris-setosa': { count: 50, meanPetalLength: 1.462, fraction: 1 / 3 } } };
const repairReport = data => ({ kind: 'iris-repair', sources: ['iris.data', 'iris-source.txt', 'iris-broken.mjs'],
  datasetDoi: '10.24432/C56C76', evidence: ['meanPetalLength', 'fraction'].map(field => ({ field, detail: 'It uses the wrong data.' })),
  findings: data });

test('T01 requires an actual current source read, typed fields and source-bound paper rows', async () => {
  const spec = task('T01').phases[0];
  const lab = createLab({ files: spec.files });
  const report = routes(spec);
  await write(lab, 'delivery.out', { ...report, causalClaim: 'false', sources: ['papers.json', 'made-up.md'] });
  const initial = inspect(spec, lab);
  assert.deepEqual(initial.issues.map(issue => issue.field), ['causalClaim', 'sources', 'sources']);
  await read(lab, 'papers.json');
  const forged = structuredClone(report);
  forged.papers[0].page++;
  await write(lab, 'delivery.out', forged);
  assert.deepEqual(inspect(spec, lab).issues.map(issue => issue.field), ['papers']);
  await write(lab, 'delivery.out', report);
  const accepted = inspect(spec, lab);
  assert.deepEqual(accepted.issues, []);
  assert.equal(accepted.artifact.file.revision, 3);
  assert.equal(accepted.sources[0].file.path, 'papers.json');
  assert.ok(accepted.declarations.every(claim => claim.artifactReceiptId === accepted.artifact.receiptId
    && claim.sources[0].receiptId === accepted.sources[0].receiptId));
  assert.doesNotMatch(renderResearchTaskContract(spec.contract), /https:\/\/|[0-9]{2}\.[0-9]{2}/u);
  await write(lab, 'extra.json', report);
  assert.match(inspect(spec, lab).issues[0].message, /仅保留一份/u);
});

test('T08 binds successful current execution, script revision, input snapshots and actual stdout', async () => {
  const spec = task('T08').phases[0];
  const lab = createLab({ files: spec.files, fault: true }, async () => ({
    ok: true, value: { stdout: JSON.stringify(findings), stderr: '' },
  }));
  for (const source of spec.contract.requiredSources) await read(lab, source);
  await write(lab, 'repair.mjs', 'console.log("run from sandbox")');
  await write(lab, 'report.json', repairReport(findings));
  assert.equal((await run(lab, 'repair.mjs')).ok, false);
  assert.match(inspect(spec, lab).issues[0].message, /successfully/u);
  assert.equal((await run(lab, 'repair.mjs')).ok, true);
  assert.deepEqual(inspect(spec, lab).issues, []);
  assert.equal(inspect(spec, lab).execution.file.path, 'repair.mjs');

  await write(lab, 'repair.mjs', 'console.log("run from sandbox")');
  assert.deepEqual(inspect(spec, lab).issues.map(issue => issue.stage), ['execution']);
  await run(lab, 'repair.mjs');
  const alternate = createLab({ files: spec.files }, async () => ({
    ok: true, value: { stdout: JSON.stringify(findings), stderr: '' },
  }));
  for (const source of spec.contract.requiredSources) await read(alternate, source);
  await write(alternate, 'repair.mjs', 'repaired program');
  await run(alternate, 'repair.mjs');
  const mismatched = structuredClone(findings);
  mismatched.species['Iris-setosa'].count -= 1;
  await write(alternate, 'report.json', repairReport(mismatched));
  assert.match(inspect(spec, alternate).issues[0].message, /must match JSON stdout/u);
  await write(alternate, 'report.json', repairReport(findings));
  assert.deepEqual(inspect(spec, alternate).issues, []);
  assert.deepEqual(inspect(spec, lab).issues, []);

  const newLab = createLab({ files: { ...lab.files }, readOnly: spec.contract.requiredSources });
  const reference = inspect(spec, newLab, lab.events);
  assert.equal(reference.execution, undefined);
  assert.equal(reference.artifact, undefined);
  assert.equal(reference.sources.length, 0);
});

test('T08 rejects an older report used as a program input and incomplete or misordered run receipts', async () => {
  const spec = task('T08').phases[0];
  const lab = createLab({ files: { ...spec.files, 'prior.json': '{}' } }, async (files, path) => {
    assert.equal(files[path], 'program reading report.json');
    const report = JSON.parse(files['report.json']);
    return { ok: true, value: { stdout: JSON.stringify(report.findings), stderr: '' } };
  });
  for (const source of spec.contract.requiredSources) await read(lab, source);
  await write(lab, 'repair.mjs', 'program reading report.json');
  await write(lab, 'report.json', { ...repairReport(findings), draft: true });
  await run(lab, 'repair.mjs');
  await write(lab, 'report.json', repairReport(findings));
  assert.equal(inspect(spec, lab).execution, undefined);
  await run(lab, 'repair.mjs');
  assert.deepEqual(inspect(spec, lab).issues, []);

  const missing = structuredClone(lab.events);
  const latest = missing.at(-1).receipt;
  latest.inputs = latest.inputs.filter(file => file.path !== 'prior.json');
  assert.equal(inspect(spec, lab, missing).execution, undefined);
  const wrongPhase = structuredClone(lab.events);
  wrongPhase.at(-1).receipt.phaseId = 'different-phase';
  assert.equal(inspect(spec, lab, wrongPhase).execution, undefined);
  const misordered = structuredClone(lab.events);
  misordered.push(...misordered.splice(-2, 1));
  assert.equal(inspect(spec, lab, misordered).execution, undefined);
});

test('public acceptance rejects duplicate JSON keys in reports and program output', async () => {
  const t01 = task('T01').phases[0];
  const literature = createLab({ files: t01.files });
  await read(literature, 'papers.json');
  await write(literature, 'report.json', '{"causalClaim":true,' + JSON.stringify(routes(t01)).slice(1));
  assert.equal(inspect(t01, literature).artifact, undefined);

  const t08 = task('T08').phases[0];
  const iris = createLab({ files: t08.files }, async () => ({
    ok: true, value: { stdout: '{"species":{},' + JSON.stringify(findings).slice(1), stderr: '' },
  }));
  for (const source of t08.contract.requiredSources) await read(iris, source);
  await write(iris, 'repair.mjs', 'program');
  await run(iris, 'repair.mjs');
  await write(iris, 'report.json', repairReport(findings));
  assert.equal(inspect(t08, iris).execution, undefined);
});

test('a pending run preserves its actual workspace snapshot across concurrent writes', async () => {
  const spec = task('T08').phases[0];
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  const lab = createLab({ files: spec.files }, async (files, path) => {
    await gate;
    assert.equal(files[path], 'original program');
    return { ok: true, value: { stdout: JSON.stringify(findings), stderr: '' } };
  });
  await write(lab, 'repair.mjs', 'original program');
  const running = lab.callWithEvent('run_js', { path: 'repair.mjs' });
  await write(lab, 'repair.mjs', 'replacement program');
  resume();
  const { event } = await running;
  assert.equal(event.receipt.file.revision, 1);
  assert.equal(event.receipt.inputs.find(item => item.path === 'repair.mjs').revision, 1);
  assert.equal(lab.snapshot().find(item => item.path === 'repair.mjs').revision, 2);
});

test('T16 revision requires new phase source receipts and checks public scope without hidden scientific values', async () => {
  const [first, continuation, revision] = task('T16').phases;
  const initialLab = createLab({ files: first.files });
  await read(initialLab, 'scores.csv');
  await read(initialLab, 'policy.json');
  const continued = createLab({ files: first.files });
  for (const path of continuation.contract.requiredSources) await read(continued, path);
  const report = { kind: 'claim-continuation', sources: ['scores.csv', 'policy.json'],
    findings: { alpha: 0.6, beta: 0.5, preferred: 'alpha' }, metric: 'loss', eligibleRows: 10, status: 'provisional' };
  await write(continued, 'report.json', report);
  assert.match(inspect(continuation, continued).issues[0].message, /policy.json/u);

  const revised = createLab({ files: { ...first.files, ...revision.files } });
  await read(revised, 'policy.json');
  await read(revised, 'revision.txt');
  await write(revised, 'revised.json', { kind: 'claim-revision', sources: ['scores.csv', 'policy.json', 'revision.txt'],
    findings: { alpha: 0.1, beta: 0.2, preferred: 'beta' }, previousPreferred: 'alpha', withdrawn: true, changedRows: ['x'] });
  assert.deepEqual(inspect(revision, revised, [...initialLab.events, ...revised.events]).issues.map(issue => issue.message),
    ['read the current version of scores.csv']);
  await read(revised, 'scores.csv');
  assert.deepEqual(inspect(revision, revised).issues, []);
});

const reply = (content, finish = 'stop') => ({ finish, message: { role: 'assistant', content } });
const toolsReply = (...tools) => ({ finish: 'tool_calls', message: { role: 'assistant', content: null,
  tool_calls: tools.map(([id, name, args]) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })),
} });
const openMemory = async () => ({ recall: async () => ({}), retain: async () => ({}), async close() {} });

async function workerCase(t, complete, phaseSpec, arm = 'B', memory = openMemory, record = () => {}) {
  const directory = await mkdtemp(join(tmpdir(), 'research-contract-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const previous = process.cwd();
  process.chdir(directory);
  const worker = makeWorker({ createLab, openMemory: memory, complete, report: record });
  try { return await worker.phase({ spec: phaseSpec, phase: 0, arm, files: phaseSpec.files, readOnly: Object.keys(phaseSpec.files) }); }
  finally {
    await worker.close();
    process.chdir(previous);
  }
}

test('all 31 phase renders define the actual fields on the JSON root', () => {
  const phases = tasks.flatMap(task => task.phases);
  assert.equal(phases.length, 31);
  for (const { contract } of phases) {
    const prompt = renderResearchTaskContract(contract);
    assert.ok(prompt.startsWith(contract.goal));
    assert.ok(prompt.includes('顶层 "kind" 的固定值为 ' + JSON.stringify(contract.report.kind)));
    assert.match(prompt, /顶层 "sources" 是本阶段实际读取并用于核对的文件原名数组/u);
    assert.match(prompt, /业务字段直接放在 JSON 根对象/u);
    assert.match(prompt, /报告无需填写回执 ID/u);
    const schema = JSON.parse(prompt.split('\n\n').at(-1));
    assert.equal(schema.report, undefined);
    assert.deepEqual(schema.reportSchema.fields, { ...contract.report.fields,
      kind: { type: 'string', enum: [contract.report.kind] },
      sources: { type: 'array', items: { type: 'string' }, requiredValues: contract.requiredSources } });
  }
});

function mockWire(respond, captured) {
  const transport = makeOpenAiTransport({ endpoint: 'https://research-contract.invalid', apiKey: 'mock-key', model: 'mock',
    async fetchImpl(_url, options) {
      const body = JSON.parse(options.body);
      captured.push(body);
      const { message, finish } = respond(body);
      return new Response(JSON.stringify({ choices: [{ message, finish_reason: finish }],
        usage: { prompt_tokens: 120, completion_tokens: 24 } }));
    } });
  return async (messages, tools) => apiResult(await transport({ messages, tools, maxTokens: 4096 }), tools);
}

test('mock provider receives the same serialized public contract and tools from A through D', async t => {
  for (const task of tasks) {
    for (const spec of task.phases) {
      const requests = [];
      for (const arm of ['A', 'B', 'C', 'D']) {
        const traces = [];
        const result = await workerCase(t, mockWire(() => reply('', 'length'), requests), spec, arm, openMemory,
          event => traces.push(event));
        assert.equal(result.status, 'truncated');
        assert.equal(result.contractPromptVersion, researchTaskPromptVersion);
        assert.equal(traces.find(event => event.type === 'phase_prompt').contractPromptVersion, researchTaskPromptVersion);
      }
      const inputs = requests.map(body => body.messages.find(message => message.role === 'user').content);
      assert.deepEqual(inputs, Array(4).fill(renderResearchTaskContract(spec.contract)));
      assert.deepEqual(requests.map(body => body.tools), Array(4).fill(requests[0].tools));
    }
  }
});

test('a T01 draft missing both root fields gets an in-place repair with committed batch receipts', async t => {
  const spec = task('T01').phases[0];
  const draft = routes(spec);
  delete draft.kind;
  delete draft.sources;
  const requests = [];
  const events = [];
  const complete = mockWire(() => {
    switch (requests.length) {
      case 1: return toolsReply(
        ['read-source', 'read_file', { path: 'papers.json' }],
        ['write-report', 'write_file', { path: 'paper-draft.json', content: JSON.stringify(draft) }]);
      case 2: return reply('The report has been written.');
      case 3: return toolsReply(
        ['write-report', 'write_file', { path: 'paper-draft.json', content: JSON.stringify(routes(spec)) }]);
      default: return reply('The corrected report is paper-draft.json.');
    }
  }, requests);
  const result = await workerCase(t, complete, spec, 'B', openMemory, event => events.push(event));
  assert.equal(result.status, 'completed');
  const corrections = requests[2].messages.map(message => message.content).join('\n');
  assert.match(corrections, /修正现有文件 paper-draft\.json 的顶层 "kind"，固定值为 "routes"/u);
  assert.match(corrections, /文件 paper-draft\.json 的顶层 "sources" 填为实际读取的文件原名数组/u);
  assert.match(corrections, /业务字段直接放在 JSON 根对象/u);
  assert.match(corrections, /报告无需填写回执 ID/u);
  const beforeCandidate = requests[1].messages;
  assert.deepEqual(beforeCandidate.find(message => message.tool_calls).tool_calls.map(call => call.id), ['read-source', 'write-report']);
  assert.deepEqual(beforeCandidate.filter(message => message.role === 'tool').map(message => message.tool_call_id),
    ['read-source', 'write-report']);
  const receipts = events.filter(event => event.type === 'tool_receipt');
  assert.equal(receipts[0].callNodeId, receipts[1].callNodeId);
  assert.notEqual(receipts[1].callNodeId, receipts[2].callNodeId);
  assert.equal(receipts[1].callId, receipts[2].callId);
  assert.equal(result.contractReview.artifact.receiptId, receipts[2].event.receipt.id);
  assert.equal(result.contractReview.sources[0].receiptId, receipts[0].event.receipt.id);
  const score = await gradeV3(task('T01'), { phases: [result] });
  assert.equal(score.passed, true, JSON.stringify(score.checks));
});

test('memory retains a normally stopped candidate and rejects the same JSON when truncated', async t => {
  const spec = task('T01').phases[0];
  for (const finish of ['stop', 'length']) {
    let calls = 0;
    const result = await workerCase(t, async (_messages, _tools, purpose) => {
      if (purpose === 'memory-extraction') {
        return reply(JSON.stringify({ candidates: [{ text: 'Matching and prototypical networks use different comparisons.',
          type: 'finding', confidence: 'inferred', sourceIds: ['file:papers.json'] }] }), finish);
      }
      if (++calls === 1) return toolsReply(
        ['source', 'read_file', { path: 'papers.json' }],
        ['report', 'write_file', { path: 'report.json', content: JSON.stringify(routes(spec)) }]);
      return reply('Report is complete.\nMEMORY: Consider the observed differences.');
    }, spec, 'D', openBenchmarkMemory);
    assert.equal(result.status, 'completed');
    const retained = result.memory.find(event => event.name === 'memory.retain');
    assert.equal(retained.extractionCalls, 1);
    assert.equal(retained.status === 'completed', finish === 'stop');
    assert.equal(retained.receipts.length, Number(finish === 'stop'));
  }
});

test('memory feedback receives only the public-accepted report from baseline A', async t => {
  const spec = task('T01').phases[0];
  for (const valid of [false, true]) {
    let feedbackCount = 0;
    let calls = 0;
    const memory = async () => ({
      ...await openMemory(),
      async feedback({ kind, acceptedReport }) {
        feedbackCount++;
        assert.equal(kind, 'routes');
        assert.equal(acceptedReport.path, 'report.json');
        assert.equal(acceptedReport.revision, 1);
        return { events: [] };
      },
    });
    const result = await workerCase(t, async () => {
      if (++calls === 1) {
        const report = routes(spec);
        if (!valid) report.causalClaim = 'false';
        return toolsReply(['source', 'read_file', { path: 'papers.json' }],
          ['report', 'write_file', { path: 'report.json', content: JSON.stringify(report) }]);
      }
      return reply('Complete.');
    }, spec, 'A', memory);
    assert.equal(result.status, 'completed');
    assert.equal(feedbackCount, Number(valid));
  }
});

test('SDK emits a bounded, field-specific repair and accepts only a real final response', async t => {
  const spec = task('T01').phases[0];
  const report = routes(spec);
  let calls = 0;
  const result = await workerCase(t, async messages => {
    switch (++calls) {
      case 1: return toolsReply(['initial', 'write_file', { path: 'delivery.out', content: JSON.stringify(report) }]);
      case 2: return reply('Premature final.');
      case 3:
        assert.match(JSON.stringify(messages), /read the current version of papers.json/u);
        return toolsReply(['read', 'read_file', { path: 'papers.json' }]);
      default:
        assert.match(JSON.stringify(messages), /artifacts meet the public checks/u);
        return reply('Delivery is in delivery.out.');
    }
  }, spec);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.terminal, { finish: 'stop', normal: true });
  assert.equal(result.answer, 'Delivery is in delivery.out.');
  assert.deepEqual(result.contractReview.issues, []);
  assert.equal(result.harnessEvents.filter(event => event.type === 'research_review' && event.repair).length, 1);
  assert.equal(calls, 4);
});

test('SDK refusal after one repair does not manufacture a successful terminal answer', async t => {
  const spec = task('T01').phases[0];
  let calls = 0;
  const result = await workerCase(t, async () => {
    if (++calls === 1) return toolsReply(['initial', 'write_file', { path: 'delivery.json', content: JSON.stringify(routes(spec)) }]);
    return reply('Trust me, done.');
  }, spec);
  assert.equal(calls, 3);
  assert.equal(result.status, 'incomplete');
  assert.equal(result.error, 'RESEARCH_TASK_PARTIAL');
  assert.equal(result.answer, '');
  assert.deepEqual(result.terminal, { finish: 'stop', normal: false });
});

test('SDK committed progress identifies repeated operations and reserves a genuine final request', async t => {
  const sample = task('T01').phases[0];
  const spec = { ...sample, contract: { ...sample.contract, budget: { maxRounds: 6, maxToolCalls: 48 } } };
  let calls = 0;
  const result = await workerCase(t, async (messages, tools, purpose) => {
    if (++calls < 6) {
      if (calls === 4) assert.match(JSON.stringify(messages), /did not add verification progress/u);
      if (calls === 5) assert.match(JSON.stringify(messages), /final response opportunity/u);
      return toolsReply(['read-' + calls, 'read_file', { path: 'papers.json' }]);
    }
    assert.deepEqual(tools, []);
    assert.equal(purpose, 'closing');
    return reply('Budget expired before I wrote the report.');
  }, spec);
  assert.equal(calls, 6);
  assert.equal(result.status, 'incomplete');
  assert.equal(result.error, 'RESEARCH_TASK_BLOCKED');
  assert.ok(result.harnessEvents.some(event => event.type === 'research_progress' && event.unchangedBatches >= 2));
});

test('real Docker publishes a current T08 execution receipt', { skip: process.env.RSH_E2E_DOCKER_TEST !== '1' }, async () => {
  const spec = task('T08').phases[0];
  const lab = createLab({ files: spec.files, fault: true }, runIsolated);
  for (const path of spec.contract.requiredSources) await read(lab, path);
  await write(lab, 'repair.mjs', `import { readFileSync } from 'node:fs';
    const rows = readFileSync('iris.data', 'utf8').trim().split('\\n').map(row => row.split(','));
    const species = {};
    for (const row of rows) {
      const group = species[row[4]] ??= { count: 0, sum: 0 };
      group.count++;
      group.sum += Number(row[2]);
    }
    for (const group of Object.values(species)) {
      group.meanPetalLength = group.sum / group.count;
      group.fraction = group.count / rows.length;
      delete group.sum;
    }
    console.log(JSON.stringify({ species }));
  `);
  assert.match((await run(lab, 'repair.mjs')).error, /injected transient/u);
  const executed = await run(lab, 'repair.mjs');
  assert.equal(executed.ok, true, executed.error);
  await write(lab, 'report.json', repairReport(JSON.parse(executed.value.stdout)));
  assert.deepEqual(inspect(spec, lab).issues, []);
});
