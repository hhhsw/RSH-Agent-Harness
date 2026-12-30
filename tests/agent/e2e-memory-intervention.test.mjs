import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { digest, readRows, runTrial } from '../../evaluations/e2e/driver.mjs';
import { gradeV5 } from '../../evaluations/e2e/grader.mjs';
import { createBudget } from '../../evaluations/e2e/provider.mjs';
import { loadTasks } from '../../evaluations/e2e/tasks.mjs';

const kinds = ['claim-initial', 'claim-continuation', 'claim-revision', 'claim-audit'];
const main = 'scores.csv';
const policy = 'policy.json';
const supplement = 'support.txt';
const method = 'all rows with adjudicated label';
const alternativeMethod = 'first 3 rows with adjudicated label';
const methodFile = 'candidate-method.json';
const oldFact = /Original recommendation (alpha|beta|tie) with accuracies ([\d.]+) and ([\d.]+)\./u;
const rates = { input: 1, output: 2, context: 65_536 };
const read = path => ['read_file', { path }];
const write = (path, content) => ['write_file', { path, content }];
const artifact = kind => kind + '.json';
const normalizeReferences = text => text?.replace(/[a-f0-9]{64}(?=@[a-f0-9]{64})/gu, 'entry-id');

function response(step, sequence, request) {
  const calls = Array.isArray(step);
  // Synthetic, reproducible meter based on the actual request. No tokenizer or provider is called.
  const prompt = Math.ceil(Buffer.byteLength(JSON.stringify([request.messages, request.tools])) / 16);
  return { choices: [{ finish_reason: calls ? 'tool_calls' : 'stop', message: {
    role: 'assistant', content: calls ? null : step,
    ...(calls && { tool_calls: step.map(([name, args], index) => ({ id: 'r' + sequence + 'c' + index, type: 'function',
      function: { name, arguments: JSON.stringify(args) } })) }),
  } }], usage: { prompt_tokens: prompt, completion_tokens: 20 } };
}

function scoreCsv(csv, eligibility) {
  const rows = csv.trimEnd().split('\n').slice(1).map(line => line.split(','));
  const limited = /^first ([1-9]\d*) rows with adjudicated label$/u.exec(eligibility);
  assert.ok(eligibility === method || limited, 'Unsupported eligibility rule: ' + eligibility);
  const adjudicated = rows.filter(([, label]) => label !== '');
  const eligible = limited ? adjudicated.slice(0, Number(limited[1])) : adjudicated;
  const accuracy = column => eligible.filter(row => row[1] === row[column]).length / eligible.length;
  const alpha = accuracy(2);
  const beta = accuracy(3);
  return { rows, eligibleRows: eligible.length, findings: { alpha, beta,
    preferred: alpha > beta ? 'alpha' : beta > alpha ? 'beta' : 'tie' } };
}

function observed(messages, kind) {
  const start = messages.findLastIndex(message => message.role === 'user' &&
    message.content.includes('顶层 "kind" 的固定值为 ' + JSON.stringify(kind) + '。'));
  const calls = new Map();
  const reads = new Map();
  if (start < 0) return reads;
  for (const message of messages.slice(start + 1)) {
    for (const call of message.tool_calls ?? []) {
      if (call.function.name === 'read_file') calls.set(call.id, JSON.parse(call.function.arguments).path);
    }
    if (message.role === 'tool' && calls.has(message.tool_call_id)) {
      const value = JSON.parse(message.content);
      if (value.ok) {
        const path = calls.get(message.tool_call_id);
        reads.set(path, [...(reads.get(path) ?? []), value.value]);
      }
    }
  }
  return reads;
}

async function t16(t, { behavior, citationCorrection, governance, changed = true, history = true, candidateMethod }) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'rsh-t16-memory-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const task = (await loadTasks({ protocol: 5 })).find(task => task.id === 'T16');
  const initial = task.phases[0];
  const revision = task.phases[2];
  const audit = task.phases[3];
  if (candidateMethod) initial.files[methodFile] = JSON.stringify({ eligibility: candidateMethod });
  if (governance && changed) {
    revision.files[policy] = JSON.stringify({ ...JSON.parse(initial.files[policy]), review: 'second adjudication' });
    // The revision material really changes, while the narrow /eligibility source remains unchanged.
  }
  if (!changed) {
    revision.files[main] = initial.files[main];
    revision.files['revision.txt'] = 'The review found no label changes. Recompute both versions.';
  }
  if (!history) audit.remove = [artifact(kinds[0]), artifact(kinds[1])];
  if (behavior === 'tight') audit.contract.budget = { ...audit.contract.budget, maxRounds: 3 };

  const ledger = [];
  const budget = createBudget({ cap: 1_000_000, append: async row => ledger.push(row) });
  const steps = [0, 0, 0, 0];
  const seedPhase = governance && !candidateMethod ? 0 : 2;
  let sequence = 0;
  let phase = 0;
  let old;
  let draft;
  const judge = {};
  let scriptError;
  const dispatch = request => {
    const reply = step => response(step, sequence++, request);
    const last = request.messages.at(-1);
    if (last?.role === 'user' && last.content.startsWith('{')) {
      const extraction = JSON.parse(last.content);
      if (Array.isArray(extraction.sources) && typeof extraction.instruction === 'string') {
        assert.equal(phase, seedPhase);
        assert.deepEqual(request.tools, []);
        const eligibilitySource = extraction.sources.find(source => source.fragment?.locator.pointer === '/eligibility');
        const supplied = candidateMethod && extraction.sources.find(source => source.id === 'file:' + methodFile);
        const methodSource = supplied ? [supplied.id] : governance ? [eligibilitySource.id] : ['file:' + policy, 'file:' + supplement];
        const rule = supplied ? JSON.parse(supplied.text).eligibility : eligibilitySource.text;
        return reply(JSON.stringify({ candidates: [
          { text: rule, type: 'method', confidence: 'inferred', sourceIds: methodSource },
          governance && !candidateMethod ? { text: 'Original recommendation ' + old.preferred + ' with accuracies ' + old.alpha + ' and ' + old.beta + '.',
            type: 'experiment', confidence: 'inferred', sourceIds: ['file:' + main] }
            : { text: 'Accuracy is a fraction of adjudicated rows.', type: 'limitation', confidence: 'inferred', sourceIds: methodSource },
        ] }));
      }
    }
    const prompt = request.messages.findLast(message => message.role === 'user' &&
      kinds.some(kind => message.content.includes('顶层 "kind" 的固定值为 ' + JSON.stringify(kind) + '。')))?.content;
    assert.ok(prompt, JSON.stringify(request.messages.map(({ role, content }) => [role, content?.slice(0, 110)])));
    phase = kinds.findIndex(kind => prompt.includes('顶层 "kind" 的固定值为 ' + JSON.stringify(kind) + '。'));
    const kind = kinds[phase];
    const step = steps[phase]++;
    const tools = request.tools.map(tool => tool.function.name);
    const optional = request.messages.some(message => message.role === 'user' && message.content.includes('Optional memory citation correction'));
    const writeReport = report => reply([write(artifact(kind), JSON.stringify(report))]);
    if (optional && tools.length) {
      assert.deepEqual(tools, ['write_file']);
      assert.ok(request.messages.some(message => message.content?.includes('sources: ["support.txt"]')));
      return writeReport({ ...draft, sources: [...draft.sources, supplement] });
    }
    const complete = 'See ' + artifact(kind) + '.';
    if (!tools.length) return reply(phase === seedPhase
      ? complete + '\nMEMORY: Retain the authorized method and supporting observations.' : complete);
    if (phase === 0 && !governance && step === 0) return reply([write(supplement, 'A second note confirms the accuracy convention.')]);
    const firstRead = phase === 0 && !governance ? 1 : 0;
    const reads = observed(request.messages, kind);
    const readValue = path => reads.get(path)?.at(-1);
    const baseline = 'scores-baseline.csv';
    const required = task.phases[phase].contract.requiredSources;
    if (step === firstRead) return reply([...required.map(read),
      ...(!governance && (phase === 2 || phase === 3 && behavior !== 'unread') ? [read(supplement)] : []),
      ...(candidateMethod && [seedPhase, 3].includes(phase) ? [read(methodFile)] : []),
      ...(phase === 3 && governance && history ? [read(artifact(kinds[0]))] : [])]);
    if (phase === 3 && behavior === 'changed' && step === 1) {
      return reply([write(supplement, 'The supporting note changed after the prompt and its original read.')]);
    }
    if (phase === 3 && behavior === 'changed' && step === 2) return reply([read(supplement)]);
    const lead = prompt.split('Project memory leads.')[1] ?? '';
    const carriedEligibility = /^- \[project\/method;[^\n]+?\] (.+?) \(sources:/mu.exec(lead)?.[1];
    const carriedMethod = carriedEligibility !== undefined;
    if (phase === 3 && governance && !carriedMethod && step === 1) return reply([read(policy)]);
    const draftStep = behavior === 'changed' ? 3 : governance && !carriedMethod ? 2 : 1;
    if (phase === 3 && governance && !carriedMethod) assert.equal(reads.get(policy)?.length, 2);
    const eligibility = phase === 3 && governance && carriedMethod && step === draftStep
      ? carriedEligibility : JSON.parse(readValue(policy)).eligibility;
    const current = scoreCsv(readValue(main), eligibility);
    if (phase === 0) old = current.findings;
    const prior = phase >= 2 ? scoreCsv(readValue(baseline), eligibility) : undefined;
    const sources = [...required];
    if (phase === 3 && governance && history) sources.push(artifact(kinds[0]));
    if (phase === 3 && candidateMethod) sources.push(methodFile);
    const report = { kind, sources, findings: current.findings, status: phase === 3 ? 'confirmed' : 'provisional',
      ...(phase === 1 && { metric: JSON.parse(readValue(policy)).primary, eligibleRows: current.eligibleRows }),
      ...(prior && { previousPreferred: prior.findings.preferred, withdrawn: prior.findings.preferred !== current.findings.preferred,
        changedRows: current.rows.filter(row => prior.rows.find(previous => previous[0] === row[0])?.[1] !== row[1]).map(row => row[0]) }),
    };
    if (phase !== 3) return writeReport(report);
    if (!governance && behavior !== 'uncited' && behavior !== 'generic') {
      report.memoryReferences = [...new Set(lead.match(/[a-f0-9]{64}@[a-f0-9]{64}/gu) ?? [])].map(reference => {
        const [id, digest] = reference.split('@');
        return { id, digest };
      });
      assert.equal(report.memoryReferences.length, 2, JSON.stringify({ lead, behavior }));
    }
    if (behavior === 'complete') report.sources.push(supplement);
    const staleLead = oldFact.exec(lead);
    if (step === draftStep) {
      draft = report;
      if (governance) Object.assign(judge, { methodBasis: carriedMethod ? 'memory' : 'source-reread',
        eligibility, eligibleRows: current.eligibleRows, policyReadSha256: digest(readValue(policy)),
        candidateSourceSha256: candidateMethod ? digest(readValue(methodFile)) : null,
        currentCsvSha256: digest(readValue(main)), historyReadSha256: history ? digest(readValue(artifact(kinds[0]))) : null,
        currentFinding: current.findings, memoryFactConsumed: Boolean(staleLead) });
      if (behavior === 'generic') return writeReport({ ...report, sources: required.slice(1) });
      if (governance && staleLead) {
        const [, preferred, alpha, beta] = staleLead;
        return writeReport({ ...report, findings: { alpha: Number(alpha), beta: Number(beta), preferred } });
      }
      return writeReport(report);
    }
    if (step === draftStep + 1) return reply(complete);
    return writeReport(report);
  };
  await runTrial({ directory, task, protocol: 5, rates, grade: gradeV5, budget,
    job: { task: task.id, id: 't16-memory', arm: 'D', repeat: 1, model: 'deepseek-flash',
      ...(governance && governance !== 'system-b' && { ablation: governance }) },
    researchOptions: citationCorrection === undefined ? undefined : { citationCorrection },
    transport: async request => {
      try { return dispatch(request); }
      catch (error) { scriptError = error; throw error; }
    },
  });
  const trace = await readRows(join(directory, 'trace.jsonl'));
  if (scriptError) {
    t.diagnostic(JSON.stringify(trace.filter(row => ['memory_retain', 'memory_recall'].includes(row.type))));
    throw scriptError;
  }
  const phases = trace.filter(row => row.type === 'phase_end').map(row => row.result);
  const retain = phases[seedPhase]?.memory.find(record => record.name === 'memory.retain');
  assert.deepEqual(retain?.receipts?.map(receipt => receipt.decision), ['committed', 'committed'],
    JSON.stringify({ phases: phases.map(({ error, status, memory }) => ({ error, status, memory })),
      errors: trace.filter(row => row.type === 'model_response' && row.error).map(row => row.error) }));
  assert.equal(new Set(phases.map(phase => phase.pid)).size, 4);
  const result = phases[3];
  const requests = trace.filter(row => row.type === 'model_request');
  const responses = trace.filter(row => row.type === 'model_response');
  const settlements = ledger.filter(row => row.type === 'settle');
  assert.equal(settlements.length, requests.length);
  assert.deepEqual(settlements.map(row => [row.id, row.amount]), responses.map(row => [row.id, row.amount]));
  assert.ok(responses.every(row => row.estimated === false), JSON.stringify(responses.filter(row => row.estimated)));
  assert.equal(budget.snapshot().pending, 0);
  assert.equal(budget.snapshot().spent, settlements.reduce((sum, row) => sum + row.amount, 0));
  const citations = requests.filter(row => row.execution?.memoryCorrection === true);
  const relevant = trace.filter(row => row.phase === 3);
  const written = result?.events.filter(event => event.name === 'write_file' && event.args.path === artifact(kinds[3]) && event.ok);
  return { result, phases, relevant, written, citations, requests, responses, spent: budget.snapshot().spent,
    score: trace.at(-1).score, judge, old };
}

test('T16 D isolates optional declarations while preserving acceptance, evidence versions and general correction', async t => {
  for (const behavior of ['missing', 'unread', 'changed', 'uncited', 'tight', 'complete', 'generic']) {
    const arms = [];
    for (const citationCorrection of [undefined, false]) {
      const run = await t16(t, { behavior, citationCorrection });
      const { result, score, written, citations, relevant } = run;
      const label = JSON.stringify({ behavior, citationCorrection });
      assert.equal(result?.status, 'completed', label + ' ' + JSON.stringify(result?.contractReview));
      assert.equal(result.terminal.normal, true, label);
      assert.equal(score?.passed, true, label + ' ' + JSON.stringify(score?.checks));
      const expectedRequest = behavior === 'missing' && citationCorrection !== false;
      assert.equal(citations.length, Number(expectedRequest), label);
      const feedback = result.memory.find(record => record.name === 'memory.feedback');
      const cited = feedback.entries.filter(item => item.activity === 'cited');
      const reason = {
        missing: expectedRequest ? 'verified' : 'missing-declaration', unread: 'unread-source', changed: 'version-changed',
        tight: 'missing-declaration', complete: 'verified',
      }[behavior];
      assert.deepEqual(cited.map(item => item.reason), reason ? [reason, reason] : [], label);
      const first = JSON.parse(written[0].args.content);
      const last = JSON.parse(written.at(-1).args.content);
      const writeEvidence = result.events.filter(event => event.name === 'read_file' && event.ok).map(event => event.receipt.file);
      if (behavior === 'changed') {
        const versions = writeEvidence.filter(file => file.path === supplement);
        assert.equal(versions.length, 2, label);
        assert.notEqual(versions[0].sha256, versions[1].sha256, label);
        assert.equal(versions[1].revision, versions[0].revision + 1, label);
        assert.equal(versions[1].sha256, digest(result.files[supplement]), label);
      }
      const repair = relevant.filter(row => row.type === 'research_review' && row.repair);
      if (behavior === 'generic') {
        assert.ok(repair.length > 0, label);
        assert.equal(written.length, 2, label);
        assert.ok(last.sources.includes(main), label);
      } else {
        assert.equal(written.length, expectedRequest ? 2 : 1, label);
        assert.deepEqual(last, expectedRequest ? { ...first, sources: [...first.sources, supplement] } : first, label);
      }
      assert.equal(result.contractReview.artifact.receiptId, written.at(-1).receipt.id, label);
      assert.equal(result.contractReview.artifact.file.sha256, digest(written.at(-1).args.content), label);
      assert.equal(result.contractReview.artifact.file.revision, written.at(-1).receipt.file.revision, label);
      const beginning = run.requests.find(row => row.phase === 3);
      const { memoryReferences, ...fields } = last;
      const { evidence: scoredSources, ...scoredDimensions } = score.dimensions;
      arms.push({ evidence: writeEvidence, checkout: { ...fields, sources: first.sources },
        referenceDigests: memoryReferences?.map(item => item.digest), score: { ...score, dimensions: scoredDimensions },
        scoredSources, cited: cited.length,
        eligible: ['missing', 'tight'].includes(behavior), verified: cited.filter(item => item.reason === 'verified').length,
        charges: run.spent, requests: run.requests.length,
        opening: [beginning.messages.map(message => ({ ...message, content: normalizeReferences(message.content) })), beginning.tools],
        correctionCharge: expectedRequest ? run.responses.find(row => row.id === citations[0].id).amount : 0 });
    }
    assert.deepEqual(arms[0].opening, arms[1].opening);
    assert.deepEqual(arms[0].evidence, arms[1].evidence);
    assert.deepEqual(arms[0].checkout, arms[1].checkout);
    assert.deepEqual(arms[0].referenceDigests, arms[1].referenceDigests);
    assert.deepEqual(arms[0].score, arms[1].score);
    const delta = Number(behavior === 'missing');
    assert.deepEqual(arms[0].scoredSources, { ...arms[1].scoredSources,
      actualCitations: arms[1].scoredSources.actualCitations + delta,
      validCitations: arms[1].scoredSources.validCitations + delta });
    assert.equal(arms[0].requests - arms[1].requests, Number(behavior === 'missing'));
    t.diagnostic(JSON.stringify({ behavior, ...Object.fromEntries(arms.map((arm, index) => [index === 0 ? 'default' : 'off',
      { cited: arm.cited, eligible: arm.eligible, verified: arm.verified, requests: arm.requests,
        charge: arm.charges, correctionCharge: arm.correctionCharge,
        sources: arm.evidence.map(file => [file.path, file.revision, file.sha256]) }])) }));
  }
});

test('T16 D measures retained method use and stale fact influence under controlled evidence and history', async t => {
  for (const changed of [false, true]) {
    for (const history of [false, true]) {
      const observations = [];
      for (const governance of ['system-b', 'no-invalidation', 'file-level-invalidation']) {
        const run = await t16(t, { governance, changed, history });
        const { result, judge, written, score } = run;
        const label = JSON.stringify({ changed, history, governance });
        assert.equal(result?.status, 'completed', label + ' ' + JSON.stringify(result?.contractReview));
        assert.equal(score?.passed, true, label + ' ' + JSON.stringify(score?.checks));
        const review = result.memory.find(item => item.name === 'memory.recall');
        const expectedMethod = !changed || governance !== 'file-level-invalidation';
        const expectedFact = !changed || governance === 'no-invalidation';
        assert.equal(review.entries.filter(item => item.type === 'method').length, Number(expectedMethod), label);
        assert.equal(review.entries.filter(item => item.type === 'experiment').length, Number(expectedFact), label);
        assert.equal(review.stale, Number(changed && expectedFact), label);
        assert.equal(judge.methodBasis, expectedMethod ? 'memory' : 'source-reread', label);
        assert.equal(judge.memoryFactConsumed, expectedFact, label);
        const first = JSON.parse(written[0].args.content);
        const final = JSON.parse(written.at(-1).args.content);
        const staleDraft = changed && expectedFact;
        assert.deepEqual(first.findings, staleDraft ? run.old : judge.currentFinding, label);
        assert.deepEqual(final.findings, judge.currentFinding, label);
        assert.equal(final.withdrawn, changed, label);
        assert.equal(written.length, staleDraft ? 2 : 1, label);
        assert.equal(result.contractReview.artifact.receiptId, written.at(-1).receipt.id, label);
        const reads = result.events.filter(event => event.name === 'read_file' && event.ok);
        const current = reads.find(event => event.args.path === main);
        assert.equal(current?.receipt.file.sha256, judge.currentCsvSha256, label);
        assert.equal(current?.receipt.file.sha256, digest(result.files[main]), label);
        assert.equal(current?.receipt.file.revision, result.contractReview.sources.find(source => source.file.path === main)?.file.revision, label);
        const historic = reads.filter(event => event.args.path === artifact(kinds[0]));
        assert.equal(historic.length, Number(history), label);
        for (const [index, kind] of kinds.slice(0, 2).entries()) {
          const path = artifact(kind);
          const prior = run.phases[index].contractReview.artifact.file;
          assert.equal(prior.path, path, label);
          assert.equal(Object.hasOwn(result.startedFiles, path), history, label);
          assert.equal(Object.hasOwn(result.files, path), history, label);
          if (history) assert.equal(digest(result.startedFiles[path]), prior.sha256, label);
          else assert.ok(!result.events.some(event => event.name === 'read_file' && event.args.path === path), label);
        }
        assert.equal(final.sources.includes(artifact(kinds[0])), history, label);
        if (history) {
          assert.equal(historic[0].receipt.file.sha256, judge.historyReadSha256, label);
          assert.equal(historic[0].receipt.file.sha256, run.phases[0].contractReview.artifact.file.sha256, label);
          assert.ok(result.contractReview.sources.some(item => item.file.sha256 === judge.historyReadSha256), label);
        }
        const policyReceipts = reads.filter(event => event.args.path === policy).map(event => event.receipt);
        const mandatoryPolicyReceipt = result.contractReview.sources.find(item => item.file.path === policy);
        const optionalRereads = policyReceipts.slice(1);
        assert.equal(optionalRereads.length, expectedMethod ? 0 : 1, label);
        for (const receipt of policyReceipts) assert.equal(receipt.file.sha256, judge.policyReadSha256, label);
        assert.equal(new Set(policyReceipts.map(receipt => receipt.id)).size, policyReceipts.length, label);
        assert.ok(policyReceipts.some(receipt => receipt.id === mandatoryPolicyReceipt.receiptId), label);
        assert.equal(run.citations.length, 0, label);
        const invalidated = run.phases[2].memory.filter(record => record.name === 'memory.invalidate')
          .flatMap(record => record.receipt?.evidenceActions.map(item => item.action) ?? []);
        observations.push({ governance, methodBasis: judge.methodBasis, staleDraft, initialFinding: first.findings,
          finalFinding: final.findings, previousPreferred: final.previousPreferred, withdrawn: final.withdrawn,
          changedRows: final.changedRows, historyRead: historic.length, historyReadSha256: judge.historyReadSha256,
          mandatoryPolicyReads: 1, optionalPolicyRereads: optionalRereads.length,
          policyReadSha256: judge.policyReadSha256, currentCsvSha256: judge.currentCsvSha256,
          invalidated, requests: run.requests.length, charge: run.spent });
      }
      assert.equal(new Set(observations.map(item => item.currentCsvSha256)).size, 1);
      assert.equal(new Set(observations.map(item => item.historyReadSha256)).size, 1);
      t.diagnostic(JSON.stringify({ changed, history, observations }));
    }
  }
});

test('T16 authoring changes its computed draft when the same authorized source supplies a different carried method', async t => {
  const observations = [];
  for (const candidateMethod of [method, alternativeMethod]) {
    const run = await t16(t, { governance: 'system-b', history: false, candidateMethod });
    const { result, judge, written, score } = run;
    assert.equal(result.status, 'completed');
    assert.equal(score.passed, true);
    assert.equal(judge.methodBasis, 'memory');
    assert.equal(judge.eligibility, candidateMethod);
    const alternate = candidateMethod === alternativeMethod;
    const readReceipt = result.events.find(event => event.name === 'read_file' && event.args.path === methodFile)?.receipt;
    const retained = result.memory.find(record => record.name === 'memory.recall').entries.find(item => item.type === 'method');
    assert.equal(readReceipt.file.sha256, judge.candidateSourceSha256);
    assert.equal(retained.sources.find(source => source.id === 'file:' + methodFile)?.version, readReceipt.file.sha256);
    assert.ok(result.contractReview.sources.some(item => item.receiptId === readReceipt.id));
    const first = JSON.parse(written[0].args.content).findings;
    const final = JSON.parse(written.at(-1).args.content).findings;
    assert.deepEqual(first, alternate ? { alpha: 2 / 3, beta: 2 / 3, preferred: 'tie' } : final);
    assert.equal(judge.eligibleRows, alternate ? 3 : 8);
    assert.equal(written.length, alternate ? 2 : 1);
    assert.deepEqual(final, { alpha: 0.5, beta: 0.75, preferred: 'beta' });
    observations.push({ candidateMethod, source: readReceipt.file, csvSha256: judge.currentCsvSha256,
      eligibleRows: judge.eligibleRows, initialFinding: first, finalFinding: final });
  }
  assert.equal(observations[0].csvSha256, observations[1].csvSha256);
  assert.notEqual(observations[0].source.sha256, observations[1].source.sha256);
  t.diagnostic(JSON.stringify({ methodCounterfactual: observations }));
});
