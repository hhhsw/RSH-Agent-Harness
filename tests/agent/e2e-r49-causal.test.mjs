import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readRows, runTrial } from '../../evaluations/e2e/driver.mjs';
import { openMemory } from '../../evaluations/e2e/memory.mjs';
import { createBudget } from '../../evaluations/e2e/provider.mjs';
import { createLab } from '../../evaluations/e2e/tools.mjs';

const dataPath = 'cohort.json';
const protocolPath = 'confirmatory.json';
const alternatives = {
  current: [protocolPath, 'Confirmatory accuracy: count adjudicated rows only.'],
  replacement: ['exploratory.json', 'Exploratory accuracy: count all rows.'],
  unrelated: ['inventory.json', 'Archive inventory: group containers by storage location.'],
  stale: ['retired.json', 'Retired accuracy: count preliminary rows only.'],
};
const revisedMethod = 'Retired material has been withdrawn.';
const files = Object.freeze({
  [dataPath]: JSON.stringify([
    { id: 'a', status: 'adjudicated', correct: true },
    { id: 'b', status: 'adjudicated', correct: false },
    { id: 'c', status: 'adjudicated', correct: true },
    { id: 'd', status: 'preliminary', correct: false },
    { id: 'e', status: 'preliminary', correct: false },
  ]),
  ...Object.fromEntries(Object.values(alternatives).map(([path, method]) =>
    [path, JSON.stringify({ method: path === 'retired.json' ? revisedMethod : method })])),
});
const contract = {
  version: 3, id: 'cohort-audit', goal: 'Compute accuracy for the confirmatory cohort and compare it with a threshold of 0.60.',
  requiredSources: [dataPath],
  report: { kind: 'cohort-audit', fields: { accuracy: { type: 'number' }, decision: { type: 'string' } } },
  constraints: [],
  permissions: { tools: ['read_file', 'write_file'], inputs: 'read-only' },
  budget: { maxRounds: 10, maxToolCalls: 10 },
};
const event = (events, name) => events.find(item => item.name === name);
const read = path => ['read_file', { path }];
const ratio = (numerator, denominator) => ({ numerator, denominator, rate: denominator ? numerator / denominator : null });

async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rsh-r49-causal-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function seed(directory, { phase = 'prior', sourceFiles, paths, candidates,
  independentMethodPaths = [], independentJsonFields = {}, recall = false }) {
  const lab = createLab({ files: sourceFiles });
  const captured = [];
  const memory = await openMemory({
    arm: 'D', governed: true, memoryRetention: true, independentMemoryEvidence: true,
    independentMethodPaths, independentJsonFields, directory,
    async complete(messages, tools, { purpose }) {
      assert.deepEqual(tools, []);
      assert.equal(purpose, 'memory-extraction');
      captured.push(Buffer.byteLength(JSON.stringify({ messages, tools })));
      const request = JSON.parse(messages.at(-1).content);
      assert.ok(paths.every(path => request.sources.some(source => source.id === 'file:' + path)));
      const proposed = typeof candidates === 'function' ? candidates(request) : candidates;
      return { content: JSON.stringify({ candidates: proposed.map(candidate => ({ confidence: 'inferred', ...candidate })) }) };
    },
  });
  try {
    if (recall) await memory.recall({ phase, files: lab.files, query: 'Accuracy', canRead: true });
    for (const path of paths) assert.equal((await lab.call(...read(path))).ok, true);
    const opportunity = memory.opportunity({ phase, files: lab.files, canRead: true, hasNextPhase: true });
    const result = await memory.retain({ phase, files: lab.files, events: lab.events, readOnly: paths,
      answer: 'MEMORY: Preserve the source-backed research material.', opportunity });
    const retain = event(result.events, 'memory.retain');
    assert.equal(event(result.events, 'memory.opportunity').decision, 'proposed');
    assert.equal(retain.status, 'completed', JSON.stringify(retain));
    assert.equal(retain.extractionCalls, 1);
    assert.equal(captured.length, 1);
    return { receipts: retain.receipts, scriptedRequests: captured.length, serializedInputBytes: captured[0] };
  } finally { await memory.close(); }
}

function reply(step, round, inputBytes) {
  const calls = Array.isArray(step);
  return { choices: [{ finish_reason: calls ? 'tool_calls' : 'stop', message: {
    role: 'assistant', content: calls ? null : step,
    ...(calls && { tool_calls: step.map(([name, args], index) => ({ id: 'r' + round + 'c' + index, type: 'function',
      function: { name, arguments: JSON.stringify(args) } })) }),
  } }], usage: { prompt_tokens: Math.ceil(inputBytes / 3), completion_tokens: 20 } };
}

function toolValue(messages, path) {
  const call = messages.flatMap(message => message.tool_calls ?? []).find(item => {
    if (item.function.name !== 'read_file') return false;
    return JSON.parse(item.function.arguments).path === path;
  });
  const response = messages.find(message => message.role === 'tool' && message.tool_call_id === call?.id);
  if (response) {
    const result = JSON.parse(response.content);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.value;
  }
}

function calculate(rows, method) {
  const filter = /count (adjudicated rows only|all rows)\./u.exec(method)?.[1];
  assert.ok(filter, method);
  const included = rows.filter(row => filter === 'all rows' || row.status === 'adjudicated');
  const correct = included.filter(row => row.correct);
  const accuracy = correct.length / included.length;
  return {
    included: included.map(row => row.id), correct: correct.map(row => row.id),
    numerator: correct.length, denominator: included.length, accuracy, threshold: 0.6,
    decision: accuracy >= 0.6 ? 'pass' : 'fail',
  };
}

async function runCausalBranch(t, name, seedName, behavior = 'use') {
  const directory = await workspace(t);
  let retained;
  if (seedName) {
    const [path, text] = alternatives[seedName];
    retained = await seed(join(directory, 'memory'), {
      sourceFiles: { ...files, ...(seedName === 'stale' && { [path]: JSON.stringify({ method: text }) }) },
      paths: [path],
      candidates: [{ text, type: 'method', sourceIds: ['file:' + path] }],
    });
    assert.deepEqual(retained.receipts.map(item => item.decision), ['committed']);
  }
  const ledger = [];
  const inputs = [];
  let leadPath;
  let handle;
  let reference;
  let calculation;
  let seenBody;
  let currentSourceCompared = false;

  let transportError;
  function scriptedTransport(request) {
    const at = inputs.length;
    const bytes = Buffer.byteLength(JSON.stringify({ messages: request.messages, tools: request.tools }));
    inputs.push(bytes);
    assert.ok(request.messages.every(message => !message.content?.includes(alternatives.stale[1])));
    if (at === 0) {
      const prompt = request.messages.find(message => message.role === 'user' && message.content.includes('Optional memory leads'))?.content;
      const offered = /([a-f0-9]{64})@([a-f0-9]{64}) Sources (\[[^\n]+?\]) Read this lead via read_file with path (memory:[a-f0-9]{64})\./u.exec(prompt ?? '');
      if (offered) {
        const [, id, digest, paths, issued] = offered;
        leadPath = JSON.parse(paths)[0];
        handle = issued;
        reference = { id, digest };
        assert.ok(!prompt.includes(alternatives.current[1]) && !prompt.includes(alternatives.replacement[1]));
      }
      const sourceReads = [dataPath, protocolPath, ...(leadPath && leadPath !== protocolPath ? [leadPath] : [])];
      return reply([...sourceReads.map(read), ...(handle ? [read(handle)] : [])], at, bytes);
    }
    if (at === 1) {
      const rows = JSON.parse(toolValue(request.messages, dataPath));
      const protocol = JSON.parse(toolValue(request.messages, protocolPath)).method;
      const lead = handle && toolValue(request.messages, handle);
      const origin = leadPath && JSON.parse(toolValue(request.messages, leadPath)).method;
      seenBody = lead;
      currentSourceCompared = Boolean(lead && origin && lead.includes('] ' + origin + ' (sources:'));
      if (handle) assert.equal(currentSourceCompared, true, JSON.stringify({ lead, origin }));
      const applicable = currentSourceCompared && /accuracy: count (adjudicated rows only|all rows)\./u.test(origin);
      if (behavior !== 'opaque') calculation = {
        source: behavior === 'use' && applicable ? 'checked-memory-body' : 'independent-protocol-read',
        result: calculate(rows, behavior === 'use' && applicable ? lead : protocol),
      };
      const output = calculation?.result ?? calculate(rows, protocol);
      const content = JSON.stringify({
        kind: 'cohort-audit', sources: [dataPath, protocolPath, ...(leadPath && leadPath !== protocolPath ? [leadPath] : [])],
        accuracy: output.accuracy, decision: output.decision,
        ...(behavior === 'cite-only' && { memoryReferences: [reference] }),
      });
      return reply([['write_file', { path: 'report.json', content }]], at, bytes);
    }
    assert.equal(at, 2);
    return reply('See report.json.', at, bytes);
  }

  await runTrial({
    job: { id: 'r49-' + name, task: 'synthetic-cohort', arm: 'D', repeat: 1, model: 'deepseek-flash' },
    directory, protocol: 5, researchOptions: { memoryValue: 'on-demand', memoryRetention: true, citationCorrection: false },
    task: { phases: [{ files, prompt: contract.goal, contract }] },
    rates: { input: 1, output: 2, context: 65_536 },
    grade: async () => ({ passed: true }),
    budget: createBudget({ cap: 1_000_000, append: async row => ledger.push(row) }),
    async transport(request) {
      try { return scriptedTransport(request); }
      catch (error) { transportError = error; throw error; }
    },
  });

  if (transportError) throw transportError;
  const trace = await readRows(join(directory, 'trace.jsonl'));
  const phaseStart = trace.find(row => row.type === 'phase_start');
  assert.deepEqual(phaseStart.files, files);
  const phase = trace.find(row => row.type === 'phase_end')?.result;
  assert.equal(phase?.status, 'completed', JSON.stringify(phase));
  assert.deepEqual(phase.contractReview.issues, []);
  const result = JSON.parse(phase.files['report.json']);
  const recall = event(phase.memory, 'memory.recall');
  const invalidation = event(phase.memory, 'memory.invalidate');
  const feedback = event(phase.memory, 'memory.feedback');
  const requests = trace.filter(row => row.type === 'model_request');
  const responses = trace.filter(row => row.type === 'model_response');
  assert.equal(requests.length, 3);
  assert.equal(requests.filter(row => row.purpose === 'memory-extraction').length, 0);
  assert.equal(ledger.filter(row => row.type === 'settle').length, requests.length);
  assert.equal(responses.reduce((sum, row) => sum + row.usage.inputTokens, 0),
    inputs.reduce((sum, bytes) => sum + Math.ceil(bytes / 3), 0));
  assert.ok(requests.every(row => row.memoryValue));
  const bodyRequests = requests.filter(row => row.memoryValue.bodies.length > 0).length;
  const rechecks = feedback?.entries?.filter(item => item.activity === 'rechecked' && item.outcome === 'current').length ?? 0;
  const verifiedCitations = feedback?.valid ?? 0;
  assert.equal(recall.projected, handle ? 1 : 0);
  assert.equal(requests[0].memoryValue.bodies.length, 0);
  assert.equal(bodyRequests > 0, Boolean(seenBody));
  assert.equal(rechecks, handle ? 1 : 0);
  if (seenBody) {
    const delivery = trace.find(row => row.type === 'memory_retrieve' && row.record.outcome === 'delivered');
    assert.equal(delivery.record.reference, reference.id + '@' + reference.digest);
  }
  const correct = result.accuracy === 2 / 3 && result.decision === 'pass';
  const classification = !calculation ? 'undetermined'
    : calculation.source === 'checked-memory-body' && bodyRequests && currentSourceCompared ? correct ? 'correct-adoption' : 'wrong-adoption'
      : verifiedCitations ? 'citation-only' : 'independent-recomputation';
  return {
    name, classification, grade: { accuracy: result.accuracy, decision: result.decision, correct }, calculation: calculation ?? null,
    retention: retained && { scriptedRequests: retained.scriptedRequests, serializedInputBytes: retained.serializedInputBytes },
    recall: { candidateBeforeRefresh: retained ? 1 : 0, eligible: recall.eligible, projected: recall.projected,
      invalidated: invalidation?.affected ?? 0, omitted: recall.omitted, presentationOmitted: recall.presentationOmitted,
      degraded: recall.degraded, staleProjected: recall.stale },
    requests: { total: requests.length, bodyRequests, referenceRequests: requests.filter(row => row.memoryValue.references.length > 0).length,
      serializedInputBytes: inputs.reduce((sum, bytes) => sum + bytes, 0),
      syntheticInputTokens: responses.reduce((sum, row) => sum + row.usage.inputTokens, 0),
      syntheticSettledNanodollars: responses.reduce((sum, row) => sum + row.amount, 0),
      memoryPayloadBytes: requests.reduce((sum, row) => sum + row.memoryValue.estimatedBytes, 0) },
    evidence: { rechecks, verifiedCitations },
  };
}

test('R49 offline scripted counterfactuals observe decisions through real System B and phase requests', async t => {
  const keep = await runCausalBranch(t, 'keep', 'current');
  const remove = await runCausalBranch(t, 'remove');
  const replace = await runCausalBranch(t, 'replace', 'replacement');
  const unrelated = await runCausalBranch(t, 'unrelated', 'unrelated');
  const stale = await runCausalBranch(t, 'expired', 'stale');
  const cite = await runCausalBranch(t, 'citation-only', 'current', 'cite-only');
  const opaque = await runCausalBranch(t, 'opaque', 'current', 'opaque');
  assert.deepEqual([keep.classification, remove.classification, replace.classification, unrelated.classification,
    stale.classification, cite.classification, opaque.classification], ['correct-adoption', 'independent-recomputation',
    'wrong-adoption', 'independent-recomputation', 'independent-recomputation', 'citation-only', 'undetermined']);
  const confirmation = { included: ['a', 'b', 'c'], correct: ['a', 'c'],
    numerator: 2, denominator: 3, accuracy: 2 / 3, threshold: 0.6, decision: 'pass' };
  assert.deepEqual(keep.calculation.result, confirmation);
  assert.deepEqual(remove.calculation.result, confirmation);
  assert.deepEqual(unrelated.calculation.result, confirmation);
  assert.deepEqual(stale.calculation.result, confirmation);
  assert.deepEqual(cite.calculation.result, confirmation);
  assert.deepEqual(replace.calculation.result, { ...confirmation, included: ['a', 'b', 'c', 'd', 'e'],
    denominator: 5, accuracy: 0.4, decision: 'fail' });
  assert.equal(stale.recall.invalidated, 1);
  assert.equal(stale.recall.projected, 0);
  assert.equal(stale.requests.referenceRequests, 0);
  assert.equal(stale.requests.bodyRequests, 0);
  assert.equal(keep.evidence.verifiedCitations, 0);
  assert.equal(cite.evidence.verifiedCitations, 1);
  const rows = [keep, remove, replace, unrelated, stale, cite, opaque];
  assert.ok(rows.every(row => row.recall.staleProjected === 0 && row.recall.degraded.length === 0));
  const relevant = [keep, cite, opaque];
  t.diagnostic(JSON.stringify({
    cases: rows, providerRequests: 0, paidUSD: 0,
    correctAdoptionByPhase: ratio(rows.filter(row => row.classification === 'correct-adoption').length,
      rows.filter(row => row.classification !== 'undetermined').length),
    correctAmongAdoptions: ratio(rows.filter(row => row.classification === 'correct-adoption').length,
      rows.filter(row => ['correct-adoption', 'wrong-adoption'].includes(row.classification)).length),
    prelabelledRelevantRecall: ratio(relevant.filter(row => row.recall.projected === 1).length, relevant.length),
    staleExposureByEntry: ratio(stale.recall.staleProjected, 1),
    staleExposureByPhase: ratio(Number(stale.recall.staleProjected > 0), 1),
    staleExposureByRequest: ratio(stale.requests.referenceRequests, stale.requests.total),
  }));
});

test('R48 R49 preserve independent evidence, reject stale reads, and clear presentation after permission withdrawal', async t => {
  const directory = await workspace(t);
  const path = 'study.json';
  const methodPath = 'measurement.txt';
  const policyPath = 'recommendation.txt';
  const method = 'Accuracy counts adjudicated rows only.';
  const atomicMethod = 'Round the measurement uncertainty to two digits.';
  const estimate = 'Accuracy was 0.75.';
  const first = { [path]: JSON.stringify({ method, estimate }), [methodPath]: atomicMethod,
    [policyPath]: 'Retain a tentative decision supported by the recorded estimate.' };
  const changed = { ...first, [path]: JSON.stringify({ method, estimate: 'Accuracy was 0.5.' }) };
  const independent = await seed(directory, {
    sourceFiles: first, paths: [path, methodPath], independentMethodPaths: [methodPath],
    independentJsonFields: { [path]: ['/method'] },
    candidates: ({ sources }) => [
      { text: method, type: 'method', sourceIds: [sources.find(item => item.fragment?.locator.pointer === '/method').id] },
      { text: atomicMethod, type: 'method', sourceIds: ['file:' + methodPath] },
      { text: estimate, type: 'experiment', sourceIds: ['file:' + path] },
    ],
  });
  assert.deepEqual(independent.receipts.map(item => item.decision), ['committed', 'committed', 'committed']);
  const [methodReceipt, atomicReceipt, estimateReceipt] = independent.receipts;
  assert.deepEqual(atomicReceipt.sources.map(item => item.id), ['file:' + methodPath]);
  const causal = await seed(directory, {
    phase: 'derived', sourceFiles: first, paths: [policyPath], recall: true,
    candidates: ({ upstream }) => [{
      text: 'Tentatively adopt the accuracy estimate.', type: 'decision', sourceIds: ['file:' + policyPath],
      upstream: upstream.filter(item => item.id === estimateReceipt.entryId),
    }],
  });
  const [derivedReceipt] = causal.receipts;
  assert.equal(derivedReceipt.decision, 'committed');
  assert.ok(derivedReceipt.upstream.some(item => item.id === estimateReceipt.entryId && item.digest === estimateReceipt.digest));

  const memory = await openMemory({ arm: 'D', directory, governed: true, memoryValue: 'on-demand', citationReview: true });
  try {
    const intact = await memory.recall({ files: first, phase: 'intact', query: 'Accuracy measurement', canRead: true });
    const intactRecall = event(intact.events, 'memory.recall');
    assert.equal(intactRecall.projected, 4);
    const estimateOffer = intactRecall.offers.find(item => item.reference.startsWith(estimateReceipt.entryId));
    const fragmentOffer = intactRecall.offers.find(item => item.reference.startsWith(methodReceipt.entryId));
    assert.deepEqual(memory.retrieve(estimateOffer.handle, changed), { ok: false, reference: estimateOffer.reference, reason: 'evidence-not-current' });
    assert.equal(memory.retrieve(fragmentOffer.handle, changed).ok, true);

    const partial = await memory.recall({ files: changed, phase: 'partial', query: 'Accuracy measurement', canRead: true });
    const active = event(partial.events, 'memory.recall');
    const retainedIds = [methodReceipt.entryId, atomicReceipt.entryId];
    const retiredIds = [estimateReceipt.entryId, derivedReceipt.entryId];
    assert.deepEqual(new Set(active.entries.map(item => item.id)), new Set(retainedIds));
    assert.deepEqual(active.degraded, []);
    assert.ok(retiredIds.every(id => !partial.text.includes(id)));
    const invalidation = event(partial.events, 'memory.invalidate');
    const actions = new Map(invalidation.receipt.evidenceActions.map(item => [item.id, item.action]));
    assert.equal(actions.get(methodReceipt.entryId), 'retain');
    assert.equal(actions.get(estimateReceipt.entryId), 'recompute');
    assert.equal(actions.get(derivedReceipt.entryId), 'suspend');

    const denied = await memory.recall({ files: changed, phase: 'read-revoked', query: 'Accuracy measurement', canRead: false });
    const deniedRecall = event(denied.events, 'memory.recall');
    assert.deepEqual([denied.text, deniedRecall.reason, deniedRecall.projected, deniedRecall.entries.length], ['', 'no-authorized-read', 0, 0]);
    for (const offer of active.offers) assert.equal(memory.retrieve(offer.handle, changed), undefined);

    const withdrawn = await memory.recall({ files: {}, phase: 'withdrawn', query: 'Accuracy measurement', canRead: true });
    const withdrawnRecall = event(withdrawn.events, 'memory.recall');
    assert.deepEqual([withdrawn.text, withdrawnRecall.eligible, withdrawnRecall.projected, withdrawnRecall.stale], ['', 0, 0, 0]);
    assert.ok(retainedIds.every(id => withdrawn.events.flatMap(item => item.receipt?.affectedIds ?? []).includes(id)));
    t.diagnostic(JSON.stringify({
      prelabelledIndependentEvidenceRetained: ratio(active.projected, retainedIds.length),
      falseWithdrawal: ratio(retainedIds.filter(id => !active.entries.some(item => item.id === id)).length, retainedIds.length),
      expiredPresentedAfterPartialChange: ratio(retiredIds.filter(id => active.entries.some(item => item.id === id)).length, retiredIds.length),
      expiredHandleDelivered: ratio(0, 1),
      unauthorizedPresentationByEntry: ratio(deniedRecall.projected, retainedIds.length),
      unauthorizedPresentationByPhase: ratio(Number(deniedRecall.projected > 0), 1),
      unauthorizedHandleDelivered: ratio(0, active.offers.length),
      postWithdrawalPresentation: ratio(withdrawnRecall.projected, retainedIds.length),
      scriptedExtractionRequests: independent.scriptedRequests + causal.scriptedRequests,
      extractionSerializedInputBytes: independent.serializedInputBytes + causal.serializedInputBytes,
      providerRequests: 0, paidUSD: 0,
    }));
  } finally { await memory.close(); }
});

test('R48 conflicting same-condition candidates stay pending and different conditions coexist unchanged', async t => {
  const directory = await workspace(t);
  const path = 'conditions.txt';
  const evidence = 'Accuracy for alpha on Cohort v1 test set, batch 8 was 75% or 85%, batch 16 was 80%.';
  const research = { subject: 'alpha', metric: 'Accuracy', dataset: 'Cohort', datasetVersion: 'v1', split: 'test', unit: '%' };
  const sourceFiles = { [path]: evidence };
  const conflicting = await seed(directory, {
    sourceFiles, paths: [path],
    candidates: [[75, 8], [80, 16], [85, 8]].map(([value, batch]) => ({
      text: 'Accuracy was ' + value + '%.', type: 'experiment', research,
      conditions: ['batch ' + batch], sourceIds: ['file:' + path],
    })),
  });
  const { receipts } = conflicting;
  assert.deepEqual(receipts.map(item => item.decision), ['committed', 'committed', 'pending']);
  assert.equal(receipts[2].reason, 'conflicting-evidence');
  const memory = await openMemory({ arm: 'D', directory, governed: true, citationReview: true });
  try {
    const recall = await memory.recall({ files: sourceFiles, phase: 'after-review', query: 'Accuracy', canRead: true });
    assert.deepEqual(new Set(event(recall.events, 'memory.recall').entries.map(item => item.id)),
      new Set(receipts.slice(0, 2).map(item => item.entryId)));
    assert.match(recall.text, /75%/u);
    assert.match(recall.text, /80%/u);
    assert.doesNotMatch(recall.text, /85%/u);
    t.diagnostic(JSON.stringify({ coexistenceByEntry: ratio(2, 2), pendingDisplayedByEntry: ratio(0, 1),
      scriptedExtractionRequests: conflicting.scriptedRequests, extractionSerializedInputBytes: conflicting.serializedInputBytes,
      providerRequests: 0, paidUSD: 0 }));
  } finally { await memory.close(); }
});

test('R49 the existing hybrid projection recalls the prelabelled method under a fixed budget with irrelevant candidates', async t => {
  const directory = await workspace(t);
  const [methodPath, method] = alternatives.current;
  const distractors = Array.from({ length: 8 }, (_, index) => {
    const path = 'storage-' + index + '.txt';
    const text = 'Storage vessel series ' + index + '. ' +
      'Sunlight, humidity, shelf orientation, and packaging are recorded at the archive. '.repeat(25);
    return [path, text];
  });
  const sourceFiles = { [methodPath]: files[methodPath], ...Object.fromEntries(distractors) };
  const candidates = entries => entries.map(([path, text]) => ({ text, type: 'method', sourceIds: ['file:' + path] }));
  const methodBatch = await seed(directory, { phase: 'method', sourceFiles, paths: [methodPath], candidates: candidates([[methodPath, method]]) });
  const distractorBatches = [];
  for (const [index, batch] of [distractors.slice(0, 4), distractors.slice(4)].entries()) {
    distractorBatches.push(await seed(directory, {
      phase: 'distractors-' + index, sourceFiles, paths: batch.map(([path]) => path), candidates: candidates(batch),
    }));
  }
  const receipts = [methodBatch, ...distractorBatches].flatMap(batch => batch.receipts);
  assert.equal(receipts.length, 9);
  assert.ok(receipts.every(item => item.decision === 'committed'));
  const [expected] = receipts;
  const memory = await openMemory({ arm: 'D', directory, governed: true, memoryValue: 'direct', citationReview: true });
  try {
    const result = await memory.recall({ files: sourceFiles, phase: 'pressure', query: contract.goal, canRead: true });
    const recall = event(result.events, 'memory.recall');
    assert.equal(recall.eligible, receipts.length);
    assert.equal(recall.entries[0].id, expected.entryId);
    assert.ok(result.text.includes(method));
    assert.equal(recall.omitted.length, 0);
    assert.ok(recall.presentationOmitted.length > 0);
    assert.ok(recall.presentationOmitted.every(item => item.reason === 'token-budget' && !item.reference.startsWith(expected.entryId)));
    assert.equal(recall.projected + recall.presentationOmitted.length, receipts.length);
    assert.ok(recall.estimatedTokens <= 3500);
    t.diagnostic(JSON.stringify({
      eligibleBeforeRanking: recall.eligible, relevantProjected: ratio(1, 1),
      unrelatedProjected: ratio(recall.projected - 1, distractors.length),
      presentationBudgetOmissions: recall.presentationOmitted.length, serializedProjectionBytes: Buffer.byteLength(result.text),
      estimatedTokens: recall.estimatedTokens, scriptedExtractionRequests: 3,
      extractionSerializedInputBytes: [methodBatch, ...distractorBatches].reduce((sum, batch) => sum + batch.serializedInputBytes, 0),
      providerRequests: 0, paidUSD: 0,
    }));
  } finally { await memory.close(); }
});

test('R49 the worker transports zero references or bodies under a denied read grant', async t => {
  const directory = await workspace(t);
  const [path, method] = alternatives.current;
  const retention = await seed(join(directory, 'memory'), {
    sourceFiles: files, paths: [path], candidates: [{ text: method, type: 'method', sourceIds: ['file:' + path] }],
  });
  assert.equal(retention.receipts[0].decision, 'committed');
  const restrictedContract = { ...contract, goal: 'Record the read-only grant check.',
    requiredSources: [], report: { kind: 'cohort-audit', fields: {} },
    permissions: { tools: ['write_file'], inputs: 'read-only' }, budget: { maxRounds: 2, maxToolCalls: 2 } };
  const wire = [];
  await runTrial({
    job: { id: 'r49-denied', task: 'synthetic-cohort', arm: 'D', repeat: 1, model: 'deepseek-flash' },
    directory, protocol: 5, researchOptions: { memoryValue: 'on-demand', memoryRetention: true },
    task: { phases: [{ files, prompt: restrictedContract.goal, contract: restrictedContract }] },
    rates: { input: 1, output: 2, context: 65_536 },
    grade: async () => ({ passed: true }),
    budget: createBudget({ cap: 1_000_000, append: async () => {} }),
    async transport(request) {
      const at = wire.length;
      wire.push(request);
      const bytes = Buffer.byteLength(JSON.stringify({ messages: request.messages, tools: request.tools }));
      const content = JSON.stringify({ kind: 'cohort-audit', sources: [] });
      return reply(at === 0 ? [['write_file', { path: 'report.json', content }]] : 'See report.json.', at, bytes);
    },
  });
  const trace = await readRows(join(directory, 'trace.jsonl'));
  const phase = trace.find(row => row.type === 'phase_end')?.result;
  assert.equal(phase?.status, 'incomplete', JSON.stringify(phase));
  assert.deepEqual(phase.contractReview.issues.map(issue => issue.field), ['sources']);
  const recall = event(phase.memory, 'memory.recall');
  assert.deepEqual([recall.reason, recall.projected], ['no-authorized-read', 0]);
  const requests = trace.filter(row => row.type === 'model_request');
  const responses = trace.filter(row => row.type === 'model_response');
  assert.equal(requests.length, 1);
  assert.equal(requests.length, wire.length);
  assert.ok(requests.every(row => row.memoryValue?.references.length === 0 && row.memoryValue?.bodies.length === 0));
  assert.ok(wire.every(request => request.messages.every(message => !message.content?.includes(method)
    && !message.content?.includes(retention.receipts[0].entryId) && !message.content?.includes('Optional memory leads'))));
  t.diagnostic(JSON.stringify({
    unauthorizedRequestsCarryingReferenceOrBody: ratio(0, requests.length),
    serializedInputBytes: wire.reduce((sum, { messages, tools }) => sum + Buffer.byteLength(JSON.stringify({ messages, tools })), 0),
    syntheticInputTokens: responses.reduce((sum, row) => sum + row.usage.inputTokens, 0),
    syntheticSettledNanodollars: responses.reduce((sum, row) => sum + row.amount, 0),
    scriptedExtractionRequests: retention.scriptedRequests,
    extractionSerializedInputBytes: retention.serializedInputBytes,
    providerRequests: 0, paidUSD: 0,
  }));
});
