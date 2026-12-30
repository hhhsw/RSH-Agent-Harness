import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { trialProcess } from '../../evaluations/e2e/driver.mjs';
import { gradeV4 } from '../../evaluations/e2e/grader.mjs';
import { createBudget, limits, phaseCompleter } from '../../evaluations/e2e/provider.mjs';
import { loadTasks } from '../../evaluations/e2e/tasks.mjs';

const source = 'observations.json';
const script = 'calculate.mjs';
const reportPath = 'report.json';
const stop = '交付文件为 report.json。';
const rates = { input: 1, output: 2, context: 65_536 };
const read = path => ({ name: 'read_file', args: { path } });
const write = (path, content) => ({ name: 'write_file', args: { path, content } });
const run = { name: 'run_js', args: { path: script } };
const program = `import { readFileSync } from 'node:fs';
const { observations } = JSON.parse(readFileSync('${source}', 'utf8'));
console.log(JSON.stringify({ total: observations.reduce((sum, value) => sum + value, 0) }));\n`;

function fixture({ requiresRun = false, observations = [1, 2, 4] } = {}) {
  const findings = { total: observations.reduce((sum, value) => sum + value, 0) };
  const spec = {
    files: { [source]: JSON.stringify({ observations, findings }) },
    contract: { version: 2, id: 'controlled-observations', goal: 'Report the sum of the synthetic observations.',
      requiredSources: [source], report: { kind: 'controlled-observations', fields: {
        findings: { type: 'object', fields: { total: { type: 'integer' } } },
      } },
      ...(requiresRun ? { program: { freshScript: true } } : {
        sourceChecks: [{ rule: 'field', source, sourceField: 'findings', reportField: 'findings' }],
      }),
      constraints: [], permissions: { tools: ['list_files', 'read_file', 'write_file', 'run_js'], inputs: 'read-only' },
      budget: { maxRounds: 12, maxToolCalls: 16 },
    },
  };
  const report = { kind: spec.contract.report.kind, sources: [source], findings };
  return { spec, report };
}

const writeReport = report => [write(reportPath, JSON.stringify(report))];

function response(step, index) {
  const toolCalls = Array.isArray(step) ? step.map(({ name, args }, position) => ({
    id: `model-${index}-${position}`, type: 'function', function: { name, arguments: JSON.stringify(args) },
  })) : null;
  return {
    choices: [{ finish_reason: toolCalls ? 'tool_calls' : step.finish ?? 'stop', message: {
      role: 'assistant', content: toolCalls ? null : step.text ?? step, ...(toolCalls ? { tool_calls: toolCalls } : {}),
    } }],
    usage: { prompt_tokens: 300, completion_tokens: step.completionTokens ?? 3 },
  };
}

async function exercise(phases) {
  const directory = await mkdtemp(join(tmpdir(), 'rsh-controlled-repair-'));
  const trace = [];
  const journal = [];
  const collect = async event => { trace.push(event); };
  const worker = await trialProcess({ directory, trace: collect });
  try {
    const budget = createBudget({ cap: 1_000_000, append: async row => { journal.push(row); } });
    const results = [];
    for (const [phase, { spec, steps, requests = limits.requests, recovery, stageOutput }] of phases.entries()) {
      const offset = trace.length;
      const journalOffset = journal.length;
      let sent = 0;
      const complete = phaseCompleter({ key: `controlled:${phase}`, trace: collect, rates, budget,
        policy: { ...limits, requests, stageOutput }, context: { model: 'deepseek-flash', enabled: true }, researchEnabled: true,
        transport: async request => {
          const step = steps[sent++] ?? stop;
          return response(typeof step === 'function' ? step(request) : step, `${phase}-${sent}`);
        },
      });
      const previous = results.at(-1)?.result;
      const result = await worker.phase({ spec, phase, arm: 'B', files: { ...previous?.files, ...spec.files },
        readOnly: Object.keys(spec.files), protocol: 4, hasNextPhase: phase < phases.length - 1,
        priorPhaseDependencies: previous?.contractReview?.dependencies,
        ...(recovery === undefined ? {} : { terminalRecovery: recovery }),
      }, complete);
      assert.equal(sent, steps.length, JSON.stringify({ error: result.error, issues: result.contractReview.issues }));
      assert.equal(budget.snapshot().reserved, 0);
      results.push({ result, trace: trace.slice(offset), journal: journal.slice(journalOffset), sent });
    }
    return results;
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
  }
}

const repairPrompt = '请在终答前修正以下公开验收问题。';
const isRepairRequest = event => event.type === 'model_request' &&
  event.messages.some(message => message.content?.includes(repairPrompt));

function measure({ trace, journal, result, sent }, expectedOpportunity) {
  const prompt = trace.findIndex(event => event.type === 'research_review' && event.repair);
  const opportunity = trace.filter(event => event.type === 'research_review')
    .some(event => event.acceptance.issues.length !== 0);
  assert.equal(opportunity, expectedOpportunity);
  const request = trace.findIndex(isRepairRequest);
  if (prompt !== -1) assert.ok(request > prompt, 'corrective feedback reached the actual transport request');
  const attempted = request !== -1 && trace.slice(request + 1).some(event => event.type === 'tool_receipt');
  const before = trace[prompt]?.acceptance;
  const after = result.contractReview;
  const recheckPassed = Boolean(attempted && before && after.artifact && after.issues.length === 0 &&
    before.contractId === after.contractId && before.contractVersion === after.contractVersion && before.phaseId === after.phaseId);
  const settlements = journal.filter(event => event.type === 'settle');
  const responses = trace.filter(event => event.type === 'model_response');
  assert.equal(settlements.length, sent);
  assert.deepEqual(settlements.map(({ id, amount }) => [id, amount]), responses.map(({ id, amount }) => [id, amount]));
  assert.deepEqual(journal.filter(event => event.type === 'reserve').map(event => event.id), settlements.map(event => event.id));
  assert.ok(settlements.every(event => event.amount === 306));
  const repairIds = new Set(request === -1 ? [] : trace.slice(request).filter(event => event.type === 'model_request').map(event => event.id));
  return { opportunity, prompted: prompt !== -1, attempted, recheckPassed, normalTerminal: result.terminal.normal,
    falseCorrection: !expectedOpportunity && prompt !== -1,
    requests: sent, charge: settlements.reduce((sum, event) => sum + event.amount, 0),
    postFeedbackCharge: settlements.filter(event => repairIds.has(event.id)).reduce((sum, event) => sum + event.amount, 0) };
}

function sideEffects({ result }) {
  const writes = result.events.filter(event => event.ok && event.name === 'write_file');
  assert.ok(writes.every(event => event.receipt));
  assert.equal(new Set(writes.map(({ receipt }) => receipt.id)).size, writes.length);
  assert.equal(new Set(writes.map(({ receipt }) => `${receipt.file.path}:${receipt.file.sha256}`)).size, writes.length,
    'no repeated file content was committed within the stage');
  return writes.map(({ receipt }) => receipt.file);
}

async function paired(t, { spec, bad, clean, expectedIssue, previous, runs, recoveryRequests = 2 }) {
  const [fault, control] = await Promise.all([bad, clean].map(steps => exercise([
    ...(previous ? [previous] : []), { spec, steps },
  ]).then(results => results.at(-1))));
  const review = fault.trace.find(event => event.type === 'research_review' && event.repair);
  assert.ok(review, JSON.stringify(fault.result.contractReview.issues));
  assert.ok(review.acceptance.issues.some(expectedIssue), JSON.stringify(review.acceptance.issues));
  for (const arm of [fault, control]) {
    assert.equal(arm.result.status, 'completed', JSON.stringify({ error: arm.result.error,
      issues: arm.result.contractReview.issues, events: arm.result.events }));
    assert.deepEqual(arm.result.contractReview.issues, []);
    assert.equal(arm.result.contractReview.contractId, spec.contract.id);
    assert.deepEqual(arm.result.contractReview.sources.map(({ file }) => file.path), [source]);
    assert.equal(arm.result.files[source], spec.files[source]);
    assert.equal(arm.result.answer, stop);
    sideEffects(arm);
  }
  assert.equal(fault.result.files[reportPath], control.result.files[reportPath]);
  if (runs) for (const [arm, expected] of [[fault, runs[0]], [control, runs[1]]]) {
    assert.equal(arm.result.events.filter(event => event.name === 'run_js' && event.ok).length, expected);
    assert.equal(arm.result.contractReview.execution.verifiedFindings, true);
    assert.equal(arm.result.delivery.core.status, 'verified');
  }
  const measuredFault = measure(fault, true);
  const measuredControl = measure(control, false);
  assert.deepEqual(measuredFault, { opportunity: true, prompted: true, attempted: true, recheckPassed: true,
    normalTerminal: true, falseCorrection: false,
    requests: bad.length, charge: bad.length * 306, postFeedbackCharge: recoveryRequests * 306 });
  assert.deepEqual(measuredControl, { opportunity: false, prompted: false, attempted: false, recheckPassed: false,
    normalTerminal: true, falseCorrection: false,
    requests: clean.length, charge: clean.length * 306, postFeedbackCharge: 0 });
  t.diagnostic(JSON.stringify({ fault: measuredFault, control: measuredControl, extraNanodollars: measuredFault.charge - measuredControl.charge }));
  return fault;
}

test('R28 repairs missing reports with the same public acceptance used by the clean control', async t => {
  const { spec, report } = fixture();
  const correct = writeReport(report);
  const pair = { spec, bad: [[read(source)], stop, correct, stop], clean: [[read(source)], correct, stop],
    expectedIssue: issue => issue.stage === 'report' && issue.field === 'kind' };
  const first = await paired(t, pair);
  const [repeat] = await exercise([{ spec, steps: pair.bad }]);
  assert.deepEqual(sideEffects(first), sideEffects(repeat));
  assert.deepEqual(sideEffects(repeat).map(file => [file.path, file.revision]), [[reportPath, 1]]);
  assert.deepEqual(measure(first, true), measure(repeat, true));
});

test('R28 repairs a field with an invalid type', async t => {
  const { spec, report } = fixture();
  const correct = writeReport(report);
  await paired(t, { spec, bad: [[read(source)], writeReport({ ...report, findings: { total: '7' } }), stop, correct, stop],
    clean: [[read(source)], correct, stop], expectedIssue: issue => issue.field === 'findings.total' });
});

test('R28 repairs findings that disagree with a current execution', { skip: process.env.RSH_E2E_DOCKER_TEST !== '1' }, async t => {
  const { spec, report } = fixture({ requiresRun: true });
  const prefix = [[read(source)], [write(script, program)], [run]];
  const correct = writeReport(report);
  await paired(t, { spec, bad: [...prefix, writeReport({ ...report, findings: { total: 19 } }), stop, correct, stop],
    clean: [...prefix, correct, stop], runs: [1, 1],
    expectedIssue: issue => issue.stage === 'execution' && issue.message.includes('must match JSON stdout') });
});

test('R28 rejects a receipt for a script rewritten after execution and reruns the current script once', {
  skip: process.env.RSH_E2E_DOCKER_TEST !== '1',
}, async t => {
  const { spec, report } = fixture({ requiresRun: true });
  const prefix = [[read(source)], [write(script, program)]];
  const revised = [write(script, program + '// Revised script\n')];
  const correct = writeReport(report);
  const result = await paired(t, { spec, bad: [...prefix, [run], revised, correct, stop, [run], stop],
    clean: [...prefix, revised, [run], correct, stop], runs: [2, 1],
    expectedIssue: issue => issue.stage === 'execution' && issue.message.includes('run the current deliverable script') });
  assert.equal(result.result.contractReview.execution.file.revision, 2);
  assert.equal(sideEffects(result).filter(file => file.path === reportPath).length, 1);
});

test('R28 repairs a missing citation even when its input was already read', async t => {
  const { spec, report } = fixture();
  const correct = writeReport(report);
  const fault = await paired(t, { spec, bad: [[read(source)], writeReport({ ...report, sources: [] }), stop, correct, stop],
    clean: [[read(source)], correct, stop], expectedIssue: issue => issue.message.includes('must cite') });
  assert.equal(fault.result.events.filter(event => event.name === 'read_file').length, 1);
});

test('R28 replaces old evidence after a same-name input change and rejects the prior receipt', async t => {
  const prior = fixture();
  const { spec, report } = fixture({ observations: [2, 4, 8] });
  const correct = writeReport(report);
  const fault = await paired(t, { spec, previous: { spec: prior.spec, steps: [[read(source)], writeReport(prior.report), stop] },
    bad: [writeReport(prior.report), stop, [read(source)], correct, stop], clean: [[read(source)], correct, stop], recoveryRequests: 3,
    expectedIssue: issue => issue.stage === 'sources' && issue.message.includes('read the current version') });
  assert.equal(fault.result.events.filter(event => event.name === 'read_file' && event.ok).length, 1);
  assert.equal(fault.result.contractReview.priorPhaseDependencyImpact['file:' + source], 'changed');
});

test('R28 an unavailable required source stops after one attempted repair and commits no changes', async t => {
  const { spec } = fixture();
  const unavailable = { ...spec, files: {} };
  const steps = [stop, [read(source)], stop];
  const [fault] = await exercise([{ spec: unavailable, steps, recovery: true }]);
  const measured = measure(fault, true);
  assert.deepEqual(measured, { opportunity: true, prompted: true, attempted: true, recheckPassed: false,
    normalTerminal: false, falseCorrection: false,
    requests: 3, charge: 918, postFeedbackCharge: 612 });
  assert.equal(fault.result.harnessEvents.filter(event => event.type === 'research_review' && event.repair).length, 1);
  assert.equal(fault.result.error, 'RESEARCH_TASK_BLOCKED');
  assert.deepEqual(sideEffects(fault), []);
  assert.equal(fault.result.delivery.recovery.status, 'unavailable');
  assert.equal(fault.result.delivery.model.reason, 'failed');
  t.diagnostic(JSON.stringify(measured));
});

test('R28 retrying a malformed final response cannot replay an accepted corrective write', async () => {
  const { spec, report } = fixture();
  const correct = writeReport(report);
  const [replayed] = await exercise([{ spec, steps: [[read(source)], stop, correct, correct, stop] }]);
  assert.equal(replayed.result.terminal.normal, true);
  assert.deepEqual(sideEffects(replayed).map(file => [file.path, file.revision]), [[reportPath, 1]]);
  assert.ok(replayed.trace.some(event => event.type === 'model_response' && event.error === 'INVALID_TOOL_CALLS'));
  assert.equal(replayed.trace.filter(event => event.type === 'model_request' && event.execution.retry === 'final').length, 1);
  assert.equal(measure(replayed, true).postFeedbackCharge, 918);
});

async function t16Delivery() {
  const task = (await loadTasks({ protocol: 4 })).find(item => item.id === 'T16');
  const [spec] = task.phases;
  const rows = spec.files['scores.csv'].trim().split(/\r?\n/u).slice(1).map(line => line.split(','));
  const eligible = rows.filter(([, label]) => label);
  const accuracy = column => eligible.filter(row => row[1] === row[column]).length / eligible.length;
  const alpha = accuracy(2);
  const beta = accuracy(3);
  const report = { kind: spec.contract.report.kind, sources: spec.contract.requiredSources, status: 'provisional',
    findings: { alpha, beta, preferred: alpha > beta ? 'alpha' : beta > alpha ? 'beta' : 'tie' } };
  return { task, spec, report, prefix: [spec.contract.requiredSources.map(read), writeReport(report)] };
}

test('R28 counts a corrected artifact even when both final responses truncate and strict grading fails', async t => {
  const { task, spec, report, prefix: [readSources, correct] } = await t16Delivery();
  const truncated = { text: '截断', finish: 'length' };
  const steps = [readSources, writeReport({ ...report, sources: [] }), stop, correct, truncated, truncated];
  const [fault] = await exercise([{ spec, steps, recovery: true }]);
  assert.ok(fault.trace.find(event => event.type === 'research_review' && event.repair).acceptance.issues
    .some(issue => issue.stage === 'sources' && issue.message.includes('must cite')));
  assert.equal(fault.trace.filter(event => event.type === 'model_response' && event.finish === 'length').length, 2);
  assert.equal(fault.result.delivery.artifact.status, 'accepted');
  assert.equal(fault.result.delivery.model.reason, 'truncated');
  assert.deepEqual(sideEffects(fault).map(file => [file.path, file.revision]), [[reportPath, 1], [reportPath, 2]]);
  const measured = measure(fault, true);
  assert.deepEqual(measured, { opportunity: true, prompted: true, attempted: true, recheckPassed: true,
    normalTerminal: false, falseCorrection: false, requests: 6, charge: 1836, postFeedbackCharge: 918 });
  const strict = await gradeV4(task, { phases: [fault.result] });
  assert.equal(strict.checks['phase1.workspace_deliverable'], true);
  assert.equal(strict.checks['phase1.completed'], false);
  assert.equal(strict.passed, false);
  t.diagnostic(JSON.stringify({ ...measured, strictPhaseCompleted: strict.checks['phase1.completed'] }));
});

test('R26 separates abnormal final responses from accepted artifacts and protects the original strict score', async t => {
  const { task, spec, prefix } = await t16Delivery();
  const invalid = [
    { reason: 'truncated', steps: [{ text: '未完成', finish: 'length' }, { text: '仍未完成', finish: 'length' }] },
    { reason: 'empty', steps: [{ text: '' }, { text: ' ' }] },
    { reason: 'tool-protocol', steps: [{ text: '<｜DSML｜tool_calls>' }, { text: '<｜DSML｜tool_calls>' }] },
    { reason: 'budget-exhausted', steps: [{ text: '', completionTokens: 512 }], stageOutput: 518 },
  ];
  for (const { reason, steps, stageOutput } of invalid) await t.test(reason, async () => {
    const entry = { spec, steps: [...prefix, ...steps], stageOutput };
    const [original] = await exercise([entry]);
    const [enabled] = await exercise([{ ...entry, recovery: true }]);
    for (const { result } of [original, enabled]) {
      assert.equal(result.delivery.artifact.status, 'accepted');
      assert.equal(result.delivery.model.reason, reason, JSON.stringify(result.delivery.model));
      assert.equal(result.delivery.model.error, result.error);
      assert.equal(result.terminal.normal, false);
      assert.deepEqual(result.contractReview.issues, []);
      assert.equal(result.events.filter(event => event.name === 'write_file').length, 1);
    }
    assert.equal(original.result.delivery.recovery.status, 'disabled');
    assert.equal(enabled.result.delivery.recovery.status, 'generated');
    assert.deepEqual(enabled.result.delivery.recovery.artifact, enabled.result.contractReview.artifact);
    assert.deepEqual(enabled.result.delivery.recovery.sources, enabled.result.contractReview.sources);
    for (const { file } of enabled.result.delivery.recovery.sources) {
      assert.ok(enabled.result.delivery.recovery.summary.includes(file.path));
      assert.ok(enabled.result.delivery.recovery.summary.includes(file.sha256));
    }
    assert.equal(enabled.result.answer, original.result.answer);
    assert.equal(enabled.result.status, original.result.status);
    assert.deepEqual(enabled.result.terminal, original.result.terminal);
    const score = async sample => gradeV4(task, { phases: [sample.result] });
    const originalGrade = await score(original);
    const enabledGrade = await score(enabled);
    assert.deepEqual(enabledGrade, originalGrade);
    assert.equal(enabledGrade.checks['phase1.completed'], false);
    assert.equal(enabledGrade.checks['phase1.workspace_deliverable'], true);
    if (stageOutput) assert.ok(enabled.trace.some(event => event.type === 'model_blocked' && event.code === 'OUTPUT_LIMIT'));
    else assert.equal(enabled.trace.filter(event => event.type === 'model_request' && event.execution.retry === 'final').length, 1);
  });
});

test('R26 empty output can recover via the normal model retry, and host recovery adds no subsequent context', async () => {
  const { spec, prefix } = await t16Delivery();
  const [retried] = await exercise([{ spec, steps: [...prefix, { text: '' }, stop], recovery: true }]);
  assert.equal(retried.result.delivery.model.reason, 'completed');
  assert.equal(retried.result.delivery.recovery.status, 'not-needed');
  assert.equal(retried.result.terminal.normal, true);
  assert.equal(retried.trace.filter(event => event.type === 'model_request' && event.execution.retry === 'final').length, 1);
  const terminalFailure = { spec, steps: [...prefix, { text: '截断', finish: 'length' }], requests: 3, recovery: true };
  const [previous, next] = await exercise([terminalFailure, { spec, steps: prefix.concat(stop) }]);
  assert.equal(previous.result.delivery.recovery.status, 'generated');
  const summary = previous.result.delivery.recovery.summary;
  assert.ok(next.trace.filter(event => event.type === 'model_request').every(event =>
    event.messages.every(message => !message.content?.includes(summary))));
});
