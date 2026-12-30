import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { planResearchExecution } from '../../packages/agent/dist/index.js';
import { readRows, runMatrix, runTrial } from '../../evaluations/e2e/driver.mjs';
import { historicalBudgetEstimate, observeResponse, phaseInterventions } from '../../evaluations/e2e/interventions.mjs';
import { apiResult, createBudget, limits, phaseCompleter } from '../../evaluations/e2e/provider.mjs';
import { main, parseArguments } from '../../evaluations/e2e/run.mjs';
import { loadTasks } from '../../evaluations/e2e/tasks.mjs';

const rates = { input: 1, output: 2, context: 65_536 };
const model = 'deepseek-flash';
const cap = 1_000_000;
const benchTools = ['list_files', 'read_file', 'write_file', 'run_js'];
const tool = (name, args) => ({ name, args });
const final = 'The accepted result is in report.json.';
const privateMarker = 'hidden-observation-PRIVATE-marker';

function reply(step, index, input = 300) {
  const calls = Array.isArray(step) ? step.map(({ name, args }, i) => ({ type: 'function', id: `${privateMarker}-${index}-${i}`,
    function: { name, arguments: JSON.stringify(args) } })) : undefined;
  return { choices: [{ finish_reason: calls ? 'tool_calls' : step.finish ?? 'stop', message: {
    role: 'assistant', content: calls ? null : step.text ?? step, ...(calls ? { tool_calls: calls } : {}),
  } }], usage: { prompt_tokens: input, completion_tokens: 3 } };
}

async function runObservedFixture(t, observeInterventions, secretTool = 'shell', finalStep = final, terminalFailure = 'length') {
  const directory = await mkdtemp(join(tmpdir(), 'rsh-observations-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const task = (await loadTasks({ protocol: 4 })).find(task => task.id === 'T16');
  const [spec] = task.phases;
  const rows = spec.files['scores.csv'].trim().split(/\r?\n/u).slice(1).map(line => line.split(','));
  const eligible = rows.filter(([, label]) => label);
  const accuracy = column => eligible.filter(row => row[1] === row[column]).length / eligible.length;
  const alpha = accuracy(2);
  const beta = accuracy(3);
  const report = { kind: spec.contract.report.kind, sources: spec.contract.requiredSources, status: 'provisional',
    findings: { alpha, beta, preferred: alpha > beta ? 'alpha' : beta > alpha ? 'beta' : 'tie' } };
  const reads = Object.keys(spec.files).map(path => tool('read_file', { path }));
  const steps = [[tool('read_file', {})], [tool('write_file', { path: `${privateMarker}.json`, content: privateMarker }), tool(secretTool, {})],
    reads, [tool('write_file', { path: 'report.json', content: JSON.stringify(report) })],
    { text: terminalFailure === 'stop' ? '' : privateMarker, finish: terminalFailure }, finalStep];
  const job = { id: 'offline', task: task.id, arm: 'B', repeat: 1, model };
  const journal = [];
  const budget = createBudget({ cap, append: async row => journal.push(row) });
  const outbound = [];
  await runTrial({ directory, job, task: { ...task, phases: [spec] }, rates, budget, protocol: 4, observeInterventions,
    transport: async ({ messages, tools, maxTokens }) => {
      const at = outbound.length;
      outbound.push({ messages, tools, maxTokens });
      assert.ok(at < steps.length, 'unexpected model call');
      return reply(steps[at], at);
    }, grade: async (_task, trial) => ({ passed: trial.phases[0].terminal.normal }) });
  const trace = await readRows(join(directory, 'trace.jsonl'));
  const result = JSON.parse(await readFile(join(directory, 'result.json'), 'utf8'));
  const phase = trace.find(event => event.type === 'phase_end').result;
  const effects = phase.events.map(({ name, args, ok }) => ({ name, args, ok }));
  return { trace, journal, outbound, passed: result.passed, answer: phase.answer, files: phase.files, effects };
}

test('observation reconstructs tool rejection, settled retry cost and recovery without changing requests or effects', async t => {
  const off = await runObservedFixture(t, false);
  const on = await runObservedFixture(t, true);
  for (const name of ['journal', 'outbound', 'passed', 'answer', 'files', 'effects']) assert.deepEqual(on[name], off[name], name);
  assert.equal(on.passed, true);
  assert.equal(on.answer, final);
  assert.equal(on.effects.filter(item => item.name === 'write_file').length, 1);
  assert.ok(!Object.hasOwn(on.files, `${privateMarker}.json`));
  assert.equal(phaseInterventions(off.trace), null);
  assert.ok(historicalBudgetEstimate(off.trace).decisions > 0);
  const ledger = { reserved: new Set(on.journal.filter(row => row.type === 'reserve').map(row => row.id)),
    settled: new Set(on.journal.filter(row => row.type === 'settle').map(row => row.id)) };
  const observation = phaseInterventions(on.trace, ledger);
  assert.deepEqual(observation.toolFailures, [{ version: 1, tool: 'read_file', error: 'INVALID_ARGUMENTS', request: 1 }]);
  const [first, disallowed, toolRetry, , truncated, finalRetry] = observation.decisions;
  assert.equal(first.response.amount, 306);
  assert.equal(first.disposition, 'sent');
  assert.equal(first.response.transportStarted, true);
  assert.deepEqual(disallowed.response.rejectedTools, ['shell']);
  assert.equal(disallowed.response.validationError, 'TOOL_NOT_ALLOWED');
  assert.equal(disallowed.accounting, 'settled');
  assert.equal(toolRetry.parent, disallowed.attempt);
  assert.equal(toolRetry.retry, 'tool');
  assert.equal(toolRetry.retryOutcome, 'accepted');
  assert.equal(toolRetry.remaining.requests, disallowed.remaining.requests - 1);
  assert.equal(toolRetry.remaining.input, disallowed.remaining.input - 300);
  assert.equal(toolRetry.remaining.spend, disallowed.remaining.spend - 306);
  assert.ok(toolRetry.remaining.timeMs <= disallowed.remaining.timeMs);
  assert.equal(truncated.response.candidate, 'truncated');
  assert.equal(finalRetry.parent, truncated.attempt);
  assert.equal(finalRetry.retry, 'final');
  assert.equal(finalRetry.retryOutcome, 'accepted');
  assert.equal(finalRetry.stage, 'final');
  assert.equal(finalRetry.reason, 'requirements-satisfied');
  assert.equal(finalRetry.finalSummaryReserve, 512);
  assert.equal(finalRetry.maxTokens, limits.output);
  assert.deepEqual(finalRetry.allowedTools, []);
  assert.deepEqual(finalRetry.withheldTools, benchTools);
  assert.equal(finalRetry.budget.remainingAfterAttemptDebit.input, finalRetry.remaining.input - 300);
  assert.equal(finalRetry.budget.remainingAfterAttemptDebit.spend, finalRetry.remaining.spend - 306);
  assert.equal(observation.terminal.recovery, 'disabled');
  assert.doesNotMatch(JSON.stringify(observation), new RegExp(privateMarker, 'u'));
  assert.equal(observation.decisions.reduce((total, decision) => total + decision.response.amount, 0),
    on.journal.filter(row => row.type === 'settle').reduce((total, row) => total + row.amount, 0));
});

test('unknown and malformed tool identifiers are missing in the projection', async t => {
  const { trace } = await runObservedFixture(t, true, privateMarker);
  const observation = phaseInterventions(trace);
  assert.equal(observation.decisions[1].response.validationError, 'TOOL_NOT_ALLOWED');
  assert.deepEqual(observation.decisions[1].response.rejectedTools, [null]);
  assert.doesNotMatch(JSON.stringify(observation), new RegExp(privateMarker, 'u'));
  const malformed = `${privateMarker}/malformed`;
  let rejected;
  assert.throws(() => apiResult(reply([tool(malformed, {})], 0), [{ function: { name: 'write_file' } }], undefined,
    names => { rejected = names; }), /INVALID_TOOL_CALL/u);
  assert.deepEqual(observeResponse({ rejectedTools: rejected }).rejectedTools, [null]);
});

test('a provider-accepted final retry that the worker filters to empty remains a failed terminal retry', async t => {
  const result = await runObservedFixture(t, true, 'shell', 'MEMORY: an isolated observation', 'stop');
  const observed = phaseInterventions(result.trace);
  const decision = observed.decisions.find(item => item.retry === 'final');
  assert.equal(result.passed, false);
  assert.equal(observed.terminal.model, 'empty');
  assert.equal(decision.response.candidate, 'nonempty');
  assert.equal(decision.retryOutcome, 'failed');
  assert.equal(decision.providerRetryOutcome, 'accepted');
});

test('phase deadline blocks a final retry while the abort timer is still waiting to run', async () => {
  const trace = [];
  const journal = [];
  const budget = createBudget({ cap, append: async row => journal.push(row) });
  let calls = 0;
  const complete = phaseCompleter({ key: 'deadline', researchEnabled: true, policy: { ...limits, deadlineMs: 20 },
    rates, budget, trace: async row => trace.push(row), transport: async ({ signal }) => {
      calls++;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 45);
      assert.equal(signal.aborted, false);
      return reply({ text: 'cut off', finish: 'length' }, 0);
    } });
  const progress = { goal: 'Deliver findings.', completed: [], open: [], ready: true };
  await assert.rejects(complete({ messages: [{ role: 'user', content: progress.goal }], tools: [], purpose: 'closing',
    research: { progress, rounds: 3, tools: 48 } }), /PHASE_TIME_LIMIT/u);
  assert.equal(calls, 1);
  assert.deepEqual(journal.map(row => row.type), ['reserve', 'settle']);
  assert.equal(journal[1].amount, 306);
  assert.equal(trace.find(row => row.type === 'model_response').error, 'PHASE_TIME_LIMIT');
});

test('a journaled request that reaches its deadline before transport is explicitly unsent', async () => {
  const trace = [{ type: 'phase_start', intervention: { version: 1 } }];
  const journal = [];
  const budget = createBudget({ cap, append: async row => journal.push(row) });
  let calls = 0;
  const complete = phaseCompleter({ key: 'pre-send', researchEnabled: true, observeInterventions: true,
    policy: { ...limits, deadlineMs: 100 }, rates, budget,
    trace: async row => {
      trace.push(row);
      if (row.type === 'model_request') await new Promise(resolve => setTimeout(resolve, 125));
    }, transport: async () => { calls++; return reply(final, 0); } });
  const progress = { goal: 'Deliver findings.', completed: [], open: [], ready: true };
  await assert.rejects(complete({ messages: [{ role: 'user', content: progress.goal }], tools: [], purpose: 'closing',
    research: { progress, rounds: 3, tools: 48 } }), /PHASE_TIME_LIMIT/u);
  assert.equal(calls, 0);
  const [decision] = phaseInterventions(trace).decisions;
  assert.equal(decision.disposition, 'not-sent');
  assert.equal(decision.response.transportStarted, false);
  assert.deepEqual(journal.map(row => row.type), ['reserve', 'settle']);
  assert.equal(journal[1].amount, journal[0].amount);
  assert.equal(decision.response.amount, journal[0].amount);
  const response = trace.find(row => row.type === 'model_response');
  delete response.intervention.transportStarted;
  const [oldDecision] = phaseInterventions(trace).decisions;
  assert.equal(oldDecision.disposition, 'transport-unknown');
  assert.equal(oldDecision.response.transportStarted, null);
});

test('A and B expose and dispatch only their shared contract permissions', async t => {
  const task = (await loadTasks({ protocol: 4 })).find(task => task.id === 'T16');
  const [original] = task.phases;
  const spec = { ...original, contract: { ...original.contract, permissions: { ...original.contract.permissions, tools: ['read_file'] } } };
  for (const arm of ['A', 'B']) {
    const directory = await mkdtemp(join(tmpdir(), 'rsh-permissions-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const job = { id: 'restricted', task: task.id, model, arm, repeat: 1, ablation: 'no-context-control' };
    const budget = createBudget({ cap, append: async () => {} });
    const allowed = [];
    await runTrial({ directory, job, task: { ...task, phases: [spec] }, protocol: 4, rates, budget,
      transport: async ({ tools }) => {
        allowed.push(tools.map(item => item.function.name));
        if (allowed.length > 1) throw new Error('unexpected request');
        return reply([tool('read_file', { path: 'scores.csv' }), tool('write_file', { path: 'unauthorized.json', content: '{}' })], 0);
      }, grade: async () => ({ passed: false }) });
    assert.deepEqual(allowed, [['read_file']], arm);
    const trace = await readRows(join(directory, 'trace.jsonl'));
    const phase = trace.find(event => event.type === 'phase_end').result;
    assert.equal(phase.events.length, 0, arm);
    assert.equal(Object.hasOwn(phase.files, 'unauthorized.json'), false, arm);
    const response = phaseInterventions(trace).decisions[0].response;
    assert.equal(response.validationError, 'TOOL_NOT_ALLOWED', arm);
    assert.deepEqual(response.rejectedTools, ['write_file'], arm);
  }
});

test('execution strategy keeps essential tools under pressure and keeps 512 reserved independently of the send cap', () => {
  const progress = { completed: [], open: [], needsRead: true, needsRun: true, needsScript: false, needsReport: true, ready: false };
  const budget = { requests: 20, input: 50_000, output: 32_768, timeMs: 180_000, tools: 48, spend: 1_000_000,
    inputPerRequest: 2_000, contextWindow: rates.context, maxOutput: 4096, inputRate: 1, outputRate: 2 };
  const ample = planResearchExecution(progress, budget, benchTools);
  assert.equal(ample.stage, 'execution');
  assert.deepEqual(ample.tools, benchTools);
  assert.equal(ample.reserve.output, 3 * 4096 + 512);
  const constrained = { ...budget, requests: 4, output: 2400 };
  const warning = planResearchExecution(progress, constrained, benchTools);
  assert.equal(warning.stage, 'warning');
  assert.deepEqual(warning.tools, ['read_file', 'write_file', 'run_js']);
  assert.equal(warning.maxOutput, 2400 - 512);
  const delivery = planResearchExecution({ ...progress, needsRead: false }, constrained, benchTools);
  assert.equal(delivery.stage, 'delivery');
  assert.deepEqual(delivery.tools, warning.tools);
  for (const [overrides, reason] of [[{ requests: 1 }, 'DELIVERY_REQUEST_LIMIT'], [{ tools: 0 }, 'DELIVERY_TOOL_LIMIT'],
    [{ timeMs: 1000 }, 'DELIVERY_TIME_LIMIT'], [{ output: 512 }, 'DELIVERY_OUTPUT_LIMIT'], [{ input: 256 }, 'DELIVERY_INPUT_LIMIT']]) {
    assert.equal(planResearchExecution(progress, { ...constrained, ...overrides }, benchTools).blocked, reason);
  }
  for (const required of warning.tools) assert.equal(planResearchExecution(progress, constrained,
    benchTools.filter(name => name !== required)).blocked, 'DELIVERY_TOOL_LIMIT');
  const final = planResearchExecution({ ...progress, ready: true, needsRead: false, needsRun: false, needsReport: false },
    { ...budget, output: 2400, maxOutput: 2400 }, benchTools);
  assert.equal(final.reserve.output, 512);
  assert.equal(final.maxOutput, 2400);
  assert.deepEqual(final.tools, []);
});

test('implicit retry does not bypass a hard input, time or spend guard', async () => {
  for (const kind of ['input', 'time', 'spend']) {
    const trace = [{ type: 'phase_start', intervention: { version: 1 } }];
    const journal = [];
    const budget = createBudget({ cap: kind === 'spend' ? rates.context + 4096 * 2 : cap, append: async row => journal.push(row) });
    let calls = 0;
    const signal = new AbortController();
    const policy = { ...limits, ...(kind === 'time' ? { deadlineMs: 2200 } : {}), ...(kind === 'input' ? { input: 5000 } : {}) };
    const complete = phaseCompleter({ key: 'phase', researchEnabled: true, context: { enabled: true }, observeInterventions: true,
      policy, rates, budget, signal: signal.signal, trace: async row => {
        trace.push(row);
        // Move the real phase timer past the hard deadline only after the first response was metered.
        if (kind === 'time' && row.type === 'model_response') await new Promise(resolve => setTimeout(resolve, 2250));
      }, transport: async () => {
        calls++;
        return reply([tool('shell', {})], 0, kind === 'input' ? policy.input - 1 : 300);
      } });
    const allowed = benchTools.map(name => ({ function: { name } }));
    const progress = { goal: 'Produce a report.', completed: [], open: [], needsReport: true, ready: false };
    await assert.rejects(complete({ messages: [{ role: 'user', content: progress.goal }], tools: allowed, purpose: 'main',
      research: { progress, rounds: 5, tools: 48 } }), new RegExp(kind === 'input' ? 'DELIVERY_INPUT_LIMIT' : kind === 'spend' ?
      'SPEND_LIMIT' : 'PHASE_TIME_LIMIT', 'u'));
    assert.equal(calls, 1, kind);
    assert.deepEqual(journal.map(row => row.type), ['reserve', 'settle'], kind);
    const [, blocked] = phaseInterventions(trace).decisions;
    if (kind === 'time') assert.equal(blocked, undefined);
    else assert.equal(blocked.retryOutcome, 'blocked');
  }
});

test('the CLI and persistent manifest expose observation mode and reject resuming with changed mode', async t => {
  const current = await main(parseArguments(['--plan']));
  const off = await main(parseArguments(['--plan', '--no-intervention-observation']));
  assert.deepEqual(current.interventionObservation, { version: 1, enabled: true });
  assert.deepEqual(off.interventionObservation, { version: 1, enabled: false });
  const { interventionObservation: ignored, ...plan } = current;
  assert.deepEqual(off, { ...plan, interventionObservation: { ...ignored, enabled: false } });
  const directory = await mkdtemp(join(tmpdir(), 'rsh-observation-manifest-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = { directory, jobs: [], tasks: [], cap, manifest: { version: 4 }, readResults: async () => [] };
  await runMatrix({ ...options, observeInterventions: false });
  await assert.rejects(runMatrix({ ...options, observeInterventions: true }), /RUN_MANIFEST_CHANGED/u);
});
