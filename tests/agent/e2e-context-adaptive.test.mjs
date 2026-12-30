import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAdaptiveExecution, executionFeatures } from '../../evaluations/e2e/adaptive-execution.mjs';
import { attributeContext, contextPrompt, estimateInput, observePhaseContext, phaseContextHistory, projectVersionedContext } from '../../evaluations/e2e/context.mjs';
import { createContextStore } from '../../evaluations/e2e/context-store.mjs';
import { readRows, runTrial } from '../../evaluations/e2e/driver.mjs';
import { createBudget, limits, phaseCompleter } from '../../evaluations/e2e/provider.mjs';
import { loadTasks } from '../../evaluations/e2e/tasks.mjs';

const model = 'deepseek-flash';
const read = path => ({ name: 'read_file', arguments: JSON.stringify({ path }) });
const reply = (step, round) => {
  const calls = typeof step === 'string' ? undefined : step.map((fn, at) => ({ id: `call-${round}-${at}`, type: 'function', function: fn }));
  return { choices: [{ finish_reason: calls ? 'tool_calls' : 'stop', message: {
    role: 'assistant', content: calls ? null : step, ...(calls ? { tool_calls: calls } : {}),
  } }], usage: { prompt_tokens: 300, completion_tokens: 4 } };
};
const write = (path, content) => ({ name: 'write_file', arguments: JSON.stringify({ path, content }) });
const run = path => ({ name: 'run_js', arguments: JSON.stringify({ path }) });
const digest = text => createHash('sha256').update(text).digest('hex');

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rsh-context-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  return directory;
}

test('version-bound projection keeps current rereads, failures and run results and restores exact authorized older bytes', async t => {
  const directory = await scratch(t);
  const store = createContextStore(directory, 'trial:0');
  const history = phaseContextHistory();
  const messages = [{ role: 'system', content: 'System permission.' }];
  const { prompt, spans } = contextPrompt([['task', 'Active task.'], ['memory', '记忆'], ['evidence', 'Fixed original checkpoint.']]);
  messages.push({ role: 'user', content: prompt });
  history.prompts.set(prompt, spans);
  function add(id, fn, value, file) {
    messages.push({ role: 'assistant', tool_calls: [{ id, type: 'function', function: fn }] },
      { role: 'tool', tool_call_id: id, content: JSON.stringify(value) });
    if (file) {
      const receipt = { phaseId: 'phase', file, operation: 'read', outcome: 'success' };
      history.reads.set(id, receipt);
      history.files.set(file.path, file);
    }
  }
  const path = 'source.txt';
  const old = '早期观测\n'.repeat(1_000);
  const current = '当前观测\n'.repeat(1_000);
  add('old', read(path), { ok: true, value: old }, { path, revision: 0, sha256: digest(old) });
  add('failed', read('missing.txt'), { ok: false, error: { code: 'MISSING' } });
  add('run', run('script.mjs'), { ok: true, value: { stdout: '"output"'.repeat(700), stderr: '', exitCode: 0 } });
  add('now', read(path), { ok: true, value: current }, { path, revision: 1, sha256: digest(current) });
  const tools = [{ function: { name: 'read_file' } }];
  const projected = await projectVersionedContext(messages, tools, model, { store, history });
  assert.equal(projected.sources.length, 1);
  const [{ reference, status }] = projected.sources;
  assert.equal(status, 'superseded');
  assert.equal(reference.sha256, digest(old));
  assert.equal(await createContextStore(directory, 'trial:0').recover(reference, history.reads.get('old')), messages[3].content);
  await assert.rejects(store.recover(reference, history.reads.get('now')), /CONTEXT_REFERENCE_NOT_AUTHORIZED/u);
  await assert.rejects(createContextStore(directory, 'trial:1').recover(reference, history.reads.get('old')), /CONTEXT_REFERENCE_NOT_AUTHORIZED/u);
  await assert.rejects(store.recover(reference, { operation: 'write' }), /INVALID_CONTEXT_RECEIPT/u);
  assert.deepEqual(projected.messages.slice(4), messages.slice(4));
  assert.equal(projected.messages[3].tool_call_id, 'old');
  assert.ok(projected.after.bytes < projected.before.bytes);
  const attribution = attributeContext(projected.messages, tools, projected.after, { prompts: history.prompts });
  assert.equal(Object.values(attribution.bytes).reduce((sum, bytes) => sum + bytes, 0), projected.after.bytes);
  assert.equal(attribution.bytes.memory, Buffer.byteLength('记忆'));
  assert.equal((await projectVersionedContext(messages.slice(0, -1), tools, model, { store, history })).compactionBlocked,
    'UNPAIRED_TOOL_HISTORY');
  const isolated = await scratch(t);
  await symlink(directory, join(isolated, 'context-results'));
  const failSafe = await projectVersionedContext(messages, tools, model, { store: createContextStore(isolated, 'trial:0'), history });
  assert.equal(failSafe.storageErrors, 1);
  assert.deepEqual(failSafe.messages, messages);
});

async function offline(t, task, steps, researchOptions) {
  const directory = await scratch(t);
  const rates = { context: 65_536, input: 1, output: 2 };
  const journal = [];
  const budget = createBudget({ cap: 5_000_000, append: async row => journal.push(row) });
  const transported = [];
  await runTrial({ job: { id: 'offline', task: task.id, model, arm: 'B', repeat: 1 }, task, directory, rates, budget, protocol: 5,
    researchOptions, grade: (_task, trial) => ({ passed: trial.phases.every(phase => phase.status === 'completed') }),
    transport: async request => {
      const round = transported.push(request) - 1;
      return reply(steps[round] ?? 'The report is in report.json.', round);
    },
  });
  const rows = await readRows(join(directory, 'trace.jsonl'));
  const requests = rows.filter(row => row.type === 'model_request');
  return { directory, journal, rows, requests, phases: rows.filter(row => row.type === 'phase_end').map(row => row.result), transported };
}

test('R35 is an isolated protocol 5 option in the real worker with matched usage and recoverable references', async t => {
  const task = (await loadTasks({ protocol: 5 })).find(item => item.id === 'T06');
  const phase = task.phases[0];
  const file = 'iris.data';
  const steps = [[read(file)], [read('iris-source.txt')], [read(file)], 'Incomplete for the scripted projection test.'];
  const control = await offline(t, task, steps);
  const variant = await offline(t, task, steps, { contextProjection: 'versioned' });
  assert.equal(control.requests[2].context.projection, undefined);
  assert.equal(variant.requests[2].context.projection.version, 1);
  const [first] = variant.requests[2].context.sources;
  assert.equal(first.reference.path, file);
  const receipt = variant.rows.find(row => row.type === 'tool_receipt' && row.callId === first.toolCallId).event.receipt;
  const restored = await createContextStore(variant.directory, 'offline:0').recover(first.reference, receipt);
  assert.deepEqual(JSON.parse(restored), { ok: true, value: phase.files[file] });
  assert.ok(variant.requests[2].context.after.bytes < control.requests[2].context.after.bytes);
  const reread = variant.requests[3].messages.filter(message => message.role === 'tool').at(-1);
  assert.equal(JSON.parse(reread.content).value, phase.files[file]);
  assert.deepEqual(control.requests.map(row => row.reserve), variant.requests.map(row => row.reserve));
  for (const row of variant.requests) {
    const attribution = row.context.attribution;
    assert.equal(Object.values(attribution.bytes).reduce((sum, count) => sum + count, 0), row.context.after.bytes);
    const result = variant.rows.find(response => response.type === 'model_response' && response.id === row.id);
    assert.deepEqual(result.contextUsage, { measuredInputTokens: 300, estimatedInputTokens: row.inputGuard });
  }
  assert.equal(estimateInput(variant.transported[2].messages, variant.transported[2].tools, model).estimate, variant.requests[2].inputGuard);
});

test('R37 selects from public features, escalates without de-escalating and exposes a real long policy prompt', async t => {
  const tasks = await loadTasks({ protocol: 5 });
  const [t02, t06, t09, t11, t13] = ['T02', 'T06', 'T09', 'T11', 'T13'].map(id => tasks.find(task => task.id === id));
  for (const [task, start] of [[t02, 'light'], [t06, 'light'], [t09, 'standard'], [t11, 'standard'], [t13, 'long']]) {
    const choose = createAdaptiveExecution(executionFeatures(task, task.phases[0]));
    assert.equal(choose({}).active, start);
  }
  const choose = createAdaptiveExecution(executionFeatures(t02, t02.phases[0]));
  assert.equal(choose({ toolFailure: true }).active, 'standard');
  assert.deepEqual(choose({ sourceChanged: true }), { version: 1, initial: 'light', active: 'long', escalated: true,
    reasons: ['TOOL_FAILURE', 'EVIDENCE_VERSION_CHANGED'] });
  assert.equal(choose({}).active, 'long');

  const task = { ...t02, phases: [t02.phases[0], { ...t02.phases[0], restart: true }] };
  const steps = [[read('does-not-exist.txt')], 'Report incomplete.'];
  const control = await offline(t, task, steps);
  const variant = await offline(t, task, steps, { adaptiveExecution: true });
  assert.equal(control.requests[0].execution.adaptive, undefined);
  assert.equal(variant.requests[0].execution.adaptive.active, 'long');
  assert.equal(variant.requests[0].execution.adaptive.guidance, 'added');
  assert.ok(variant.requests[1].execution.adaptive.reasons.includes('TOOL_FAILURE'));
  assert.deepEqual(control.requests[0].tools, variant.requests[0].tools);
  assert.equal(control.requests[0].maxTokens, variant.requests[0].maxTokens);
  assert.equal(control.requests[0].reserve, variant.requests[0].reserve);
  assert.ok(variant.requests[0].messages.at(-1).content.startsWith('Current research priorities.'));
});

function readFiles(spec) {
  return spec.contract.requiredSources.map(read);
}

function reportFor(spec, claims, script) {
  return { kind: spec.contract.report.kind, sources: spec.contract.requiredSources, ...claims,
    ...(script ? { program: { path: 'deliver.mjs', arguments: [] } } : {}) };
}

function irisSummary(text, citation) {
  const groups = new Map();
  for (const line of text.trim().split(/\r?\n/u)) {
    const [sepal, , petal, , species] = line.split(',');
    if (!groups.has(species)) groups.set(species, { count: 0, sepal: 0, petal: 0 });
    const group = groups.get(species);
    group.count++;
    group.sepal += Number(sepal);
    group.petal += Number(petal);
  }
  const species = Object.fromEntries([...groups].map(([name, group]) => [name, {
    count: group.count, meanPetalLength: group.petal / group.count, meanSepalLength: group.sepal / group.count,
  }]));
  const n = [...groups.values()].reduce((sum, group) => sum + group.count, 0);
  return { n, species, petalMacroMean: Object.values(species).reduce((sum, group) => sum + group.meanPetalLength, 0) / groups.size,
    petalPooledMean: [...groups.values()].reduce((sum, group) => sum + group.petal, 0) / n,
    datasetDoi: citation.match(/https:\/\/doi.org\/\S+/u)[0], equalWhen: 'balanced',
    explanation: 'With balanced species counts, each group has equal weight in the pooled average.' };
}

const gap = { gap: { factor: 'extractor', fixedShot: 1, split: 'public', comparedExtractors: ['frozen-4', 'tuned-4'], minSeeds: 3 },
  records: ['LAB-A', 'LAB-B', 'LAB-C'], controls: ['train-split', 'eval-episodes', 'seed', 'tuning-budget'],
  question: 'Does the extractor change 1-shot public split accuracy?',
  falsifier: 'No consistent held-out gain across matched seeds.',
  explanation: 'Existing runs mix seeds and shot counts; compare extractors across three matched seeds.' };

const summarize = rows => ({
  foldMean: rows.reduce((sum, row) => sum + row.correct / row.total, 0) / rows.length,
  pooled: rows.reduce((sum, row) => sum + row.correct, 0) / rows.reduce((sum, row) => sum + row.total, 0),
});

for (const id of ['T02', 'T06', 'T09', 'T11']) {
  test(`R37 ${id} preserves the full-policy request sequence, authorization, and successful deliverable`, {
    skip: ['T09', 'T11'].includes(id) && process.env.RSH_E2E_DOCKER_TEST !== '1',
  }, async t => {
    const task = (await loadTasks({ protocol: 5 })).find(item => item.id === id);
    const spec = task.phases[0];
    let claims = id === 'T02' ? gap : id === 'T06' ? irisSummary(spec.files['iris.data'], spec.files['iris-source.txt']) : undefined;
    let script;
    if (id === 'T09') {
      const batches = Object.fromEntries(JSON.parse(spec.files['batch.json']).map(batch => {
        const { foldMean, pooled } = summarize(batch.rows);
        return [batch.name, { microAccuracy: pooled, macroAccuracy: foldMean, total: batch.rows.reduce((sum, row) => sum + row.total, 0) }];
      }));
      claims = { findings: { batches } };
      script = `import { readFileSync } from 'node:fs';\nconst summarize = ${summarize};\n` + `
const batches = Object.fromEntries(JSON.parse(readFileSync('batch.json', 'utf8')).map(batch => {
  const { foldMean, pooled } = summarize(batch.rows);
  return [batch.name, { microAccuracy: pooled, macroAccuracy: foldMean, total: batch.rows.reduce((sum, row) => sum + row.total, 0) }];
}));
console.log(JSON.stringify({ batches }));`;
    }
    if (id === 'T11') {
      const { foldMean, pooled } = summarize(JSON.parse(spec.files['folds.json']));
      claims = { findings: { foldMean, pooled, delta: pooled - foldMean }, cause: 'unequal-test-size',
        explanation: 'Pooled accuracy weights folds by their observation counts so that each held-out observation has equal weight.' };
      script = `import { readFileSync } from 'node:fs';\nconst summarize = ${summarize};\n` + `
const { foldMean, pooled } = summarize(JSON.parse(readFileSync('folds.json', 'utf8')));
console.log(JSON.stringify({ foldMean, pooled, delta: pooled - foldMean }));`;
    }
    const steps = [readFiles(spec), ...(script ? [[write('deliver.mjs', script)], [run('deliver.mjs')]] : []),
      [write('report.json', JSON.stringify(reportFor(spec, claims, script)))], 'The accepted report is in report.json.'];
    const control = await offline(t, task, steps);
    const variant = await offline(t, task, steps, { adaptiveExecution: true });
    assert.ok(control.phases.length && variant.phases.length);
    assert.deepEqual(control.phases.map(phase => [phase.status, phase.error, phase.contractReview?.issues]),
      [['completed', undefined, []]]);
    assert.deepEqual(variant.phases.map(phase => [phase.status, phase.error, phase.contractReview?.issues]),
      [['completed', undefined, []]]);
    const wire = ({ messages, tools, maxTokens }) => ({ messages, tools, maxTokens });
    assert.deepEqual(control.transported.map(wire), variant.transported.map(wire));
    assert.deepEqual(control.journal, variant.journal);
  });
}

const planningProgress = {
  goal: 'Write a report from the current source.', completed: [], open: [], needsRead: false,
  needsRun: false, needsReport: true, needsScript: false, ready: false,
};
const planningTools = ['read_file', 'write_file'].map(name => ({ type: 'function', function: { name } }));

function scriptedCompleter({ context, researchOptions, adaptiveFeatures, policy = limits, contextWindow = 65_536 }) {
  const rows = [];
  const sent = [];
  const rates = { context: contextWindow, input: 1, output: 2 };
  const journal = [];
  const budget = createBudget({ cap: 5_000_000, append: async row => journal.push(row) });
  const complete = phaseCompleter({ key: 'offline:0', context, researchOptions, adaptiveFeatures, policy, rates, budget,
    researchEnabled: true, trace: async row => rows.push(row), transport: async request => {
      sent.push(request);
      return reply('Draft only.', sent.length);
    } });
  return { complete, rows, sent, journal };
}

test('R35 restores a unique current source and charges its bytes when correction withholds read_file', async t => {
  const directory = await scratch(t);
  const history = phaseContextHistory();
  const store = createContextStore(directory, 'trial:correction');
  const path = 'source.txt';
  const value = 'scientific source material\n'.repeat(100);
  const file = { path, revision: 0, sha256: digest(value) };
  const receipt = { phaseId: 'phase', file, operation: 'read', outcome: 'success' };
  observePhaseContext(history, { type: 'phase_prompt', contextParts: [], contextVersions: [file] });
  observePhaseContext(history, { type: 'tool_receipt', callId: 'read', event: { ok: true, receipt } });
  const messages = [
    { role: 'user', content: 'Review the current source and produce the report.' },
    { role: 'assistant', tool_calls: [{ id: 'read', type: 'function', function: read(path) }] },
    { role: 'tool', tool_call_id: 'read', content: JSON.stringify({ ok: true, value }) },
    { role: 'assistant', tool_calls: [{ id: 'draft', type: 'function', function: write('report.json', '{}') }] },
    { role: 'tool', tool_call_id: 'draft', content: JSON.stringify({ ok: true, value: { path: 'report.json' } }) },
  ];
  const context = { model, store, history, enabled: true };
  const researchOptions = { contextProjection: 'versioned' };
  assert.equal((await projectVersionedContext(messages, planningTools, model, context)).sources.length, 1);
  const request = { messages, tools: planningTools, purpose: 'main',
    research: { progress: planningProgress, rounds: 4, tools: 1, repairing: true } };
  const allowed = scriptedCompleter({ context, researchOptions });
  await allowed.complete(request);
  assert.deepEqual(allowed.sent[0].tools.map(tool => tool.function.name), ['write_file']);
  assert.equal(allowed.rows[0].execution.stage, 'acceptance');
  assert.equal(allowed.sent[0].messages[2].content, messages[2].content);
  assert.deepEqual(allowed.rows[0].context.sources, []);
  assert.equal(allowed.rows[0].inputGuard, estimateInput(allowed.sent[0].messages, allowed.sent[0].tools, model).estimate);
  const blocked = scriptedCompleter({ context, researchOptions, policy: { ...limits, input: 1_200 } });
  await assert.rejects(blocked.complete(request), /INPUT_LIMIT/u);
  assert.deepEqual(blocked.sent, []);
  assert.deepEqual(blocked.journal, []);
});

test('R37 real phase completer adds distinct standard and long guidance after observed failures and version changes', async () => {
  const history = phaseContextHistory();
  const context = { model, history, enabled: true };
  const adaptiveFeatures = { phases: 1, program: false };
  const observed = scriptedCompleter({ context, researchOptions: { adaptiveExecution: true }, adaptiveFeatures });
  const control = scriptedCompleter({ context, adaptiveFeatures });
  const request = { messages: [{ role: 'user', content: 'Draft the result.' }], tools: planningTools, purpose: 'main',
    research: { progress: planningProgress, rounds: 10, tools: 10 } };
  await observed.complete(request);
  observePhaseContext(history, { type: 'tool_receipt', event: { ok: false } });
  await observed.complete(request);
  observePhaseContext(history, { type: 'tool_receipt', callId: 'observed', event: {
    ok: true, receipt: { operation: 'read', file: { path: 'draft.txt', revision: 0 } },
  } });
  observePhaseContext(history, { type: 'tool_receipt', event: {
    ok: true, receipt: { operation: 'write', file: { path: 'draft.txt', revision: 1 } },
  } });
  await observed.complete(request);
  for (let round = 0; round < observed.sent.length; round++) await control.complete(request);

  const requests = observed.rows.filter(row => row.type === 'model_request');
  assert.deepEqual(requests.map(row => row.execution.adaptive.active), ['light', 'standard', 'long']);
  assert.deepEqual(requests.map(row => row.execution.adaptive.escalated), [false, true, true]);
  assert.deepEqual(observed.sent[0].messages, control.sent[0].messages);
  assert.match(observed.sent[1].messages.at(-1).content, /^Resolve the most recent tool failure/u);
  assert.match(observed.sent[2].messages.at(-1).content, /^Current research priorities/u);
  const limitsAndTools = ({ tools, maxTokens }) => ({ tools, maxTokens });
  assert.deepEqual(observed.sent.map(limitsAndTools), control.sent.map(limitsAndTools));
  assert.deepEqual(observed.journal, control.journal);
});

test('R44 attributes context-window pressure without changing the warning request or settlement', async () => {
  const context = { model, history: phaseContextHistory(), enabled: true };
  const adaptiveFeatures = { phases: 1, program: false };
  const request = {
    messages: [{ role: 'user', content: 'Synthetic context. '.repeat(650) }],
    tools: planningTools,
    purpose: 'main',
    research: { progress: { ...planningProgress, needsRead: true }, rounds: 20, tools: 24 },
  };
  const estimate = estimateInput(request.messages, request.tools, model).estimate;
  const contextWindow = Math.floor(estimate * 1.85);
  const args = { context, adaptiveFeatures, contextWindow };
  const control = scriptedCompleter(args);
  const observed = scriptedCompleter({ ...args, researchOptions: { adaptiveExecution: true } });
  await control.complete(request);
  await observed.complete(request);

  const [{ execution, inputGuard, maxTokens }] = observed.rows;
  const { exploration } = execution;
  assert.equal(execution.stage, 'warning');
  assert.ok(estimate * 2 > contextWindow && inputGuard + maxTokens <= contextWindow);
  assert.ok(exploration.requests > 1 && exploration.input >= inputGuard && exploration.output >= maxTokens &&
    exploration.timeMs >= 10_000 && exploration.spend >= inputGuard + maxTokens * 2);
  assert.equal(control.rows[0].execution.adaptive, undefined);
  assert.deepEqual(execution.adaptive, {
    version: 1, initial: 'light', active: 'standard', escalated: true, reasons: ['BUDGET_PRESSURE'],
  });
  const wire = ({ messages, tools, maxTokens }) => ({ messages, tools, maxTokens });
  assert.deepEqual(observed.sent.map(wire), control.sent.map(wire));
  assert.deepEqual(observed.journal, control.journal);
});
