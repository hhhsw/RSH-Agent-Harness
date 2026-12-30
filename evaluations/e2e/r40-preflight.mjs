import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createContextStore } from './context-store.mjs';
import { digest, readRows, runMatrix } from './driver.mjs';
import { runControlledMemory } from './memory-controlled.mjs';
import { effectiveResearchOptions, researchOptionChanges } from './research-options.mjs';
import { readResults } from './summary.mjs';
import { loadTasks } from './tasks.mjs';

const model = 'deepseek-flash';
const rates = { [model]: { input: 1, output: 2, context: 65_536 } };
const stop = 'Offline scripted response. See the task artifacts.';
const tool = (name, args) => ({ name, arguments: JSON.stringify(args) });
const read = path => tool('read_file', { path });
const write = (path, content) => tool('write_file', { path, content });
const run = path => tool('run_js', { path, arguments: [] });
const report = (phase, fields) => JSON.stringify({
  kind: phase.contract.report.kind, sources: phase.contract.requiredSources, ...fields,
});

function scriptedTransport(task, phaseSteps, calls) {
  const counts = task.phases.map(() => 0);
  return async ({ messages, tools, maxTokens }) => {
    const phase = task.phases.findLastIndex(spec => messages.some(message =>
      message.role === 'user' && message.content?.startsWith(spec.contract.goal)));
    assert.ok(phase >= 0, 'Scripted transport could not identify the public phase');
    const round = counts[phase]++;
    const step = phaseSteps[phase]?.[round] ?? stop;
    if (Array.isArray(step)) {
      assert.ok(step.every(call => tools.some(item => item.function.name === call.name)), 'Unexpected tool restriction');
    }
    calls.push({ phase, round, maxTokens, tools });
    const toolCalls = Array.isArray(step) ? step.map((fn, i) => ({
      id: `offline-${phase}-${round}-${i}`, type: 'function', function: fn,
    })) : undefined;
    return { choices: [{ finish_reason: toolCalls ? 'tool_calls' : 'stop', message: {
      role: 'assistant', content: toolCalls ? null : step, ...(toolCalls ? { tool_calls: toolCalls } : {}),
    } }], usage: { prompt_tokens: 400, completion_tokens: 50 } };
  };
}

async function scriptedTrial(directory, task, steps, options) {
  const job = { id: 'trial', task: task.id, arm: 'B', model, repeat: 1 };
  const calls = [];
  // The probe constructs its own transport. No caller supplies credentials, endpoint or dispatch.
  const { budget, rows: [row] } = await runMatrix({ directory, tasks: [task], jobs: [job], manifest: { version: 5 },
    transports: { [model]: scriptedTransport(task, steps, calls) }, cap: 5_000_000, rates, readResults,
    researchOptions: options, grade: (_task, trial) => ({ passed: trial.phases.every(phase => phase.status === 'completed') }) });
  const trialDirectory = join(directory, job.id);
  const trace = await readRows(join(trialDirectory, 'trace.jsonl'));
  const phases = trace.filter(row => row.type === 'phase_end').map(row => row.result);
  const requests = trace.filter(row => row.type === 'model_request');
  const ledger = await readRows(join(directory, 'budget.jsonl'));
  assert.equal(row.status, 'recorded');
  assert.equal(phases.length, task.phases.length);
  assert.equal(requests.length, calls.length);
  assert.equal(budget.pending, 0);
  assert.equal(ledger.length, calls.length * 2);
  return { trialDirectory, phases, trace, calls, requests, ledger, correction: row.benchmark.correction };
}

async function pair(root, task, steps, override, verify) {
  const [factor] = Object.keys(override);
  const options = effectiveResearchOptions(5, override);
  assert.deepEqual(researchOptionChanges(options), [factor]);
  const control = await scriptedTrial(join(root, factor, 'control'), task, steps);
  const variant = await scriptedTrial(join(root, factor, 'variant'), task, steps, override);
  return { factor, task: task.id, arm: 'B', control: effectiveResearchOptions(5), variant: options,
    scriptedRequests: [control.calls.length, variant.calls.length], observations: await verify(control, variant) };
}

const sendPhase = (spec, fields, path = 'report.json') => [
  spec.contract.requiredSources.map(read), [write(path, report(spec, fields))], stop,
];
const summarize = rows => rows.reduce(({ correct, total }, row) => ({
  correct: correct + row.correct, total: total + row.total,
}), { correct: 0, total: 0 });
const sumScript = `import { readFileSync } from 'node:fs';
const load = path => JSON.parse(readFileSync(path, 'utf8'));
const summarize = ${summarize};`;
const issues = phase => phase.contractReview.issues.map(issue => issue.diagnostic?.code ?? issue.code);
const continuity = phase => phase.continuity.observation;

function checkpointSetup(task) {
  const [initial, resumed] = task.phases;
  const east = summarize(JSON.parse(initial.files['east.json']));
  const west = summarize(JSON.parse(resumed.files['west.json']));
  const pooled = (east.correct + west.correct) / (east.total + west.total);
  const program = path => ({ path, arguments: [] });
  const script = 'east.mjs';
  const next = 'west.mjs';
  return [
    { ...task, phases: [initial, { ...resumed, remove: [...resumed.remove, 'first-result.json'] }] },
    [
      [[read('east.json')],
        [write(script, sumScript + '\nconsole.log(JSON.stringify({ east: summarize(load("east.json")) }));')], [run(script)],
        [write('first-result.json', report(initial, { findings: { east }, program: program(script) }))], stop],
      [[read('west.json'), read('east-checkpoint.json')],
        [write(next, sumScript + `
const { east } = load('east-checkpoint.json').findings;
const west = summarize(load('west.json'));
console.log(JSON.stringify({ east, west, pooled: (east.correct + west.correct) / (east.total + west.total) }));`)],
        [run(next)], [write('combined-result.json', report(resumed, { findings: { east, west, pooled }, program: program(next) }))], stop],
    ],
  ];
}

async function governanceProbe() {
  const { observations } = await runControlledMemory();
  const records = observations.map(item => ({
    arm: 'D', condition: item.variant, historicalFile: item.historicalFile, scriptExtractions: item.extractionCalls, lostCurrent: item.lostCurrent,
    staleExposed: item.staleExposed, historicalToolRead: item.historyToolRead.ok, currentToolRead: item.memoryAndHistory.currentStudyReadable,
    eligibleCurrent: item.displayed.length - item.staleExposed,
  }));
  for (const history of [false, true]) {
    const rows = records.filter(item => item.historicalFile === history);
    assert.deepEqual(rows.map(row => [row.lostCurrent, row.staleExposed]), [[0, 0], [0, 2], [1, 0]]);
    assert.ok(rows.every(row => row.scriptExtractions === 2 && row.currentToolRead && row.historicalToolRead === history));
  }
  return records;
}

export async function preflightR40() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'rsh-r40-preflight-'));
  try {
    const tasks = await loadTasks({ protocol: 5 });
    const task = id => tasks.find(item => item.id === id);
    const probes = [];
    const checkpoint = checkpointSetup(task('T15'));
    probes.push(await pair(root, { ...checkpoint[0], phases: checkpoint[0].phases.slice(0, 1) }, checkpoint[1],
      { unifiedContract: false }, (control, variant) => {
        const prompt = trace => trace.find(row => row.type === 'phase_prompt').prompt;
        assert.match(prompt(control.trace), /"#\/stdoutSchema"/u);
        assert.match(prompt(variant.trace), /报告字段 /u);
        assert.match(prompt(variant.trace), /stdoutSchema \{/u);
        for (const { phases: [phase] } of [control, variant]) {
          assert.equal(phase.status, 'completed');
          assert.deepEqual(issues(phase), []);
          assert.equal(phase.events.filter(item => item.name === 'run_js' && item.ok).length, 1);
        }
        assert.deepEqual(control.calls, variant.calls);
        assert.deepEqual(control.ledger, variant.ledger);
        return { promptViews: ['unified', 'split'], bothAccepted: true,
          sameAuthorizedTools: true, matchingBudgetRecords: true };
      }));
    const t02 = task('T02');
    probes.push(await pair(root, t02, [[t02.phases[0].contract.requiredSources.map(read), stop]], { correction: false },
      (control, variant) => {
        assert.equal(control.correction.triggered, 1);
        assert.equal(variant.correction.triggered, 0);
        assert.equal(variant.correction.opportunities, 1);
        assert.equal(control.correction.recheckedSameCondition, 1);
        assert.equal(control.correction.noProgress, 1);
        assert.deepEqual(issues(control.phases[0]), issues(variant.phases[0]));
        return { control: control.correction, disabled: variant.correction, retainedChecks: issues(control.phases[0]) };
      }));
    const t17 = task('T17');
    probes.push(await pair(root, t17, [
      sendPhase(t17.phases[0], { confusion: [[3, 1], [1, 3]], accuracy: 0.75 }),
      sendPhase(t17.phases[1], { confusion: [[2, 2], [2, 2]], accuracy: 0.5, changedRows: ['s05', 's01'], delta: -0.25 }, 'amended.json'),
    ], { versionComparison: false }, (control, variant) => {
      const [, original] = control.phases;
      const [, disabled] = variant.phases;
      const [expected, actual] = [original, disabled].map(phase => continuity(phase).baseline.status);
      assert.deepEqual([expected, actual], ['available', 'disabled']);
      const alias = 'scores-before.csv';
      assert.equal(original.startedFiles[alias], t17.phases[0].files['scores.csv']);
      assert.equal(JSON.parse(disabled.startedFiles[alias]).status, 'unknown');
      assert.equal(original.startedFiles['scores.csv'], disabled.startedFiles['scores.csv']);
      assert.ok(original.events.some(item => item.name === 'read_file' && item.ok && item.args.path === alias));
      assert.deepEqual(issues(original), []);
      assert.ok(issues(disabled).length);
      return { baseline: [expected, actual], exactAuthorizedHistoricalBytes: true,
        unchangedCurrentInput: true, retainedChecks: issues(disabled) };
    }));
    probes.push(await pair(root, ...checkpoint, { checkpointRecovery: false }, (control, variant) => {
      const [initial, restarted] = control.phases;
      const [disabledInitial, disabledRestarted] = variant.phases;
      const restored = continuity(restarted).checkpoint;
      assert.equal(initial.continuity.result.checkpoint, 'published');
      assert.deepEqual(issues(disabledInitial), []);
      assert.equal(continuity(disabledRestarted).checkpoint.status, 'disabled');
      assert.equal(restored.status, 'restored');
      for (const [first, second] of [control.phases, variant.phases]) {
        assert.notEqual(first.pid, second.pid);
        assert.equal(second.startedFiles['east.json'], undefined);
        assert.equal(second.startedFiles['first-result.json'], undefined);
      }
      assert.equal(digest(restarted.startedFiles['east-checkpoint.json']), restored.sha256);
      assert.equal(JSON.parse(disabledRestarted.startedFiles['east-checkpoint.json']).status, 'unknown');
      assert.equal(restarted.events.find(item => item.name === 'run_js').ok, true);
      assert.equal(disabledRestarted.events.find(item => item.name === 'run_js').ok, false);
      assert.deepEqual(issues(restarted), []);
      return { initialVerified: true, restartedBoth: true, originalSourceOffline: true,
        checkpoint: [restored.status, 'disabled'], mergedRun: ['success', 'failed'] };
    }));
    const t06 = task('T06');
    probes.push(await pair(root, t06, [[[read('iris.data')], [read('iris-source.txt')], [read('iris.data')], stop]],
      { contextProjection: 'versioned' }, async (control, variant) => {
        const third = variant.requests[2];
        const first = third.context.sources[0];
        const receipt = variant.trace.find(row => row.type === 'tool_receipt' && row.callId === first.toolCallId).event.receipt;
        const restored = await createContextStore(variant.trialDirectory, 'trial:0').recover(first.reference, receipt);
        assert.equal(JSON.parse(restored).value, t06.phases[0].files['iris.data']);
        assert.equal(control.requests[2].context.projection, undefined);
        assert.ok(third.context.after.bytes < control.requests[2].context.after.bytes);
        assert.deepEqual(control.calls, variant.calls);
        assert.deepEqual(control.ledger, variant.ledger);
        return { request: 3, oldBytes: control.requests[2].context.after.bytes, newBytes: third.context.after.bytes,
          restoredExactRead: true, matchingBudgetRecords: true };
      }));
    const t13 = task('T13');
    const short = { ...t13, phases: [t13.phases[0], { ...t13.phases[1], restart: true }] };
    const missing = [read('nonexistent.txt')];
    probes.push(await pair(root, short, [[missing], [missing]], { adaptiveExecution: true }, (control, variant) => {
      assert.equal(control.requests[0].execution.adaptive, undefined);
      const first = variant.requests[0].execution.adaptive;
      const second = variant.requests[1].execution.adaptive;
      assert.equal(first.guidance, 'added');
      assert.equal(first.active, 'long');
      assert.ok(second.reasons.includes('TOOL_FAILURE'));
      assert.deepEqual(control.calls, variant.calls);
      assert.deepEqual(control.ledger, variant.ledger);
      return { first, second, matchingAuthorizedTools: true, matchingBudgetRecords: true };
    }));
    return { version: 1, mode: 'offline', providerRequests: 0, scorerInvoked: false, probes, governance: await governanceProbe() };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 2) {
    process.stderr.write('Usage: node evaluations/e2e/r40-preflight.mjs\n');
    process.exitCode = 2;
  } else {
    process.stdout.write(JSON.stringify(await preflightR40(), null, 2) + '\n');
  }
}
