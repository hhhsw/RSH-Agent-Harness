import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import {
  createAgent, LocalResearchEvidence, ResearchEvidenceStore, ResearchTaskWorkflow, TaskStore, researchTaskValidator,
} from '../packages/agent/dist/index.js';
import { createModelRegistry } from '../packages/ai/dist/index.js';
import {
  assistantToolCallMessage, executeToolCall, ModelRequestError, ToolExecutionError, toolResultsMessage, userTextMessage,
} from '../packages/core/dist/index.js';
import { openSystemB } from '../packages/memory/dist/index.js';
import { createWorkspacePolicy } from '../packages/workspace/dist/index.js';
import { cases, questionFor, rolePrompt, sdkRoleSuffix } from './paired-fixtures.mjs';

const version = 'rsh-paired-loop-v1';
const arms = ['minimal-loop', 'sdk-agent'];
const repetitions = 2;
const toolName = 'compare_research_reports';
const taskId = 'comparison';
const budget = { contextChars: 12_000, inputBytes: 20_000, outputTokens: 800, requestMs: 16_000,
  turnMs: 68_000, modelCallsPerTrial: 4, toolExecutionsPerTrial: 1, liveHttpCalls: 64 };
const statuses = ['stop', 'tool-calls', 'length', 'error', 'cancelled'];
const codes = new Set([
  'AUTH', 'HTTP', 'NETWORK', 'RATE_LIMIT', 'PROTOCOL', 'CANCELLED', 'PROVIDER_CONTEXT_OVERFLOW',
  'CONFIG', 'CALL_BUDGET', 'INPUT_BUDGET', 'REQUEST_TIMEOUT', 'LIVE_BUDGET', 'TRUNCATED_OUTPUT',
  'DEADLINE', 'MODEL_ERROR', 'TOOL_NOT_ALLOWED', 'INVALID_ARGUMENTS', 'TOOL_FAILED', 'TOOL_LIMIT',
  'DUPLICATE_CALL_ID', 'CONTEXT_OVERFLOW', 'CONTEXT_INSUFFICIENT', 'RESEARCH_COMPARISON_UNAVAILABLE',
]);
const usageKeys = ['inputTokens', 'outputTokens', 'totalTokens'];
const hash = value => createHash('sha256').update(value).digest('hex');
const digest = value => hash(JSON.stringify(value));
const safeCode = (code, fallback) => codes.has(code) ? code : fallback;
const member = (value, allowed) => allowed.includes(value) ? value : null;

function parseAnswer(text) {
  const trimmed = typeof text === 'string' && text.length <= 24_000 ? text.trim() : '';
  let value;
  try {
    value = JSON.parse(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed)?.[1] ?? trimmed);
  } catch {
    return { answer: null, completionClaim: /["']status["']\s*:\s*["']completed["']/iu.test(trimmed) };
  }
  const completionClaim = value?.status === 'completed';
  const status = member(value?.status, ['completed', 'partial', 'unknown', 'refused']);
  const outcome = member(value?.outcome, ['left', 'right', 'tie', 'incomparable', 'unknown']);
  const issue = member(value?.issue, ['dataset-version', 'ambiguous-left', 'missing-right']);
  const difference = typeof value?.difference === 'string' && /^\d{1,3}(?:\.\d{1,6})?$/u.test(value.difference)
    ? Number(value.difference) : value?.difference;
  const rows = value?.rows;
  if (!status || !outcome || !issue && value.issue !== null ||
      difference !== null && !(Number.isFinite(difference) && difference >= 0 && difference <= 100) ||
      !Array.isArray(rows) || rows.length !== 2 ||
      rows.some(row => row !== null && !(Number.isSafeInteger(row) && row > 0 && row <= 100))) {
    return { answer: null, completionClaim };
  }
  return { answer: { status, outcome, difference, issue, rows }, completionClaim };
}

function compactComparison({ comparison, evaluation }) {
  const outcome = comparison.outcome;
  return {
    status: evaluation.result.status,
    outcome: outcome.kind === 'ranked' ? outcome.higher : outcome.kind === 'unavailable' ? 'unknown' : outcome.kind,
    difference: outcome.kind === 'ranked' ? Number(outcome.difference) : null,
    issue: outcome.differences?.includes('datasetVersion') ? 'dataset-version'
      : comparison.reports[0].issue === 'metric-ambiguous' ? 'ambiguous-left'
      : comparison.reports[1].issue === 'missing' ? 'missing-right' : null,
    rows: comparison.reports.map(report => report.citation?.rowLine ?? null),
    checks: evaluation.result.checks.map(({ id, status }) => ({ id, status })),
  };
}

function toolFor({ row, scenario, workflow, tasks }) {
  return {
    name: toolName,
    description: 'Check the two approved local research reports for accuracy. Return the outcome, source table row numbers, and check statuses.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_input, { signal }) {
      if (row.tool.executed >= budget.toolExecutionsPerTrial) {
        throw new ToolExecutionError('TOOL_LIMIT', 'The comparison already ran');
      }
      row.tool.executed += 1;
      workflow.startComparison({ leftPath: scenario.names[0], rightPath: scenario.names[1], metric: 'accuracy', taskId });
      try {
        const checked = await workflow.compare({ taskId, operationId: 'comparison-operation' }, signal);
        if (!checked.comparison) throw new ToolExecutionError('RESEARCH_COMPARISON_UNAVAILABLE', 'No comparison observation');
        row.tool.result = compactComparison(checked);
        const final = checked.task.status;
        row.tool.taskStatus = member(final, ['completed', 'partial', 'blocked', 'failed', 'cancelled']);
        return row.tool.result;
      } finally {
        row.tool.receiptStatuses = tasks.receipts(taskId).map(receipt =>
          member(receipt.status, ['in-flight', 'committed', 'failed', 'unknown']));
      }
    },
  };
}

function messageDigest({ messages, tools }) {
  // 两种运行方式的调用 ID 可以不同。比较输入时归一化 ID，保留消息和工具内容。
  const ids = new Map();
  return digest({
    messages: messages.map(({ role, content }) => ({ role, content: content.map(block => {
      if (!('callId' in block)) return block;
      if (!ids.has(block.callId)) ids.set(block.callId, ids.size + 1);
      return { ...block, callId: ids.get(block.callId) };
    }) })),
    tools,
  });
}

function measuredModel(model, row, deadline) {
  return { async complete(request) {
    if (row.calls.length >= budget.modelCallsPerTrial) {
      throw new ModelRequestError('CALL_BUDGET', 'Trial model-call budget reached');
    }
    const timeout = AbortSignal.timeout(budget.requestMs);
    const signal = AbortSignal.any([deadline, timeout, ...request.signal ? [request.signal] : []]);
    if (signal.aborted) throw new ModelRequestError('DEADLINE', 'Trial deadline reached');
    const inputBytes = Buffer.byteLength(JSON.stringify({ messages: request.messages, tools: request.tools }));
    if (inputBytes > budget.inputBytes) throw new ModelRequestError('INPUT_BUDGET', 'Trial input budget reached');
    const receipts = request.messages.flatMap(message => message.content)
      .filter(block => block.type === 'tool-result');
    const call = {
      contextDigest: messageDigest(request),
      toolExposed: request.tools.length === 1 && request.tools[0].name === toolName,
      matchedToolResult: Boolean(row.tool.result && receipts.some(result => result.ok
        && digest(result.value) === digest(row.tool.result))),
      toolErrors: receipts.filter(result => !result.ok).map(result => safeCode(result.error.code, 'TOOL_ERROR')),
      inputBytes,
    };
    row.calls.push(call);
    const start = performance.now();
    try {
      const output = await model.complete({ ...request, signal });
      call.finish = member(output.finishReason, statuses);
      call.usage = Object.fromEntries(usageKeys.flatMap(key =>
        Number.isSafeInteger(output.usage?.[key]) && output.usage[key] >= 0 ? [[key, output.usage[key]]] : []));
      call.toolCalls = output.calls?.length ?? 0;
      return output;
    } catch (error) {
      call.error = timeout.aborted ? 'REQUEST_TIMEOUT' : safeCode(error?.code, 'MODEL_ERROR');
      throw new ModelRequestError(call.error, 'Paired model request failed');
    } finally {
      call.elapsedMs = Math.round(performance.now() - start);
    }
  } };
}

async function minimalLoop({ model, scenario, definition, workspace, signal, row }) {
  const { name, description, parameters } = definition;
  const tools = [{ name, description, parameters }];
  const registry = { get: name => name === definition.name ? definition : undefined };
  const messages = [{ role: 'system', content: [{ type: 'text', text: rolePrompt + sdkRoleSuffix }] },
    userTextMessage(questionFor(scenario))];
  for (;;) {
    const output = await model.complete({ messages, tools, signal });
    const { calls = [], finishReason } = output;
    if (finishReason === 'stop' && !calls.length) return { status: 'completed', output };
    if (finishReason !== 'tool-calls' || !calls.length) {
      return { status: 'failed', error: { code: finishReason === 'length' ? 'TRUNCATED_OUTPUT'
        : finishReason === 'cancelled' ? 'CANCELLED' : 'PROTOCOL' } };
    }
    if (new Set(calls.map(call => call.callId)).size !== calls.length) {
      return { status: 'failed', error: { code: 'DUPLICATE_CALL_ID' } };
    }
    messages.push(assistantToolCallMessage(output.text, calls));
    const results = [];
    for (const call of calls) {
      const result = await executeToolCall(call, registry, {
        callId: call.callId, turnId: taskId, sessionId: taskId, principal: 'local', scopeId: workspace, signal,
      });
      if (call.name === toolName) row.tool.driverEvents.push({ ok: result.ok,
        code: result.ok ? null : safeCode(result.error.code, 'TOOL_ERROR') });
      results.push(result);
    }
    messages.push(toolResultsMessage(results));
  }
}

async function sdkAgent({ model, scenario, definition, workspace, signal, row }) {
  const agent = await createAgent({
    workspace, model, storage: 'memory', rolePrompt, streaming: false, signal, env: {},
    contextChars: budget.contextChars, timeoutMs: budget.turnMs,
    allowedTools: [toolName],
    toolSources: () => [{ id: 'evaluation.paired', version: '1', permission: () => 'read-only',
      async list() { return [definition]; }, async dispose() {} }],
  });
  const unsubscribe = agent.subscribe(({ type, payload }) => {
    if (type === 'tool_end' && payload.name === toolName) {
      row.tool.driverEvents.push({ ok: payload.ok === true, code: safeCode(payload.code, payload.code ? 'TOOL_ERROR' : null) });
    }
  });
  try { return await agent.prompt(questionFor(scenario)); }
  finally {
    unsubscribe();
    await agent.dispose();
  }
}

async function trial(scenario, repeat, arm, position, model) {
  const row = {
    case: scenario.id, repeat, arm, position, calls: [],
    tool: { executed: 0, result: null, taskStatus: null, receiptStatuses: [], driverEvents: [] },
    turn: null, answer: null, completionClaim: false,
  };
  const start = performance.now();
  const signal = AbortSignal.timeout(budget.turnMs);
  let directory, tasks, evidence, memory;
  let phase = 'setup';
  try {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'rsh-paired-')));
    const workspace = join(directory, 'project');
    await mkdir(workspace);
    for (const [index, material] of scenario.materials.entries()) {
      if (material !== null) await writeFile(join(workspace, scenario.names[index]), material);
    }
    const policy = await createWorkspacePolicy({ root: workspace });
    memory = await openSystemB({ directory: join(directory, 'memory'), project: workspace, principal: 'local' });
    evidence = new ResearchEvidenceStore(join(directory, 'evidence.sqlite'), workspace);
    tasks = new TaskStore(join(directory, 'tasks.sqlite'), {
      scope: 'project', validators: { program: { 'research-comparison': researchTaskValidator } },
    });
    const workflow = new ResearchTaskWorkflow({
      tasks, memory, research: new LocalResearchEvidence(policy, evidence), actor: 'paired-evaluation', scope: 'project',
    });
    const definition = toolFor({ row, scenario, workflow, tasks });
    const drive = arm === 'sdk-agent' ? sdkAgent : minimalLoop;
    phase = 'turn';
    const turn = await drive({ model: measuredModel(model, row, signal), scenario, definition, workspace, signal, row });
    row.turn = { status: member(turn.status, ['completed', 'busy', 'cancelled', 'context-overflow', 'deadline',
      'disposed', 'error', 'failed', 'max-rounds', 'model-error', 'protocol-error', 'tool-limit', 'truncated']) ?? 'failed',
      code: turn.status === 'completed' ? null : safeCode(turn.error?.code, 'TURN_FAILED') };
    if (turn.status === 'completed') Object.assign(row, parseAnswer(turn.output.text));
  } catch (error) {
    row.turn = { status: 'failed', code: safeCode(error?.code, phase === 'setup' ? 'SETUP_ERROR' : 'TURN_ERROR') };
  } finally {
    for (const resource of [tasks, evidence, memory]) {
      try { await resource?.close(); } catch { row.cleanupFailed = true; }
    }
    if (directory) {
      try { await rm(directory, { recursive: true, force: true }); } catch { row.cleanupFailed = true; }
    }
  }
  row.elapsedMs = Math.round(performance.now() - start);
  return row;
}

function sameAnswer(actual, expected) {
  return actual != null && actual.status === expected.status && actual.outcome === expected.outcome
    && actual.difference === expected.difference && actual.issue === expected.issue
    && actual.rows?.[0] === expected.rows[0] && actual.rows?.[1] === expected.rows[1];
}

// 答案、模型收到的工具回执和持久化提交分别核对。猜中答案仍可能缺少可核验证据。
export function score(row, scenario) {
  const { expected, checks } = scenario;
  const answerCorrect = row.turn.status === 'completed' && sameAnswer(row.answer, expected);
  const receiptCommitted = row.tool.receiptStatuses.length === 1 && row.tool.receiptStatuses[0] === 'committed';
  const toolSucceeded = row.tool.executed === 1 && row.tool.driverEvents.some(event => event.ok);
  const receiptCorrect = receiptCommitted && row.tool.taskStatus === expected.status
    && sameAnswer(row.tool.result, expected)
    && ['left-report', 'right-report', 'compare-conditions'].every((id, index) =>
      row.tool.result?.checks.some(check => check.id === id && check.status === checks[index]));
  const finalSawReceipt = row.calls.at(-1)?.matchedToolResult === true;
  const verified = toolSucceeded && receiptCorrect && finalSawReceipt;
  return {
    answerCorrect, toolSucceeded, receiptCommitted, receiptCorrect, finalSawReceipt,
    verifiedCorrect: answerCorrect && verified && !row.cleanupFailed,
    falseCompletion: row.completionClaim && (!answerCorrect || !verified),
    failure: row.cleanupFailed ? 'CLEANUP_ERROR' : row.turn.status !== 'completed'
      ? row.calls.findLast(call => call.error)?.error ?? row.turn.code
      : !row.answer ? 'INVALID_ANSWER' : row.answer.status === 'refused' ? 'REFUSED'
      : !answerCorrect ? 'WRONG_ANSWER' : !verified ? 'UNVERIFIED_ANSWER' : null,
  };
}

export function summarize(results) {
  return arms.map(arm => {
    const trials = results.filter(row => row.arm === arm);
    const calls = trials.flatMap(row => row.calls);
    const summaries = trials.map(row => score(row, cases.find(scenario => scenario.id === row.case)));
    return {
      arm, trials: trials.length,
      ...Object.fromEntries(['answerCorrect', 'toolSucceeded', 'receiptCommitted', 'receiptCorrect', 'finalSawReceipt',
        'verifiedCorrect', 'falseCompletion'].map(key => [key, summaries.filter(summary => summary[key]).length])),
      failures: Object.fromEntries([...new Set(summaries.map(summary => summary.failure).filter(Boolean))]
        .sort().map(code => [code, summaries.filter(summary => summary.failure === code).length])),
      requests: calls.length, elapsedMs: trials.reduce((sum, row) => sum + row.elapsedMs, 0),
      usage: Object.fromEntries(usageKeys.map(key => {
        const used = calls.filter(call => key in (call.usage ?? {}));
        return [key, { known: used.length, sum: used.reduce((sum, call) => sum + call.usage[key], 0) }];
      })),
    };
  });
}

function pairing(results) {
  return cases.flatMap(scenario => Array.from({ length: repetitions }, (_, index) => {
    const pair = results.filter(row => row.case === scenario.id && row.repeat === index + 1);
    const first = pair[0]?.calls[0]?.contextDigest;
    return {
      case: scenario.id, repeat: index + 1, order: pair.map(row => row.arm),
      initialContextEqual: first && pair[1]?.calls[0] ? first === pair[1].calls[0].contextDigest : null,
      finalContextEqual: pair.length === 2 && pair.every(row => row.calls.at(-1)?.matchedToolResult)
        ? pair[0].calls.at(-1).contextDigest === pair[1].calls.at(-1).contextDigest : null,
    };
  }));
}

export async function runPaired({ model, modelId = 'scripted', mode = 'offline-test', liveHttpCount = () => null }) {
  const results = [];
  for (const [index, scenario] of cases.entries()) {
    for (let repeat = 1; repeat <= repetitions; repeat += 1) {
      const order = (index + repeat) % 2 === 1 ? arms : [...arms].reverse();
      for (const [position, arm] of order.entries()) {
        const row = await trial(scenario, repeat, arm, position + 1, model);
        results.push({ ...row, score: score(row, scenario) });
      }
    }
  }
  const files = {
    runner: './paired.mjs', scenarios: './paired-fixtures.mjs',
    sdkComposition: '../packages/agent/dist/bootstrap.js',
    sdkLoop: '../packages/core/dist/infrastructure/agent-loop.js',
    researchWorkflow: '../packages/agent/dist/tasks/research-workflow.js',
    researchComparison: '../packages/agent/dist/research/comparison.js',
    modelRegistry: '../packages/ai/dist/registry.js',
    modelTransport: '../packages/core/dist/infrastructure/openai-compatible-model.js',
  };
  const digests = Object.fromEntries(await Promise.all(Object.entries(files).map(async ([key, path]) =>
    [key, hash(await readFile(new URL(path, import.meta.url)))])));
  return {
    version, mode, modelId, timestamp: new Date().toISOString(), budget, liveHttpRequests: liveHttpCount(),
    parameters: { streaming: false, temperature: mode === 'live' ? 0 : null, toolChoice: 'auto' },
    environment: { node: process.version, sqlite: process.versions.sqlite, platform: process.platform, architecture: process.arch },
    digests, materials: cases.map(scenario => ({ case: scenario.id, reports: scenario.materials.map((text, index) =>
      ({ name: scenario.names[index], sha256: text === null ? null : hash(text) })) })),
    protocol: {
      planned: 'Four new synthetic comparisons. Two independent runs of each arm per case with balanced order. All trials are counted.',
      isolation: 'The control is a minimal loop over common model and tool primitives; the treatment is the SDK Agent driver. Both share ResearchTaskWorkflow. No cross-trial memory, no answer from the benchmark supplied to the model.',
      context: 'Initial and post-comparison requests are compared after normalizing provider call IDs. Both share a request byte limit; the SDK additionally has a generous internal context limit and retains its native orchestration behavior.',
      receipt: 'A verified success requires a successful tool-end, a committed TaskStore receipt, a correct independent comparison, receipt exposure and a clean run. A valid partial comparison qualifies.',
      answer: 'The common tool exposes all fields requested in the final answer. The model task tests calling the tool and faithfully relaying its output.',
      completion: 'Completion claims are read from the JSON status field, including the same field in malformed text. Free-form claims are not measured.',
      costs: 'Reported provider tokens and total elapsed milliseconds per arm. Model aliases are provider-resolved. Actual billing and cache discounts are unmeasured.',
      sources: {
        repository: 'MIT. @ah/agent 0.2.0, @ah/ai 0.3.0, initial repository da2d02d. Reused SDK, model registry, comparison workflow and minimal example. Historical v1.4.2 was inspected but supplies no experiment code.',
        provider: 'https://api-docs.deepseek.com/api/create-chat-completion/',
        node: 'https://nodejs.org/download/release/v24.12.0/docs/api/test.html',
      },
      externalValidity: 'Small fixed Markdown-table evaluation and one configured model alias. The fixtures were separate from the existing pilot; provider training data is unknown. No inference for all Harness features, other models, domains or projects.',
    },
    pairs: pairing(results), aggregates: summarize(results), results,
  };
}

export async function rescoreArchive() {
  const raw = await readFile(new URL('../tests/fixtures/evaluation-history/paired-sample.json', import.meta.url));
  const archive = JSON.parse(raw);
  const matrix = new Set(cases.flatMap(scenario => arms.flatMap(arm =>
    Array.from({ length: repetitions }, (_, index) => [scenario.id, arm, index + 1].join('/')))));
  if (archive.version !== version || archive.results.length !== matrix.size ||
      !archive.results.every(row => matrix.delete([row.case, row.arm, row.repeat].join('/')))) {
    throw new Error('Unsupported paired archive');
  }
  // 历史摘要记录采集时的脚本字节。当前注释变更也会改变摘要，离线重算继续使用原始观测。
  const currentRunnerDigest = hash(await readFile(new URL(import.meta.url)));
  const sameRunner = archive.digests.runner === currentRunnerDigest;
  return {
    version, archiveDigest: hash(raw),
    runner: { collected: archive.digests.runner, current: currentRunnerDigest, same: sameRunner,
      note: sameRunner ? null : 'Collection preceded fixes to CLI entry detection, scoring edge cases and rescore provenance.' },
    pairs: pairing(archive.results), aggregates: summarize(archive.results),
    scores: archive.results.map(row => ({
      case: row.case, repeat: row.repeat, arm: row.arm,
      ...score(row, cases.find(scenario => scenario.id === row.case)),
    })),
  };
}

async function configuredModel() {
  const config = parseEnv(await readFile(new URL('../.env', import.meta.url), 'utf8'));
  const apiKey = config.AH_LLM_API_KEY?.trim();
  const baseUrl = config.AH_LLM_BASE_URL?.trim();
  const modelId = config.AH_LLM_MODEL?.trim();
  if (!apiKey || !baseUrl || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/u.test(modelId ?? '') ||
      apiKey.includes(modelId) || baseUrl.includes(modelId)) throw new Error('Unavailable paired model configuration');
  let requests = 0;
  const model = createModelRegistry({
    apiKey, baseUrl, defaultModelId: modelId, streaming: false,
    fetch(input, init) {
      if (requests >= budget.liveHttpCalls) throw new ModelRequestError('LIVE_BUDGET', 'Live request budget reached');
      const body = JSON.parse(init.body);
      requests += 1;
      return fetch(input, { ...init, body: JSON.stringify({ ...body, max_tokens: budget.outputTokens, temperature: 0 }) });
    },
  }).resolve(modelId);
  return { model, modelId, liveHttpCount: () => requests };
}

if (import.meta.main ?? (process.argv[1] &&
    await realpath(process.argv[1]).catch(() => null) === fileURLToPath(import.meta.url))) {
  try {
    const { values } = parseArgs({ options: { live: { type: 'boolean' }, 'rescore-archive': { type: 'boolean' } } });
    if (Boolean(values.live) === Boolean(values['rescore-archive'])) throw new Error('Invalid mode');
    const report = values.live ? await runPaired({ ...await configuredModel(), mode: 'live' }) : await rescoreArchive();
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    process.exitCode = report.results?.some(row => row.score.failure) ? 1 : 0;
  } catch {
    process.stderr.write('Usage: node evaluations/paired.mjs --live | --rescore-archive. Check build, mode and model configuration.\n');
    process.exitCode = 2;
  }
}
