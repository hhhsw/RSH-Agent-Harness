import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { digest, readRows, runTrial } from '../../evaluations/e2e/driver.mjs';
import { phaseInterventions } from '../../evaluations/e2e/interventions.mjs';
import { citationReport } from '../../evaluations/e2e/memory-citation.mjs';
import { openMemory } from '../../evaluations/e2e/memory.mjs';
import { createBudget } from '../../evaluations/e2e/provider.mjs';
import { createLab } from '../../evaluations/e2e/tools.mjs';

const main = 'method.txt';
const extra = 'supplement.txt';
const files = { [main]: 'Public method.', [extra]: 'Supplementary observation for the method.' };
const content = (sources, reference) => JSON.stringify({ kind: 'study', finding: 'The method applies.',
  sources, ...(reference && { memoryReferences: [reference] }) });
const evidence = (lab, receipt) => ({ files: lab.files, phase: 1, acceptedReport: receipt.file,
  receiptId: receipt.id, events: lab.events, snapshots: lab.snapshot(), phaseId: lab.phaseId,
  committed: new Set(lab.events.map(event => event.receipt?.id)) });
const referenceFrom = text => {
  const [, id, digest] = /([a-f0-9]{64})@([a-f0-9]{64})/u.exec(text);
  return { id, digest };
};

async function workspace(t) {
  const path = await mkdtemp(join(tmpdir(), 'rsh-citation-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function seed(directory, arm) {
  const memory = await openMemory({ arm, directory: join(directory, 'memory'), governed: true,
    complete: async () => ({ content: JSON.stringify({ candidates: [{ text: 'The method applies.', type: 'method',
      confidence: 'inferred', sourceIds: ['file:' + main, 'file:' + extra] }] }) }) });
  const lab = createLab({ files });
  try {
    for (const path of [main, extra]) await lab.call('read_file', { path });
    const opportunity = memory.opportunity({ files: lab.files, phase: 0, hasNextPhase: true });
    const result = await memory.retain({ phase: 0, files: lab.files, events: lab.events, opportunity,
      answer: 'MEMORY: The method applies.' });
    const record = result.events.find(event => event.name === 'memory.retain');
    assert.equal(record.decision ?? record.receipts[0].decision, 'committed');
  } finally { await memory.close(); }
}

function reply(step, round) {
  const calls = Array.isArray(step);
  return { choices: [{ finish_reason: calls ? 'tool_calls' : 'stop', message: {
    role: 'assistant', content: calls ? null : step,
    ...(calls && { tool_calls: step.map(([name, args], index) => ({ id: 'r' + round + 'c' + index, type: 'function',
      function: { name, arguments: JSON.stringify(args) } })) }),
  } }], usage: { prompt_tokens: 350, completion_tokens: 20 } };
}

async function trial(t, { arm, mode, behavior, maxRounds = 10, correction }) {
  const directory = await workspace(t);
  await seed(directory, arm);
  const ledger = [];
  let round = 0;
  let reference;
  const contract = { version: 3, id: 'study', goal: 'Record the current method.', requiredSources: [main],
    report: { kind: 'study', fields: { finding: { type: 'string' } } },
    constraints: [], permissions: { tools: ['read_file', 'write_file'], inputs: 'read-only' },
    budget: { maxRounds, maxToolCalls: 10 } };
  const write = sources => ['write_file', { path: 'report.json', content: content(sources, reference) }];
  await runTrial({ job: { id: 'citation-' + arm, task: 'fixture', arm, repeat: 1, model: 'deepseek-flash' }, directory,
    task: { phases: [{ files, prompt: contract.goal, contract }] }, rates: { input: 1, output: 2, context: 65_536 },
    protocol: 5, observeInterventions: true,
    researchOptions: { ...(mode && { memoryValue: mode }), ...(correction !== undefined && { correction }) },
    grade: async (_task, result) => ({ passed: result.phases[0].status === 'completed' && !result.phases[0].contractReview.issues.length }),
    budget: createBudget({ cap: 1_000_000, append: async row => ledger.push(row) }),
    transport: async request => {
      const at = round++;
      if (at === 0) {
        const prompt = request.messages.find(message => message.role === 'user' && message.content.includes('Project memory leads')).content;
        if (behavior !== 'uncited') reference = referenceFrom(prompt);
        return reply([['read_file', { path: main }],
          ...(behavior === 'script' ? [['write_file', { path: 'analysis.mjs', content: 'export const baseline = 42;' }]] : []),
          ...(behavior === 'unread' ? [] : [['read_file', { path: extra }]])], at);
      }
      if (at === 1) return reply([write([main])], at);
      const advice = request.messages.find(message => message.role === 'user' && message.content.includes('Optional memory citation correction'));
      if (advice) {
        assert.equal(at, 2);
        assert.deepEqual(request.tools.map(tool => tool.function.name), ['write_file']);
        assert.ok(advice.content.includes(JSON.stringify([extra])));
        assert.ok(!advice.content.includes(JSON.stringify([main])));
        const valid = write([main, extra]);
        const overwrite = (path, content) => ['write_file', { path, content }];
        if (behavior === 'fix') return reply([valid], at);
        if (behavior === 'script') return reply([overwrite('analysis.mjs', 'throw new Error();')], at);
        if (behavior === 'unrelated') return reply([overwrite('other.json', valid[1].content)], at);
        if (behavior === 'changed-finding') return reply([overwrite('report.json', valid[1].content.replace('applies', 'fails'))], at);
        if (behavior === 'duplicate-field') return reply([overwrite('report.json',
          valid[1].content.replace('"finding":', '"finding":"Injected duplicate","finding":'))], at);
        if (behavior === 'extra-source') return reply([write([main, extra, 'unread.txt'])], at);
        if (behavior === 'batch') return reply([valid, overwrite('other.json', '{}')], at);
        if (behavior === 'unoffered-tool') return reply([['read_file', { path: extra }]], at);
        if (behavior === 'empty-choices') return { choices: [], usage: { prompt_tokens: 350, completion_tokens: 20 } };
        return reply('See report.json.', at);
      }
      return reply('See report.json.', at);
    } });
  const trace = await readRows(join(directory, 'trace.jsonl'));
  const result = trace.find(row => row.type === 'phase_end')?.result;
  const final = trace.at(-1);
  const offered = trace.filter(row => row.type === 'model_request' && row.execution?.memoryCorrection === true);
  assert.equal(result?.status, 'completed', JSON.stringify(result));
  assert.equal(final.score.passed, true);
  assert.equal(result.events.filter(event => event.name === 'read_file').length, behavior === 'unread' ? 1 : 2);
  assert.equal(result.events.some(event => event.name === 'run_js'), false);
  if (['script', 'unrelated', 'changed-finding', 'duplicate-field', 'extra-source', 'batch',
    'unoffered-tool', 'empty-choices'].includes(behavior)) {
    assert.deepEqual(JSON.parse(result.files['report.json']).sources, [main]);
    assert.equal(JSON.parse(result.files['report.json']).finding, 'The method applies.');
    assert.equal(Object.hasOwn(result.files, 'other.json'), false);
    if (behavior === 'script') assert.equal(result.files['analysis.mjs'], 'export const baseline = 42;');
    const closing = trace.filter(row => row.type === 'model_request').at(-1);
    assert.equal(closing.execution.stage, 'final');
    if (['batch', 'unoffered-tool', 'empty-choices'].includes(behavior)) {
      const rejected = trace.find(row => row.type === 'model_response' && row.id === offered[0].id);
      assert.equal(rejected.error, { batch: 'MEMORY_CITATION_RESPONSE_DENIED', 'unoffered-tool': 'TOOL_NOT_ALLOWED',
        'empty-choices': 'INVALID_RESPONSE' }[behavior]);
      assert.equal(rejected.estimated, false);
      assert.ok(ledger.some(row => row.id === rejected.id && row.type === 'settle' && row.amount === rejected.amount));
      const observed = phaseInterventions(trace, { reserved: new Set(ledger.filter(row => row.type === 'reserve').map(row => row.id)),
        settled: new Set(ledger.filter(row => row.type === 'settle').map(row => row.id)) });
      const retries = observed.decisions.filter(decision => decision.retry);
      assert.equal(retries.length, 1);
      const [retry] = retries;
      assert.equal(retry.retry, 'citation-final');
      assert.equal(retry.parent, offered[0].intervention.attempt);
      assert.equal(retry.accounting, 'settled');
      assert.equal(retry.providerRetryOutcome, 'accepted');
      assert.equal(retry.retryOutcome, 'accepted');
      assert.equal(retry.request, observed.terminal.request);
    } else {
      assert.ok(result.harnessEvents.some(event => event.type === 'tool_end' && event.payload.code === 'MEMORY_CITATION_WRITE_DENIED'));
    }
  }
  return { outcome: result.memory.find(record => record.name === 'memory.feedback').entries
    .find(item => item.activity === 'cited')?.reason, corrections: offered.length };
}

test('protocol 5 sends a write-only citation correction through the real worker and preserves scientific acceptance', async t => {
  for (const [arm, mode] of [['D'], ['C', 'direct'], ['D', 'reference'], ['D', 'on-demand'], ['D', 'auto']]) {
    assert.deepEqual(await trial(t, { arm, mode, behavior: 'fix' }), { outcome: 'verified', corrections: 1 }, arm + '/' + mode);
  }
  assert.deepEqual(await trial(t, { arm: 'D', behavior: 'skip' }), { outcome: 'missing-declaration', corrections: 1 });
  assert.deepEqual(await trial(t, { arm: 'D', behavior: 'skip', maxRounds: 3 }),
    { outcome: 'missing-declaration', corrections: 0 });
  assert.deepEqual(await trial(t, { arm: 'D', behavior: 'skip', correction: false }),
    { outcome: 'missing-declaration', corrections: 0 });
  assert.deepEqual(await trial(t, { arm: 'D', behavior: 'unread' }), { outcome: 'unread-source', corrections: 0 });
  assert.deepEqual(await trial(t, { arm: 'D', behavior: 'uncited' }), { outcome: undefined, corrections: 0 });
});

test('protocol 5 denies unsafe citation rewrites and settles recoverable advisory errors before normal closing', async t => {
  for (const behavior of ['script', 'unrelated', 'changed-finding', 'duplicate-field', 'extra-source', 'batch',
    'unoffered-tool', 'empty-choices']) {
    assert.deepEqual(await trial(t, { arm: 'D', behavior }), { outcome: 'missing-declaration', corrections: 1 }, behavior);
  }
});

test('receipt ordering and revisions distinguish late reads, identical rewrites and currently authorized reads', async t => {
  const directory = await workspace(t);
  await seed(directory, 'D');
  const memory = await openMemory({ arm: 'D', directory: join(directory, 'memory'), governed: true, citationReview: true });
  t.after(() => memory.close());
  const lab = createLab({ files, readOnly: [main], receiptVersion: 2 });
  const { text } = await memory.recall({ files: lab.files, phase: 1, canRead: true });
  const reference = referenceFrom(text);
  const write = async (sources, ref = reference) => {
    const { event } = await lab.callWithEvent('write_file', { path: 'report.json', content: content(sources, ref) });
    return evidence(lab, event.receipt);
  };
  await lab.call('read_file', { path: main });
  const draft = await write([main, extra]);
  await lab.call('read_file', { path: extra });
  assert.equal(memory.inspectCitations(draft).entries[0].reason, 'unread-source');
  const corrected = await write([main, extra]);
  assert.equal(memory.inspectCitations(corrected).entries[0].reason, 'verified');
  await lab.call('write_file', { path: extra, content: files[extra] });
  const sameBytes = await write([main, extra]);
  assert.equal(memory.inspectCitations(sameBytes).entries[0].reason, 'unread-source');
  await lab.call('read_file', { path: extra });
  const current = await write([main, extra]);
  assert.equal(memory.inspectCitations(current).entries[0].reason, 'verified');
  const supplied = citationReport({ ...current, committed: new Set([current.receiptId]) });
  assert.equal(supplied.observedReads.size, 0);
  await lab.call('write_file', { path: extra, content: 'Current material replaced the older version.' });
  await lab.call('read_file', { path: extra });
  const changed = await write([main, extra]);
  const stale = memory.inspectCitations(changed).entries[0];
  assert.deepEqual([stale.outcome, stale.reason, stale.required], ['stale', 'version-changed', undefined]);
  const missing = { ...changed, files: { ...changed.files } };
  delete missing.files[extra];
  const unavailable = memory.inspectCitations(missing).entries[0];
  assert.deepEqual([unavailable.reason, unavailable.required], ['source-unavailable', undefined]);
  const unknown = await write([main], { id: reference.id, digest: digest('invented') });
  assert.equal(memory.inspectCitations(unknown).entries[0].reason, 'unknown-reference');
  const blocked = await memory.recall({ files: lab.files, phase: 2, canRead: false });
  assert.equal(blocked.text, '');
  assert.deepEqual(blocked.events.at(-1).entries, []);
  assert.equal(memory.inspectCitations({ ...unknown, phase: 1 }), undefined);
});
