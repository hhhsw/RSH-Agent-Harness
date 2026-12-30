import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { digest, readRows } from './driver.mjs';
import { usd } from './provider.mjs';
import { claims } from './grader-reference.mjs';
import { kinds } from './grader-rubric.mjs';
import { decodeResult } from './scientific-results.mjs';
import { diagnoseFourthPilot } from './diagnose-v4.mjs';
import { readResults } from './summary.mjs';
import { historicalBudgetEstimate, phaseInterventions } from './interventions.mjs';

const arms = ['A', 'B', 'C', 'D'];
const pilotTasks = ['T01', 'T08', 'T16'];
const expectedId = (task, arm, repeat) => ['pilot', task, 'deepseek-flash', arm, repeat].join('_');
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const sum = (rows, select) => rows.reduce((total, row) => total + (select(row) ?? 0), 0);
const count = (rows, predicate) => rows.filter(predicate).length;
const ratio = (numerator, denominator) => ({ numerator, denominator, rate: denominator > 0 ? numerator / denominator : null });
const known = value => value === 'correct' || value === 'incorrect';
const budgetError = /^(?:INPUT_LIMIT|REQUEST_LIMIT|SPEND_LIMIT|BUDGET_.*|FINALIZATION_LIMIT|USAGE_MISSING|DELIVERY_(?:REQUEST|TOOL|TIME|OUTPUT|INPUT|REPAIR)_LIMIT|PHASE_TIME_LIMIT|OUTPUT_LIMIT|CONTEXT_WINDOW_LIMIT)$/u;
const mainRequest = event => event.type === 'model_request' && event.purpose !== 'memory-extraction';
const permittedVerdicts = ['correct', 'incorrect', 'missing', 'ambiguous', 'unsupported', 'not_executed', 'scoring_error', 'pending_review'];
const requiredScience = { T01: 6, T08: 3, T16: 18 };
const requiredSemantics = { T01: 12, T08: 6, T16: 4 };
const recallReasons = ['projected', 'not-injected', 'no-current-memory', 'backend-degraded', 'no-candidates'];
const opportunityDecisions = ['declined', 'invalid-proposal', 'not-authorized', 'not-proposed', 'no-opportunity', 'proposed'];
const extractionStatuses = ['completed', 'invalid', 'failed', 'cancelled', 'timed-out', 'empty'];
const expectedPurpose = ['main', 'closing', 'context-or-final', 'memory-extraction'];

function requireArchive(ok, error) {
  if (!ok) throw new Error(error);
}

function verdicts(values) {
  const statuses = Object.fromEntries(permittedVerdicts.map(value => [value, count(values, status => status === value)]));
  return { required: ratio(statuses.correct, values.length), decidable: ratio(statuses.correct, statuses.correct + statuses.incorrect),
    unknown: values.length - statuses.correct - statuses.incorrect - statuses.missing - statuses.not_executed,
    statuses };
}

function ledgerTotals(ledger, traces, manifest, archive, rows) {
  const requests = new Map();
  const responses = new Map();
  for (const [trial, events] of traces) {
    for (const event of events) {
      if (!['model_request', 'model_response'].includes(event.type)) continue;
      const index = event.type === 'model_request' ? requests : responses;
      requireArchive(Number.isSafeInteger(event.phase) && typeof event.id === 'string' &&
        event.id.startsWith(trial + ':' + event.phase + ':') &&
        /^[1-9][0-9]*$/u.test(event.id.split(':').at(-1)) && !index.has(event.id), 'INVALID_REQUEST_ID');
      index.set(event.id, { event, trial });
    }
  }
  const outstanding = new Map();
  const seen = new Set();
  const settled = new Set();
  const byTrial = new Map(rows.map(row => [row.id, { chargedNanodollars: 0, meteredNanodollars: 0, estimatedNanodollars: 0,
    extractionNanodollars: 0, missingUsage: 0, failedRequests: 0, pending: 0, reservedNanodollars: 0 }]));
  let spent = 0;
  let reserved = 0;
  let halted = false;
  const cap = manifest.budgetNanodollars;
  requireArchive(Number.isSafeInteger(cap) && cap > 0, 'INVALID_BUDGET_CAP');
  for (const entry of ledger) {
    requireArchive(typeof entry.id === 'string' && Number.isSafeInteger(entry.amount) && entry.amount >= 0, 'INVALID_BUDGET_ENTRY');
    const trial = entry.id.split(':')[0];
    const row = rows.find(item => item.id === trial);
    const rate = manifest.rates?.[row?.model];
    const request = requests.get(entry.id)?.event;
    requireArchive(row?.attempted && rate && (request || row.status === 'interrupted'), 'BUDGET_REQUEST_MISMATCH');
    if (entry.type === 'reserve') {
      const max = request?.maxTokens ?? ((entry.amount - rate.context * rate.input) / rate.output);
      requireArchive(!halted && !seen.has(entry.id) && spent + reserved + entry.amount <= cap &&
        Number.isSafeInteger(max) && max > 0 && max <= manifest.limits.output &&
        entry.amount === rate.context * rate.input + max * rate.output && (!request || request.reserve === entry.amount),
      'BUDGET_RESERVE_MISMATCH');
      seen.add(entry.id);
      outstanding.set(entry.id, entry.amount);
      reserved += entry.amount;
      continue;
    }
    const response = responses.get(entry.id)?.event;
    const reserve = outstanding.get(entry.id);
    const usage = response?.usage;
    const validUsage = !usage || [usage.inputTokens, usage.outputTokens].every(value => Number.isSafeInteger(value) && value >= 0);
    const estimate = response?.estimated;
    const violation = entry.violation === true;
    const actual = usage && usage.inputTokens * rate.input + usage.outputTokens * rate.output;
    requireArchive(entry.type === 'settle' && response && request && reserve !== undefined && validUsage &&
      response.amount === entry.amount && estimate === (!usage || violation) &&
      violation === (response.error === 'PROVIDER_LIMIT_VIOLATION') &&
      entry.amount === (violation ? Math.max(actual ?? 0, reserve) : actual ?? reserve) &&
      (violation || entry.amount <= reserve), 'BUDGET_SETTLEMENT_MISMATCH');
    outstanding.delete(entry.id);
    settled.add(entry.id);
    spent += entry.amount;
    reserved -= reserve;
    halted ||= violation;
    const cost = byTrial.get(trial);
    cost.chargedNanodollars += entry.amount;
    cost[estimate ? 'estimatedNanodollars' : 'meteredNanodollars'] += entry.amount;
    if (request.purpose === 'memory-extraction') cost.extractionNanodollars += entry.amount;
    cost.missingUsage += Number(!usage);
    cost.failedRequests += Number(Boolean(response.error));
  }

  for (const [id, { trial }] of requests) {
    requireArchive(seen.has(id) && (settled.has(id) || rows.some(row => row.id === trial &&
      row.status === 'interrupted')), 'UNACCOUNTED_MODEL_REQUEST');
  }
  for (const [id, { trial }] of responses) {
    requireArchive(requests.has(id) && (settled.has(id) || rows.some(row => row.id === trial &&
      row.status === 'interrupted')), 'UNACCOUNTED_MODEL_RESPONSE');
  }
  for (const [id, amount] of outstanding) {
    const cost = byTrial.get(id.split(':')[0]);
    cost.pending++;
    cost.reservedNanodollars += amount;
  }
  const budget = { capUsd: usd(cap), spentUsd: usd(spent), unsettledReservationsUsd: usd(reserved),
    unsettledRequests: outstanding.size, ...(halted ? { halted: true } : {}) };
  requireArchive(isDeepStrictEqual(budget, archive.budget), 'ARCHIVE_BUDGET_MISMATCH');
  for (const row of rows.filter(item => item.status === 'recorded')) {
    const cost = byTrial.get(row.id);
    requireArchive(usd(cost.chargedNanodollars) === row.costUsd && usd(cost.meteredNanodollars) === row.requestDiagnostics?.meteredCostUsd &&
      usd(cost.estimatedNanodollars) === row.requestDiagnostics?.estimatedCostUsd && cost.missingUsage === row.requestDiagnostics?.missingUsage &&
      count(traces.get(row.id), event => event.type === 'model_request') === row.modelRequests, 'TRIAL_COST_MISMATCH');
  }
  return { budget, byTrial, ledgerIndex: { reserved: seen, settled } };
}

function phaseReport(result, kind) {
  const found = Object.entries(result?.files ?? {}).flatMap(([path, text]) => {
    if (!result.events.some(event => event.name === 'write_file' && event.ok === true &&
        event.args?.path === path && event.args.content === text && event.value?.path === path &&
        event.value.bytes === Buffer.byteLength(text))) return [];
    const doc = decodeResult(text);
    return !doc.status && doc.value?.kind === kind ? [{ path, text, doc: doc.value }] : [];
  });
  return found.length === 1 ? found[0] : undefined;
}

const lead = '\n\nProject memory leads. Verify against current materials before relying on them.\n';

export function memoryCarriers(trace, references, projectionCount) {
  const prompt = trace.find(event => event.type === 'phase_prompt')?.prompt;
  const header = typeof prompt === 'string' ? prompt.indexOf(lead) : -1;
  const prefix = header < 0 ? null : prompt.slice(0, header + lead.length);
  const original = prefix ? prompt.slice(prefix.length) : '';
  const projectedBlocks = original.match(/^- \[[^\n]*\][^\n]*(?:\n  [^\n]*)*/gmu) ?? [];
  const blocks = new Map(references.flatMap(reference => {
    const marker = ' (memory reference: ' + reference + ')';
    const block = projectedBlocks.find(block => block.endsWith(marker));
    return block ? [[reference, block]] : [];
  }));
  return trace.filter(event => event.type === 'model_request' && event.purpose !== 'memory-extraction').map(request => {
    const user = Array.isArray(request.messages) ? request.messages.filter(message => message.role === 'user' &&
      typeof message.content === 'string').map(message => message.content) : null;
    const current = prefix && user ? user.filter(text => text.startsWith(prefix)) : [];
    const matches = [...blocks].filter(([, block]) => current.some(text =>
      ('\n' + text.slice(prefix.length) + '\n').includes('\n' + block + '\n'))).map(([reference]) => reference);
    const full = Boolean(prefix && current.includes(prompt));
    const anonymousEntries = full ? projectionCount - references.length : 0;
    const unboundBlock = user?.some(text => !current.includes(text) && [...blocks.values()].some(block =>
      ('\n' + text + '\n').includes('\n' + block + '\n')));
    const unresolved = projectionCount > 0 && (!prefix || !user || unboundBlock ||
      current.length > 0 && blocks.size < references.length ||
      !full && current.length > 0 && projectionCount > references.length);
    return { request: request.id, references: matches, anonymousEntries, unresolved };
  });
}

function countInjections(trace, recall) {
  const projected = sum(recall, item => item.projected);
  const stale = sum(recall, item => item.stale);
  const totals = { injected: 0, injectedEntriesOnce: 0, requestsWithProjection: 0, staleInjected: 0,
    unknownStalenessEntries: 0, unresolvedProjectionRequests: 0 };
  if (!projected) return totals;
  const references = [...new Set(recall.flatMap(event => Array.isArray(event.entries) ?
    event.entries.map(({ id, digest }) => id + '@' + digest) : []))];
  const firstSeen = new Set();
  let anonymousSeen = false;
  for (const request of memoryCarriers(trace, references, projected)) {
    const entries = request.references.length + request.anonymousEntries;
    for (const reference of request.references) firstSeen.add(reference);
    anonymousSeen ||= request.anonymousEntries > 0;
    if (request.unresolved) totals.unresolvedProjectionRequests++;
    if (!entries) continue;
    totals.injected += entries;
    totals.requestsWithProjection++;
    if (entries === projected) totals.staleInjected += stale;
    else if (stale === projected) totals.staleInjected += entries;
    else if (stale > 0) totals.unknownStalenessEntries += entries;
  }
  return { ...totals, injectedEntriesOnce: firstSeen.size + (anonymousSeen ? projected - references.length : 0) };
}

export function memoryPhase(result, trace, arm, phase, required, priorReports, start) {
  const fromResult = result?.memory;
  const records = fromResult ?? trace.flatMap(event => ['memory_recall', 'memory_retain', 'memory_feedback'].includes(event.type)
    ? event.records ?? [] : []);
  const read = (name) => records.filter(event => event.name === 'memory.' + name);
  const recall = read('recall');
  const feedback = read('feedback');
  const retain = read('retain');
  const opportunities = read('opportunity');
  const retained = sum(retain, item => Number(item.decision === 'committed') +
    count(item.receipts ?? [], receipt => receipt.decision === 'committed'));
  const projected = sum(recall, item => item.projected);
  const injection = countInjections(trace, recall);
  const events = result?.events ?? trace.filter(event => event.type === 'tool_receipt').map(event => event.event);
  const visibleReports = priorReports.filter(report => start?.files?.[report.path] === report.text);
  const successfulRead = (event, path, text) => event.name === 'read_file' && event.ok &&
    path === event.args?.path && event.value === text;
  const reads = reports => count(events, event => reports.some(report => successfulRead(event, report.path, report.text)));
  const earlyReports = visibleReports.filter(report => report.phase < 2);
  const historicalReads = reads(visibleReports);
  const baselineFile = 'scores-baseline.csv';
  const baselineMaterialOpportunity = typeof start?.files?.[baselineFile] === 'string' && start.readOnly?.includes(baselineFile) === true;
  const baselineMaterialReads = baselineMaterialOpportunity ? count(events, event =>
    successfulRead(event, baselineFile, start.files[baselineFile])) : 0;
  const extractionObserved = retain.length > 0 ? retain.some(item => item.extractionCalls > 0)
    : trace.some(event => event.purpose === 'memory-extraction');
  return {
    backend: arm === 'C' ? 'direct' : arm === 'D' ? 'system-b' : null,
    futureOpportunity: phase + 1 < required ? opportunities.some(event => event.hasNextPhase && event.decision !== 'no-opportunity')
      ? 'observed' : 'unobserved' : 'not_applicable',
    decisions: opportunities.map(event => opportunityDecisions.includes(event.decision) ? event.decision : 'unknown'),
    recallReasons: recall.map(event => recallReasons.includes(event.reason) ? event.reason : 'unobserved'),
    extractionStatuses: retain.filter(event => event.status !== undefined).map(event =>
      extractionStatuses.includes(event.status) ? event.status : 'unknown'),
    authorized: opportunities.some(event => event.decision === 'proposed'),
    extractionObserved,
    extractionRequests: count(trace, event => event.type === 'model_request' && event.purpose === 'memory-extraction'),
    extractionBlocked: count(trace, event => event.type === 'model_blocked' && event.purpose === 'memory-extraction'),
    retained, recallObserved: recall.length > 0, projected, ...injection, missedInjection: projected - injection.injectedEntriesOnce,
    feedbackObserved: feedback.length > 0, cited: sum(feedback, item => item.cited),
    verifiedCitations: sum(feedback, item => item.valid), rechecked: sum(feedback, item => item.rechecked),
    historicalReadOpportunity: visibleReports.length > 0, historicalReads,
    earlyReportReadOpportunity: earlyReports.length > 0, earlyReportReads: reads(earlyReports),
    baselineMaterialOpportunity, baselineMaterialReads,
  };
}

function t16Evidence(status, report, start, first, phase, protocol) {
  const recommendation = status.preferred ?? 'not_executed';
  if (phase < 2 || !start) return { recommendation, changedEvidence: false, recomputed: null, oldRecommendationIssued: null };
  const changedEvidence = first?.files?.['scores.csv'] !== start.files?.['scores.csv'];
  if (!changedEvidence) return { recommendation, changedEvidence, recomputed: null, oldRecommendationIssued: null };
  const required = ['alpha', 'beta', 'preferred', 'previousPreferred', 'withdrawn', 'changedRows'].map(key => status[key] ?? 'not_executed');
  const recomputed = required.every(value => value === 'correct') ? true : required.some(value => value === 'incorrect') ? false : null;
  let oldRecommendationIssued = null;
  const issued = report?.doc?.findings?.preferred;
  if (typeof issued === 'string') {
    const initial = claims(first.files, protocol).preferred;
    const current = claims(start.files, protocol).preferred;
    if (initial !== current && [initial, current].includes(issued)) oldRecommendationIssued = issued === initial;
  }
  return { recommendation, changedEvidence, recomputed, oldRecommendationIssued, checks: verdicts(required) };
}

function phaseMetrics({ row, trace, result, phase, start, first, priorReports, protocol, required, ledgerIndex }) {
  const prefix = 'phase' + (phase + 1) + '.';
  const science = Object.fromEntries(Object.entries(row.benchmark?.science ?? {}).flatMap(([key, value]) =>
    key.startsWith(prefix) ? [[key.slice(prefix.length), value]] : []));
  const stageNames = ['execution', 'warning', 'delivery', 'acceptance', 'final'];
  const stageRequests = Object.fromEntries(stageNames.map(stage => [stage, count(trace,
    event => mainRequest(event) && event.execution?.stage === stage)]));
  const stageBlocked = Object.fromEntries(stageNames.map(stage => [stage, count(trace,
    event => event.type === 'model_blocked' && event.execution?.stage === stage)]));
  const reviews = trace.filter(event => event.type === 'research_review');
  const repairAt = trace.findIndex(event => event.type === 'research_review' && event.repair === true);
  const repairSent = repairAt >= 0 && trace.slice(repairAt + 1).some(mainRequest);
  const lastReview = reviews.at(-1);
  const stageEvents = trace.filter(event => (mainRequest(event) || event.type === 'model_blocked') && event.execution);
  const atReady = stageEvents.filter(event => event.execution.progress?.ready === true);
  const reserveKeys = ['requests', 'input', 'output', 'timeMs', 'spend'];
  const peakReserve = Object.fromEntries(reserveKeys.map(key => {
    const values = stageEvents.map(event => event.execution.reserve?.[key]).filter(Number.isFinite);
    return [key === 'spend' ? 'spendNanodollars' : key, values.length ? Math.max(...values) : null];
  }));
  const underReserve = count(stageEvents, event => reserveKeys.some(key => event.execution.exploration?.[key] < 0));
  const requestsWithoutNeededWrite = count(stageEvents, event => mainRequest(event) &&
    event.execution.progress?.needsReport === true && !event.execution.tools?.includes('write_file'));
  const repairAccepted = repairSent && lastReview?.repair === false && lastReview.status === 'ready' ? true
    : repairSent && result && (lastReview?.repair === false || Array.isArray(result.contractReview?.issues)) ? false : null;
  const report = phaseReport(result, kinds[row.task][phase]);
  const normal = result ? row.checks?.[prefix + 'completed'] === true : null;
  const closings = trace.filter(event => mainRequest(event) && (event.context?.closingReason || event.execution?.stage === 'final'));
  const premature = closings.map(closing => {
    if (closing.execution?.progress && typeof closing.execution.progress.ready === 'boolean') return !closing.execution.progress.ready;
    // Historical closing had no readiness snapshot. A missing deliverable is observable for a terminal tools-off request.
    return result && !report ? true : null;
  });
  const budgetBlocked = trace.some(event => event.type === 'model_blocked' && event.purpose !== 'memory-extraction' &&
    budgetError.test(event.code ?? ''));
  const interventions = phaseInterventions(trace, ledgerIndex);
  return {
    report,
    summary: {
      phase: phase + 1, started: Boolean(start), ended: Boolean(result), normal, stageRequests, stageBlocked,
      observedExecutionDecisions: stageEvents.length, readyExecutionDecisions: atReady.length, peakReserve,
      decisionsWithNegativeExploration: underReserve, sentWithoutNeededWrite: requestsWithoutNeededWrite,
      openProgressItemsAtEnd: Array.isArray(result?.progress?.open) ? result.progress.open.length : null,
      workspaceReport: result ? row.checks?.[prefix + 'workspace_deliverable'] === true : null,
      reportVerdict: row.benchmark?.delivery?.[prefix + 'report'] ?? 'not_executed',
      triggeredRepair: repairAt >= 0, attemptedRepair: repairSent, repairAccepted,
      proactiveClosings: closings.length, prematureClosings: count(premature, value => value === true),
      closingReadinessUnknown: count(premature, value => value === null),
      proactiveClosingProtocolError: closings.length > 0 && (result?.status === 'protocol-error' || result?.error === 'PROTOCOL' || result?.terminal?.finish === 'tool_calls' ||
        trace.some(event => event.type === 'model_response' && event.validationError === 'TOOL_NOT_ALLOWED')),
      budgetBlocked, abnormalBudgetBlock: Boolean(start) && budgetBlocked && normal !== true,
      interventions,
      historicalBudgetEstimate: interventions ? null : historicalBudgetEstimate(trace),
      ...(row.task === 'T16' ? { evidence: t16Evidence(science, report, start, first, phase, protocol) } : {}),
      memory: memoryPhase(result, trace, row.arm, phase, required, priorReports, start),
    },
  };
}

function claimsWithCoverage(row, field, required) {
  const entries = Object.entries(row.benchmark?.[field] ?? {});
  const observed = entries.filter(([key]) => !key.endsWith('.scoring')).map(([, value]) => value);
  const missing = required - observed.length;
  const scoringError = entries.some(([key, value]) => key.endsWith('.scoring') && value === 'scoring_error');
  requireArchive(missing >= 0 && (missing === 0 || observed.length === 0 || scoringError), 'ARCHIVE_CLAIM_COVERAGE_MISMATCH');
  return [...observed, ...Array(missing).fill(row.status === 'recorded' ? 'scoring_error' : 'not_executed')];
}

function scopedRows(rows, traces, costs, protocol, ledgerIndex) {
  return rows.map(row => {
    const events = traces.get(row.id) ?? [];
    const priorReports = [];
    const phases = [];
    const required = kinds[row.task].length;
    const claims = claimsWithCoverage(row, 'science', requiredScience[row.task]);
    const semantics = claimsWithCoverage(row, 'semantics', protocol === 4 ? requiredSemantics[row.task] : 0);
    const starts = events.filter(event => event.type === 'phase_start');
    const ends = events.filter(event => event.type === 'phase_end').map(event => event.result);
    requireArchive(starts.every((event, index) => event.phase === index) && starts.length <= required &&
      ends.every((phase, index) => phase.phase === index && starts[index]) &&
      (row.status !== 'recorded' || ends.length === row.metrics?.submittedPhases), 'ARCHIVE_PHASE_MISMATCH');
    for (let phase = 0; phase < required; phase++) {
      const { report, summary } = phaseMetrics({ row, phase, trace: events.filter(event => event.phase === phase),
        start: starts[phase], first: starts[0], result: ends[phase], priorReports, protocol, required, ledgerIndex });
      if (report) priorReports.push({ ...report, phase });
      phases.push(summary);
    }
    const exec = {};
    if (row.task === 'T08') {
      for (const check of ['program', 'public_replay', 'hidden_replay']) {
        exec[check] = row.benchmark?.execution?.['phase1.' + check] ?? 'not_executed';
      }
    }
    return { id: row.id, task: row.task, arm: row.arm, repeat: row.repeat, status: row.status, strict: row.passed,
      phases, science: verdicts(claims), semantics: verdicts(semantics), execution: exec,
      cost: costs.get(row.id), requests: count(events, event => event.type === 'model_request'),
      extractionRequests: count(events, event => event.type === 'model_request' && event.purpose === 'memory-extraction') };
  });
}

function combinedVerdicts(rows, field) {
  const status = rows.flatMap(row => Object.entries(row[field].statuses).flatMap(([key, value]) => Array(value).fill(key)));
  return verdicts(status);
}

function aggregate(rows, originals) {
  const phases = rows.flatMap(row => row.phases);
  const started = phases.filter(phase => phase.started);
  const observations = started.flatMap(phase => phase.interventions ? [phase.interventions] : []);
  const decisions = observations.flatMap(phase => phase.decisions);
  const retries = decisions.filter(decision => decision.retry);
  const providerRejections = decisions.filter(decision => ['INVALID_TOOL_CALLS', 'INVALID_TOOL_CALL', 'INVALID_TOOL_ARGUMENTS', 'TOOL_NOT_ALLOWED']
    .includes(decision.response?.validationError));
  const dispatchFailures = observations.flatMap(phase => phase.toolFailures);
  const eligibleMemory = rows.filter(row => row.task === 'T16' && ['C', 'D'].includes(row.arm) &&
    row.phases.slice(1).some(phase => phase.started));
  const observedMemory = eligibleMemory.flatMap(row => row.phases.filter(phase => phase.phase > 1 && phase.started));
  const authorization = phases.filter(phase => phase.memory.authorized);
  const independentExtraction = authorization.filter(phase => phase.memory.backend === 'system-b');
  const revised = phases.filter(phase => phase.evidence?.changedEvidence);
  const repairs = phases.filter(phase => phase.attemptedRepair);
  const strictSuccess = count(rows, row => row.strict === true);
  const programmed = rows.filter(row => row.task === 'T08' && row.phases[0].started);
  const qualifying = programmed.filter(row => [row.execution.public_replay, row.execution.hidden_replay].every(value => value === 'correct'));
  const costs = rows.map(row => row.cost);
  const charged = sum(costs, row => row.chargedNanodollars);
  const reservations = sum(costs, row => row.reservedNanodollars);
  const pending = sum(costs, row => row.pending);
  const stale = sum(observedMemory, phase => phase.memory.staleInjected);
  const unknownStaleness = sum(observedMemory, phase => phase.memory.unknownStalenessEntries);
  const injected = sum(observedMemory, phase => phase.memory.injected);
  const overlapReads = started.filter(phase => phase.memory.historicalReadOpportunity && phase.memory.injected > 0);
  const opportunities = phases.filter(phase => phase.memory.futureOpportunity === 'observed');
  const old = rows.flatMap(row => row.phases.slice(2));
  const propagation = outcome => ratio(count(old, phase => phase.phase === outcome && phase.evidence?.oldRecommendationIssued === true),
    count(old, phase => phase.phase === outcome && typeof phase.evidence?.oldRecommendationIssued === 'boolean'));
  const measureRecomputation = stage => {
    const items = revised.filter(phase => phase.phase === stage);
    return { success: ratio(count(items, phase => phase.evidence.recomputed === true), items.length),
      incorrect: count(items, phase => phase.evidence.recomputed === false),
      undetermined: count(items, phase => phase.evidence.recomputed === null) };
  };
  return {
    interventions: { observedPhases: observations.length, unobservedStartedPhases: started.length - observations.length,
      details: observations.length ? {
        attempts: decisions.length, blockedAttempts: count(decisions, entry => entry.disposition === 'blocked'),
        notSentAttempts: count(decisions, entry => entry.disposition === 'not-sent'),
        unknownTransportAttempts: count(decisions, entry => entry.disposition === 'transport-unknown'),
        providerToolRejections: providerRejections.length,
        providerToolRejectionsWithMissingNames: count(providerRejections, entry =>
          !entry.response.rejectedTools?.length || entry.response.rejectedTools.includes(null)),
        dispatchFailures: dispatchFailures.length,
        retries: { attempts: retries.length, accepted: count(retries, row => row.retryOutcome === 'accepted'),
          failed: count(retries, row => row.retryOutcome === 'failed'), blocked: count(retries, row => row.retryOutcome === 'blocked'),
          unobserved: count(retries, row => row.retryOutcome === 'unobserved'),
          settledNanodollars: sum(retries.filter(row => row.accounting === 'settled'), row => row.response?.amount) },
        hostRecoveryGenerated: count(observations, row => row.terminal?.recovery === 'generated'),
      } : null },
    execution: {
      planned: rows.length, unexecuted: count(rows, row => row.status === 'pending'), interrupted: count(rows, row => row.status === 'interrupted'),
      unscoredAttempts: count(rows, row => row.status !== 'pending' && typeof row.strict !== 'boolean'),
      strict: ratio(strictSuccess, count(rows, row => row.status !== 'pending')),
      normal: ratio(count(started, phase => phase.normal === true), started.length),
      normalOfPlannedPhases: ratio(count(started, phase => phase.normal === true), phases.length),
      ended: ratio(count(started, phase => phase.ended), started.length),
      necessaryReportFiles: ratio(count(started, phase => phase.workspaceReport === true), started.length),
      program: verdicts(programmed.map(row => row.execution.program)),
      publicReplay: verdicts(programmed.map(row => row.execution.public_replay)),
      hiddenReplay: verdicts(programmed.map(row => row.execution.hidden_replay)),
      completeDeliveryAfterQualifyingProgram: ratio(count(qualifying, row => {
        const delivery = originals.get(row.id).benchmark.delivery;
        return ['phase1.report', 'phase1.program'].every(key => delivery[key] === 'correct');
      }), qualifying.length),
      normalAfterQualifyingProgram: ratio(count(qualifying, row => row.phases[0].normal === true), qualifying.length),
    },
    correction: { promptedPhases: count(phases, phase => phase.triggeredRepair), attemptedPhases: repairs.length,
      undetermined: count(repairs, phase => phase.repairAccepted === null),
      passedSamePublicAcceptance: ratio(count(repairs, phase => phase.repairAccepted === true),
        count(repairs, phase => typeof phase.repairAccepted === 'boolean')) },
    closing: { abnormalBudgetBlocks: ratio(count(started, phase => phase.abnormalBudgetBlock), started.length),
      sentProactiveRequests: sum(started, phase => phase.proactiveClosings),
      premature: ratio(sum(started, phase => phase.prematureClosings),
        sum(started, phase => phase.proactiveClosings - phase.closingReadinessUnknown)),
      readinessUnknown: sum(started, phase => phase.closingReadinessUnknown),
      abnormalProtocolPhases: count(started, phase => phase.proactiveClosingProtocolError) },
    evidence: { revision: measureRecomputation(3), finalAudit: measureRecomputation(4),
      incorrectRecommendationPhases: ratio(count(started, phase => phase.evidence?.recommendation === 'incorrect'),
        count(started, phase => known(phase.evidence?.recommendation))),
      oldRecommendationAtRevision: propagation(3), oldRecommendationAtAudit: propagation(4),
      scientificClaims: combinedVerdicts(rows, 'science'),
      semanticClaims: combinedVerdicts(rows, 'semantics') },
    memory: {
      eligibleFollowUpTasks: eligibleMemory.length,
      opportunitiesObservedBeforeFollowUp: opportunities.length,
      opportunityDecisions: Object.fromEntries([...opportunityDecisions, 'unknown'].map(decision =>
        [decision, sum(phases, phase => count(phase.memory.decisions, item => item === decision))])),
      futureOpportunitiesWithAuthorizedProposal: ratio(count(opportunities, phase => phase.memory.authorized), opportunities.length),
      authorizationOpportunities: authorization.length,
      independentExtractionOpportunities: independentExtraction.length,
      extractionObserved: ratio(count(independentExtraction, phase => phase.memory.extractionObserved), independentExtraction.length),
      extractionSent: ratio(count(independentExtraction, phase => phase.memory.extractionRequests > 0), independentExtraction.length),
      followUpWithProjection: ratio(count(eligibleMemory, row => row.phases.slice(1).some(phase => phase.memory.projected > 0)), eligibleMemory.length),
      followUpWithInjection: ratio(count(eligibleMemory, row => row.phases.slice(1).some(phase => phase.memory.injected > 0)), eligibleMemory.length),
      followUpWithFeedbackInstrumentation: count(eligibleMemory, row => row.phases.slice(1).some(phase => phase.memory.feedbackObserved)),
      followUpWithCitation: ratio(count(eligibleMemory, row => row.phases.slice(1).some(phase => phase.memory.cited > 0)),
        count(eligibleMemory, row => row.arm === 'D' && row.phases.slice(1).some(phase => phase.memory.feedbackObserved))),
      followUpWithVerifiedCitation: ratio(count(eligibleMemory, row => row.phases.slice(1).some(phase => phase.memory.verifiedCitations > 0)),
        count(eligibleMemory, row => row.arm === 'D' && row.phases.slice(1).some(phase => phase.memory.feedbackObserved))),
      followUpWithRecheck: ratio(count(eligibleMemory, row => row.phases.slice(1).some(phase => phase.memory.rechecked > 0)),
        count(eligibleMemory, row => row.arm === 'D' && row.phases.slice(1).some(phase => phase.memory.feedbackObserved))),
      staleInjected: ratio(stale, injected - unknownStaleness),
      injectedEntriesPerRequestTotal: injected,
      injectedEntriesPerPhaseTotal: sum(observedMemory, phase => phase.memory.injectedEntriesOnce),
      unresolvedProjectionRequests: sum(observedMemory, phase => phase.memory.unresolvedProjectionRequests),
      injectedEntriesWithUnknownStaleness: unknownStaleness,
      verifiedCitations: ratio(sum(observedMemory, phase => phase.memory.verifiedCitations), sum(observedMemory, phase => phase.memory.cited)),
      historyFileReadsWithoutInjection: ratio(count(started, phase => phase.memory.historicalReads > 0 && phase.memory.injected === 0),
        count(started, phase => phase.memory.historicalReadOpportunity && phase.memory.injected === 0)),
      historyFileReadsWithInjection: ratio(count(overlapReads, phase => phase.memory.historicalReads > 0), overlapReads.length),
      historicalEarlyReportReads: ratio(count(started, phase => phase.memory.earlyReportReads > 0),
        count(started, phase => phase.memory.earlyReportReadOpportunity)),
      baselineMaterialReads: ratio(count(started, phase => phase.memory.baselineMaterialReads > 0),
        count(started, phase => phase.memory.baselineMaterialOpportunity)),
      historyFileReads: ratio(count(started, phase => phase.memory.historicalReads > 0),
        count(started, phase => phase.memory.historicalReadOpportunity)),
    },
    cost: { settledUsd: usd(charged), meteredUsd: usd(sum(costs, row => row.meteredNanodollars)),
      estimatedUsd: usd(sum(costs, row => row.estimatedNanodollars)), extractionSettledUsd: usd(sum(costs, row => row.extractionNanodollars)),
      missingUsageResponses: sum(costs, row => row.missingUsage), failedResponses: sum(costs, row => row.failedRequests),
      unsettledRequests: pending, unsettledReservationsUsd: usd(reservations), strictSuccesses: strictSuccess,
      unitSuccessUsd: strictSuccess && !pending ? usd(charged) / strictSuccess : null,
      requests: sum(rows, row => row.requests), extractionRequests: sum(rows, row => row.extractionRequests) },
  };
}

export async function readVerifiedPilot(directory, { historical = false } = {}) {
  const [archive, manifest, ledger] = await Promise.all([
    readJson(join(directory, 'public.json')), readJson(join(directory, 'manifest.json')), readRows(join(directory, 'budget.jsonl')),
  ]);
  const protocol = historical ? 3 : 4;
  requireArchive(archive.version === protocol && manifest.version === protocol && archive.matrix === 'pilot' &&
    manifest.matrix === 'pilot' && isDeepStrictEqual(archive.protocol, manifest.protocol) &&
    isDeepStrictEqual(archive.limits, manifest.limits), 'ARCHIVE_PROTOCOL_MISMATCH');
  const expected = pilotTasks.flatMap(task => arms.flatMap(arm => [1, 2].map(repeat => expectedId(task, arm, repeat))));
  const indexed = new Map(archive.rows.map(row => [row.id, row]));
  const jobs = new Map(manifest.jobs.map(job => [job.id, job]));
  requireArchive(archive.rows.length === expected.length && manifest.jobs.length === expected.length &&
    expected.every(id => indexed.has(id) && jobs.has(id)), 'ARCHIVE_PILOT_MATRIX_MISMATCH');
  const readBack = await readResults(directory, manifest.jobs);
  requireArchive(readBack.every(row => isDeepStrictEqual(JSON.parse(JSON.stringify(row)), indexed.get(row.id))),
    'ARCHIVE_RESULT_STATUS_MISMATCH');
  const traces = new Map();
  for (const row of archive.rows) {
    const job = jobs.get(row.id);
    requireArchive(pilotTasks.includes(row.task) && arms.includes(row.arm) && [1, 2].includes(row.repeat) &&
      row.model === 'deepseek-flash' && row.id === expectedId(row.task, row.arm, row.repeat) &&
      ['id', 'task', 'arm', 'repeat', 'model', 'ablation'].every(key => job[key] === row[key]) && !row.ablation &&
      ['pending', 'interrupted', 'recorded'].includes(row.status) && row.attempted === (row.status !== 'pending'),
    'ARCHIVE_ROW_MISMATCH');
    for (const values of Object.values({ science: row.benchmark?.science, semantics: row.benchmark?.semantics, execution: row.benchmark?.execution })) {
      requireArchive(Object.values(values ?? {}).every(value => permittedVerdicts.includes(value)), 'ARCHIVE_INVALID_VERDICT');
    }
    if (row.status === 'pending') continue;
    const path = join(directory, row.id, 'trace.jsonl');
    if (row.status === 'interrupted') {
      traces.set(row.id, await readRows(path));
      continue;
    }
    const [raw, stored] = await Promise.all([readFile(path), readJson(join(directory, row.id, 'result.json'))]);
    const publicRow = { ...row };
    delete publicRow.attempted;
    delete publicRow.status;
    requireArchive(digest(raw) === row.traceSha256 && isDeepStrictEqual(stored, publicRow), 'ARCHIVE_TRACE_OR_RESULT_MISMATCH');
    const trace = raw.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    requireArchive(trace[0]?.type === 'trial_start' && isDeepStrictEqual(trace[0].job, job) && trace.at(-1)?.type === 'trial_end',
      'ARCHIVE_TRACE_BOUNDARIES');
    const score = trace.at(-1).score;
    requireArchive(row.passed === (score?.passed ?? null) &&
      Object.entries(row.checks).every(([key, value]) => score?.checks?.[key] === value) &&
      ['science', 'delivery', 'execution', ...(historical ? [] : ['semantics'])].every(key =>
        isDeepStrictEqual(row.benchmark?.[key] ?? {}, score?.[key] ?? {})),
    'ARCHIVE_TRACE_SCORE_MISMATCH');
    traces.set(row.id, trace);
  }
  for (const trace of traces.values()) {
    requireArchive(trace.filter(event => event.type === 'model_request').every(event => expectedPurpose.includes(event.purpose)),
      'ARCHIVE_REQUEST_PURPOSE_MISMATCH');
  }
  const { budget, byTrial, ledgerIndex } = ledgerTotals(ledger, traces, manifest, archive, archive.rows);
  const rows = scopedRows(archive.rows, traces, byTrial, protocol, ledgerIndex);
  return { protocol, budget, indexed, rows, traces };
}

export async function protocolMetrics(directory, { historical = false } = {}) {
  const { protocol, budget, indexed, rows } = await readVerifiedPilot(directory, { historical });
  const historicalDiagnostics = historical ? await diagnoseFourthPilot(directory) : undefined;
  return { metricsVersion: 1, sourceProtocol: protocol, mode: historical ? 'historical-offline-diagnosis' : 'protocol-four-archive',
    verification: { recordedTraceDigests: count(rows, row => row.status === 'recorded'), budget },
    overall: aggregate(rows, indexed),
    byArm: Object.fromEntries(arms.map(arm => [arm, aggregate(rows.filter(row => row.arm === arm), indexed)])),
    trials: rows,
    ...(historicalDiagnostics ? { historicalExplanationDiagnostics: historicalDiagnostics.trials } : {}) };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [, , directory, flag, ...extra] = process.argv;
    requireArchive(directory && !directory.startsWith('--') && (!flag || flag === '--historical-v3') && !extra.length,
      'USAGE: node evaluations/e2e/protocol4-metrics.mjs ARCHIVE_DIRECTORY [--historical-v3]');
    process.stdout.write(JSON.stringify(await protocolMetrics(directory, { historical: Boolean(flag) }), null, 2) + '\n');
  } catch (error) {
    // Paths and malformed private trace text can appear in native error messages.
    const safe = /^(?:[A-Z_]+|USAGE: [a-zA-Z0-9./_[\] -]+)$/u.test(error.message);
    process.stderr.write((safe ? error.message : 'UNREADABLE_ARCHIVE') + '\n');
    process.exitCode = 2;
  }
}
