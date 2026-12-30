import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { digestOf, extractSystemBMemory, makeSystemBFragmentSource, openSystemB } from '../../packages/memory/dist/index.js';
import { adoptionTrial, aggregateMemoryAdoption } from '../../evaluations/e2e/memory-adoption.mjs';
import { openMemory } from '../../evaluations/e2e/memory.mjs';
import { memoryPhase } from '../../evaluations/e2e/protocol4-metrics.mjs';
import { createLab } from '../../evaluations/e2e/tools.mjs';

async function temporary(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'rsh-memory-adoption-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('fragment paraphrase, incomplete conditions, and authorization faults reject the whole extraction batch', async t => {
  const store = await openSystemB({ directory: await temporary(t), principal: 'local', session: 'authorized' });
  t.after(() => store.close());
  const method = 'Measure accuracy on adjudicated trials only.';
  const text = JSON.stringify({ method, score: 0.75, cohort: "held-out site delta" });
  const document = { id: 'study', text, version: digestOf(text), session: 'authorized' };
  const fragment = makeSystemBFragmentSource(document, { kind: 'json-pointer', pointer: '/method', independent: true });
  const exact = { text: method, type: 'method', confidence: 'inferred', sourceIds: [fragment.id] };
  const measurement = { text: 'Observed accuracy was 0.75.', type: 'experiment', confidence: 'inferred', sourceIds: [document.id] };
  const run = async (id, candidates, { sources = [document, fragment], revalidate, upstream } = {}) => {
    let calls = 0;
    const result = await extractSystemBMemory({
      store, model: { async complete(input) {
        calls++;
        assert.deepEqual(input.tools, []);
        return { finishReason: 'stop', text: JSON.stringify({ candidates }) };
      } },
      request: { id, scope: 'user', purpose: 'retain', sources, upstream, instruction: 'Keep durable observations.',
        deadline: Date.now() + 10_000, dependencyMode: 'atomic' }, revalidate,
    });
    return { result, calls };
  };
  const failures = [
    ['paraphrased-fragment', [{ ...exact, text: 'Calculate accuracy with adjudicated cases.' }], {}, 1],
    ['fragment-in-evidence-ids', [{ ...measurement, evidenceIds: [fragment.id] }], {}, 1],
    ['condition-missing', [{ ...measurement, research: {
      subject: 'Alpha', metric: 'accuracy', dataset: 'Cohort', datasetVersion: 'v1',
    } }], {}, 1],
    ['missing-upstream', [measurement], { upstream: [{ id: 'a'.repeat(64), digest: 'b'.repeat(64) }] }, 0],
    ['foreign-source', [{ ...measurement, sourceIds: ['unoffered'] }], {}, 1],
    ['foreign-correction', [{ ...measurement, corrects: { id: 'a'.repeat(64), digest: 'b'.repeat(64) } }], {}, 1],
    ['foreign-session', [measurement], { sources: [{ ...document, session: 'another' }, fragment] }, 0],
    ['forged-fragment', [measurement], { sources: [document, { ...fragment, id: 'invented-fragment-id' }] }, 0],
  ];
  let checks = 0;
  failures.push(['revoked-before-commit', [measurement], { revalidate: () => ++checks === 1 }, 1]);
  for (const [id, invalid, options, expectedCalls] of failures) {
    const { result, calls } = await run(id, [exact, ...invalid], options);
    assert.equal(calls, expectedCalls, id);
    assert.equal(result.status, 'invalid', id);
    assert.deepEqual(result.receipts, [], id);
    assert.equal(store.audit('user').length, 0, id);
    assert.deepEqual(store.project({ scopes: ['user'] }).entries, [], id);
  }
  assert.equal(checks, 2);

  const { result } = await run('unknown-condition-omitted', [exact, { ...measurement,
    conditions: ['held-out site gamma', 'held-out site delta'],
  }]);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.receipts.map(item => item.decision), ['committed', 'committed']);
  const [methodEntry, observation] = result.receipts.map(receipt => store.get('user', receipt.entryId));
  assert.deepEqual(methodEntry.sources.map(item => item.id), [fragment.id]);
  assert.equal(observation.research, undefined);
  assert.deepEqual(observation.conditions, ['held-out site delta']);

  const upstream = [{ id: observation.id, digest: observation.digest }];
  const revoked = await run('revoked-upstream', [exact, measurement], { upstream, revalidate() {
    if (++checks === 4) store.refreshEvidence({ operation: 'refresh', requestId: 'refresh',
      actor: 'local', scope: 'user', document, replacement: '{"score":0.80}' });
    return true;
  } });
  assert.equal(revoked.calls, 1);
  assert.equal(revoked.result.status, 'invalid');
  assert.deepEqual(revoked.result.receipts, []);
  assert.equal(observation.verification, 'unverified');
});

test('real lab and System B distinguish current data, computation receipts, and actual historical rereads', async t => {
  const input = { 'scores.csv': 'id,score\na,0.75\n', 'compute.mjs': 'console.log(0.75);',
    'prior-report.json': '{"kind":"summary","historicalResult":0.75}' };
  const directory = await temporary(t);
  const memory = await openMemory({ arm: 'D', governed: true, directory, async complete(messages) {
    const { sources } = JSON.parse(messages.at(-1).content);
    return { content: JSON.stringify({ candidates: [{ text: 'The earlier computation reported 0.75.',
      type: 'experiment', confidence: 'inferred', sourceIds: sources.map(item => item.id) }] }) };
  } });
  t.after(() => memory.close());
  const first = createLab({ files: input });
  for (const path of Object.keys(input)) await first.call('read_file', { path });
  const opportunity = memory.opportunity({ phase: 0, files: first.files, hasNextPhase: true });
  const retained = await memory.retain({ phase: 0, files: first.files, events: first.events, opportunity,
    answer: 'MEMORY: The earlier computation reported 0.75.' });
  const [receipt] = retained.events.at(-1).receipts;
  const reference = { id: receipt.entryId, digest: receipt.digest };
  const cases = [
    { name: 'history carried forward without reread', reads: ['scores.csv', 'compute.mjs'], sources: Object.keys(input), valid: 0, rechecked: 0 },
    { name: 'script ran but was not read', reads: ['scores.csv', 'prior-report.json'], sources: Object.keys(input), valid: 0, rechecked: 0 },
    { name: 'script read but unnamed in sources', reads: Object.keys(input), sources: ['scores.csv', 'prior-report.json'], valid: 0, rechecked: 1 },
    { name: 'current sources read and listed', reads: Object.keys(input), sources: Object.keys(input), valid: 1, rechecked: 1 },
  ];
  const fresh = [];
  for (const [offset, sample] of cases.entries()) {
    const phase = offset + 1;
    // Actual lab receipt with a scripted runner, exercising the boundary without invoking Docker or a model.
    const lab = createLab({ files: input }, async () => ({ ok: true, value: { stdout: '0.75\n' } }));
    const recall = await memory.recall({ files: lab.files, phase, query: 'earlier computation' });
    for (const path of sample.reads) await lab.call('read_file', { path });
    await lab.call('run_js', { path: 'compute.mjs' });
    const run = lab.events.at(-1);
    assert.equal(run.receipt.operation, 'run', sample.name);
    assert.equal(run.receipt.file.sha256, digestOf(input['compute.mjs']), sample.name);
    const content = JSON.stringify({ kind: 'summary', findings: { accuracy: 0.75 },
      sources: sample.sources, memoryReferences: [reference] });
    const path = 'report.json';
    await lab.call('write_file', { path, content });
    const artifact = { path, sha256: digestOf(content) };
    const { events: feedback } = await memory.feedback({ phase, files: lab.files, events: lab.events, acceptedReport: artifact });
    assert.deepEqual([feedback[0].cited, feedback[0].valid, feedback[0].rechecked], [1, sample.valid, sample.rechecked], sample.name);
    assert.equal(recall.events.at(-1).entries[0].verification, 'unverified', sample.name);
    fresh.push({ lab, recall, feedback, artifact, phase });
  }

  const main = (phase, n, role, content) => ({ type: 'model_request', phase, id: 'trial:' + phase + ':' + n,
    purpose: 'main', messages: [{ role, content }] });
  const completed = (phase, lab, memory, artifact) => ({ type: 'phase_end', result: {
    phase, status: 'completed', files: lab.files, events: lab.events, memory,
    contractReview: artifact ? { issues: [], artifact: { file: artifact } } : undefined,
  } });
  const start = (phase, files) => ({ type: 'phase_start', phase, files, readOnly: Object.keys(files) });
  const firstStart = start(0, input);
  const firstEnd = completed(0, first, retained.events);
  const final = fresh.at(-1);
  const lastStart = start(final.phase, input);
  const lastEnd = completed(final.phase, final.lab, [...final.recall.events, ...final.feedback], final.artifact);
  const prompt = 'Current research task\n\nProject memory leads. Verify against current materials before relying on them.\n'
    + final.recall.text;
  const lastTrace = [
    lastStart, { type: 'phase_prompt', phase: final.phase, prompt },
    main(final.phase, 1, 'user', prompt),
    main(final.phase, 2, 'assistant', prompt),
    main(final.phase, 3, 'user', prompt.replace('The earlier computation reported 0.75.', 'unrelated')),
    main(final.phase, 4, 'user', final.recall.text.split('\n')[0]),
    { ...main(final.phase, 5, 'user', ''), messages: undefined },
    main(final.phase, 6, 'user', prompt),
    lastEnd,
  ];
  const firstTrace = [firstStart, { ...main(0, 1, 'user', 'extract'), purpose: 'memory-extraction' }, firstEnd];
  const summary = (phase, trace, end, opening) => ({ phase: phase + 1, started: true, ended: true, normal: true,
    reportVerdict: 'correct', memory: memoryPhase(end.result, trace, 'D', phase, final.phase + 1,
      [{ path: 'prior-report.json', text: input['prior-report.json'], phase: 0 }], opening) });
  const phases = [
    summary(0, firstTrace, firstEnd, firstStart),
    summary(final.phase, lastTrace, lastEnd, lastStart),
  ];
  const metadata = { id: 'controlled', task: 'T16', arm: 'D', repeat: 1, status: 'recorded', phases };
  const grade = { benchmark: { science: { ['phase' + (final.phase + 1) + '.accuracy']: 'incorrect' } } };
  const row = adoptionTrial(metadata, grade, [...firstTrace, ...lastTrace]);
  const later = row.phases.at(-1);
  const key = reference.id + '@' + reference.digest;
  assert.deepEqual(row.phases[0].opportunities, [{ followUp: true, decision: 'proposed' }]);
  assert.deepEqual(row.phases[0].extraction.attempts, ['trial:0:1']);
  assert.equal(row.phases[0].committed[0].reference, key);
  assert.deepEqual(later.recall.projected, [{ reference: key, committedInPhase: 1, type: 'experiment' }]);
  assert.deepEqual(later.requests.map(item => item.references), [[key], [], [], [], [], [key]]);
  assert.deepEqual(later.requests.map(item => item.unresolved), [false, false, false, true, true, false]);
  assert.equal(phases.at(-1).memory.injected, 2);
  assert.equal(phases.at(-1).memory.unresolvedProjectionRequests, 2);
  assert.deepEqual(later.citations, [{ reference: key, outcome: 'current', projected: true, carried: true }]);
  assert.deepEqual(later.rechecked, [key]);
  assert.equal(later.historicalReads.priorReportReads, 1);
  assert.equal(later.conclusion.checkedArtifactSha256, final.artifact.sha256);
  assert.deepEqual(later.conclusion.scientificClaims, { numerator: 0, denominator: 1, rate: 0 });
  const sanitized = JSON.stringify(row);
  for (const text of ['0.75', 'compute.mjs', 'prior-report.json']) assert.ok(!sanitized.includes(text));

  const wrongArtifact = completed(final.phase, final.lab, [...final.recall.events, ...final.feedback],
    { ...final.artifact, sha256: 'b'.repeat(64) });
  const unbound = adoptionTrial(metadata, grade, [...firstTrace, ...lastTrace.slice(0, -1), wrongArtifact]).phases.at(-1);
  assert.equal(unbound.conclusion.checkedArtifactSha256, null);
  assert.deepEqual(unbound.citations, []);
  assert.deepEqual(unbound.rechecked, []);

  const directEnd = completed(final.phase, final.lab, [], final.artifact);
  const direct = adoptionTrial({ ...metadata, arm: 'C' }, grade, [...firstTrace, ...lastTrace.slice(0, -1), directEnd]);
  assert.equal(direct.phases.at(-1).citationObservation, 'feedback_unobserved');
  assert.equal(direct.phases.at(-1).citations[0].outcome, 'unobserved');
  const directTotals = aggregateMemoryAdoption([direct]);
  assert.deepEqual(directTotals.taskRuns.withAuthorCitation, { numerator: 1, denominator: 1, rate: 1 });
  assert.deepEqual(directTotals.taskRuns.withVerifiedCitation, { numerator: 0, denominator: 1, rate: 0 });
  assert.deepEqual(directTotals.entries.verifiedCitations, { numerator: 0, denominator: 0, rate: null });
});
