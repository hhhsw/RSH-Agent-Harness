import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readRows, runTrial } from '../../evaluations/e2e/driver.mjs';
import { summarizeMemoryRetention } from '../../evaluations/e2e/memory-retention.mjs';
import { openMemory } from '../../evaluations/e2e/memory.mjs';
import { createBudget } from '../../evaluations/e2e/provider.mjs';
import { effectiveResearchOptions } from '../../evaluations/e2e/research-options.mjs';
import { createLab } from '../../evaluations/e2e/tools.mjs';

async function directory(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rsh-memory-retention-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('retention distinguishes host opportunity, main-model choice, authorization and settled extraction', async t => {
  const path = 'measurement.txt';
  const lab = createLab({ files: { [path]: 'Repeat each measurement twice.' } });
  let calls = 0;
  const memory = await openMemory({ arm: 'D', governed: true, memoryRetention: true, directory: await directory(t),
    async complete() {
      calls++;
      return { content: JSON.stringify({ candidates: [
        { text: 'Repeat each measurement twice.', type: 'method', confidence: 'fact', sourceIds: ['file:' + path] },
      ] }) };
    } });
  t.after(() => memory.close());

  assert.deepEqual(effectiveResearchOptions(5, { memoryRetention: false, independentMemoryEvidence: false }), effectiveResearchOptions(5));
  const rows = [];
  const retain = async (phase, metadata, answer) => {
    const opportunity = memory.opportunity({ phase, files: lab.files, ...metadata });
    rows.push({ type: 'phase_prompt', phase, memoryRetention: opportunity.observation });
    const { events: records } = await memory.retain({ phase, files: lab.files, events: lab.events, opportunity, answer });
    rows.push({ type: 'memory_retain', phase, records });
    return { opportunity, records };
  };
  const proposal = 'MEMORY: Repeat each measurement twice.';
  const first = await retain(0, { canRead: true, hasNextPhase: true, temporaryScope: true }, proposal);
  assert.match(first.opportunity.hint, /^At phase close, decide whether.*tentative hypothesis.*checkpoint/u);
  assert.match(first.opportunity.hint, /For example, MEMORY: Reuse.*when the instrument is unchanged/u);
  assert.match(first.opportunity.hint, /For restart state alone,.*omit the proposal or write MEMORY: DECLINE/u);
  assert.equal(first.records[0].decision, 'not-authorized');
  await lab.call('read_file', { path });
  assert.equal((await retain(1, { canRead: true, hasNextPhase: true }, 'MEMORY: DECLINE')).records[0].decision, 'declined');
  const last = await retain(2, { canRead: true, hasNextPhase: false, temporaryScope: true }, proposal);
  assert.equal(last.opportunity.hint, undefined);
  assert.equal(last.records[0].reason, 'temporary-scope-without-follow-up');
  assert.equal((await retain(3, { canRead: false, hasNextPhase: true }, proposal)).records[0].reason, 'no-authorized-read');
  assert.equal(calls, 0);
  assert.equal((await retain(4, { canRead: true, hasNextPhase: false }, proposal)).records[1].receipts[0].decision, 'committed');
  assert.equal((await retain(5, { canRead: true, temporaryScope: true }, proposal)).records[1].receipts[0].decision, 'duplicate');
  assert.equal(calls, 2);
  rows.push({ type: 'model_request', phase: 5, purpose: 'memory-extraction', reserve: 80 },
    { type: 'model_response', phase: 5, purpose: 'memory-extraction', usage: { inputTokens: 55, outputTokens: 11 }, amount: 27 });
  const { phases } = summarizeMemoryRetention(rows);
  assert.deepEqual(phases.map(item => [item.offered, item.proposal, item.decision, item.extractionCalls, item.candidates]), [
    [true, 'proposed', 'not-authorized', 0, {}],
    [true, 'declined', 'declined', 0, {}],
    [false, 'proposed', 'skipped', 0, {}],
    [false, 'proposed', 'not-authorized', 0, {}],
    [true, 'proposed', 'proposed', 1, { committed: 1 }],
    [true, 'proposed', 'proposed', 1, { duplicate: 1 }],
  ]);
  assert.equal(phases[5].meteredExtractionRequests, 1);
  assert.equal(phases[5].extractionInputTokens, 55);
  assert.equal(phases[5].extractionOutputTokens, 11);
  assert.equal(phases[5].extractionReservedNanodollars, 80);
  assert.equal(phases[5].extractionSettledNanodollars, 27);
  const repeated = await memory.retain({ phase: 2, files: lab.files, events: lab.events, answer: proposal, opportunity: last.opportunity });
  assert.equal(repeated.events[0].decision, 'no-opportunity');
});

test('retention includes an estimated settlement without inventing usage or dispatch records', () => {
  const opportunity = { type: 'phase_prompt', phase: 0, memoryRetention: { offered: true } };
  const response = { type: 'model_response', phase: 0, purpose: 'memory-extraction', usage: null, amount: 17, estimated: true };
  const observe = rows => summarizeMemoryRetention([opportunity, ...rows]).phases[0];
  const withoutDispatch = observe([response]);
  assert.equal(withoutDispatch.dispatchedExtractionRequests, 0);
  assert.equal(withoutDispatch.meteredExtractionRequests, 0);
  assert.equal(withoutDispatch.settledExtractionRequests, 1);
  assert.equal(withoutDispatch.estimatedExtractionSettlements, 1);
  assert.equal(withoutDispatch.extractionInputTokens, null);
  assert.equal(withoutDispatch.extractionOutputTokens, null);
  assert.equal(withoutDispatch.extractionReservedNanodollars, 0);
  assert.equal(withoutDispatch.extractionSettledNanodollars, 17);
  assert.equal(withoutDispatch.extractionEstimatedNanodollars, 17);

  const dispatch = { type: 'model_request', phase: 0, purpose: 'memory-extraction', reserve: 17 };
  const withDispatch = observe([dispatch, response]);
  assert.equal(withDispatch.dispatchedExtractionRequests, 1);
  assert.equal(withDispatch.extractionReservedNanodollars, 17);
  assert.equal(withDispatch.extractionSettledNanodollars, 17);
  const pending = observe([dispatch]);
  assert.equal(pending.extractionInputTokens, null);
  assert.equal(pending.settledExtractionRequests, 0);
  assert.equal(pending.extractionSettledNanodollars, 0);
});

test('a complete host-declared method survives an unrelated update while derived or altered statements do not', async t => {
  const method = 'measurement.txt';
  const results = 'results.txt';
  const policy = 'Count repeated detections only when the instrument is calibrated. Report the fraction over eligible samples.';
  const baseline = { [method]: policy, [results]: '17 of 20 detections in eligible samples.' };
  const changed = { ...baseline, [results]: '12 of 20 detections in eligible samples.' };
  for (const kind of ['disabled', 'editable', 'undeclared', 'revoked', 'declared']) {
    const readOnly = kind === 'editable' ? [results] : [method, results];
    const lab = createLab({ files: baseline, readOnly });
    for (const path of Object.keys(baseline)) await lab.call('read_file', { path });
    const memory = await openMemory({ arm: 'D', governed: true, directory: join(await directory(t), kind),
      independentMemoryEvidence: kind !== 'disabled', independentMethodPaths: kind === 'undeclared' ? [] : [method],
      citationReview: true,
      async complete(messages) {
        const { independentMethodSources } = JSON.parse(messages.at(-1).content);
        assert.deepEqual(independentMethodSources, ['revoked', 'declared'].includes(kind) ? ['file:' + method] : undefined);
        if (kind === 'revoked') readOnly.shift();
        return { content: JSON.stringify({ candidates: [
          { text: policy, type: 'convention', confidence: 'fact', sourceIds: ['file:' + method] },
          { text: 'Measure eligible calibrated detections at 17 of 20.', type: 'method', confidence: 'fact', sourceIds: ['file:' + method] },
          { text: 'Count repeated detections only when the instrument is calibrated.', type: 'convention',
            confidence: 'fact', sourceIds: ['file:' + method] },
        ] }) };
      } });
    try {
      const metadata = { phase: 0, files: lab.files, hasNextPhase: true, canRead: true };
      const { events } = await memory.retain({ ...metadata, readOnly,
        answer: 'MEMORY: Retain the measurement convention.', events: lab.events, opportunity: memory.opportunity(metadata) });
      const receipts = events[1].receipts;
      if (kind === 'revoked') {
        assert.equal(events[1].status, 'invalid');
        assert.deepEqual(receipts, []);
        continue;
      }
      assert.deepEqual(receipts.map(item => item.decision), ['committed', 'committed', 'committed']);
      assert.deepEqual(receipts.map(item => item.sources.length), kind === 'declared' ? [1, 2, 2] : [2, 2, 2]);
      const recall = async (files, phase, canRead = true) => memory.recall({ files, phase, query: 'eligible measurements', canRead });
      const later = await recall(changed, 1);
      assert.equal(later.events.at(-1).projected, kind === 'declared' ? 1 : 0);
      assert.equal(later.text.includes(policy), kind === 'declared');
      assert.doesNotMatch(later.text, /17 of 20/u);
      if (kind === 'declared') {
        assert.equal(memory.current(changed), true);
        assert.equal(memory.current({ [results]: changed[results] }), false);
        assert.equal((await recall(changed, 2, false)).text, '');
      }
      assert.equal((await recall({ [results]: changed[results] }, 3)).text, '');
    } finally { await memory.close(); }
  }
});

test('each opt-in denies missing or refused read permissions before either recall route and before extraction', async t => {
  const root = await directory(t);
  const path = 'procedure.txt';
  const procedure = 'Repeat calibrated measurements in pairs.';
  const { files, events, call } = createLab({ files: { [path]: procedure } });
  await call('read_file', { path });
  const answer = 'MEMORY: ' + procedure;
  const scope = { phase: 0, files };
  const options = { directory: root, arm: 'D', governed: true };
  const seed = await openMemory({ ...options, async complete() {
    return { content: JSON.stringify({ candidates: [
      { text: procedure, type: 'method', confidence: 'fact', sourceIds: ['file:' + path] },
    ] }) };
  } });
  try {
    const retained = await seed.retain({ ...scope, events, answer, opportunity: seed.opportunity(scope) });
    assert.equal(retained.events[1].receipts[0].decision, 'committed');
  } finally { await seed.close(); }

  for (const setting of ['memoryRetention', 'independentMemoryEvidence', 'extractionValidation']) {
    for (const memoryValue of [undefined, 'on-demand']) {
      const memory = await openMemory({ ...options, [setting]: true, memoryValue, citationReview: false,
        async complete() { assert.fail('An unauthorized extraction must not start'); } });
      try {
        const authorized = await memory.recall({ ...scope, query: procedure, canRead: true });
        assert.equal(authorized.events.at(-1).projected, 1);
        const handle = authorized.events.at(-1).offers?.[0]?.handle;
        for (const permission of [{}, { canRead: false }]) {
          const input = { ...scope, phase: 1, ...permission };
          const recall = await memory.recall({ ...input, query: procedure });
          assert.equal(recall.text, '');
          assert.deepEqual(recall.events.map(({ reason, entries }) => ({ reason, entries })),
            [{ reason: 'no-authorized-read', entries: [] }]);
          if (handle) assert.equal(memory.retrieve(handle, files), undefined);
          const opportunity = memory.opportunity(input);
          assert.equal(opportunity.hint, undefined);
          const retained = await memory.retain({ ...input, opportunity, events, answer });
          assert.equal(retained.events[0].decision, 'not-authorized');
          assert.equal(retained.events.length, 1);
        }
      } finally { await memory.close(); }
    }
  }
});

test('driver and worker send the optional retention prompt only for the trial phase with a successor', async t => {
  const path = 'procedure.txt';
  const procedure = 'Repeat each calibrated measurement twice.';
  const phases = [0, 1].map(phase => {
    const kind = 'phase-' + phase;
    const goal = 'Describe measurement ' + kind;
    return { files: { [path]: procedure }, prompt: goal, contract: {
      version: 3, id: kind, goal, requiredSources: [path],
      report: { kind, fields: { findings: { type: 'string' } } },
      constraints: [], permissions: { tools: ['read_file', 'write_file'], inputs: 'read-only' },
      budget: { maxRounds: 10, maxToolCalls: 10 },
    } };
  });
  for (const enabled of [false, true]) {
    const root = await directory(t);
    const rounds = [0, 0];
    let nextId = 0;
    const response = (content, tool, args) => ({
      choices: [{ finish_reason: tool ? 'tool_calls' : 'stop', message: { role: 'assistant', content,
        ...(tool && { tool_calls: [{ id: 'call-' + nextId++, type: 'function',
          function: { name: tool, arguments: JSON.stringify(args) } }] }) } }],
      usage: { prompt_tokens: 48, completion_tokens: 12 },
    });
    await runTrial({ job: { id: 'retention-D', task: 'fixture', arm: 'D', repeat: 1, model: 'deepseek-flash' },
      directory: root, task: { phases }, protocol: 5, researchOptions: enabled ? { memoryRetention: true } : undefined,
      rates: { input: 1, output: 2, context: 65_536 }, budget: createBudget({ cap: 1_000_000, append: async () => {} }),
      grade: async () => ({ passed: true }),
      transport: async request => {
        if (request.messages[0].content.includes('Extract long-term memory candidates')) {
          return response(JSON.stringify({ candidates: [
            { text: procedure, type: 'method', confidence: 'fact', sourceIds: ['file:' + path] },
          ] }));
        }
        const prompt = request.messages.findLast(message => message.role === 'user'
          && phases.some(item => message.content.includes(item.prompt)))?.content;
        assert.ok(prompt);
        const phase = prompt.includes(phases[1].prompt) ? 1 : 0;
        const kind = phases[phase].contract.report.kind;
        const round = rounds[phase]++;
        if (round === 0) return response(null, 'read_file', { path });
        if (round === 1) return response(null, 'write_file', { path: 'report.json',
          content: JSON.stringify({ kind, sources: [path], findings: procedure }) });
        const propose = prompt.includes('At phase close, decide whether');
        return response('Measure twice.' + (propose ? '\nMEMORY: ' + procedure : ''));
      },
    });
    const trace = await readRows(join(root, 'trace.jsonl'));
    const prompt = trace.filter(row => row.type === 'phase_prompt');
    assert.equal(prompt.length, 2);
    const ends = trace.filter(row => row.type === 'phase_end');
    assert.deepEqual(ends.map(row => row.result.status), ['completed', 'completed']);
    assert.equal(trace.filter(row => row.type === 'model_request' && row.purpose === 'memory-extraction').length, enabled ? 1 : 2);
    const { benchmark } = JSON.parse(await readFile(join(root, 'result.json'), 'utf8'));
    if (enabled) {
      assert.match(prompt[0].prompt, /At phase close, decide whether.*Prefer a reusable method/u);
      assert.doesNotMatch(prompt[1].prompt, /At phase close, decide whether/u);
      assert.deepEqual(benchmark.memoryRetention.phases.map(row => [row.offered, row.decision, row.meteredExtractionRequests]),
        [[true, 'proposed', 1], [false, 'skipped', 0]]);
    } else {
      assert.ok(prompt.every(row => row.prompt.includes('At phase close, decide')));
      assert.equal(benchmark.memoryRetention, undefined);
    }
  }
});
