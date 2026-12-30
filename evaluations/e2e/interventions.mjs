export const interventionObservationVersion = 1;

// Model-controlled names and error strings are not safe merely because they match an identifier pattern.
const knownTools = ['list_files', 'read_file', 'write_file', 'run_js', 'shell'];
const purposes = ['main', 'closing', 'context-or-final', 'memory-extraction'];
const stages = ['execution', 'warning', 'delivery', 'acceptance', 'final'];
const reasons = ['unrestricted', 'budget-near-limit', 'delivery-near-limit', 'current-run-ready', 'public-repair',
  'report-review', 'requirements-satisfied', 'REQUEST_HEADROOM', 'CONTEXT_HEADROOM', 'INPUT_HEADROOM'];
const errors = ['RUN_CANCELLED', 'FINALIZATION_LIMIT', 'PHASE_TIME_LIMIT', 'REQUEST_LIMIT', 'CONTEXT_UNPAIRED_TOOLS',
  'DELIVERY_REQUEST_LIMIT', 'DELIVERY_REPAIR_LIMIT', 'DELIVERY_TIME_LIMIT', 'DELIVERY_TOOL_LIMIT', 'DELIVERY_OUTPUT_LIMIT',
  'DELIVERY_INPUT_LIMIT', 'OUTPUT_LIMIT', 'INPUT_LIMIT', 'CONTEXT_WINDOW_LIMIT', 'SPEND_LIMIT', 'BUDGET_JOURNAL_FAILED',
  'PROVIDER_LIMIT_VIOLATION', 'DUPLICATE_RESERVATION', 'UNKNOWN_RESERVATION', 'USAGE_MISSING', 'INVALID_USAGE',
  'INVALID_RESPONSE', 'INVALID_TOOL_CALLS', 'INVALID_TOOL_CALL', 'INVALID_TOOL_ARGUMENTS', 'TOOL_NOT_ALLOWED', 'INVALID_ARGUMENTS',
  'PROTOCOL', 'INPUT_LIMIT_EXCEEDED', 'PROVIDER_ERROR', 'PROVIDER_NETWORK', 'PROVIDER_INVALID_JSON', 'TOOL_LIMIT',
  'LAB_TOOL_ERROR', 'TOOL_FAILED', 'RESOURCE_UNAVAILABLE', 'CANCELLED'];
const finishes = ['stop', 'length', 'tool_calls', 'tool-calls', 'content_filter', 'function_call', 'other'];
const oneOf = (value, choices) => choices.includes(value) ? value : null;
const nonnegative = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const number = value => Number.isSafeInteger(value) ? value : null;
const names = values => Array.isArray(values) ? values.map(value => oneOf(value, knownTools)) : null;
const errorCode = value => oneOf(value, errors) ??
  (typeof value === 'string' && /^PROVIDER_HTTP_[1-5][0-9]{2}$/u.test(value) ? value : null);
const fields = (value, keys, select = number) => Object.fromEntries(keys.map(key => [key, select(value?.[key])]));
const resources = ['requests', 'input', 'output', 'timeMs', 'spend'];
const versioned = value => ({ version: interventionObservationVersion, ...value });
const validVersion = value => value?.version === interventionObservationVersion;
const requestNumber = event => typeof event.id === 'string' ? nonnegative(Number(event.id.split(':').at(-1))) : null;

export function observeDecision({ attempt, parent, request, retry, decision, remaining, closingReason,
  originalTools, tools, error, maxTokens, inputGuard, reserve }) {
  const progress = decision?.progress;
  const reason = decision?.stage === 'execution' ? 'unrestricted' : decision?.stage === 'warning' ? 'budget-near-limit' :
    decision?.stage === 'delivery' ? progress.completed.some(item => item.operation === 'run') && progress.needsReport ?
      'current-run-ready' : 'delivery-near-limit' : decision?.stage === 'acceptance' ?
      decision.repairing ? 'public-repair' : 'report-review' : decision?.stage === 'final' ? 'requirements-satisfied' : closingReason;
  const allowed = tools.map(tool => tool.function.name);
  return versioned({ attempt, parent, request, retry, stage: decision?.stage, reason, error,
    remaining, plannedReserve: decision?.reserve, finalSummaryReserve: decision?.finalOutput,
    allowedTools: allowed, withheldTools: originalTools.map(tool => tool.function.name).filter(name => !allowed.includes(name)),
    maxTokens, inputGuard, ledgerReservation: reserve });
}

function safeDecision(value) {
  return versioned({ ...fields(value, ['attempt', 'parent', 'request', 'finalSummaryReserve', 'maxTokens', 'inputGuard', 'ledgerReservation'], nonnegative),
    retry: oneOf(value.retry, ['final', 'tool', 'citation-final']), stage: oneOf(value.stage, stages), reason: oneOf(value.reason, reasons),
    error: errorCode(value.error), allowedTools: names(value.allowedTools), withheldTools: names(value.withheldTools),
    remaining: fields(value.remaining, [...resources, 'tools']), plannedReserve: fields(value.plannedReserve, resources) });
}

export function observeAttempt(input) {
  return safeDecision(observeDecision(input));
}

export function observeResponse({ request, failure, validationError, finish, candidate, rejectedTools, amount, estimated, elapsedMs, usage,
  transportStarted }) {
  return versioned({ request: nonnegative(request), failed: Boolean(failure), error: errorCode(failure), validationError: errorCode(validationError),
    finish: oneOf(finish, finishes), candidate: oneOf(candidate, ['nonempty', 'empty', 'truncated', 'tool-calls']),
    rejectedTools: names(rejectedTools), amount: nonnegative(amount),
    estimated: typeof estimated === 'boolean' ? estimated : null,
    transportStarted: typeof transportStarted === 'boolean' ? transportStarted : null,
    elapsedMs: Number.isFinite(elapsedMs) && elapsedMs >= 0 ? elapsedMs : null,
    usage: fields(usage, ['inputTokens', 'outputTokens'], nonnegative) });
}

export function observeToolFailure(name, code, request) {
  return versioned({ tool: oneOf(name, knownTools), error: errorCode(code), request: nonnegative(request) });
}

export function observeTerminal(delivery, request) {
  return versioned({ request: nonnegative(request), core: oneOf(delivery?.core?.status, ['verified', 'unverified', 'missing', 'not-required']),
    artifact: oneOf(delivery?.artifact?.status, ['accepted', 'unaccepted', 'missing']),
    model: oneOf(delivery?.model?.reason, ['completed', 'truncated', 'empty', 'tool-protocol', 'budget-exhausted', 'failed']),
    recovery: oneOf(delivery?.recovery?.status, ['disabled', 'not-needed', 'unavailable', 'generated']) });
}

function budgetComparison(decision, response) {
  const before = decision.remaining;
  const reserve = decision.plannedReserve;
  // Only the debit attributable to this attempt is known; other trials can charge the ledger concurrently.
  const used = { requests: response ? 1 : null, input: response?.usage.inputTokens ?? null, output: response?.usage.outputTokens ?? null,
    timeMs: response?.elapsedMs === null || response?.elapsedMs === undefined ? null : Math.ceil(response.elapsedMs),
    spend: response?.amount ?? null };
  const subtract = (x, y) => x === null || y === null ? null : x - y;
  const plannedHeadroom = Object.fromEntries(resources.map(key => [key, subtract(before[key], reserve[key])]));
  const remainingAfterAttemptDebit = Object.fromEntries(resources.map(key => [key, subtract(before[key], used[key])]));
  return { plannedHeadroom, remainingAfterAttemptDebit };
}

export function phaseInterventions(trace, ledger) {
  if (!trace.some(event => event.type === 'phase_start' && validVersion(event.intervention))) return null;
  const responses = new Map();
  const attempts = [];
  const toolFailures = [];
  let terminal = null;
  for (const event of trace) {
    const entry = event.intervention;
    if (!validVersion(entry)) continue;
    if (event.type === 'model_request' || event.type === 'model_blocked') {
      const sent = event.type === 'model_request';
      const decision = safeDecision({ ...entry, ...(sent ? { request: requestNumber(event), maxTokens: event.maxTokens,
        ledgerReservation: event.reserve } : { error: event.code }),
        inputGuard: event.inputGuard });
      attempts.push({ ...decision, purpose: oneOf(event.purpose, purposes),
        accounting: !sent || !ledger ? null : ledger.settled.has(event.id) ? 'settled' : ledger.reserved.has(event.id) ? 'reserved' : null,
        registered: sent });
    } else if (event.type === 'model_response') {
      const response = observeResponse({ ...entry, request: requestNumber(event), failure: event.error,
        validationError: event.validationError, finish: event.finish,
        amount: event.amount, estimated: event.estimated, elapsedMs: event.elapsedMs, usage: event.usage });
      if (response.request !== null) responses.set(response.request, response);
    } else if (event.type === 'sdk_event' || event.type === 'baseline_tool_failure') {
      toolFailures.push(observeToolFailure(entry.tool, entry.error, entry.request));
    } else if (event.type === 'phase_end') {
      terminal = observeTerminal({ core: { status: entry.core }, artifact: { status: entry.artifact },
        model: { reason: entry.model }, recovery: { status: entry.recovery } }, entry.request);
    }
  }
  const decisions = attempts.map(({ registered, ...decision }) => {
    const response = registered ? responses.get(decision.request) ?? null : null;
    const disposition = !registered ? 'blocked' : response?.transportStarted === true ? 'sent' :
      response?.transportStarted === false ? 'not-sent' : 'transport-unknown';
    const finalRetry = decision.retry === 'final' || decision.retry === 'citation-final';
    const providerRetryOutcome = !decision.retry ? null : ['blocked', 'not-sent'].includes(disposition) ? 'blocked' : !response ? 'unobserved' :
      response.failed || finalRetry && response.candidate !== 'nonempty' ? 'failed' : 'accepted';
    const retryOutcome = finalRetry && providerRetryOutcome === 'accepted' ?
      terminal?.request !== decision.request || terminal.model === null ? 'unobserved' :
        terminal.model === 'completed' ? 'accepted' : 'failed' : providerRetryOutcome;
    return { ...decision, disposition, response, providerRetryOutcome, retryOutcome, budget: budgetComparison(decision, response) };
  });
  return versioned({ decisions, toolFailures, terminal });
}

export function historicalBudgetEstimate(trace) {
  // Older traces give the policy's numeric estimate only, without a recorded decision/recovery edge.
  const observed = trace.filter(event => ['model_request', 'model_blocked'].includes(event.type) && event.execution?.remaining);
  if (!observed.length) return null;
  const decisions = observed.map(event => budgetComparison(safeDecision({ remaining: event.execution.remaining,
    plannedReserve: event.execution.reserve }), null).plannedHeadroom);
  return { source: 'recorded-policy-estimates', decisions: decisions.length,
    minimumEstimatedHeadroom: Object.fromEntries(resources.map(key => {
      const values = decisions.map(item => item[key]).filter(value => value !== null);
      return [key, values.length ? Math.min(...values) : null];
    })) };
}
