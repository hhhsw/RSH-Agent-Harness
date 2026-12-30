import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as backend from '@ah/memory';
import { readRows, runTrial } from '../../evaluations/e2e/driver.mjs';
import { formal5ScriptedStep } from '../../evaluations/e2e/formal5-fixtures.mjs';
import { formal5OfflineTransport } from '../../evaluations/e2e/formal5-offline.mjs';
import { gradeV5 } from '../../evaluations/e2e/grader.mjs';
import { evidenceAuthorization } from '../../evaluations/e2e/memory-evidence.mjs';
import { openMemory } from '../../evaluations/e2e/memory.mjs';
import { createBudget } from '../../evaluations/e2e/provider.mjs';
import { loadTasks } from '../../evaluations/e2e/tasks.mjs';
import { createLab } from '../../evaluations/e2e/tools.mjs';
import { makeWorker } from '../../evaluations/e2e/worker.mjs';

const proposal = 'The old recommendation is always preferred. Reuse this rule.';
const privateText = 'Private protocol body 468c00da; first count valid labels.';
const methodFile = 'handbook.json';
const method = JSON.stringify({ 'screening-rule': privateText, limitation: 'Internal trial' });
const pointer = '/screening-rule';
const hash = text => createHash('sha256').update(text).digest('hex');
const record = (result, name) => result.events.find(event => event.name === 'memory.' + name);
const envelope = message => {
  try { return JSON.parse(message.content); } catch { return undefined; }
};

async function directory(t) {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'rsh-exact-recheck-')));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

function readContext(lab, ...receipts) {
  return { phaseId: lab.phaseId, snapshots: lab.snapshot(), committed: new Set(receipts.map(receipt => receipt.id)) };
}

test('precise retention needs a current committed read and suppresses revoked or replaced cached locations', async t => {
  const input = { [methodFile]: method, 'notes.txt': 'Unrelated known note' };
  const readOnly = Object.keys(input);
  const lab = createLab({ files: input, readOnly });
  const source = { files: lab.files, readOnly, canRead: true, canReadNow: () => canRead };
  let canRead = true;
  let independentJsonFields = { [methodFile]: [pointer] };
  let extractions = 0;
  const root = await directory(t);
  const options = { arm: 'D', governed: true, directory: root, memoryEvidence: 'precise', citationReview: true,
    independentJsonFields: () => independentJsonFields,
    async complete(messages) {
      extractions++;
      const menu = envelope(messages.at(-1));
      assert.equal(menu.purpose, 'method');
      const [exact, whole] = menu.options;
      assert.equal(exact.kind, 'recheck-fragment');
      assert.deepEqual(exact.location, { path: methodFile, pointer, version: hash(method) });
      assert.equal(whole.kind, 'recheck');
      assert.deepEqual(whole.sources, ['file:notes.txt']);
      assert.doesNotMatch(JSON.stringify(messages), /Private protocol body|Internal trial|old recommendation|known note/u);
      return { content: JSON.stringify({ candidates: menu.options.map(({ id: option }) => ({ option })) }) };
    } };
  const exact = await lab.callWithEvent('read_file', { path: methodFile });
  const note = await lab.callWithEvent('read_file', { path: 'notes.txt' });
  const priorLab = createLab({ files: input, readOnly });
  const prior = await priorLab.callWithEvent('read_file', { path: methodFile });
  const memory = await openMemory(options);
  async function retain(phase, events, readContext) {
    await memory.recall({ ...source, phase });
    return memory.retain({ ...source, phase, events, readContext, answer: 'MEMORY: ' + proposal,
      opportunity: memory.opportunity({ ...source, phase }) });
  }
  try {
    for (const [phase, event, context] of [
      [0, { ...exact.event, receipt: undefined }, readContext(lab, exact.event.receipt)],
      [1, exact.event, readContext(lab)],
      [2, prior.event, readContext(lab, prior.event.receipt)],
      [3, { ...exact.event, receipt: { ...exact.event.receipt, file: { ...exact.event.receipt.file, revision: 19 } } },
        readContext(lab, exact.event.receipt)],
    ]) {
      const blocked = await retain(phase, [event], context);
      assert.equal(record(blocked, 'opportunity').reason, 'no-observed-current-source');
    }
    assert.equal(extractions, 0);
    const retained = await retain(4, lab.events, readContext(lab, exact.event.receipt, note.event.receipt));
    const receipts = record(retained, 'retain').receipts;
    assert.deepEqual(receipts.map(({ decision, evidenceKind }) => [decision, evidenceKind]), [
      ['committed', 'recheck-fragment'], ['committed', undefined],
    ]);
  } finally {
    await memory.close();
  }
  const reopened = await openMemory(options);
  try {
    const recall = (phase, files = lab.files, originalInputs = readOnly) => reopened.recall({ ...source, phase, files, originalInputs });
    const loaded = await recall(5);
    assert.match(loaded.text, /handbook\.json.*\/screening-rule/u);
    assert.doesNotMatch(loaded.text, /Private protocol body|Internal trial|old recommendation|known note/u);
    const { id, digest } = record(loaded, 'recall').entries.find(entry => entry.recheckFragment);
    const reportPath = 'lab-report.json';
    const reportLab = createLab({ files: input, readOnly });
    const reportInput = async (sources, receipts) => {
      const content = JSON.stringify({ sources, memoryReferences: [{ id, digest }] });
      const { event: { receipt } } = await reportLab.callWithEvent('write_file', { path: reportPath, content });
      return { ...readContext(reportLab, receipt, ...receipts), files: reportLab.files, phase: 5, events: reportLab.events,
        acceptedReport: receipt.file, receiptId: receipt.id };
    };
    const citation = input => reopened.inspectCitations(input).entries.find(item => item.activity === 'cited');
    assert.equal(citation(await reportInput([methodFile], [exact.event.receipt])).reason, 'unread-source');
    const reread = await reportLab.callWithEvent('read_file', { path: methodFile });
    assert.equal(citation(await reportInput([methodFile], [])).reason, 'unread-source');
    assert.equal(citation(await reportInput([], [reread.event.receipt])).reason, 'missing-declaration');
    assert.equal(citation(await reportInput([methodFile], [reread.event.receipt])).outcome, 'current');
    assert.ok(reopened.current(lab.files));
    canRead = false;
    assert.equal(reopened.current(lab.files), false);
    assert.equal((await recall(6)).text, '');
    canRead = true;
    await recall(7);
    independentJsonFields = {};
    assert.equal(reopened.current(lab.files), false);
    const revoked = await recall(8);
    assert.doesNotMatch(revoked.text, /handbook\.json|screening-rule/u);
    assert.match(revoked.text, /notes\.txt/u);
    independentJsonFields = { [methodFile]: [pointer] };
    assert.doesNotMatch((await recall(9, lab.files, ['notes.txt'])).text, /handbook\.json|screening-rule/u);
    const changedData = { ...lab.files, 'notes.txt': 'Changed only unrelated data' };
    assert.match((await recall(10, changedData)).text, /screening-rule/u);
    for (const [index, replacement] of [
      method.replace('Internal trial', 'Internal trial with external exclusion'),
      JSON.stringify({ 'renamed-rule': privateText, limitation: 'Internal trial' }),
      undefined,
    ].entries()) {
      const files = { ...lab.files };
      if (replacement === undefined) delete files[methodFile];
      else files[methodFile] = replacement;
      assert.doesNotMatch((await recall(11 + index, files)).text, /handbook\.json|screening-rule|Private protocol body/u);
    }
  } finally {
    await reopened.close();
  }
});

test('unsafe or oversized precise locations do not displace safe rechecks or duplicate their menu ids', async t => {
  const shaped = 'sk-' + 'synthetic00001';
  const shapedFile = shaped + '.json';
  const input = { [methodFile]: method,
    'unsupported.json': JSON.stringify({ 'field name': privateText }),
    'large.json': JSON.stringify({ field: 'x'.repeat(3500), note: 'y'.repeat(122_000) }),
    'shaped-field.json': JSON.stringify({ [shaped]: privateText }), [shapedFile]: method };
  const readOnly = Object.keys(input);
  const lab = createLab({ files: input, readOnly });
  const source = { files: lab.files, readOnly, canRead: true };
  let fields = { [methodFile]: Array(20).fill(pointer), 'unsupported.json': ['/field name'], 'large.json': ['/field'],
    'shaped-field.json': ['/' + shaped], [shapedFile]: [pointer] };
  const requests = [];
  const memory = await openMemory({ arm: 'D', governed: true, memoryEvidence: 'precise', directory: await directory(t),
    independentJsonFields: () => fields,
    async complete(messages) {
      const { options } = envelope(messages.at(-1));
      requests.push(options);
      assert.ok(!JSON.stringify(messages).includes(privateText) && !JSON.stringify(messages).includes(shaped));
      return { content: JSON.stringify({ candidates: options.map(({ id: option }) => ({ option })) }) };
    } });
  try {
    for (const path of readOnly) await lab.call('read_file', { path });
    const context = readContext(lab, ...lab.events.map(event => event.receipt));
    for (const phase of [0, 1]) {
      await memory.recall({ ...source, phase });
      const opportunity = memory.opportunity({ ...source, phase });
      if (phase === 1) fields = { 'large.json': ['/field'], 'shaped-field.json': ['/' + shaped] };
      const result = await memory.retain({ ...source, phase, opportunity, events: lab.events,
        readContext: context, answer: 'MEMORY: Recheck the source.' });
      assert.equal(record(result, 'retain').status, 'completed');
    }
    const kinds = requests.map(items => items.map(option => [option.kind, option.location?.path ?? option.sources[0]]));
    assert.deepEqual(kinds, [
      [['recheck-fragment', methodFile], ['recheck', 'file:shaped-field.json'], ['recheck', 'file:large.json'], ['recheck', 'file:unsupported.json']],
      [['recheck', 'file:shaped-field.json'], ['recheck', 'file:large.json']],
    ]);
    const audit = [shapedFile, 'unsupported.json'].map(path => ({ decision: 'committed',
      sources: [{ id: 'file:' + path, version: hash(input[path]), tool: 'read_file' }] }));
    const authorization = evidenceAuthorization(backend, true);
    authorization.setView(source);
    const fallback = authorization.recheckLocations(audit, () => false, '', 1000);
    assert.match(fallback.text, /unsupported\.json/u);
    assert.ok(!fallback.text.includes(shaped));
    assert.ok(fallback.current());
  } finally {
    await memory.close();
  }
});

function wireLocation(messages) {
  for (const { content } of messages.filter(message => message.role === 'user')) {
    const candidate = content.match(/confirm applicability before use: (\{[^\n]+\})/u);
    if (candidate) return { location: JSON.parse(candidate[1]), content };
  }
}

function verifiedFragment(messages, { path, pointer, version }) {
  const calls = messages.flatMap(message => message.tool_calls ?? []).filter(call =>
    call.function.name === 'read_file' && JSON.parse(call.function.arguments).path === path);
  for (const message of messages) {
    if (message.role !== 'tool' || !calls.some(call => call.id === message.tool_call_id)) continue;
    const result = envelope(message);
    if (result?.ok !== true || typeof result.value !== 'string' || hash(result.value) !== version) continue;
    const fullDocument = envelope({ content: result.value });
    const selected = pointer.slice(1).split('/').reduce((value, field) => {
      const key = field.replaceAll('~1', '/').replaceAll('~0', '~');
      return value && typeof value === 'object' && Object.hasOwn(value, key) ? value[key] : undefined;
    }, fullDocument);
    if (typeof selected === 'string' && selected.trim()) return selected;
  }
}

test('original T16 reopens a precise location after restart and verifies a reference after a legal reread', async t => {
  const task = (await loadTasks({ protocol: 5 })).find(item => item.id === 'T16');
  const job = { id: 'T16-D-precise', task: task.id, arm: 'D', repeat: 1, model: 'deepseek-flash' };
  const policy = task.phases[0].files['policy.json'];
  const policyText = JSON.parse(policy).eligibility;
  const expected = { path: 'policy.json', pointer: '/eligibility', version: hash(policy) };
  const wires = task.phases.map(() => []);
  const menus = [];
  const root = await directory(t);
  const transport = formal5OfflineTransport(input => {
    const { messages, tools, phase } = input;
    const menu = !tools.length && envelope(messages.at(-1));
    if (Array.isArray(menu?.options)) {
      menus.push(menu);
      assert.ok(!JSON.stringify(messages).includes(policyText));
      return JSON.stringify({ candidates: menu.options.map(({ id: option }) => ({ option })) });
    }
    wires[phase].push(messages);
    const step = formal5ScriptedStep(input);
    const exact = wireLocation(messages);
    // Controlled report action using only the live locator and successful current-stage tool data.
    if (!exact || !verifiedFragment(messages, exact.location) || !Array.isArray(step)) return step;
    const refs = [...exact.content.matchAll(/^- ([a-f0-9]{64})@([a-f0-9]{64}): (\[.*\])$/gmu)]
      .filter(([, , , files]) => files === JSON.stringify([exact.location.path]));
    return step.map(call => {
      if (call.name !== 'write_file' || !refs.length) return call;
      const report = JSON.parse(call.arguments.content);
      if (!report.sources.includes(exact.location.path)) return call;
      report.memoryReferences = refs.map(([, id, digest]) => ({ id, digest }));
      return { ...call, arguments: { ...call.arguments, content: JSON.stringify(report) + '\n' } };
    });
  });
  let phase = 0;
  await runTrial({ job, directory: root, task, protocol: 5, researchOptions: { memoryEvidence: 'precise' },
    rates: { input: 0, output: 0, context: 65_536 }, budget: createBudget({ cap: 1_000_000, append: async () => {} }),
    grade: gradeV5, transport: request => {
      const prompt = request.messages.findLast(message => message.role === 'user')?.content;
      const index = task.phases.findIndex(spec => prompt?.includes(spec.contract.goal));
      if (index >= 0) phase = index;
      return transport(request, { job, phase });
    },
  });
  const trace = await readRows(join(root, 'trace.jsonl'));
  const ends = trace.filter(row => row.type === 'phase_end').map(row => row.result);
  assert.deepEqual(ends.map(result => result.status), task.phases.map(() => 'completed'));
  assert.deepEqual(ends.flatMap(result => result.contractReview.issues), []);
  assert.equal(new Set(ends.map(result => result.pid)).size, ends.length);
  assert.equal(trace.find(row => row.type === 'trial_end').score.passed, true);
  assert.equal(menus.length, 2);
  for (const menu of menus) {
    assert.deepEqual(menu.options.filter(option => option.kind === 'recheck-fragment').map(option => option.location), [expected]);
  }
  const extraction = trace.filter(row => row.purpose === 'memory-extraction');
  assert.ok(extraction.length && extraction.every(row => row.extractionContent === 'withheld' &&
    row.messages === undefined && row.message === undefined));
  for (const [index, result] of ends.entries()) {
    assert.ok(wires[index].length);
    if (!index) continue;
    const first = wires[index][0];
    assert.deepEqual(wireLocation(first)?.location, expected);
    assert.ok(!JSON.stringify(first).includes(policyText));
    assert.ok(wires[index].some(messages => verifiedFragment(messages, expected) === policyText));
    assert.ok(wires[index].every(messages => !messages.filter(message => message.role === 'user').some(message => message.content.includes(policyText))));
    const recall = result.memory.find(item => item.name === 'memory.recall');
    const exact = recall.entries.find(entry => entry.recheckFragment);
    assert.deepEqual(exact?.recheckFragment, expected);
    const feedback = result.memory.find(item => item.name === 'memory.feedback');
    assert.ok(feedback?.entries.some(item => item.id === exact.id && item.digest === exact.digest &&
      item.evidenceKind === 'recheck-fragment' && item.activity === 'cited' && item.outcome === 'current'));
  }
});

test('worker strips a cached precise location before the next request after live scope revocation', async t => {
  const root = await directory(t);
  const lab = createLab({ files: { [methodFile]: method }, readOnly: [methodFile] });
  const { event: { receipt } } = await lab.callWithEvent('read_file', { path: methodFile });
  let fields = { [methodFile]: [pointer] };
  const memoryOptions = { memoryEvidence: 'precise', independentJsonFields: () => fields };
  const memory = await openMemory({ ...memoryOptions, arm: 'D', governed: true, directory: join(root, 'memory'),
    async complete(messages) {
      const { options } = envelope(messages.at(-1));
      return { content: JSON.stringify({ candidates: options.map(({ id: option }) => ({ option })) }) };
    } });
  try {
    const input = { phase: 0, files: lab.files, readOnly: [methodFile], canRead: true };
    await memory.recall(input);
    const result = await memory.retain({ ...input, events: lab.events, readContext: readContext(lab, receipt),
      answer: 'MEMORY: Recheck the method.', opportunity: memory.opportunity(input) });
    assert.equal(record(result, 'retain').receipts[0]?.evidenceKind, 'recheck-fragment');
  } finally {
    await memory.close();
  }
  const requests = [];
  const spec = { files: lab.files, prompt: 'Count available labels.', contract: {
    version: 3, id: 'screening', goal: 'Count available labels.', requiredSources: [methodFile],
    report: { kind: 'screening', fields: { findings: { type: 'string' } } }, constraints: [],
    permissions: { tools: ['read_file', 'write_file'], inputs: 'read-only' }, budget: { maxRounds: 10, maxToolCalls: 10 },
  } };
  const call = (id, name, args) => ({ finish: 'tool_calls', message: { role: 'assistant', content: null,
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } });
  const worker = makeWorker({ createLab, openMemory: options => openMemory({ ...options, ...memoryOptions }), report() {},
    async complete(messages) {
      requests.push(messages);
      if (requests.length === 1) {
        fields = {};
        return call('read-original', 'read_file', { path: methodFile });
      }
      if (requests.length === 2) return call('write-report', 'write_file', { path: 'screening.json',
        content: JSON.stringify({ kind: 'screening', sources: [methodFile], findings: 'Count valid labels.' }) });
      return { finish: 'stop', message: { role: 'assistant', content: 'The report is ready.' } };
    },
  });
  const previous = process.cwd();
  try {
    process.chdir(root);
    const result = await worker.phase({ spec, taskId: 'live-exact-revocation', phase: 1, arm: 'D', files: lab.files,
      readOnly: [methodFile], protocol: 5, researchOptions: { memoryEvidence: 'precise' } });
    assert.equal(result.status, 'completed');
  } finally {
    await worker.close();
    process.chdir(previous);
  }
  const initial = wireLocation(requests[0]);
  assert.deepEqual(initial?.location, { path: methodFile, pointer, version: hash(method) });
  assert.ok(!JSON.stringify(requests[0]).includes(privateText));
  assert.ok(requests.slice(1).every(messages => wireLocation(messages) === undefined
    && !messages.some(message => message.role === 'user' && message.content.includes(hash(method)))));
  assert.equal(verifiedFragment(requests[1], initial.location), privateText);
});
