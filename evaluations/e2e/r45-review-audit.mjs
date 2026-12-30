import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export function requireAudit(condition, code) {
  if (!condition) throw new Error(code);
}

const integer = value => Number.isSafeInteger(value) && value >= 0;
const code = value => typeof value === 'string' && /^[\w-]{1,96}$/u.test(value);

export function auditBudget({ manifest, events, rows }) {
  const reservations = new Map();
  const trialById = new Map(rows.map(trial => [trial.job.id, trial]));
  let spent = 0;
  let reserved = 0;
  let peakHeld = 0;
  let dispatches = 0;
  let lastOrder = 0;
  const { capNanodollars: cap, limits, rates } = manifest;
  requireAudit(integer(cap) && cap > 0, 'AUDIT_INVALID_CAP');
  for (const event of events) {
    const [id, phase, round, extra] = typeof event.id === 'string' ? event.id.split(':') : [];
    const trial = trialById.get(id);
    const rate = rates[trial?.job.model];
    const valid = trial && trial.state !== undefined && rate && extra === undefined && /^(?:0|[1-9][0-9]*)$/u.test(phase) &&
      Number(phase) < trial.job.phases && /^[1-9][0-9]*$/u.test(round) && Number(round) <= limits.requests &&
      integer(event.amount) && event.violation === undefined;
    requireAudit(valid, 'AUDIT_INVALID_REQUEST_ID');
    requireAudit(trial.job.order >= lastOrder, 'AUDIT_LEDGER_BATCH_ORDER');
    lastOrder = trial.job.order;
    const item = reservations.get(event.id);
    if (event.type === 'reserve') {
      const maxTokens = (event.amount - rate.context * rate.input) / rate.output;
      requireAudit(!item && event.reconciliation === undefined && integer(maxTokens) && maxTokens > 0 &&
        maxTokens <= limits.output && integer(spent + reserved + event.amount) && spent + reserved + event.amount <= cap,
      'AUDIT_INVALID_RESERVATION');
      reservations.set(event.id, { trial, phase: Number(phase), round: Number(round), maxTokens, amount: event.amount, sent: false });
      reserved += event.amount;
      peakHeld = Math.max(peakHeld, spent + reserved);
    } else if (event.type === 'dispatch') {
      requireAudit(item && !item.sent && item.settlement === undefined && event.amount === item.amount &&
        event.reconciliation === undefined, 'AUDIT_INVALID_DISPATCH');
      item.sent = true;
      dispatches++;
    } else {
      requireAudit(event.type === 'settle' && item && item.settlement === undefined && event.amount <= item.amount,
        'AUDIT_INVALID_SETTLEMENT');
      requireAudit(event.reconciliation === undefined || event.reconciliation === 'trace-response' ||
        event.reconciliation === 'conservative-reservation' && event.amount === item.amount, 'AUDIT_INVALID_RECONCILIATION');
      item.reconciliation = event.reconciliation;
      item.settlement = event.amount;
      reserved -= item.amount;
      spent += event.amount;
    }
  }

  const perTrial = rows.map(trial => {
    const perPhase = new Map();
    for (const event of trial.trace) {
      if (!['model_request', 'model_response'].includes(event.type)) continue;
      const item = reservations.get(event.id);
      requireAudit(item?.trial === trial && item.phase === event.phase, 'AUDIT_REQUEST_WITHOUT_RESERVATION');
      const progress = perPhase.get(item.phase) ?? { sequence: 0, input: 0, output: 0 };
      perPhase.set(item.phase, progress);
      const rate = rates[trial.job.model];
      if (event.type === 'model_request') {
        requireAudit(!item.request && !progress.active && item.round > progress.sequence && event.maxTokens === item.maxTokens &&
          event.reserve === item.amount && integer(event.inputGuard) && event.inputGuard > 0 &&
          event.inputGuard <= limits.input - progress.input && event.inputGuard + event.maxTokens <= rate.context &&
          progress.input === event.inputTokens && progress.output === event.outputTokens,
        'AUDIT_REQUEST_METERING_DRIFT');
        progress.active = event.id;
        progress.sequence = item.round;
        item.request = event;
      } else {
        requireAudit(progress.active === event.id && !item.response && event.purpose === item.request.purpose &&
          event.intervention?.transportStarted === item.sent, 'AUDIT_RESPONSE_ORDER_DRIFT');
        const { usage } = event;
        const observed = usage ?? event.partialUsage;
        const input = observed?.inputTokens;
        const output = observed?.outputTokens;
        requireAudit((input === undefined || integer(input) && input <= rate.context) &&
          (output === undefined || integer(output) && output <= item.maxTokens) && !(input + output > rate.context) &&
          (!usage || item.sent && integer(input) && integer(output) && input > 0), 'AUDIT_INVALID_USAGE');
        if (usage) {
          item.inputByteVerified = true;
          const { messages, tools } = item.request;
          const expectedInput = Math.ceil(Buffer.byteLength(JSON.stringify({ messages, tools })) / 4);
          const expectedOutput = event.finish === 'length' ? item.maxTokens : event.message ?
            Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(event.message)) / 4)) : null;
          item.outputByteVerified = expectedOutput !== null && event.finish !== 'length';
          item.outputCappedVerified = expectedOutput !== null && event.finish === 'length';
          requireAudit(input === expectedInput && (expectedOutput === null || output === expectedOutput),
            'AUDIT_SCRIPTED_USAGE_DRIFT');
        }
        const charged = usage ? input * rate.input + output * rate.output : item.amount;
        progress.active = undefined;
        progress.input = usage ? progress.input + input : limits.input;
        progress.output += usage ? output : 0;
        requireAudit(event.amount === charged && charged <= item.amount && event.estimated === !usage &&
          (item.settlement === undefined || item.settlement === charged) && item.reconciliation !== 'conservative-reservation' &&
          event.inputTokens === progress.input && event.outputTokens === progress.output,
        'AUDIT_RESPONSE_METERING_DRIFT');
        item.response = event;
      }
    }
    const entries = [...reservations].filter(([, item]) => item.trial === trial);
    const items = entries.map(([, item]) => item);
    if (trial.state?.type === 'interrupted') {
      requireAudit(items.every(item => item.settlement !== undefined), 'AUDIT_INTERRUPTED_SETTLEMENT_MISSING');
      // Rebuild the checkpoint record from journal events in reserve order.
      const bindings = entries.map(([id, item]) => [id, {
        jobId: trial.job.id, phase: item.phase, round: item.round, reserve: item.amount, dispatched: item.sent,
        settlement: item.settlement, ...(item.reconciliation && { reconciliation: item.reconciliation }),
      }]);
      const digest = createHash('sha256').update(JSON.stringify(bindings)).digest('hex');
      requireAudit(digest === trial.state.ledgerSha256, 'AUDIT_INTERRUPTED_LEDGER_DRIFT');
    }
    const recorded = trial.state?.type === 'recorded';
    const complete = item => item.request && item.response && item.settlement !== undefined;
    requireAudit(items.every(item => complete(item) || !recorded &&
      (item.settlement === undefined || item.reconciliation === 'conservative-reservation') &&
      (!item.sent || item.request)), 'AUDIT_UNMATCHED_RESERVATION');
    return {
      id: trial.job.id, reservations: items.length, dispatched: items.filter(item => item.sent).length,
      responses: items.filter(item => item.response).length,
      inputByteVerified: items.filter(item => item.inputByteVerified).length,
      outputByteVerified: items.filter(item => item.outputByteVerified).length,
      outputCappedVerified: items.filter(item => item.outputCappedVerified).length,
      unverifiedOutput: items.filter(item => !item.outputByteVerified && !item.outputCappedVerified).length,
      settled: items.filter(item => item.settlement !== undefined).length,
      unknown: items.filter(item => !item.response).length,
      charged: items.reduce((sum, item) => sum + (item.settlement ?? 0), 0),
      held: items.reduce((sum, item) => sum + (item.settlement === undefined ? item.amount : 0), 0),
      conservativeSettlements: items.filter(item => item.reconciliation === 'conservative-reservation').length,
      inputTokens: items.reduce((n, item) => n + (item.response?.usage?.inputTokens ?? 0), 0),
      outputTokens: items.reduce((n, item) => n + (item.response?.usage?.outputTokens ?? 0), 0),
    };
  });
  const pending = [...reservations.values()].filter(item => item.settlement === undefined).length;
  return { snapshot: { cap, spent, reserved, pending, dispatches }, peakHeld, perTrial,
    reservations: reservations.size, settled: reservations.size - pending };
}

export function auditSchedule({ jobs, events }) {
  const states = new Map();
  let active;
  let next = 0;
  for (const event of events) {
    if (event.type === 'start') {
      requireAudit(active === undefined && jobs[next]?.id === event.id, 'AUDIT_BATCH_ORDER');
      active = event.id;
      next++;
    } else {
      requireAudit(event.id === active && ['recorded', 'interrupted'].includes(event.type), 'AUDIT_BATCH_TRANSITION');
      active = undefined;
    }
    states.set(event.id, event);
  }
  return states;
}

export function auditTrial({ job, state, trace, traceSha256, result, resultSha256, attempt, researchOptions, task }) {
  const starts = [];
  const ends = [];
  let active;
  if (trace.length) {
    requireAudit(state && attempt && trace[0].type === 'trial_start' && isDeepStrictEqual(trace[0].job, job) &&
      isDeepStrictEqual(trace[0].researchOptions, researchOptions) &&
      trace.filter(row => row.type === 'trial_start').length === 1 &&
      trace.filter(row => row.type === 'trial_end').length === Number(trace.at(-1)?.type === 'trial_end'), 'AUDIT_TRACE_JOB');
  }
  const receipts = [];
  for (const event of trace) {
    if (event.type === 'phase_start') {
      const spec = task.phases[event.phase];
      requireAudit(active === undefined && event.phase === starts.length && !!spec &&
        event.restart === Boolean(spec.restart) && event.fault === Boolean(spec.fault) &&
        Object.entries(spec.files ?? {}).every(([path, content]) => event.files?.[path] === content &&
          event.readOnly?.includes(path)) && (spec.remove ?? []).every(path => !Object.hasOwn(event.files ?? {}, path)),
      'AUDIT_PHASE_START');
      active = event.phase;
      starts.push(event);
    } else if (event.type === 'phase_end') {
      requireAudit(active === ends.length && active === event.phase && active === event.result?.phase &&
        event.result.pid === starts[active].pid && Array.isArray(event.result.events), 'AUDIT_PHASE_END');
      requireAudit(isDeepStrictEqual(receipts, event.result.events), 'AUDIT_TOOL_EVENT_DRIFT');
      ends.push(event.result);
      receipts.length = 0;
      active = undefined;
    } else if (['tool_receipt', 'model_request', 'model_response', 'model_blocked'].includes(event.type)) {
      requireAudit(active !== undefined && active === event.phase, 'AUDIT_EVENT_WITHOUT_ACTIVE_PHASE');
      if (event.type === 'tool_receipt') receipts.push(event.event);
    }
  }
  const reasons = [trace.find(event => event.type === 'trial_error')?.error, trace.find(event => event.type === 'grading_error')?.error,
    ...ends.map(phase => phase.error), ...trace.filter(event => event.type === 'model_blocked').map(event => event.code)].filter(code);
  if (state?.type === 'recorded') {
    requireAudit(attempt && result && trace.at(-1)?.type === 'trial_end' && traceSha256 === result.traceSha256 &&
      state.traceSha256 === traceSha256 && state.nativeResultSha256 === resultSha256, 'AUDIT_RECORDED_BINDING');
  } else if (state?.type === 'interrupted') {
    requireAudit(!result && state.traceSha256 === traceSha256, 'AUDIT_INTERRUPTED_BINDING');
  } else if (!state) {
    requireAudit(!attempt && !traceSha256 && !result, 'AUDIT_UNSCHEDULED_ARTIFACT');
  }
  return { job, state, trace, result, traceSha256, resultSha256, starts, ends, reasons: [...new Set(reasons)] };
}
