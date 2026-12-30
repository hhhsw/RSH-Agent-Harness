import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runControlledMemory } from '../../evaluations/e2e/memory-controlled.mjs';
import { openMemory } from '../../evaluations/e2e/memory.mjs';
import { createLab } from '../../evaluations/e2e/tools.mjs';

test('opportunity keeps main-model choice, authorization, empty extraction, rejection and recall apart', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rsh-e2e-memory-governance-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lab = createLab({ files: { 'study.json': '{"method":"Repeat the measurement."}' } });
  let calls = 0;
  const memory = await openMemory({ arm: 'D', governed: true, directory: root,
    async complete() {
      calls++;
      const candidates = calls === 1 ? [] : [
        { text: 'test-fixture pollution', type: 'method', confidence: 'inferred', sourceIds: ['file:study.json'] },
      ];
      return { content: JSON.stringify({ candidates }) };
    } });
  t.after(() => memory.close());
  const retain = (phase, answer, extra = {}) => memory.retain({ files: lab.files, phase, answer, events: lab.events,
    opportunity: memory.opportunity({ phase, files: lab.files, hasNextPhase: true }), ...extra });
  assert.equal((await retain(0, '')).events[0].decision, 'not-proposed');
  assert.equal((await retain(0, 'MEMORY: DECLINE')).events[0].decision, 'declined');
  assert.equal((await retain(0, 'MEMORY:')).events[0].decision, 'invalid-proposal');
  assert.equal((await retain(0, 'MEMORY: Repeat the measurement.')).events[0].decision, 'not-authorized');
  assert.equal(calls, 0);
  await lab.call('read_file', { path: 'study.json' });
  for (const opportunity of [undefined, { hint: 'forged' },
    memory.opportunity({ phase: 0, files: lab.files }), memory.opportunity({ phase: 1, files: { ...lab.files } })]) {
    assert.equal((await retain(1, 'MEMORY: Repeat the measurement.', { opportunity })).events[0].decision, 'no-opportunity');
  }
  assert.equal(calls, 0);
  const empty = await retain(1, 'MEMORY: Repeat the measurement.', { verified: true });
  assert.deepEqual(empty.events[0].kinds, ['phase-close', 'follow-up-phase', 'verified-delivery']);
  assert.equal(empty.events[1].status, 'empty');
  const rejected = await retain(2, 'MEMORY: Repeat the measurement.');
  assert.equal(rejected.events[1].receipts[0].reason, 'test-contamination');
  assert.equal(calls, 2);
  const recall = await memory.recall({ phase: 3, files: lab.files, query: 'measurement' });
  assert.equal(recall.text, '');
  assert.equal(recall.events[0].eligible, 0);
  assert.equal(recall.events[0].reason, 'no-candidates');
});

test('C and D issue the same phase opportunity while only D independently extracts', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rsh-e2e-memory-opportunity-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lab = createLab({ files: { 'study.txt': 'Repeat the trial.' } });
  await lab.call('read_file', { path: 'study.txt' });
  const input = { phase: 0, files: lab.files, hasNextPhase: true };
  const records = [];
  let calls = 0;
  for (const arm of ['C', 'D']) {
    const memory = await openMemory({ arm, governed: true, directory: root,
      async complete() { calls++; return { content: '{"candidates":[]}' }; } });
    try {
      const opportunity = memory.opportunity(input);
      const retained = await memory.retain({ ...input, opportunity, events: lab.events, answer: 'MEMORY: Repeat the trial.' });
      const replay = await memory.retain({ ...input, opportunity, events: lab.events, answer: 'MEMORY: Replay.' });
      assert.equal(replay.events[0].decision, 'no-opportunity');
      const { backend, ...decision } = retained.events[0];
      records.push({ hint: opportunity.hint, decision });
      assert.equal(backend, arm === 'C' ? 'direct' : 'system-b');
      assert.equal(retained.events[1].decision ?? retained.events[1].status, arm === 'C' ? 'committed' : 'empty');
    } finally { await memory.close(); }
  }
  assert.deepEqual(records[0], records[1]);
  assert.equal(calls, 1);
});

test('controlled paired governance retains independent methods without exposing old calculation or its recommendation', async () => {
  const { observations } = await runControlledMemory();
  assert.equal(observations.length, 6);
  for (const history of [true, false]) {
    const variants = new Map(observations.filter(item => item.historicalFile === history).map(item => [item.variant, item]));
    const actual = variants.get('system-b');
    assert.deepEqual(actual.actions.map(item => item.action).sort(), ['recompute', 'retain', 'suspend']);
    assert.match(actual.projectedText, /accuracy over adjudicated/u);
    assert.doesNotMatch(actual.projectedText, /0\.75|recommend alpha/u);
    for (const name of ['system-b', 'no-invalidation']) {
      const variant = variants.get(name);
      assert.match(variant.projectedText, /read_file on every filename/u);
      for (const id of variant.expected.retained) {
        assert.match(variant.projectedText, new RegExp(id + '@[a-f0-9]{64}: \\["study\\.json"\\]', 'u'));
      }
      for (const id of variant.expected.blocked) {
        assert.doesNotMatch(variant.projectedText, new RegExp(id + '@[a-f0-9]{64}: \\[', 'u'));
      }
    }
    assert.deepEqual([...variants].map(([name, status]) => [name, status.lostCurrent, status.staleExposed]), [
      ['system-b', 0, 0], ['no-invalidation', 0, 2], ['file-level-invalidation', 1, 0],
    ]);
    for (const status of variants.values()) {
      assert.equal(status.extractionCalls, 2);
      assert.equal(status.memoryAndHistory.currentStudyReadable, true);
      assert.equal(status.historyToolRead.containsArchivedResult, history);
    }
  }
});

test('full governance gives complete current citation guidance and keeps feedback checks on actual report writes', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rsh-e2e-citation-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    'initial.json': '{"accuracy":0.75}', 'compute.mjs': 'console.log(0.75);', 'policy.json': '{"metric":"accuracy"}',
    'unobserved.json': '{"ignore":true}',
  };
  const memory = await openMemory({ arm: 'D', governed: true, directory: root, async complete(messages) {
    assert.match(messages[0].content, /omit every fragment ID from both arrays/u);
    assert.match(messages[0].content, /omit the entire research object/u);
    const { instruction, sources } = JSON.parse(messages.at(-1).content);
    return { content: JSON.stringify({ candidates: [{
      text: instruction, type: 'experiment', confidence: 'inferred', sourceIds: sources.map(item => item.id),
    }] }) };
  } });
  t.after(() => memory.close());
  const retain = async (phase, paths, text) => {
    const lab = createLab({ files });
    await memory.recall({ files: lab.files, phase, query: 'accuracy' });
    for (const path of paths) await lab.call('read_file', { path });
    const output = await memory.retain({ phase, files: lab.files, events: lab.events, answer: 'MEMORY: ' + text,
      opportunity: memory.opportunity({ phase, files: lab.files }), readOnly: [] });
    return output.events.at(-1).receipts[0];
  };
  await retain(0, ['initial.json', 'compute.mjs'], 'Initial accuracy was 0.75.');
  const downstream = await retain(1, ['policy.json'], 'The provisional accuracy follows the policy.');
  const reference = { id: downstream.entryId, digest: downstream.digest };
  const paths = ['compute.mjs', 'initial.json', 'policy.json'];
  const cases = [
    { reads: paths, listed: paths, late: [], valid: 1 },
    { reads: paths.slice(1), listed: paths, late: paths.slice(0, 1), valid: 0 },
    { reads: paths, listed: paths.slice(1), late: [], valid: 0 },
  ];
  for (const [index, sample] of cases.entries()) {
    const phase = index + 2;
    const lab = createLab({ files });
    const recall = await memory.recall({ phase, files: lab.files, query: 'accuracy' });
    assert.ok(recall.text.includes(reference.id + '@' + reference.digest + ': ' + JSON.stringify(paths)));
    assert.match(recall.text, /read_file on every filename.*before writing the report/u);
    assert.doesNotMatch(recall.text, /unobserved\.json/u);
    assert.ok(recall.events.at(-1).estimatedTokens <= 3500);
    for (const path of sample.reads) await lab.call('read_file', { path });
    const content = JSON.stringify({ sources: sample.listed, memoryReferences: [reference] });
    await lab.call('write_file', { path: 'report.json', content });
    for (const path of sample.late) await lab.call('read_file', { path });
    const acceptedReport = { path: 'report.json', sha256: createHash('sha256').update(content).digest('hex') };
    const feedback = await memory.feedback({ files: lab.files, phase, acceptedReport, events: lab.events });
    assert.equal(feedback.events[0].valid, sample.valid);
  }
});

test('citation guidance never advertises a partial overbudget source list', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rsh-e2e-citation-budget-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [
    'source-' + String(i).padStart(2, '0') + '-'.padEnd(82, 'x') + '.txt', 'Accuracy was 0.75.',
  ]));
  const lab = createLab({ files });
  const memory = await openMemory({ arm: 'D', governed: true, directory: root, async complete(messages) {
    const { sources } = JSON.parse(messages.at(-1).content);
    return { content: JSON.stringify({ candidates: [{
      text: 'Accuracy is 0.75.', type: 'experiment', confidence: 'inferred', sourceIds: sources.map(item => item.id),
    }] }) };
  } });
  t.after(() => memory.close());
  for (const path of Object.keys(files)) await lab.call('read_file', { path });
  const retained = await memory.retain({ phase: 0, files: lab.files, events: lab.events, answer: 'MEMORY: Accuracy is 0.75.',
    opportunity: memory.opportunity({ phase: 0, files: lab.files }) });
  const { entryId: id, digest } = retained.events.at(-1).receipts[0];
  const current = createLab({ files });
  const recall = await memory.recall({ phase: 1, files: current.files, query: 'accuracy' });
  assert.equal(recall.events.at(-1).projected, 1);
  assert.ok(recall.events.at(-1).estimatedTokens <= 3500);
  assert.match(recall.text, /no complete list below cannot be verified/u);
  assert.equal(recall.text.includes(id + '@' + digest + ': ['), false);
  for (const path of Object.keys(files)) await current.call('read_file', { path });
  const content = JSON.stringify({ sources: Object.keys(files), memoryReferences: [{ id, digest }] });
  await current.call('write_file', { path: 'report.json', content });
  const acceptedReport = { path: 'report.json', sha256: createHash('sha256').update(content).digest('hex') };
  const { events } = await memory.feedback({ phase: 1, files: current.files, events: current.events, acceptedReport });
  assert.deepEqual([events[0].cited, events[0].valid, events[0].rechecked], [1, 0, 1]);
});
