import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runTrial, readRows, digest } from '../../evaluations/e2e/driver.mjs';
import { valueProjection } from '../../evaluations/e2e/memory-value.mjs';
import { openMemory } from '../../evaluations/e2e/memory.mjs';
import { inspectResearchTask } from '../../packages/agent/dist/index.js';
import { createBudget } from '../../evaluations/e2e/provider.mjs';
import { createLab } from '../../evaluations/e2e/tools.mjs';

const method = 'Measure accuracy over adjudicated examples only.';
const obsolete = 'Alpha achieved accuracy of 0.75 in the original cohort.';
const methodPath = 'method.json';
const resultsPath = 'results.json';
const initial = {
  [methodPath]: JSON.stringify({ method }),
  [resultsPath]: JSON.stringify({ alpha: 0.75, beta: 0.50 }),
};
const revised = { ...initial, [resultsPath]: JSON.stringify({ alpha: 0.50, beta: 0.75 }) };
const history = { 'history.json': JSON.stringify({ archived: obsolete }) };

async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rsh-e2e-value-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function seed(root, arm, files = initial) {
  const memory = await openMemory({ arm, directory: join(root, 'memory'), governed: true,
    complete: async (messages, tools) => {
      assert.deepEqual(tools, []);
      const input = JSON.parse(messages.at(-1).content);
      const [text, path] = input.instruction === method ? [method, methodPath] : [obsolete, resultsPath];
      return { content: JSON.stringify({ candidates: [{ text, type: 'method', confidence: 'inferred', sourceIds: ['file:' + path] }] }) };
    } });
  try {
    for (const [path, answer] of [[methodPath, method], [resultsPath, obsolete]]) {
      const { files: labFiles, call, events } = createLab({ files });
      await call('read_file', { path });
      const opportunity = memory.opportunity({ phase: 'seed-' + path, files: labFiles, hasNextPhase: true });
      const result = await memory.retain({ phase: 'seed-' + path, files: labFiles, events, opportunity, answer: 'MEMORY: ' + answer });
      const retained = result.events.find(event => event.name === 'memory.retain');
      assert.equal(retained.decision ?? retained.receipts[0]?.decision, 'committed', JSON.stringify(result));
    }
  } finally { await memory.close(); }
}

const offers = response => response.events.find(event => event.name === 'memory.recall').offers;
test('prelabelled current/stale entries, source revisions and history availability are isolated across C/D and all routes', async t => {
  const matrix = [];
  for (const arm of ['C', 'D']) {
    for (const mode of ['direct', 'reference', 'on-demand', 'auto']) {
      for (const changed of [false, true]) {
        for (const historical of [false, true]) {
          const root = await workspace(t);
          const available = historical ? { ...history } : {};
          await seed(root, arm, { ...initial, ...available });
          const memory = await openMemory({ arm, directory: join(root, 'memory'), governed: true, memoryValue: mode });
          const { files, call } = createLab({ files: { ...(changed ? revised : initial), ...available } });
          try {
            const recall = await memory.recall({ phase: 1, files, query: 'Current accuracy', canRead: true, requiredSources: [methodPath] });
            const presented = offers(recall);
            assert.equal(presented.length, changed ? 1 : 2);
            assert.ok(presented.some(offer => offer.sourcePaths.includes(methodPath)));
            assert.equal(presented.some(offer => offer.sourcePaths.includes(resultsPath)), !changed);
            if (changed) assert.ok(!recall.text.includes(obsolete));
            assert.equal((await call('read_file', { path: 'history.json' })).ok, historical);
            for (const offer of presented) {
              if (mode === 'direct') assert.ok(recall.text.includes(offer.sourcePaths.includes(methodPath) ? method : obsolete));
              if (mode === 'reference' || mode === 'on-demand') assert.ok(!recall.text.includes(method) && !recall.text.includes(obsolete));
              if (offer.handle) {
                assert.equal(memory.retrieve('memory:fake', files).reason, 'unissued');
                const updated = { ...files, [offer.sourcePaths[0]]: 'changed again' };
                assert.equal(memory.retrieve(offer.handle, updated).reason, 'evidence-not-current');
                assert.equal(memory.retrieve(offer.handle, files).ok, true);
                assert.equal(memory.retrieve(offer.handle, files).reason, 'already-retrieved');
              }
            }
            matrix.push({ arm, mode, changed, historical, presented: presented.length });
          } finally { await memory.close(); }
        }
      }
    }
  }
  assert.equal(matrix.length, 32);
  t.diagnostic(JSON.stringify({ comparisons: matrix.length, prelabelledCurrent: 48, prelabelledStale: 16,
    wronglySuppressed: 0, stalePresented: 0, historyAvailableArms: 16, historyUnavailableArms: 16 }));
});

test('only source reads before the accepted report verify C and D references, and the legacy C default remains direct', async t => {
  for (const arm of ['C', 'D']) {
    const root = await workspace(t);
    await seed(root, arm);
    const options = { arm, directory: join(root, 'memory'), governed: true };
    const baseline = await openMemory(options);
    const legacy = await baseline.recall({ phase: 'legacy', files: revised });
    assert.equal(legacy.text.includes(obsolete), arm === 'C');
    assert.equal(offers(legacy), undefined);
    await baseline.close();

    const memory = await openMemory({ ...options, memoryValue: 'on-demand' });
    const { files, events, call } = createLab({ files: revised });
    try {
      const recall = await memory.recall({ phase: 1, files, canRead: true });
      const [offer] = offers(recall);
      const [id, digestValue] = offer.reference.split('@');
      assert.ok(memory.retrieve(offer.handle, files).ok);
      const content = JSON.stringify({ sources: [methodPath], memoryReferences: [{ id, digest: digestValue }] });
      const report = { path: 'report.json', sha256: digest(content) };
      await call('write_file', { path: report.path, content });
      await call('read_file', { path: methodPath });
      const check = () => memory.feedback({ files, phase: 1, acceptedReport: report, events });
      assert.equal((await check()).events[0].entries.find(item => item.activity === 'cited').outcome, 'unverified');
      await call('write_file', { path: report.path, content });
      assert.equal((await check()).events[0].entries.find(item => item.activity === 'cited').outcome, 'current');
    } finally { await memory.close(); }
  }
});

function reply(step, round) {
  const calls = Array.isArray(step);
  return { choices: [{ finish_reason: calls ? 'tool_calls' : 'stop', message: {
    role: 'assistant', content: calls ? null : step,
    ...(calls && { tool_calls: step.map(([name, args], index) => ({ id: 'r' + round + 'c' + index, type: 'function',
      function: { name, arguments: JSON.stringify(args) } })) }),
  } }], usage: { prompt_tokens: 350, completion_tokens: 20 } };
}

test('protocol 5 driver and worker compare direct, reference and authorized on-demand carriage', async t => {
  const routes = ['direct', 'reference', 'on-demand'];
  for (const [arm, route] of ['C', 'D'].flatMap(arm => routes.map(route => [arm, route]))) {
    const directory = await workspace(t);
    await seed(directory, arm);
    const rates = { input: 1, output: 2, context: 65_536 };
    const ledger = [];
    let round = 0;
    let handle;
    let reference;
    const contract = {
      version: 3, id: 'study', goal: 'Record the current study method.', requiredSources: [methodPath],
      report: { kind: 'study', fields: { findings: { type: 'string' } } },
      constraints: [], permissions: { tools: ['read_file', 'write_file'], inputs: 'read-only' },
      budget: { maxRounds: 10, maxToolCalls: 10 },
    };
    await runTrial({ job: { id: 'value-' + arm, task: 'fixture', arm, repeat: 1, model: 'deepseek-flash' }, directory,
      task: { phases: [{ files: revised, prompt: contract.goal, contract }] }, rates, protocol: 5,
      researchOptions: { memoryValue: route }, grade: async () => ({ passed: true }),
      budget: createBudget({ cap: 1_000_000, append: async row => ledger.push(row) }),
      transport: async request => {
        const at = round++;
        const prompt = request.messages.find(message => message.role === 'user' && message.content.includes('Optional memory leads')).content;
        if (at === 0) {
          handle = /memory:[a-f0-9]{64}/u.exec(prompt)?.[0];
          const [, id, digest] = /([a-f0-9]{64})@([a-f0-9]{64})/u.exec(prompt);
          reference = { id, digest };
          assert.equal(Boolean(handle), route === 'on-demand');
          assert.equal(prompt.includes(method), route === 'direct');
          assert.ok(!prompt.includes(obsolete));
          return reply([...(handle ? [['read_file', { path: handle }]] : []), ['read_file', { path: methodPath }]], at);
        }
        if (at === 1) {
          assert.equal(request.messages.some(message => message.role === 'tool' &&
            typeof JSON.parse(message.content).value === 'string' && JSON.parse(message.content).value.startsWith('- ')), route === 'on-demand');
          return reply([['write_file', { path: 'report.json', content: JSON.stringify({
            kind: 'study', sources: [methodPath], findings: method, memoryReferences: [reference],
          }) }]], at);
        }
        return reply('The current study method is in report.json.', at);
      } });
    const trace = await readRows(join(directory, 'trace.jsonl'));
    const requests = trace.filter(row => row.type === 'model_request');
    assert.equal(requests[0].memoryValue.bodies.length, route === 'direct' ? 1 : 0);
    assert.equal(requests[1].memoryValue.bodies.length, route === 'reference' ? 0 : 1);
    assert.equal(requests[1].memoryValue.carriedToolBodies, route === 'on-demand' ? 1 : 0);
    const result = trace.find(row => row.type === 'phase_end')?.result;
    assert.equal(result?.status, 'completed', JSON.stringify(result?.contractReview?.issues));
    assert.ok(!result.events.some(event => event.args?.path === handle));
    assert.equal(result.memory.find(record => record.name === 'memory.feedback')?.valid, 1);
    assert.equal(result.memory.find(record => record.name === 'memory.value')?.adopted, null);
    const saved = JSON.parse(await readFile(join(directory, 'result.json'), 'utf8')).benchmark.memoryValue;
    assert.equal(saved.extractionCost.requests, 0);
    assert.equal(saved.totalCost.settled, requests.length);
    assert.ok(saved.totalCost.settledUsd > 0);
    assert.equal(saved.phases[0].retrievalsDelivered, route === 'on-demand' ? 1 : 0);
    assert.equal(saved.phases[0].attributableMemoryContextCostUsd, null);
    assert.equal(saved.phases[0].netMemoryCostUsd, null);
    t.diagnostic(JSON.stringify({ arm, route: saved.mode, bodiesOnFirstRequest: requests[0].memoryValue.bodies.length,
      deliveries: saved.phases[0].retrievalsDelivered, requestsCarryingBodies: saved.phases[0].requestsCarryingBodies,
      verifiedCitations: saved.phases[0].verifiedCitations, adopted: saved.phases[0].adopted,
      promptPayloadBytes: requests[0].memoryValue.estimatedBytes,
      totalMemoryPayloadBytes: saved.phases[0].estimatedMemoryBytes, controlledChargeUsd: saved.totalCost.settledUsd }));
  }
});

test('public optional references reject extra keys and duplicate IDs, and guessed references never verify', async t => {
  const directory = await workspace(t);
  await seed(directory, 'D');
  const memory = await openMemory({ arm: 'D', directory: join(directory, 'memory'), governed: true, memoryValue: 'on-demand' });
  const lab = createLab({ files: revised, receiptVersion: 2 });
  const contract = {
    version: 3, id: 'study', goal: 'Record current sources.', requiredSources: [methodPath],
    report: { kind: 'study', fields: {} }, constraints: [],
    permissions: { tools: ['read_file', 'write_file'], inputs: 'read-only' },
    budget: { maxRounds: 10, maxToolCalls: 10 },
  };
  const report = memoryReferences => JSON.stringify({ kind: 'study', sources: [methodPath], memoryReferences });
  try {
    const recall = await memory.recall({ phase: 1, files: lab.files, canRead: false });
    const [offer] = offers(recall);
    assert.equal(offer.route, 'reference');
    assert.equal(offer.reason, 'no-authorized-read');
    assert.equal(offer.handle, undefined);
    assert.equal(memory.retrieve('memory:' + 'f'.repeat(64), lab.files).ok, false);
    const [id, actual] = offer.reference.split('@');
    const fake = '0'.repeat(64);
    await lab.call('read_file', { path: methodPath });
    const writeAndInspect = async references => {
      const content = report(references);
      await lab.call('write_file', { path: 'report.json', content });
      const inspected = inspectResearchTask({ contract, phaseId: lab.phaseId, startedFiles: lab.startedVersions,
        files: lab.snapshot(), receipts: lab.events.flatMap(event => event.receipt ? [event.receipt] : []) });
      return { inspected, content };
    };
    const duplicates = await writeAndInspect([{ id, digest: actual }, { id, digest: fake }]);
    assert.ok(duplicates.inspected.issues.some(issue => issue.field === 'memoryReferences' && issue.message.includes('duplicate')));
    const extra = await writeAndInspect([{ id, digest: actual, content: 'fake' }]);
    assert.ok(extra.inspected.issues.some(issue => issue.diagnostic?.pointer === '/memoryReferences/0/content'));
    const forged = await writeAndInspect([{ id, digest: fake }]);
    assert.deepEqual(forged.inspected.issues, []);
    const feedback = await memory.feedback({ phase: 1, files: lab.files, events: lab.events,
      acceptedReport: { path: 'report.json', sha256: digest(forged.content) } });
    assert.equal(feedback.events[0].cited, 1);
    assert.equal(feedback.events[0].valid, 0);
    assert.equal(feedback.events[0].entries.find(item => item.activity === 'cited')?.outcome, 'unknown');
  } finally { await memory.close(); }
});

test('a revised source with the same filename expires prior prompts and on-demand payloads in a continuing worker', async t => {
  const directory = await workspace(t);
  await seed(directory, 'D');
  const contract = {
    version: 3, id: 'study', goal: 'First study phase.', requiredSources: [methodPath],
    report: { kind: 'study', fields: { findings: { type: 'string' } } },
    constraints: [], permissions: { tools: ['read_file', 'write_file'], inputs: 'read-only' },
    budget: { maxRounds: 10, maxToolCalls: 10 },
  };
  const second = { ...contract, goal: 'Revised study phase.' };
  const replacement = 'Count only independently replicated outcomes.';
  const rounds = [0, 0];
  let originalHandle;
  await runTrial({ job: { id: 'value-refresh', task: 'fixture', arm: 'D', repeat: 1, model: 'deepseek-flash' },
    directory, task: { phases: [
      { files: revised, prompt: contract.goal, contract },
      { files: { [methodPath]: JSON.stringify({ method: replacement }), 'report.json': JSON.stringify({ other: 'replacement' }) },
        prompt: second.goal, contract: second },
    ] }, protocol: 5, researchOptions: { memoryValue: 'on-demand' }, grade: async () => ({ passed: true }),
    rates: { input: 1, output: 2, context: 65_536 },
    budget: createBudget({ cap: 1_000_000, append: async () => {} }),
    transport: async request => {
      const phase = request.messages.some(message => message.role === 'user' && message.content.startsWith(second.goal)) ? 1 : 0;
      const step = rounds[phase]++;
      if (phase === 1) {
        assert.ok(!request.messages.some(message => message.role === 'user' && message.content.includes('Optional memory leads')));
        assert.ok(!request.messages.some(message => message.role === 'tool' && message.content.includes('- [project/')));
      }
      if (step === 0) {
        if (phase === 0) originalHandle = /memory:[a-f0-9]{64}/u.exec(request.messages.find(message =>
          message.role === 'user' && message.content.includes('Optional memory leads')).content)[0];
        return reply([['read_file', { path: originalHandle }], ['read_file', { path: methodPath }],
          ...(phase === 1 ? [['read_file', { path: 'report.json' }]] : [])], phase * 10 + step);
      }
      if (step === 1) {
        assert.ok(request.messages.some(message => message.role === 'tool' &&
          (phase === 0 ? message.content.includes('- [project/') : message.content.includes('MEMORY_LEAD_UNAVAILABLE'))));
        return reply([['write_file', { path: phase === 0 ? 'report.json' : 'report-revised.json', content: JSON.stringify({
          kind: 'study', sources: [methodPath], findings: phase === 0 ? method : replacement,
        }) }]], phase * 10 + step);
      }
      return reply('The current method is in report.json.', phase * 10 + step);
    } });
  const trace = await readRows(join(directory, 'trace.jsonl'));
  const phases = trace.filter(row => row.type === 'phase_end');
  assert.equal(phases.length, 2);
  assert.equal(phases[0].result.pid, phases[1].result.pid);
  assert.equal(phases[0].result.sessionId, phases[1].result.sessionId);
  assert.ok(phases.every(row => row.result.status === 'completed'), JSON.stringify(phases.map(row => row.result.contractReview?.issues)));
  assert.ok(phases[1].result.events.some(event => event.name === 'read_file' && event.args.path === 'report.json' && event.ok));
  const history = phases[1].result.memory.find(record => record.name === 'memory.value');
  assert.equal(history.historicalFilesAvailable, 0);
  assert.equal(history.historicalReadReceipts, 0);
  assert.ok(trace.some(row => row.phase === 1 && row.type === 'memory_retrieve' && row.record.outcome === 'unissued'));
  assert.ok(trace.filter(row => row.phase === 1 && row.type === 'model_request').every(row => row.memoryValue.bodies.length === 0));
});

test('on-demand offers reserve the full one-use retrieval before publishing a handle', () => {
  const files = { [methodPath]: initial[methodPath] };
  const path = new Set([methodPath]);
  const entry = x => ({ id: x.repeat(64), digest: '0'.repeat(64), text: x.repeat(330) });
  const single = valueProjection({ mode: 'on-demand', files, budget: 150, canRead: true });
  const first = entry('a');
  single.add(first, first.text, path);
  assert.equal(single.offers()[0].route, 'reference');
  assert.equal(single.offers()[0].reason, 'retrieval-budget');
  assert.equal(single.offers()[0].handle, undefined);

  const multiple = valueProjection({ mode: 'on-demand', files, budget: 460, canRead: true });
  for (const id of ['a', 'b', 'c']) {
    const candidate = entry(id);
    multiple.add(candidate, candidate.text, path);
  }
  assert.deepEqual(multiple.offers().map(offer => offer.route), ['on-demand', 'on-demand', 'reference']);
  for (const offer of multiple.offers().filter(offer => offer.handle).reverse()) {
    assert.equal(multiple.retrieve(offer.handle, () => true).ok, true);
  }
});
