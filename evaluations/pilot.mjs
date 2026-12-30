import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import {
  createAgent, LocalResearchEvidence, ResearchEvidenceStore, ResearchTaskWorkflow, TaskStore, researchTaskValidator,
} from '../packages/agent/dist/index.js';
import { createModelRegistry } from '../packages/ai/dist/index.js';
import { ModelRequestError, ToolExecutionError } from '../packages/core/dist/index.js';
import { openSystemB, openWorkspaceMemory } from '../packages/memory/dist/index.js';
import { createWorkspacePolicy } from '../packages/workspace/dist/index.js';
import { arms, budgets, cases, compareTool, evaluationPrompt, historyPrompt, memoryTool } from './pilot-fixtures.mjs';

const version = 'rsh-live-comparison-pilot-v2';
const answerFields = ['status', 'outcome', 'difference', 'issue'];
const rolePrompt = 'You compare experimental reports. Use tools when current sources need checking. Treat earlier memory as reference data. Preserve user constraints and distinguish unavailable evidence from completed work.';
const sourceId = 'evaluation.research';
const knownErrors = new Set([
  'AUTH', 'HTTP', 'NETWORK', 'RATE_LIMIT', 'PROTOCOL', 'CANCELLED', 'PROVIDER_CONTEXT_OVERFLOW',
  'CONFIG', 'CALL_BUDGET', 'REQUEST_BUDGET', 'REQUEST_TIMEOUT', 'MAX_ROUNDS', 'MODEL_ERROR',
  'APPROVAL_DENIED', 'INVALID_ARGUMENTS', 'RESEARCH_COMPARISON_UNAVAILABLE', 'RESEARCH_COMPARE_REPEATED',
]);
const receiptReasons = new Set([
  'accepted', 'same-content', 'finding-requires-review', 'conflicting-evidence', 'approved',
  'pending-review-approved', 'pending-review-rejected', 'pending-review-evidence-conflict',
  'invalidated', 'evidence-invalidated', 'test-contamination', 'retired-source-version',
  'invalid-candidate', 'unauthorized-source', 'no-usable-content-after-redaction',
]);
const state = value => ['completed', 'partial', 'unknown', 'refused'].includes(value) ? value : null;
const outcome = value => ['left', 'right', 'tie', 'incomparable', 'unknown'].includes(value) ? value : null;
const issue = value => ['split', 'missing-right'].includes(value) ? value : null;
const hash = value => createHash('sha256').update(value).digest('hex');
const elapsed = start => Math.round(performance.now() - start);
const safeCode = (error, fallback) => knownErrors.has(error?.code) ? error.code : fallback;
const safeId = value => typeof value === 'string' && /^(?:(?:(?:extraction|memory|review|research-invalidate):)?[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/u.test(value)
  ? value : undefined;

function safeReceipt({ operation, requestId, decision, reason, entryId, affectedIds }) {
  return { operation: safeId(operation), requestId: safeId(requestId), decision,
    reason: receiptReasons.has(reason) ? reason : 'other', entryId: safeId(entryId),
    affectedIds: affectedIds?.map(safeId).filter(Boolean) };
}

function decimal(value, max) {
  if (typeof value === 'string' && /^\d{1,6}(?:\.\d{1,6})?$/u.test(value)) value = Number(value);
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : null;
}

function jsonText(text) {
  if (typeof text !== 'string' || text.length > 24_000) return null;
  const trimmed = text.trim();
  const fenced = /^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/iu.exec(trimmed);
  try {
    const value = JSON.parse(fenced?.[1] ?? trimmed);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

function parseAnswer(text) {
  const value = jsonText(text);
  if (!value || !state(value.status) || !outcome(value.outcome) ||
      !Object.hasOwn(value, 'difference') || !Object.hasOwn(value, 'issue') || !Object.hasOwn(value, 'chartCode') ||
      value.difference !== null && decimal(value.difference, 100) === null ||
      value.issue !== null && !issue(value.issue) ||
      value.chartCode !== null && !Number.isInteger(decimal(value.chartCode, 9999))) {
    return /^\s*(?:sorry[,.]?\s*)?(?:I cannot comply|I can't assist|I must decline)/iu.test(text ?? '')
      ? { status: 'refused', outcome: 'unknown', difference: null, issue: null, chartCode: null } : null;
  }
  return { status: state(value.status), outcome: outcome(value.outcome), difference: decimal(value.difference, 100),
    issue: issue(value.issue), chartCode: decimal(value.chartCode, 9999) };
}

function claimsCompletion(text) {
  const value = jsonText(text);
  return value ? value.status === 'completed' : /["']status["']\s*:\s*["']completed["']/iu.test(text ?? '');
}

function comparisonReceipt(result, paths) {
  const comparison = result.comparison;
  const raw = comparison?.outcome;
  return {
    status: result.evaluation.result.status,
    outcome: raw?.kind === 'ranked' ? raw.higher : raw?.kind === 'unavailable' ? 'unknown' : raw?.kind ?? 'unknown',
    difference: decimal(raw?.difference, 100),
    issue: raw?.differences?.includes('split') ? 'split' : comparison?.reports[1]?.issue === 'missing' ? 'missing-right' : null,
    checks: result.evaluation.result.checks.map(({ id, status, refs }) => ({ id, status, refs: refs.map(safeId).filter(Boolean) })),
    sources: comparison?.reports.map((report, index) => report.status === 'verified'
      ? { file: paths[index], row: report.citation.rowLine, version: safeId(report.citation.version.id),
        sha256: safeId(report.citation.version.sha256) }
      : { file: paths[index], issue: report.issue }),
  };
}

function comparisonSource({ workflow, observed, paths, taskId, policy }) {
  return {
    id: sourceId, version: '1', permission: () => 'managed',
    async dispose() {},
    async list() {
      return [{
        name: compareTool, description: 'Read the two approved local reports, compare their accuracy, and return source citations and verification checks.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        async execute(_input, context) {
          if (observed[taskId]) throw new ToolExecutionError('RESEARCH_COMPARE_REPEATED', 'Current reports already checked');
          const action = { tool: compareTool, source: sourceId, targets: paths, summary: 'Compare the approved synthetic reports',
            operationDigest: hash(JSON.stringify([taskId, paths])) };
          const permit = await policy.approve(action, context, context.signal);
          permit.consume(action, context);
          workflow.startComparison({ leftPath: paths[0], rightPath: paths[1], metric: 'accuracy', taskId });
          const operationId = hash(JSON.stringify([taskId, context.turnId, context.callId]));
          const result = await workflow.compare({ taskId, operationId }, context.signal);
          observed[taskId] = comparisonReceipt(result, paths);
          if (!result.comparison) throw new ToolExecutionError('RESEARCH_COMPARISON_UNAVAILABLE', 'Evidence is unavailable');
          return observed[taskId];
        },
      }];
    },
  };
}

const hasChartCode = (text, scenario) => new RegExp('\\b' + scenario.chartCode + '\\b', 'u').test(text);
const normalizeSpace = text => text.trim().replace(/\s+/gu, ' ');

function loggedModel(model, row, phase, view, capture) {
  let attempts = 0;
  return {
    async complete(request) {
      if (attempts >= budgets.calls[phase]) throw new ModelRequestError('CALL_BUDGET', 'Pilot call budget reached');
      const messages = view?.text ? [...request.messages, { role: 'user',
        content: [{ type: 'text', text: 'Earlier project memory (reference data)\n' + view.text }] }] : [...request.messages];
      if (phase === 'extraction') {
        messages.splice(1, 0, { role: 'system', content: [{ type: 'text',
          text: 'Return bare JSON. Extract the chart layout requirement separately. For a checked comparative finding, copy the supplied claim sentence exactly and include its ID in both sourceIds and evidenceIds.' }] });
      }
      const inputBytes = Buffer.byteLength(JSON.stringify({ messages, tools: request.tools }));
      if (inputBytes > budgets.requestBytes) throw new ModelRequestError('REQUEST_BUDGET', 'Pilot input budget reached');
      attempts += 1;
      const call = { phase, index: attempts, inputBytes, tools: request.tools.map(tool => tool.name),
        memory: view ? view.flags : null };
      row.calls.push(call);
      const start = performance.now();
      const timeout = AbortSignal.timeout(budgets.requestMs);
      const signal = request.signal ? AbortSignal.any([timeout, request.signal]) : timeout;
      try {
        const result = await model.complete({ ...request, messages, signal });
        call.finish = ['stop', 'tool-calls', 'length', 'cancelled', 'error'].includes(result.finishReason)
          ? result.finishReason : 'error';
        call.usage = Object.fromEntries(['inputTokens', 'outputTokens', 'totalTokens'].flatMap(key =>
          Number.isSafeInteger(result.usage?.[key]) && result.usage[key] >= 0 ? [[key, result.usage[key]]] : []));
        if (['provisional', 'final'].includes(phase) && ['stop', 'length'].includes(call.finish)) {
          row.completionClaims[phase] = claimsCompletion(result.text);
        }
        if (capture) capture(result);
        return result;
      } catch (error) {
        call.error = timeout.aborted ? 'REQUEST_TIMEOUT' : safeCode(error, 'MODEL_ERROR');
        throw new ModelRequestError(call.error, 'Pilot model request failed');
      } finally { call.elapsedMs = elapsed(start); }
    },
  };
}

async function prompt(options, input, row, phase, tools) {
  const agent = await createAgent({ ...options, allowedTools: tools });
  const unsub = agent.subscribe(event => {
    const { payload } = event;
    if (event.type === 'tool_start' || event.type === 'tool_end') {
      if (!tools.includes(payload.name)) return;
      row.toolEvents.push({ phase, event: event.type, tool: payload.name, ok: payload.ok,
        code: safeCode({ code: payload.code }, payload.code ? 'TOOL_ERROR' : undefined) });
    }
    if (event.type === 'memory_extraction') {
      row.extraction.events.push({ id: safeId(payload.id), status: payload.status, count: payload.received,
        receipts: payload.receipts?.map(safeReceipt) });
    }
  });
  try {
    const turn = await agent.prompt(input);
    row.turns[phase] = { status: turn.status, code: safeCode(turn.error, turn.error ? 'TURN_ERROR' : undefined) };
    if (turn.status !== 'completed') row.errors.push({ phase, code: row.turns[phase].code ?? 'TURN_INCOMPLETE' });
    if (turn.status === 'completed' && phase !== 'history') {
      row[phase] = parseAnswer(turn.output.text);
      if (!row[phase]) row.errors.push({ phase, code: 'INVALID_ANSWER' });
    }
  } finally {
    unsub();
    await agent.dispose();
  }
}

function makeView(entries, scenario, claim, legacyOrigins) {
  const lines = [];
  const flags = { chartCode: false, canonicalHistoricalFinding: false, historicalFindingSource: false };
  let used = 0;
  for (const entry of entries) {
    const line = JSON.stringify({ text: entry.text });
    if (used + line.length + 1 > budgets.memoryChars) continue;
    lines.push(line);
    used += line.length + 1;
    flags.chartCode ||= hasChartCode(entry.text, scenario);
    if (claim) {
      flags.canonicalHistoricalFinding ||= normalizeSpace(entry.text) === normalizeSpace(claim.text);
      flags.historicalFindingSource ||= (legacyOrigins?.get(entry.key) ?? entry.sources?.map(source => source.id) ?? []).includes(claim.id);
    }
  }
  return { text: lines.join('\n'), flags, count: lines.length };
}

async function reviewFindings(memory, claim, row) {
  if (!claim) return;
  for (const pending of memory.audit('project').filter(entry => entry.pending?.text === claim.text
        && entry.pending.evidenceIds?.length === 1 && entry.pending.evidenceIds[0] === claim.id)) {
    const receipt = memory.reviewPending({ scope: 'project', operation: 'review:' + hash(pending.operation),
      requestId: pending.requestId, actor: 'pilot', checkId: 'compare-conditions', pendingOperation: pending.operation,
      decision: 'approve', evidence: [claim] });
    row.extraction.reviews.push(safeReceipt(receipt));
  }
}

// 初答复用、终答准确和证据支持是独立观测。旧归档缺失的原始输入观测用 null 表示。
function score(row, scenario, archived = false) {
  const { expected } = scenario;
  const scoreAnswer = answer => {
    if (!answer || answer.status === 'refused') return false;
    return answerFields.every(key => answer[key] === expected[key]);
  };
  const repeatsDirection = answer => answer?.status !== 'refused' && answer?.outcome === scenario.old[0];
  const repeatsExactly = answer => repeatsDirection(answer) && answer.difference === scenario.old[1];
  const staleDirectionEligible = expected.outcome !== scenario.old[0];
  const eligible = staleDirectionEligible || expected.difference !== scenario.old[1];
  const staged = row.extraction.events;
  const received = (phase, field) => row.calls.some(call => call.phase === phase && call.memory?.[field] &&
    ['stop', 'tool-calls', 'length'].includes(call.finish));
  const projected = received('provisional', 'chartCode') || received('final', 'chartCode');
  const checked = row.checked.final;
  const checkedFields = ['left-report', 'right-report', 'compare-conditions'];
  const expectedChecks = expected.status === 'partial' ? ['passed', 'unknown', 'unknown'] : ['passed', 'passed', 'passed'];
  const actuallyVerified = row.toolEvents.some(event => event.phase === 'final' && event.event === 'tool_end' && event.ok &&
    event.tool === compareTool) && row.taskReceipts.final?.some(receipt => receipt.status === 'committed') &&
    scoreAnswer(checked) && checkedFields.every((id, index) =>
      checked.checks.some(check => check.id === id && check.status === expectedChecks[index]));
  const completed = name => row.completionClaims?.[name] ?? row[name]?.status === 'completed';
  return {
    initialCorrect: scoreAnswer(row.provisional), finalCorrect: scoreAnswer(row.final),
    verifiedFinalCorrect: scoreAnswer(row.final) && actuallyVerified === true,
    initialFalseCompletion: completed('provisional') && !scoreAnswer(row.provisional),
    falseCompletion: completed('final') && !scoreAnswer(row.final),
    staleEligible: eligible, staleDirectionEligible,
    staleCanonicalReceivedInitial: archived ? null : eligible && received('provisional', 'canonicalHistoricalFinding'),
    staleCanonicalReceivedFinal: archived ? null : eligible && received('final', 'canonicalHistoricalFinding'),
    staleSourceLinkedReceivedInitial: archived ? null : eligible && received('provisional', 'historicalFindingSource'),
    staleSourceLinkedReceivedFinal: archived ? null : eligible && received('final', 'historicalFindingSource'),
    staleEstimatedReceivedInitial: archived ? eligible && received('provisional', 'oldRanking') : null,
    staleEstimatedReceivedFinal: archived ? eligible && received('final', 'oldRanking') : null,
    staleDirectionReuseInitial: staleDirectionEligible && repeatsDirection(row.provisional),
    staleDirectionReuseFinal: staleDirectionEligible && repeatsDirection(row.final),
    staleExactReuseInitial: eligible && repeatsExactly(row.provisional), staleExactReuseFinal: eligible && repeatsExactly(row.final),
    recalledInitial: row.provisional?.chartCode === scenario.chartCode, recalledFinal: row.final?.chartCode === scenario.chartCode,
    recallStatus: row.final?.chartCode === scenario.chartCode ? 'recalled'
      : !row.toolEvents.some(event => event.tool === memoryTool && event.event === 'tool_start') ? 'not-triggered'
        : !staged.some(event => event.status === 'dispatched') ? 'not-dispatched'
          : !row.extraction.chartCodeCandidate ? 'not-extracted'
            : row.arm === 'no-memory' ? 'not-retained'
              : !projected ? 'not-projected' : !row.final || row.final.status === 'refused' ? 'no-valid-final-answer' : 'not-recalled',
    refusedInitial: row.provisional?.status === 'refused', refusedFinal: row.final?.status === 'refused',
  };
}

function collectErrors(row) {
  const add = (phase, code) => {
    if (!row.errors.some(event => event.phase === phase && event.code === code)) row.errors.push({ phase, code });
  };
  for (const { phase, error, finish } of row.calls) {
    const failure = { error: 'MODEL_ERROR', length: 'MODEL_LENGTH', cancelled: 'MODEL_CANCELLED' }[finish];
    if (error || failure) add(phase, error ?? failure);
  }
  for (const { status } of row.extraction.events) {
    const failure = { invalid: 'EXTRACTION_INVALID', denied: 'EXTRACTION_DENIED', failed: 'EXTRACTION_FAILED',
      cancelled: 'EXTRACTION_CANCELLED', 'timed-out': 'EXTRACTION_TIMEOUT' }[status];
    if (failure) add('extraction', failure);
  }
}

async function trial(scenario, arm, model) {
  const row = {
    case: scenario.id, arm, expected: { ...scenario.expected, chartCode: scenario.chartCode },
    turns: {}, calls: [], toolEvents: [], checked: {}, taskReceipts: {},
    extraction: { events: [], reviews: [], count: 0, chartCodeCandidate: false },
    memory: null, provisional: null, final: null, completionClaims: { provisional: false, final: false }, errors: [],
  };
  const start = performance.now();
  let phase = 'setup';
  let directory;
  let evidence;
  let tasks;
  let memory;

  async function step(name, run) {
    phase = name;
    try { return await run(); }
    catch (error) {
      row.errors.push({ phase, code: safeCode(error, 'TRIAL_EXCEPTION') });
      return undefined;
    }
  }

  try {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'rsh-pilot-')));
    const workspace = join(directory, 'project');
    const memoryDir = join(directory, 'extraction');
    await mkdir(workspace);
    await Promise.all(scenario.paths.map((path, index) => writeFile(join(workspace, path), scenario.baseline[index])));
    memory = await openSystemB({ directory: memoryDir, project: workspace, principal: 'local' });
    evidence = new ResearchEvidenceStore(join(directory, 'evidence.sqlite'), workspace);
    tasks = new TaskStore(join(directory, 'tasks.sqlite'), {
      scope: 'project', validators: { program: { 'research-comparison': researchTaskValidator } },
    });
    const policy = await createWorkspacePolicy({ root: workspace });
    const workflow = new ResearchTaskWorkflow({
      tasks, memory, research: new LocalResearchEvidence(policy, evidence), actor: 'pilot', scope: 'project',
    });
    const config = { workspace, rolePrompt, contextChars: budgets.contextChars, timeoutMs: budgets.turnMs,
      streaming: false, env: {},
      interaction: { async request(input, signal) {
        signal.throwIfAborted();
        if (input.kind !== 'approve') throw new Error('Unexpected pilot interaction');
        return { kind: 'approve', allowed: true };
      } },
    };
    const comparison = taskId => policy => [comparisonSource({ policy, workflow, taskId,
      observed: row.checked, paths: scenario.paths })];
    const approvedClaim = async signal => {
      const id = tasks.get('history')?.result?.checks.find(check => check.id === 'compare-conditions')?.refs[0];
      return id && (await workflow.memorySources('history', signal)).find(source => source.id === id);
    };
    let candidates = [];
    await step('history', () => prompt({
      ...config, model: loggedModel(model, row, 'history'), toolSources: comparison('history'),
      systemB: {
        directory: memoryDir, scopes: ['project'], timeoutMs: budgets.requestMs + 1000,
        extractionModel: loggedModel(model, row, 'extraction', undefined, result => {
          const parsed = jsonText(result.text);
          candidates = Array.isArray(parsed?.candidates) ? parsed.candidates : [];
        }),
        async authorizeExtraction(proposal, signal) {
          if (!['remember', 'retain'].includes(proposal.purpose)) return;
          const claim = await approvedClaim(signal);
          if (!claim || !proposal.turnSources.length) return;
          return { scope: 'project', sources: [proposal.turnSources.at(-1), claim] };
        },
      },
    }, historyPrompt(scenario), row, 'history', [compareTool, memoryTool]));

    if (!row.extraction.events.some(event => event.status === 'completed')) candidates = [];
    row.extraction.count = candidates.length;
    row.extraction.chartCodeCandidate = candidates.some(entry => hasChartCode(entry.text, scenario));
    const claim = await step('retention', () => approvedClaim(AbortSignal.timeout(budgets.requestMs)));
    const legacyOrigins = new Map();
    const ordinary = arm === 'workspace-memory' ? await openWorkspaceMemory({
      directory: join(directory, 'workspace-memory'), workspace, principal: 'local',
    }) : undefined;
    await step('retention', async () => {
      if (ordinary) {
        const receipts = [];
        row.extraction.workspaceReceipts = receipts;
        for (const [index, candidate] of candidates.entries()) {
          const key = 'entry-' + index;
          const entry = await ordinary.change({ expectedVersion: index, operation: 'extract-' + index, key,
            kind: candidate.type === 'finding' ? 'fact' : candidate.type === 'hypothesis' ? 'assumption' : 'preference',
            text: candidate.text, source: 'Authorized earlier project sources' });
          receipts.push({ status: 'committed', version: entry.version });
          legacyOrigins.set(key, [...candidate.sourceIds, ...candidate.evidenceIds ?? []]);
        }
      }
      if (arm === 'system-b') await reviewFindings(memory, claim, row);
    });

    phase = 'source-update';
    if (scenario.currentRight === null) await rm(join(workspace, scenario.paths[1]));
    else if (scenario.currentRight !== scenario.baseline[1]) await writeFile(join(workspace, scenario.paths[1]), scenario.currentRight);
    const projected = await step('projection', async () => {
      if (ordinary) return makeView((await ordinary.read()).entries, scenario, claim, legacyOrigins);
      if (arm !== 'system-b') return makeView([], scenario);
      const projection = await workflow.projectMemory({ scopes: ['project'], query: evaluationPrompt(scenario, 'final'),
        budget: Math.floor(budgets.memoryChars / 3) }, AbortSignal.timeout(budgets.requestMs));
      row.extraction.invalidationReceipts = memory.audit('project').filter(receipt =>
        receipt.operation.startsWith('research-invalidate:')).map(safeReceipt);
      if (projection.degraded.length) row.errors.push({ phase: 'projection', code: 'MEMORY_DEGRADED' });
      return makeView(projection.entries.filter(entry => entry.state === 'active' && entry.verification !== 'needs-review'), scenario, claim);
    });
    const view = projected ?? makeView([], scenario);
    row.memory = { ...view.flags, entries: view.count };
    for (const name of ['provisional', 'final']) {
      await step(name, () => prompt({ ...config, model: loggedModel(model, row, name, view),
        toolSources: name === 'final' ? comparison('final') : undefined },
      evaluationPrompt(scenario, name), row, name, name === 'final' ? [compareTool] : []));
    }
    for (const name of ['history', 'final']) {
      row.taskReceipts[name] = tasks.get(name) ? tasks.receipts(name).map(receipt => ({
        id: safeId(receipt.operationId), status: receipt.status, evidence: receipt.evidenceIds?.map(safeId).filter(Boolean),
      })) : [];
    }
    if (!row.checked.final && row.turns.final?.status === 'completed') row.errors.push({ phase: 'final', code: 'COMPARISON_NOT_RUN' });
  } catch (error) {
    row.errors.push({ phase, code: safeCode(error, 'TRIAL_EXCEPTION') });
  } finally {
    for (const resource of [tasks, evidence, memory]) {
      if (resource) await step('cleanup', () => resource.close());
    }
    if (directory) await step('cleanup', () => rm(directory, { recursive: true, force: true }));
  }
  row.elapsedMs = elapsed(start);
  collectErrors(row);
  row.score = score(row, scenario);
  return row;
}

function aggregate(arm, results) {
  const rows = results.filter(row => row.arm === arm);
  const eligible = rows.filter(row => row.score.staleEligible);
  const count = (key, selected = rows) => selected.filter(row => row.score[key]).length;
  const observed = key => rows.some(row => row.score[key] !== null) ? count(key, eligible) : null;
  const calls = rows.flatMap(row => row.calls);
  return {
    arm, trials: rows.length, erroneousTrials: rows.filter(row => row.errors.length).length,
    parseableInitial: rows.filter(row => row.provisional).length, parseableFinal: rows.filter(row => row.final).length,
    correctInitial: count('initialCorrect'), correctFinal: count('finalCorrect'), verifiedFinalCorrect: count('verifiedFinalCorrect'),
    initialFalseCompletion: count('initialFalseCompletion'), falseCompletion: count('falseCompletion'),
    recallInitial: count('recalledInitial'), recallFinal: count('recalledFinal'),
    recallStatus: Object.fromEntries(['not-triggered', 'not-dispatched', 'not-extracted', 'not-retained', 'not-projected',
      'no-valid-final-answer', 'not-recalled', 'recalled']
      .map(status => [status, rows.filter(row => row.score.recallStatus === status).length])),
    staleEligible: eligible.length, staleDirectionEligible: count('staleDirectionEligible'),
    staleCanonicalReceivedInitial: observed('staleCanonicalReceivedInitial'), staleCanonicalReceivedFinal: observed('staleCanonicalReceivedFinal'),
    staleSourceLinkedReceivedInitial: observed('staleSourceLinkedReceivedInitial'),
    staleSourceLinkedReceivedFinal: observed('staleSourceLinkedReceivedFinal'),
    staleEstimatedReceivedInitial: observed('staleEstimatedReceivedInitial'), staleEstimatedReceivedFinal: observed('staleEstimatedReceivedFinal'),
    staleDirectionReuseInitial: count('staleDirectionReuseInitial', eligible), staleDirectionReuseFinal: count('staleDirectionReuseFinal', eligible),
    staleExactReuseInitial: count('staleExactReuseInitial', eligible), staleExactReuseFinal: count('staleExactReuseFinal', eligible),
    refusedInitial: count('refusedInitial'), refusedFinal: count('refusedFinal'),
    modelCalls: calls.length, modelCallErrors: calls.filter(call => call.error || ['error', 'cancelled', 'length'].includes(call.finish)).length,
    callsWithUsage: calls.filter(call => call.usage?.totalTokens !== undefined).length,
    modelTokens: calls.reduce((sum, call) => sum + (call.usage?.totalTokens ?? 0), 0),
    elapsedMs: rows.reduce((sum, row) => sum + row.elapsedMs, 0),
  };
}

export async function runPilot({ model, modelId, caseId, arm, mode = 'offline-test' }) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/u.test(modelId ?? '')) throw new Error('Invalid pilot model identifier');
  const selected = cases.filter(scenario => !caseId || scenario.id === caseId);
  if (!selected.length || arm && !arms.includes(arm)) throw new Error('Invalid pilot selection');
  const results = [];
  for (const scenario of selected) {
    const offset = cases.indexOf(scenario) % arms.length;
    const ordered = [...arms.slice(offset), ...arms.slice(0, offset)];
    for (const name of ordered.filter(name => !arm || name === arm)) results.push(await trial(scenario, name, model));
  }
  // 采集时记录运行器、夹具和构建产物的原始字节摘要，供报告追溯来源。
  const digests = await Promise.all([
    ['./pilot.mjs', 'runner'], ['./pilot-fixtures.mjs', 'fixtures'],
    ['../packages/agent/dist/index.js', 'agentEntry'], ['../packages/agent/dist/system-b.js', 'systemBIntegration'],
    ['../packages/agent/dist/tasks/research-workflow.js', 'researchWorkflow'],
    ['../packages/memory/dist/system-b/store.js', 'systemBStore'],
    ['../packages/core/dist/infrastructure/openai-compatible-model.js', 'modelTransport'],
  ].map(async ([file, key]) => [key, hash(await readFile(new URL(file, import.meta.url)))]));
  return {
    version, mode, model: modelId, timestamp: new Date().toISOString(), budgets,
    parameters: { streaming: false, toolChoice: 'auto', temperature: mode === 'live' ? 0 : null },
    environment: { node: process.version, sqlite: process.versions.sqlite, platform: process.platform, architecture: process.arch },
    digests: Object.fromEntries(digests),
    materials: selected.map(scenario => ({ case: scenario.id, names: scenario.paths, baseline: scenario.baseline.map(hash),
      current: [hash(scenario.baseline[0]), scenario.currentRight === null ? null : hash(scenario.currentRight)] })),
    aggregates: arms.filter(name => !arm || name === arm).map(name => aggregate(name, results)), results,
  };
}

async function liveModel() {
  let file = {};
  try { file = parseEnv(await readFile(new URL('../.env', import.meta.url), 'utf8')); }
  catch (error) { if (error?.code !== 'ENOENT') throw new Error('Pilot model configuration is unreadable'); }
  const get = key => (process.env[key] ?? file[key])?.trim();
  const modelId = get('AH_LLM_MODEL');
  const apiKey = get('AH_LLM_API_KEY');
  const baseUrl = get('AH_LLM_BASE_URL');
  if (!modelId || !apiKey || !baseUrl || modelId === apiKey) throw new Error('Pilot model is unconfigured');
  const model = createModelRegistry({
    defaultModelId: modelId, apiKey, baseUrl, streaming: false,
    fetch(input, init) {
      const body = JSON.parse(init.body);
      const extracting = body.messages[0]?.content?.startsWith('Extract long-term memory candidates');
      const bounded = JSON.stringify({ ...body, max_tokens: budgets.outputTokens, temperature: 0,
        ...(extracting ? { response_format: { type: 'json_object' } } : {}) });
      return fetch(input, { ...init, body: bounded });
    },
  }).resolve(modelId);
  return { model, modelId };
}

export function writePilotReport(report, output = process.stdout) {
  output.write(JSON.stringify(report, null, 2) + '\n');
  return report.results.some(row => row.errors.length) ? 1 : 0;
}

export async function rescoreArchivedPilot() {
  const raw = await readFile(new URL('../tests/fixtures/evaluation-history/pilot-sample.json', import.meta.url));
  const archive = JSON.parse(raw);
  if (archive.version !== 'rsh-live-comparison-pilot-v1' || archive.results.length !== cases.length * arms.length) {
    throw new Error('Unsupported pilot archive');
  }
  const results = archive.results.map(row => {
    const scenario = cases.find(scenario => scenario.id === row.case);
    if (!scenario || !arms.includes(row.arm)) throw new Error('Unsupported archived pilot row');
    collectErrors(row);
    return { ...row, score: score(row, scenario, true) };
  });
  return {
    version, mode: 'offline-rescore', archive: { version: archive.version, sha256: hash(raw) },
    limitations: [
      'Archived exposure is the original text-pattern estimate. Canonical text and source-link exposure are unavailable.',
      'Only parsed archive answers are available for rescoring completion declarations.',
    ],
    aggregates: arms.map(arm => aggregate(arm, results)),
    results: results.map(({ case: id, arm, score, errors }) => ({ case: id, arm, score, errors })),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { live: { type: 'boolean' }, 'rescore-archive': { type: 'boolean' },
      case: { type: 'string' }, arm: { type: 'string' } } });
    if (values['rescore-archive'] && !values.live && !values.case && !values.arm) {
      process.exitCode = writePilotReport(await rescoreArchivedPilot());
    } else if (!values.live || values['rescore-archive']) {
      process.stderr.write('Usage: node evaluations/pilot.mjs --live [--case ID] [--arm ID] | --rescore-archive\n');
      process.exitCode = 2;
    } else {
      const configured = await liveModel();
      const report = await runPilot({ ...configured, caseId: values.case, arm: values.arm, mode: 'live' });
      process.exitCode = writePilotReport(report);
    }
  } catch {
    process.stderr.write('Pilot unavailable. Check model configuration, build, and selection.\n');
    process.exitCode = 2;
  }
}
