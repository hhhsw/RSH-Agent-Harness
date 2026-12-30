import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { planResearchExecution, inspectResearchProgramStdout } from '../../packages/agent/dist/index.js';
import { readRows, runTrial, trialProcess } from '../../evaluations/e2e/driver.mjs';
import { createGrader } from '../../evaluations/e2e/grader.mjs';
import { apiResult, createBudget, limits, phaseCompleter } from '../../evaluations/e2e/provider.mjs';
import { scriptedStep } from '../../evaluations/e2e/r45-fixtures.mjs';
import { loadTasks } from '../../evaluations/e2e/tasks.mjs';

const task = (await loadTasks({ protocol: 5 })).find(task => task.id === 'T12');
const contract = task.phases[0].contract;
const model = { predictions: { 5: 'Iris-setosa' }, accuracy: 1 };
const valid = { allCentroid: model, petalCentroid: model, sepalCentroid: model };
const sha = text => createHash('sha256').update(text).digest('hex');
const hint = (stdout, stdoutSha256 = sha(stdout)) => inspectResearchProgramStdout(contract,
  { operation: 'run', stdout, stdoutSha256 })?.hint;

test('early stdout advice uses the public shape and does not mistake partial auxiliary results for a delivery', () => {
  const wrapped = hint(JSON.stringify({ findings: valid }));
  assert.match(wrapped, /If this run is your deliverable program/u);
  assert.match(wrapped, /missing "\/allCentroid"/u);
  assert.match(wrapped, /extra "\/findings"/u);
  assert.match(wrapped, /Auxiliary output is allowed/u);
  assert.doesNotMatch(wrapped, /Iris-setosa/u);
  assert.match(hint(JSON.stringify({ findings: valid, correctedRows: [] })), /extra "\/findings", extra "\/correctedRows"/u);
  assert.match(hint(JSON.stringify({ ...valid, correctedRows: [] })), /extra "\/correctedRows"/u);
  assert.match(hint(JSON.stringify({ petalCentroid: model, sepalCentroid: model })), /missing "\/allCentroid"/u);
  for (const auxiliary of [valid, { summary: 1 }, { allCentroid: model, summary: 1 }, { findings: { allCentroid: model } }]) {
    assert.equal(hint(JSON.stringify(auxiliary)), undefined);
  }
  assert.equal(hint(JSON.stringify({ findings: valid }), 'wrong hash'), undefined);
  assert.equal(hint('{"findings":{},"findings":{}}'), undefined);
});

test('repair reserves distinguish a report rewrite from an ordered script rewrite and rerun', () => {
  const progress = { completed: [{ operation: 'run' }, { operation: 'write' }], needsRun: true, needsScript: false,
    needsRead: false, needsReport: false, ready: false };
  const tools = ['read_file', 'write_file', 'run_js'];
  const budget = { requests: 3, tools: 3, input: 96_000, output: 20_000, inputPerRequest: 4000, contextWindow: 65_536,
    maxOutput: 4096, timeMs: 100_000, spend: 1_000_000, inputRate: 1, outputRate: 2 };
  const program = { kind: 'program', orderedToolBatches: true };
  const plan = (remaining, allowed = tools, repair = program) =>
    planResearchExecution(progress, { ...budget, ...remaining }, allowed, true, repair);
  assert.equal(planResearchExecution(progress, budget, tools, true).reserve.requests, 2);
  assert.equal(plan({}).reserve.requests, 3);
  assert.equal(plan({}).reserve.tools, 3);
  assert.equal(plan({}).blocked, undefined);
  assert.equal(plan({ requests: 2 }).blocked, 'DELIVERY_REQUEST_LIMIT');
  assert.equal(plan({ tools: 2 }).blocked, 'DELIVERY_TOOL_LIMIT');
  assert.equal(plan({}, ['read_file', 'run_js']).blocked, 'DELIVERY_TOOL_LIMIT');
  assert.equal(plan({}, ['read_file', 'write_file']).blocked, 'DELIVERY_TOOL_LIMIT');
  assert.equal(plan({ timeMs: 2_999 }).blocked, 'DELIVERY_TIME_LIMIT');
  assert.equal(plan({ output: 513 }).blocked, 'DELIVERY_OUTPUT_LIMIT');
  assert.equal(plan({ input: 12_999 }, tools, { ...program, inputGrowth: 1000 }).blocked, 'DELIVERY_INPUT_LIMIT');
  assert.equal(plan({ input: 13_000 }, tools, { ...program, inputGrowth: 1000 }).reserve.input, 13_000);
  assert.equal(plan({ spend: plan({}).reserve.spend - 1 }).blocked, 'SPEND_LIMIT');
  assert.equal(plan({}, tools, { ...program, orderedToolBatches: false }).reserve.requests, 4);
  const report = planResearchExecution({ ...progress, needsRun: false, needsReport: true },
    { ...budget, requests: 2, tools: 1 }, tools, true, { kind: 'report', orderedToolBatches: true });
  assert.equal(report.reserve.requests, 2);
  assert.equal(report.reserve.tools, 1);
  assert.deepEqual(report.tools, ['write_file']);
  assert.equal(report.blocked, undefined);
});

test('early advice preserves requests and terminal headroom across marginal budgets', async () => {
  const original = { role: 'tool', tool_call_id: 'run', content: JSON.stringify({ ok: true, value: { stdout: '{}' } }) };
  const tools = ['write_file', 'run_js'].map(name => ({ type: 'function', function: { name } }));
  const messages = [{ role: 'user', content: 'Complete a research report.' }, { role: 'assistant', tool_calls: [
    { id: 'run', type: 'function', function: { name: 'run_js', arguments: '{"path":"example.mjs"}' } },
  ] }, original];
  async function runWithCaps(caps, expected) {
    const trace = [];
    let received;
    const complete = phaseCompleter({ key: 'hint-headroom', rates: { input: 1, output: 2, context: 65_536 },
      budget: createBudget({ cap: 10_000_000, append: async () => {} }), policy: { ...limits, ...caps },
      researchEnabled: true, trace: async event => trace.push(event),
      transport: async request => {
        received = request.messages.find(message => message.role === 'tool');
        return response('I can continue examining the available output.', 1);
      } });
    await complete({ messages, tools, purpose: 'main',
      research: { progress: { goal: 'Complete a research report.', completed: [], open: [], needsRead: false,
        needsScript: false, needsRun: true, needsReport: true }, rounds: 10, tools: 10,
      programHint: { index: 2, text: 'Conditional test hint' } } });
    assert.deepEqual(received, original);
    const sent = trace.find(event => event.type === 'model_request');
    assert.equal(sent.execution.programHint, expected);
    return sent.inputGuard;
  }
  await runWithCaps({ stageOutput: 2000 }, 'DELIVERY_OUTPUT_LIMIT');
  await runWithCaps({ deadlineMs: 2800 }, 'DELIVERY_TIME_LIMIT');
  const originalGuard = await runWithCaps({ input: 1200 }, 'DELIVERY_INPUT_LIMIT');
  assert.equal(await runWithCaps({ input: originalGuard }, 'DELIVERY_INPUT_LIMIT'), originalGuard);
});

function response(step, count) {
  const toolCalls = Array.isArray(step) ? step.map(({ name, arguments: args, id }, index) => ({
    id: id ?? `probe-${count}-${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) },
  })) : undefined;
  return { choices: [{ finish_reason: toolCalls ? 'tool_calls' : 'stop', message: {
    role: 'assistant', content: toolCalls ? null : step, ...(toolCalls && { tool_calls: toolCalls }),
  } }], usage: { prompt_tokens: 700, completion_tokens: 50 } };
}

test('real protocol 5 tool receipt exposes a guarded early hint and an ordered repair enables strict delivery', {
  skip: process.env.RSH_E2E_DOCKER_TEST !== '1',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'rsh-early-program-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const enabled of [false, true]) {
    const directory = join(root, String(enabled));
    const constrained = structuredClone(task);
    constrained.phases[0].contract.budget.maxRounds = 6;
    let sent = 0;
    let script;
    let firstStdout;
    const hints = [];
    await runTrial({ directory, task: constrained, job: { task: task.id, id: 'early', arm: 'B', model: 'deepseek-flash' },
      protocol: 5, researchOptions: { earlyProgramHint: enabled }, grade: createGrader({ protocol: 5 }),
      rates: { input: 1, output: 2, context: 65_536 }, budget: createBudget({ cap: 1_000_000, append: async () => {} }),
      transport: async ({ messages, tools }) => {
        sent++;
        const receipts = messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content));
        const advertised = receipts.find(receipt => receipt.programHint);
        const first = receipts.find(receipt => receipt.value?.stdout);
        if (first) firstStdout ??= first.value.stdout;
        if (advertised) {
          hints.push({ sent, advertised });
          assert.equal(advertised.value.stdout, firstStdout);
          assert.match(advertised.programHint, /extra "\/findings"/u);
          assert.ok(tools.some(tool => tool.function.name === 'run_js'));
          return response([{ name: 'write_file', arguments: { path: 'ablation.mjs', content: script } },
            { name: 'run_js', arguments: { path: 'ablation.mjs' } }], sent);
        }
        const normalized = messages.map(message => {
          if (message.role !== 'tool') return message;
          const receipt = JSON.parse(message.content);
          if (!receipt.value?.stdout) return message;
          const parsed = JSON.parse(receipt.value.stdout);
          return parsed.findings ? { ...message, content: JSON.stringify({ ...receipt,
            value: { ...receipt.value, stdout: JSON.stringify(parsed.findings) } }) } : message;
        });
        const step = scriptedStep({ task: task.id, protocol: 5, phase: 0, messages: normalized, tools });
        if (Array.isArray(step) && sent === 2) {
          script = step[0].arguments.content;
          const wrapped = script.replace('JSON.stringify(findings)', 'JSON.stringify({ findings })');
          assert.notEqual(script, wrapped);
          step[0].arguments.content = wrapped;
        }
        return response(step, sent);
      },
    });
    const rows = await readRows(join(directory, 'trace.jsonl'));
    const { result } = rows.find(row => row.type === 'phase_end');
    const successfulRuns = result.events.filter(event => event.name === 'run_js' && event.ok);
    if (!enabled) {
      assert.equal(hints.length, 0);
      assert.equal(rows.at(-1).score.passed, false);
      assert.equal(successfulRuns.length, 1);
      continue;
    }
    assert.deepEqual(hints.map(hint => hint.sent), [4]);
    assert.equal(sent, 6);
    assert.deepEqual(successfulRuns.map(event => event.receipt.file.revision), [1, 2]);
    assert.equal(result.contractReview.binding.runReceiptId, successfulRuns[1].receipt.id);
    assert.equal(result.events.filter(event => event.name === 'write_file' && event.args.path === 'ablation.json').length, 1);
    assert.equal(result.terminal.normal, true);
    assert.equal(rows.at(-1).score.passed, true);
  }
});

test('report-only recovery rejects writes to the successful program and binds the original run', {
  skip: process.env.RSH_E2E_DOCKER_TEST !== '1',
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'rsh-early-report-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let sent = 0;
  let report;
  await runTrial({ directory, task, job: { task: task.id, id: 'report-only', arm: 'B', model: 'deepseek-flash' },
    protocol: 5, researchOptions: { repairDeliveryPlan: true }, grade: createGrader({ protocol: 5 }),
    rates: { input: 1, output: 2, context: 65_536 }, budget: createBudget({ cap: 1_000_000, append: async () => {} }),
    transport: async ({ messages, tools }) => {
      sent++;
      const step = scriptedStep({ task: task.id, protocol: 5, phase: 0, messages, tools });
      if (sent === 4) {
        assert.equal(step[0].name, 'write_file');
        report = structuredClone(step[0]);
        const wrong = JSON.parse(report.arguments.content);
        wrong.findings.allCentroid.accuracy = wrong.findings.allCentroid.accuracy ? 0 : 1;
        step[0].arguments.content = JSON.stringify(wrong);
      }
      if (sent === 5) {
        assert.deepEqual(tools.map(tool => tool.function.name), ['write_file']);
        assert.match(messages.at(-1).content, /Update only the differing report findings/u);
        return response([{ name: 'write_file', arguments: { path: 'ablation.mjs', content: 'console.log("wrong")' } }], sent);
      }
      if (sent === 6) return response([report], sent);
      return response(step, sent);
    },
  });
  const rows = await readRows(join(directory, 'trace.jsonl'));
  const { result } = rows.find(row => row.type === 'phase_end');
  const successfulRuns = result.events.filter(event => event.name === 'run_js' && event.ok);
  assert.equal(successfulRuns.length, 1);
  assert.equal(result.events.filter(event => event.name === 'write_file' && event.args.path === 'ablation.mjs').length, 1);
  assert.equal(result.contractReview.binding.runReceiptId, successfulRuns[0].receipt.id);
  assert.equal(result.contractReview.binding.script.revision, 1);
  assert.equal(result.terminal.normal, true);
  assert.equal(rows.at(-1).score.passed, true);
});

test('a repeated call ID can only annotate its newest successful tool message, even with identical old stdout', {
  skip: process.env.RSH_E2E_DOCKER_TEST !== '1',
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'rsh-early-repeat-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const write = (path, content) => ({ name: 'write_file', arguments: { path, content } });
  const run = (path, id) => ({ name: 'run_js', arguments: { path }, id });
  let sent = 0;
  let script;
  const toolMessages = new Map();
  const rows = [];
  const worker = await trialProcess({ directory, trace: async row => rows.push(row) });
  t.after(() => worker.close());
  const [spec] = task.phases;
  // Exercise the worker boundary directly. The normal provider independently blocks reused wire IDs.
  const result = await worker.phase({ spec, phase: 0, arm: 'B', files: spec.files, readOnly: Object.keys(spec.files),
    protocol: 5, researchOptions: { earlyProgramHint: true } }, async ({ messages, tools, research }) => {
      sent++;
      toolMessages.set(sent, messages.flatMap((message, index) => message.role === 'tool' ? [{
        id: message.tool_call_id, ...JSON.parse(message.content), programHint: index === research?.programHint?.index,
      }] : []));
      const fixture = () => scriptedStep({ task: task.id, protocol: 5, phase: 0, messages, tools });
      let step;
      if (sent === 2) {
        script = fixture()[0].arguments.content;
        const wrapped = script.replace('JSON.stringify(findings)', 'JSON.stringify({ findings })');
        step = [write('ablation.mjs', wrapped), write('diagnostic.mjs', wrapped)];
      } else if (sent === 3) step = [run('ablation.mjs', 'repeat'), run('diagnostic.mjs', 'other')];
      else if (sent === 4) step = [run('missing.mjs', 'repeat')];
      else if (sent === 5) step = [run('ablation.mjs', 'repeat')];
      else if (sent === 6) step = [write('ablation.mjs', script), run('ablation.mjs')];
      else step = fixture();
      return apiResult(response(step, sent), tools);
  });
  const repeated = rows.filter(row => row.type === 'tool_receipt' && row.callId === 'repeat');
  assert.equal(new Set(repeated.map(row => row.callNodeId)).size, 3, JSON.stringify(rows.flatMap(row => {
    if (row.type === 'tool_receipt') return [{ call: row.callId, path: row.event.args.path, ok: row.event.ok }];
    if (row.type === 'model_response') return [{ sent: row.id, error: row.error }];
    if (row.type === 'phase_end') return [{ status: row.result.status, error: row.result.error }];
    return [];
  })));
  assert.deepEqual(repeated.map(row => row.event.ok), [true, false, true]);
  assert.equal(repeated[1].event.receipt, undefined);
  assert.equal(repeated[0].event.value.stdout, repeated[2].event.value.stdout);
  assert.equal(toolMessages.get(4).some(message => message.programHint), false);
  assert.equal(toolMessages.get(5).some(message => message.programHint), false);
  const receiptMessages = toolMessages.get(6).filter(message => message.id === 'repeat');
  assert.deepEqual(receiptMessages.map(message => Boolean(message.programHint)), [false, false, true]);
  assert.equal(receiptMessages[2].value.stdout, repeated[2].event.receipt.stdout);
  assert.deepEqual(result.contractReview.issues, []);
});
