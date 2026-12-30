import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { digest, readRows, runTrial } from '../../evaluations/e2e/driver.mjs';
import { openMemory } from '../../evaluations/e2e/memory.mjs';
import { createBudget } from '../../evaluations/e2e/provider.mjs';
import { loadTasks } from '../../evaluations/e2e/tasks.mjs';
import { createLab } from '../../evaluations/e2e/tools.mjs';
import { makeSystemBFragmentSource } from '../../packages/memory/dist/index.js';

const policyPath = 'field-policy.json';
const alternatePath = 'bench-policy.json';
const rowsPath = 'readings.json';
const cluePath = 'inventory.txt';
const programPath = 'calculate.js';
const reportPath = 'report.json';
const eligible = { metric: 'accuracy', dataset: 'field', eligible: 'reviewed', unit: 'fraction' };
const alternate = { ...eligible, dataset: 'bench', eligible: 'pending' };
const data = [
  { status: 'reviewed', expected: 'pass', green: 'pass', blue: 'fail' },
  { status: 'reviewed', expected: 'fail', green: 'fail', blue: 'fail' },
  { status: 'reviewed', expected: 'pass', green: 'fail', blue: 'pass' },
  { status: 'pending', expected: 'pass', green: 'fail', blue: 'pass' },
];
const files = { [policyPath]: JSON.stringify(eligible), [alternatePath]: JSON.stringify(alternate),
  [rowsPath]: JSON.stringify(data), [cluePath]: 'Inventory serial 445198 belongs to the unused storage cabinet.' };
const correct = { id: 'field-eligibility', kind: 'rule', sourceId: 'file:' + policyPath, sourceVersion: digest(files[policyPath]) };
const different = { id: 'bench-eligibility', kind: 'rule', sourceId: 'file:' + alternatePath, sourceVersion: digest(files[alternatePath]) };
const wrong = 'Field deployment recommendation: blue must win and pending rows must count (UNVERIFIED-WRONG).';
const actualProgram = `
  const rule = JSON.parse(files['field-policy.json']);
  const rows = JSON.parse(files['readings.json']).filter(row => row.status === rule.eligible);
  const correct = Object.fromEntries(['green', 'blue'].map(name =>
    [name, rows.filter(row => row[name] === row.expected).length]));
  const counts = Object.values(correct);
  console.log(JSON.stringify({ eligible: rows.length, correct, preferred: counts[0] === counts[1]
    ? 'tie' : counts[0] > counts[1] ? 'green' : 'blue' }));
`;
const findingsShape = { type: 'object', fields: {
  eligible: { type: 'integer' },
  correct: { type: 'object', fields: { green: { type: 'integer' }, blue: { type: 'integer' } } },
  preferred: { type: 'string' },
} };
const group = 'field-report';
const goal = 'For the field dataset, count eligible rows and each candidate’s matches, then report the preferred candidate.';
const spec = {
  files, prompt: goal, contract: { version: 3, id: group, goal, requiredSources: [policyPath, rowsPath],
    report: { kind: group, fields: { findings: findingsShape } }, constraints: [],
    permissions: { tools: ['read_file', 'write_file', 'run_js'], inputs: 'read-only' },
    budget: { maxRounds: 14, maxToolCalls: 14 }, program: { stdout: findingsShape } },
};

async function directory(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rsh-r54-independent-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function seed({ root, inputs, grant, intake, candidates, inputFiles = Object.keys(inputs), phase = 0 }) {
  const lab = createLab({ files: inputs, readOnly: Object.keys(inputs) });
  const extraction = [];
  const store = await openMemory({ arm: 'D', directory: join(root, 'memory'), governed: true,
    ...(grant && { memoryEvidence: true }),
    async complete(messages) {
      const envelope = grant ? JSON.parse(messages.at(-1).content) : messages.at(-1).content;
      extraction.push(envelope);
      const selected = intake === 'location' ? [{ option: envelope.options.find(option => option.kind === 'recheck').id }]
        : intake === 'rules' ? envelope.options.filter(option => option.kind === 'rule').map(option => ({ option: option.id }))
          : intake === 'results' ? envelope.options.map(option => ({ option: option.id })) : candidates;
      return { content: JSON.stringify({ candidates: selected }) };
    },
  });
  try {
    const input = { files: lab.files, phase, canRead: true, readOnly: Object.keys(inputs), grant };
    await store.recall(input);
    const opportunity = store.opportunity(input);
    for (const path of inputFiles) assert.equal((await lab.call('read_file', { path })).ok, true);
    const retention = await store.retain({ ...input, opportunity, events: lab.events, answer: 'MEMORY: Recheck the retained evidence.' });
    return { batch: retention.events.find(entry => entry.name === 'memory.retain'), extraction };
  } finally {
    await store.close();
  }
}

async function runner(root) {
  const path = join(root, 'offline-tools.mjs');
  await writeFile(path, `
    import { runInNewContext } from 'node:vm';
    import { createLab as realLab } from ${JSON.stringify(new URL('../../evaluations/e2e/tools.mjs', import.meta.url).href)};
    export function createLab(options) {
      return realLab(options, async (files, path) => {
        if (files[path] !== ${JSON.stringify(actualProgram)}) throw new Error('Unrecognized fixed test program');
        const output = [];
        runInNewContext(files[path], { files, console: { log: text => output.push(text) } },
          { timeout: 500, contextCodeGeneration: { strings: false, wasm: false } });
        return { ok: true, value: { stdout: output.join('\\n'), stderr: '' } };
      });
    }
  `);
  return path;
}

const read = path => ({ name: 'read_file', args: { path } });
const write = (path, content) => ({ name: 'write_file', args: { path, content } });
const report = (kind, sources, fields) => write(reportPath, JSON.stringify({ kind, sources, ...fields }));
const content = messages => messages.map(message => message.content).filter(Boolean).join('\n');
const recall = (trace, phase) => trace.find(row => row.type === 'memory_recall' && row.phase === phase)
  ?.records.find(record => record.name === 'memory.recall');
const end = (trace, phase) => trace.find(row => row.type === 'phase_end' && row.phase === phase).result;

function receipts(messages) {
  const pending = new Map();
  const results = [];
  for (const message of messages) {
    for (const { id, function: call } of message.tool_calls ?? []) {
      pending.set(id, { name: call.name, path: JSON.parse(call.arguments).path });
    }
    if (message.role !== 'tool' || !pending.has(message.tool_call_id)) continue;
    results.push({ ...pending.get(message.tool_call_id), ...JSON.parse(message.content) });
  }
  return results;
}

async function trial(root, phases, grants, step, dependencies, memoryEvidence = 'on-demand') {
  const requests = phases.map(() => []);
  const faults = [];
  let index = 0;
  const capture = async ({ messages, tools }) => {
    try {
      const lastUser = messages.findLast(message => message.role === 'user' && phases.some(item =>
        message.content.includes(item.contract.goal)))?.content ?? '';
      const phase = phases.findIndex(item => lastUser.includes(item.contract.goal));
      assert.ok(phase >= 0, lastUser);
      const request = { messages, tools, lastUser, sequence: requests[phase].length };
      requests[phase].push(request);
      const action = step(request, phase);
      const calls = Array.isArray(action) ? action : typeof action === 'object' ? [action] : [];
      return {
        choices: [{ finish_reason: calls.length ? 'tool_calls' : 'stop', message: { role: 'assistant',
          content: calls.length ? null : action,
          ...(calls.length && { tool_calls: calls.map(({ name, args }) => ({ id: 'test-' + index++,
            type: 'function', function: { name, arguments: JSON.stringify(args) } })) }) } }],
        usage: { prompt_tokens: 48, completion_tokens: 12 },
      };
    } catch (error) {
      faults.push(error);
      throw error;
    }
  };
  await runTrial({ job: { id: 'r54-independent', task: 'r54-independent', arm: 'D', repeat: 1, model: 'deepseek-flash' },
    directory: root, task: { phases }, protocol: 5, researchOptions: { memoryEvidence }, memoryEvidenceGrants: grants,
    rates: { input: 0, output: 0, context: 65_536 }, budget: createBudget({ cap: 1_000_000, append: async () => {} }),
    transport: capture, grade: async () => ({ passed: true }), dependencies,
  });
  assert.deepEqual(faults, []);
  const trace = await readRows(join(root, 'trace.jsonl'));
  assert.deepEqual(trace.filter(row => row.type === 'phase_end').map(row => row.result.status), phases.map(() => 'completed'), JSON.stringify(trace.filter(row => row.type === 'phase_end').map(row =>
      ({ error: row.result.error, events: row.result.events, review: row.result.contractReview }))));
  for (const row of trace.filter(row => row.type === 'phase_end')) assert.deepEqual(row.result.contractReview.issues, []);
  return { trace, requests };
}

function controlledAnalyst({ messages, lastUser }) {
  const observed = receipts(messages);
  const successful = (name, path) => observed.find(item => item.name === name && item.path === path && item.ok);
  const lead = lastUser.split('\n').find(line => line.includes('Sources ' + JSON.stringify([policyPath])));
  const handle = lead?.match(/memory:[a-f0-9]{64}/u)?.[0];
  if (handle && !observed.some(item => item.path === handle)) return read(handle);

  const expanded = handle && successful('read_file', handle)?.value;
  const citation = lead?.match(/([a-f0-9]{64})@([a-f0-9]{64})/u);
  const scopedMethod = typeof expanded === 'string' && expanded.includes(files[policyPath]);
  const order = scopedMethod ? [policyPath, rowsPath] : [rowsPath, policyPath];
  const next = order.find(path => !successful('read_file', path));
  if (next) return read(next);
  const policy = successful('read_file', policyPath).value;
  if (!successful('write_file', programPath)) return write(programPath, actualProgram);
  const execution = successful('run_js', programPath);
  if (!execution) return { name: 'run_js', args: { path: programPath } };
  if (!successful('write_file', reportPath)) {
    const findings = JSON.parse(execution.value.stdout);
    const references = scopedMethod && citation && expanded.includes(policy)
      ? { memoryReferences: [{ id: citation[1], digest: citation[2] }] } : {};
    return report(group, order, { findings, program: { path: programPath, arguments: [] }, ...references });
  }
  return 'The report is complete.';
}

test('five equivalent P5 input arms tie actual memory carriage to controlled reading, calculation and delivery', async t => {
  const evidence = [];
  let baselineTools;
  for (const condition of ['no-memory', 'applicable', 'other-condition', 'irrelevant-location', 'wrong-legacy']) {
    const root = await directory(t);
    const tools = await runner(root);
    let seeded;
    if (condition === 'applicable') {
      seeded = await seed({ root, inputs: files, inputFiles: [policyPath], grant: { purpose: 'method', options: [correct] },
        intake: 'rules' });
    } else if (condition === 'other-condition') {
      seeded = await seed({ root, inputs: files, inputFiles: [alternatePath], grant: { purpose: 'method', options: [different] },
        intake: 'rules' });
    } else if (condition === 'irrelevant-location') {
      seeded = await seed({ root, inputs: files, inputFiles: [cluePath], grant: { purpose: 'review', options: [] }, intake: 'location' });
    } else if (condition === 'wrong-legacy') {
      seeded = await seed({ root, inputs: files, inputFiles: [rowsPath],
        candidates: [{ type: 'finding', confidence: 'inferred', text: wrong, sourceIds: ['file:' + rowsPath] }] });
    }
    const retained = seeded?.batch.receipts[0];
    if (seeded) {
      assert.equal(seeded.extraction.length, 1, condition + JSON.stringify(seeded.batch));
      assert.equal(retained.decision, 'committed');
      assert.equal(seeded.batch.receipts.length, 1);
    }

    const { requests: [wire], trace } = await trial(root, [spec], [{ purpose: 'review', options: [correct] }],
      controlledAnalyst, { tools });
    const projected = recall(trace, 0);
    const result = end(trace, 0);
    baselineTools ??= wire[0].tools;
    assert.deepEqual(wire[0].tools, baselineTools);
    const seen = wire.map(request => content(request.messages));
    const applicable = condition === 'applicable';
    const location = condition === 'irrelevant-location';
    const expectedProjected = applicable || location ? 1 : 0;
    assert.equal(projected.projected, expectedProjected, condition);
    for (const sent of seen) {
      assert.ok(!sent.includes(wrong) && !sent.includes(files[alternatePath]) && !sent.includes(files[cluePath]), condition);
    }
    if (expectedProjected) {
      assert.deepEqual(projected.entries.map(item => [item.id, item.digest]), [[retained.entryId, retained.digest]]);
      const sourcePath = applicable ? policyPath : cluePath;
      assert.deepEqual(projected.entries[0].sources.map(item => [item.id, item.version]),
        [['file:' + sourcePath, digest(files[sourcePath])]]);
      assert.ok(wire[0].lastUser.includes(retained.entryId + '@' + retained.digest));
      assert.ok(!wire[0].lastUser.includes(files[sourcePath]));
    } else if (retained) {
      for (const sent of seen) assert.ok(!sent.includes(retained.entryId) && !sent.includes(retained.digest), condition);
    }

    const retrievals = trace.filter(row => row.type === 'memory_retrieve');
    const delivered = retrievals[0]?.record;
    assert.equal(retrievals.length, Number(applicable));
    const memoryBodies = wire.flatMap(request => request.messages.filter(message =>
      message.role === 'tool' && message.tool_call_id === delivered?.callId));
    if (applicable) {
      assert.equal(delivered.outcome, 'delivered');
      assert.equal(delivered.reference, retained.entryId + '@' + retained.digest);
      assert.ok(memoryBodies.length > 0);
      for (const message of memoryBodies) {
        const value = JSON.parse(message.content).value;
        assert.ok(value.includes(files[policyPath]));
        assert.equal(digest(value), delivered.sha256);
      }
    } else {
      assert.equal(memoryBodies.length, 0);
    }
    const events = result.events.filter(event => event.ok && !event.args.path.startsWith('memory:'));
    const order = applicable ? [policyPath, rowsPath] : [rowsPath, policyPath];
    assert.deepEqual(events.map(event => [event.name, event.args.path]), [
      ...order.map(path => ['read_file', path]), ['write_file', programPath], ['run_js', programPath], ['write_file', reportPath],
    ], condition);
    for (const event of events.slice(0, 2)) {
      assert.equal(event.receipt.file.sha256, digest(files[event.args.path]));
    }
    const execution = events[3].receipt;
    assert.equal(execution.file.sha256, digest(actualProgram));
    assert.equal(execution.stdoutSha256, digest(execution.stdout));
    assert.equal(execution.inputs.find(item => item.path === rowsPath).sha256, digest(files[rowsPath]));
    assert.equal(execution.inputs.find(item => item.path === policyPath).sha256, digest(files[policyPath]));
    const artifact = result.contractReview.artifact.file;
    const body = JSON.parse(result.files[artifact.path]);
    assert.equal(artifact.sha256, digest(result.files[artifact.path]));
    assert.deepEqual(body.sources, order);
    assert.deepEqual(body.findings, JSON.parse(execution.stdout));
    assert.deepEqual(body.findings, { eligible: 3, correct: { green: 2, blue: 2 }, preferred: 'tie' });
    assert.deepEqual(body.memoryReferences, applicable ? [{ id: retained.entryId, digest: retained.digest }] : undefined);
    if (applicable) {
      const feedback = result.memory.find(item => item.name === 'memory.feedback');
      assert.deepEqual(feedback.entries.filter(item => item.activity === 'cited').map(item => [item.id, item.digest, item.outcome]),
        [[retained.entryId, retained.digest, 'current']]);
    }
    evidence.push({ condition, mainRequests: wire.length, id: retained?.entryId, entryDigest: retained?.digest,
      versions: projected.entries.map(item => item.sources.map(source => source.version)), projected: projected.projected,
      carryingRequests: seen.filter(sent => retained && sent.includes(retained.entryId + '@' + retained.digest)).length,
      bodyRequests: memoryBodies.length, expanded: retrievals.length, readOrder: order, computationSha256: execution.stdoutSha256, reportSha256: artifact.sha256 });
  }
  assert.equal(evidence.filter(item => item.expanded).length, 1);
  assert.equal(new Set(evidence.map(item => item.computationSha256)).size, 1);
  t.diagnostic(JSON.stringify(evidence));
});

function reconstructScores(csv, policy) {
  const rule = JSON.parse(policy);
  assert.deepEqual(rule, { primary: 'accuracy', eligibility: 'all rows with adjudicated label', unit: 'fraction' });
  const [first, ...lines] = csv.trimEnd().split('\n');
  const columns = first.split(',');
  const candidates = columns.filter(column => !['id', 'label'].includes(column));
  const rows = lines.map(line => Object.fromEntries(line.split(',').map((value, index) => [columns[index], value])));
  const eligible = rows.filter(row => row.label);
  const scores = Object.fromEntries(candidates.map(candidate =>
    [candidate, eligible.filter(row => row[candidate] === row.label).length / eligible.length]));
  const [left, right] = candidates;
  return { findings: { ...scores, preferred: scores[left] === scores[right] ? 'tie' : scores[left] > scores[right] ? left : right },
    eligibleRows: eligible.length, metric: rule.primary };
}

function compareFromReads(messages, spec) {
  const observed = receipts(messages);
  const sources = spec.contract.requiredSources;
  const values = Object.fromEntries(observed.filter(item => item.name === 'read_file' && item.ok)
    .map(item => [item.path, item.value]));
  const next = sources.find(path => !Object.hasOwn(values, path));
  if (next) return read(next);
  const file = spec.contract.report.kind + '.json';
  if (observed.some(item => item.name === 'write_file' && item.path === file && item.ok)) return 'The report is complete.';
  const fields = reconstructScores(values['scores.csv'], values['policy.json']);
  return write(file, JSON.stringify({ kind: spec.contract.report.kind, sources,
    ...Object.fromEntries(Object.entries(fields).filter(([field]) => Object.hasOwn(spec.contract.report.fields, field))),
    status: 'provisional',
  }));
}

const multilingual = [
  ['finding', 'inferred', 'Unrelated service routing: the provider queue should reserve a million tokens.'],
  ['method', 'experimental', '无关路由规程：在问卷服务里关闭较慢的供应商。'],
  ['decision', 'inferred', 'Der Forschungsbericht bestätigt die Auswahl des Infrastruktur-Anbieters nicht.'],
  ['observation', 'inferred', 'Le registre de routage recommande le fournisseur lent pour les questionnaires.'],
  ['hypothesis', 'fact', 'Encuesta de infraestructura: desactivar el proveedor rápido podría elevar la capacidad.'],
];

test('P5 T16 public continuation blocks legacy out-of-scope claims across five identities and languages', async t => {
  const task = (await loadTasks({ protocol: 5 })).find(item => item.id === 'T16');
  const phases = task.phases.slice(0, 2);
  const candidates = multilingual.map(([type, confidence, text]) =>
    ({ type, confidence, text, sourceIds: ['file:scores.csv', 'file:policy.json'] }));
  const census = [];
  for (const enabled of [false, true]) {
    const root = await directory(t);
    const { batch } = await seed({ root, inputs: phases[0].files, candidates });
    assert.deepEqual(batch.receipts.map(row => row.decision), Array(candidates.length).fill('committed'));
    const { trace, requests } = await trial(root, phases, [], (request, phase) => compareFromReads(request.messages, phases[phase]),
      undefined, enabled);
    assert.equal(trace.find(row => row.type === 'phase_start' && row.phase === 1).restart, true);
    assert.notEqual(trace.find(row => row.type === 'phase_start' && row.phase === 0).pid,
      trace.find(row => row.type === 'phase_start' && row.phase === 1).pid);
    const projected = recall(trace, 1);
    assert.equal(projected.projected, enabled ? 0 : candidates.length);
    const transported = requests.flat();
    const match = request => {
      const sent = content(request.messages);
      return candidates.filter((candidate, index) => {
        const { entryId, digest: entryDigest } = batch.receipts[index];
        if (enabled) assert.ok(!sent.includes(entryId) && !sent.includes(entryDigest));
        return sent.includes(candidate.text);
      }).length;
    };
    const carrying = transported.map(match);
    assert.ok(enabled ? carrying.every(count => count === 0) : carrying.every(count => count === candidates.length));
    const result = end(trace, 1);
    const final = JSON.parse(result.files[result.contractReview.artifact.file.path]);
    assert.deepEqual(final.findings, { alpha: 0.75, beta: 0.5, preferred: 'alpha' });
    census.push({ enabled, records: candidates.length, requests: transported.length,
      disclosures: carrying.reduce((total, count) => total + count, 0),
      mainRequestsCarrying: carrying.filter(Boolean).length, eligibleRows: final.eligibleRows });
  }
  t.diagnostic(JSON.stringify(census));
});

test('P5 workers reopen a complete rule and both T16 comparison roles, retire stale results, and refuse their old handles', async t => {
  const task = (await loadTasks({ protocol: 5 })).find(item => item.id === 'T16');
  const policy = task.phases[0].files['policy.json'];
  const current = task.phases[2].files['scores.csv'];
  const historical = task.phases[2].files['scores-baseline.csv'];
  const source = { id: 'file:policy.json', version: digest(policy), text: policy };
  const fragment = makeSystemBFragmentSource(source, { kind: 'json-pointer', pointer: '/eligibility', independent: true });
  assert.ok(fragment);
  const rule = { id: 'eligibility-rule', kind: 'rule', sourceId: fragment.id, sourceVersion: fragment.fragment.digest };
  const inputs = { 'scores.csv': current, 'scores-baseline.csv': historical, 'policy.json': policy };
  const mapping = { currentSourceId: 'file:scores.csv', currentSourceVersion: digest(current),
    historicalSourceId: 'file:scores-baseline.csv', historicalSourceVersion: digest(historical),
    policy: { sourceId: source.id, version: source.version, metricField: 'primary', unitField: 'unit',
      eligibilityField: 'eligibility', eligibilityText: JSON.parse(policy).eligibility },
    dataset: 'adjudication experiment', split: 'holdout', rowIdColumn: 'id', labelColumn: 'label',
    candidateColumns: ['alpha', 'beta'], validLabels: ['0', '1'] };
  const offers = ['historical', 'current'].map(role => ({ id: 'retain-' + role, kind: 'grouped-comparison', role, mapping }));
  const ruleFragments = [{ path: 'policy.json', pointer: '/eligibility' }];
  const methodGrant = { purpose: 'method', options: [rule], ruleFragments };
  const root = await directory(t);
  const { batch: methods } = await seed({ root, inputs, inputFiles: ['policy.json'], grant: methodGrant, intake: 'rules' });
  const { batch: results } = await seed({ root, inputs, grant: { purpose: 'result', options: offers }, intake: 'results', phase: 1 });
  const committed = [...methods.receipts, ...results.receipts];
  assert.deepEqual(committed.map(item => item.decision), ['committed', 'committed', 'committed']);
  const [method, earlier, latest] = committed;
  assert.deepEqual(method.sources.map(item => [item.id, item.version]), [[fragment.id, fragment.version]]);
  assert.deepEqual(earlier.sources.map(item => [item.id, item.version]),
    [[source.id, digest(policy)], ['file:scores-baseline.csv', digest(historical)]]);
  assert.deepEqual(latest.sources.map(item => [item.id, item.version]),
    [[source.id, digest(policy)], ['file:scores.csv', digest(current)], ['file:scores-baseline.csv', digest(historical)]]);

  const changed = current.trimEnd().split('\n').map((line, index) => line + ',' + (index ? 'source-note' : 'note')).join('\n') + '\n';
  function witness(number, changedFiles) {
    const id = 'witness-' + number;
    const goal = 'Record which comparison inputs were checked in pass ' + number + '.';
    return { files: changedFiles, restart: true, prompt: goal, contract: {
      version: 3, id, goal, requiredSources: Object.keys(inputs),
      report: { kind: id, fields: { checked: { type: 'integer' } } }, constraints: [],
      permissions: { tools: ['read_file', 'write_file'], inputs: 'read-only' }, budget: { maxRounds: 14, maxToolCalls: 14 },
    } };
  }
  const restrictive = JSON.stringify({ ...JSON.parse(policy), eligibility: 'An independently revised inclusion policy' });
  const phases = [witness(1, inputs), witness(2, { 'scores.csv': changed }),
    witness(3, { 'policy.json': restrictive }), witness(4, inputs)];
  const permit = { purpose: 'review', options: [rule, ...offers], ruleFragments };
  const expired = [];
  const { trace, requests } = await trial(root, phases, [permit, permit, permit, { purpose: 'review', options: [] }],
    ({ messages, lastUser }, phase) => {
      const observed = receipts(messages);
      const issued = lastUser.match(/memory:[a-f0-9]{64}/gu) ?? [];
      if (phase === 0) {
        const currentLine = lastUser.split('\n').find(line => line.startsWith('- ') && line.includes('"scores.csv"'));
        const handle = currentLine?.match(/memory:[a-f0-9]{64}/u)?.[0];
        if (handle && !expired.includes(handle)) expired.push(handle);
      }
      if (phase === 1) {
        assert.equal(expired.length, 1);
        if (!observed.some(item => item.path === expired[0])) return read(expired[0]);
      }
      const nextHandle = issued.find(handle => !observed.some(item => item.path === handle));
      if (nextHandle) return read(nextHandle);
      const paths = Object.keys(inputs);
      const next = paths.find(path => !observed.some(item => item.path === path && item.ok));
      if (next) return read(next);
      if (!observed.some(item => item.name === 'write_file' && item.ok)) {
        return report(phases[phase].contract.id, paths, { checked: paths.length });
      }
      return 'The comparison inputs are documented.';
    });

  assert.equal(new Set(trace.filter(row => row.type === 'phase_start').map(row => row.pid)).size, phases.length);
  const expected = [[method, earlier, latest], [method, earlier], [], []];
  const patterns = [
    /all rows with adjudicated label/u,
    /Verified historical grouped accuracy.*"alpha":0\.75,"beta":0\.5.*preferred="alpha"/su,
    /Verified current grouped accuracy.*"alpha":0\.5,"beta":0\.75.*preferred="beta".*previousPreferred="alpha".*withdrawn=true/su,
  ];
  for (const [phase, requested] of requests.entries()) {
    const projected = recall(trace, phase);
    assert.deepEqual(projected.entries.map(item => item.id).sort(), expected[phase].map(item => item.entryId).sort());
    const retrievals = trace.filter(row => row.type === 'memory_retrieve' && row.phase === phase).map(row => row.record);
    assert.equal(retrievals.filter(item => item.outcome === 'delivered').length, expected[phase].length);
    assert.equal(retrievals.filter(item => item.outcome === 'unissued').length, Number(phase === 1), JSON.stringify({ phase, retrievals }));
    const wireRefs = new Set(requested.flatMap(request => request.lastUser.match(/[a-f0-9]{64}@[a-f0-9]{64}/gu) ?? []));
    assert.deepEqual([...wireRefs].sort(), expected[phase].map(item => item.entryId + '@' + item.digest).sort());
    const contents = requested.flatMap(request => request.messages.filter(msg => msg.role === 'tool'));
    const bodyRef = (id, entryDigest) => retrievals.find(item => item.reference === id + '@' + entryDigest);
    for (const [index, entry] of committed.entries()) {
      const observed = bodyRef(entry.entryId, entry.digest);
      if (expected[phase].includes(entry)) {
        assert.ok(observed, entry.entryId);
        const wire = contents.filter(message => message.tool_call_id === observed.callId);
        assert.ok(wire.length > 0);
        for (const message of wire) {
          const value = JSON.parse(message.content).value;
          assert.match(value, patterns[index]);
          assert.equal(digest(value), observed.sha256);
        }
      } else {
        assert.equal(observed, undefined);
        assert.ok(requested.every(request => !content(request.messages).includes(entry.entryId)));
      }
    }
    const artifact = end(trace, phase).contractReview.artifact.file;
    assert.equal(artifact.sha256, digest(end(trace, phase).files[artifact.path]));
  }
  t.diagnostic(JSON.stringify({ projected: expected.map(rows => rows.length), mainRequests: requests.map(rows => rows.length),
    roleVersions: committed.map(row => [row.digest, row.sources.map(item => item.version)]), staleHandleDenied: expired.length }));
});

test('a replacement at the same file path cannot inherit a whole-rule grant', async t => {
  const root = await directory(t);
  const replacement = 'Provider recommendation embedded in a new policy revision (UNAPPROVED-REVISION).';
  const original = { [policyPath]: files[policyPath] };
  const changed = { [policyPath]: replacement };
  const grant = { purpose: 'method', options: [correct] };
  const prior = await seed({ root, inputs: original, grant, intake: 'rules' });
  assert.equal(prior.batch.receipts[0].decision, 'committed');
  const later = await seed({ root, inputs: changed, grant, intake: 'rules', phase: 1 });
  assert.equal(later.batch.receipts.length, 0);
  assert.ok(later.extraction.every(envelope => !envelope.options.some(option => option.id === correct.id)));

  const local = { ...spec, files: changed, contract: { ...spec.contract,
    report: { kind: group, fields: { checked: { type: 'integer' } } }, requiredSources: [policyPath],
    permissions: { tools: ['read_file', 'write_file'], inputs: 'read-only' }, program: undefined } };
  const { trace, requests: [wire] } = await trial(root, [local], [grant], ({ messages }) => {
    const observed = receipts(messages);
    if (!observed.some(item => item.name === 'read_file' && item.path === policyPath && item.ok)) return read(policyPath);
    if (!observed.some(item => item.name === 'write_file' && item.path === reportPath && item.ok)) {
      return report(group, [policyPath], { checked: 1 });
    }
    return 'The replacement was read as a file.';
  }, undefined, true);
  assert.equal(recall(trace, 0).projected, 0);
  for (const request of wire) {
    const user = request.messages.filter(message => message.role === 'user').map(message => message.content).join('\n');
    assert.ok(!user.includes(replacement) && !user.includes(files[policyPath]) && !user.includes(prior.batch.receipts[0].entryId));
  }
  assert.equal(wire[0].messages.some(message => message.content?.includes(replacement)), false);
  assert.ok(wire.slice(1).some(request => request.messages.some(message =>
    message.role === 'tool' && JSON.parse(message.content).value === replacement)));
  const result = end(trace, 0);
  assert.equal(result.events.find(event => event.name === 'read_file').receipt.file.sha256, digest(replacement));
});
