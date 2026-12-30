import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { compactContext, contextCalibration } from './context.mjs';
import { digest, publicTrial, readRows } from './driver.mjs';
import { createGrader } from './grader.mjs';
import { limits, usd } from './provider.mjs';
import { lockedResearchOptions } from './research-options.mjs';
import { readResults, summarize } from './summary.mjs';
import { formal5StopCode, sealFormal5, unresolvedRemoteCharge } from './formal5-safety.mjs';

function requireArchive(condition, code) {
  if (!condition) throw new Error(code);
}

function calibrationReport(samples, denials) {
  const calibrated = samples.filter(row => row.model === 'deepseek-flash');
  const byTask = [...new Set(calibrated.map(row => row.task))].sort().map(task => {
    const training = calibrated.filter(row => row.task !== task);
    const holdout = calibrated.filter(row => row.task === task);
    // Round up to the next tenth with extra headroom above the maximum measured bytes ratio.
    const coefficient = training.length ? Math.ceil(10 * (Math.max(...training.map(row => row.actual / row.bytes)) + 0.025)) / 10 : null;
    return {
      task, training: training.length, holdout: holdout.length, coefficient,
      exceeded: coefficient === null ? null : holdout.filter(row => row.actual > Math.ceil(row.bytes * coefficient) + 256).length,
    };
  });
  return {
    profile: contextCalibration['deepseek-flash'], samples: calibrated.length,
    historicalGuardTotal: calibrated.reduce((sum, row) => sum + row.oldGuard, 0),
    actualInputTotal: calibrated.reduce((sum, row) => sum + row.actual, 0),
    fixedGuardTotal: calibrated.reduce((sum, row) => sum + row.estimate, 0),
    fixedUnderestimates: calibrated.filter(row => row.actual > row.estimate).length,
    maximumGuardRelativeActual: calibrated.length ? Math.max(...calibrated.map(row => row.actual / row.oldGuard)) : null,
    heldOutByTask: byTask,
    historicalInputDenials: denials.length,
    estimateOnlyWouldFit: denials.filter(row => row.before <= row.remaining).length,
    compactedEstimateWouldFit: denials.filter(row => row.after <= row.remaining).length,
    denialsWithCompaction: denials.filter(row => row.references).length,
  };
}

export function verifyBudget(ledger, manifest, rows, traces, archivedBudget) {
  const pending = new Map();
  const completed = new Map();
  const ids = new Set();
  let spent = 0;
  let reserved = 0;
  let halted = false;
  let remoteUnresolvedRequests = 0;
  let remoteUnresolvedAmount = 0;
  const cap = manifest.budgetNanodollars;
  const validAmount = value => Number.isSafeInteger(value) && value >= 0;
  requireArchive(validAmount(cap) && cap > 0, 'INVALID_BUDGET_CAP');
  const requests = new Map();
  const responses = new Map();
  for (const row of rows) {
    const phases = new Map();
    const rate = manifest.rates?.[row.model];
    for (const event of traces.get(row.id) ?? []) {
      if (event.type !== 'model_request' && event.type !== 'model_response') continue;
      const prefix = `${row.id}:${event.phase}:`;
      requireArchive(rate && validAmount(event.phase) && typeof event.id === 'string' && event.id.startsWith(prefix) &&
        /^[1-9][0-9]*$/u.test(event.id.slice(prefix.length)), 'INVALID_REQUEST_ID');
      const state = phases.get(event.phase) ?? { sequence: 0, input: 0, output: 0 };
      phases.set(event.phase, state);
      if (event.type === 'model_request') {
        requireArchive(!requests.has(event.id) && !state.pending, 'DUPLICATE_METERED_REQUEST');
        const sequence = Number(event.id.slice(prefix.length));
        requireArchive(sequence > state.sequence && sequence <= manifest.limits.requests &&
          validAmount(event.maxTokens) && event.maxTokens > 0 && event.maxTokens <= manifest.limits.output &&
          validAmount(event.inputGuard) && event.inputGuard > 0 &&
          event.inputGuard <= manifest.limits.input - state.input && event.inputGuard + event.maxTokens <= rate.context &&
          event.inputTokens === state.input && event.outputTokens === state.output, 'REQUEST_LIMIT_MISMATCH');
        state.sequence = sequence;
        state.pending = event;
        requests.set(event.id, { event });
        continue;
      }
      requireArchive(state.pending?.id === event.id && !responses.has(event.id), 'METERED_RESPONSE_ORDER_MISMATCH');
      const usage = event.usage;
      const observed = usage ?? event.partialUsage;
      const input = observed?.inputTokens;
      const output = observed?.outputTokens;
      requireArchive((input === undefined || validAmount(input)) && (output === undefined || validAmount(output)) &&
        (!usage || input !== undefined && output !== undefined), 'INVALID_METERED_USAGE');
      const metered = usage ? input * rate.input + output * rate.output : null;
      const violation = input > rate.context || output > state.pending.maxTokens || input + output > rate.context ||
        metered !== null && !validAmount(metered);
      const reserve = state.pending.reserve;
      const expected = validAmount(metered) ? (violation ? Math.max(metered, reserve) : metered) : reserve;
      state.input = usage ? state.input + input : manifest.limits.input;
      state.output += usage ? output : 0;
      requireArchive(event.inputTokens === state.input && event.outputTokens === state.output &&
        (event.error === 'PROVIDER_LIMIT_VIOLATION') === violation &&
        (event.error === 'INPUT_LIMIT_EXCEEDED') === (!violation && !event.usageError && !event.validationError && state.input > manifest.limits.input) &&
        event.amount === expected && event.estimated === (!usage || violation), 'METERED_RESPONSE_LIMIT_MISMATCH');
      responses.set(event.id, { event, violation });
      state.pending = undefined;
    }
  }
  for (const entry of ledger) {
    requireArchive(entry && typeof entry.id === 'string' && validAmount(entry.amount), 'INVALID_BUDGET_ENTRY');
    if (entry.type === 'reserve') {
      requireArchive(!ids.has(entry.id) && !halted && spent + reserved + entry.amount <= cap, 'INVALID_BUDGET_RESERVATION');
      const request = requests.get(entry.id);
      const trial = rows.find(row => entry.id.startsWith(row.id + ':'));
      const rate = manifest.rates?.[trial?.model];
      const dynamic = manifest.version >= 4 && trial?.arm !== 'A' && trial?.ablation !== 'no-context-control';
      const maxTokens = request?.event.maxTokens ?? (dynamic && rate && rate.output > 0 ?
        (entry.amount - rate.context * rate.input) / rate.output : manifest.limits.output);
      requireArchive(rate && trial?.attempted && (request || trial.status === 'interrupted') &&
        validAmount(maxTokens) && maxTokens > 0 && maxTokens <= manifest.limits.output && (dynamic || maxTokens === manifest.limits.output) &&
        entry.amount === rate.context * rate.input + maxTokens * rate.output &&
        (!request || request.event.reserve === entry.amount), 'RESERVATION_TRACE_MISMATCH');
      ids.add(entry.id);
      pending.set(entry.id, entry.amount);
      reserved += entry.amount;
    } else {
      const reserve = pending.get(entry.id);
      const response = responses.get(entry.id);
      requireArchive(entry.type === 'settle' && reserve !== undefined &&
        Boolean(response) && (entry.amount <= reserve || entry.violation === true), 'INVALID_BUDGET_SETTLEMENT');
      const { event, violation } = response;
      requireArchive(event.amount === entry.amount && (entry.violation === true) === violation, 'SETTLEMENT_TRACE_MISMATCH');
      pending.delete(entry.id);
      completed.set(entry.id, entry.amount);
      reserved -= reserve;
      spent += entry.amount;
      halted ||= entry.violation === true;
    if (manifest.formalExecution && unresolvedRemoteCharge(event)) {
      remoteUnresolvedRequests++;
      remoteUnresolvedAmount += entry.amount;
    }
    }
  }
  requireArchive([...requests.keys()].every(id => ids.has(id)) && [...responses].every(([id, { event }]) =>
    requests.has(id) && (completed.has(id) || pending.has(id) &&
      rows.some(row => row.status === 'interrupted' && id.startsWith(`${row.id}:${event.phase}:`)))), 'METERED_REQUEST_NOT_ACCOUNTED');
  const result = { capUsd: usd(cap), spentUsd: usd(spent), unsettledReservationsUsd: usd(reserved),
    unsettledRequests: pending.size, ...(halted ? { halted: true } : {}),
    ...(manifest.formalExecution ? { remoteUnresolvedRequests, remoteUnresolvedIncludedUsd: usd(remoteUnresolvedAmount) } : {}) };
  requireArchive(isDeepStrictEqual(archivedBudget, result), 'ARCHIVE_BUDGET_MISMATCH');
  return { ...result, reservations: ids.size, settlements: completed.size };
}

export async function verifyFormal5History(directory, manifest, rows, ledger, snapshot) {
  const traces = new Map();
  const settled = new Set(ledger.filter(row => row.type === 'settle').map(row => row.id));
  let lastHalt;
  let remoteUnresolvedRequests = 0;
  let remoteUnresolvedAmount = 0;
  let pendingSeen = false;
  for (const row of rows) {
    if (!row.attempted) {
      pendingSeen = true;
      continue;
    }
    requireArchive(!pendingSeen, 'FORMAL5_ATTEMPT_ORDER_MISMATCH');
    const path = join(directory, row.id, 'trace.jsonl');
    const trace = await readRows(path);
    if (row.status === 'recorded') {
      requireArchive(trace.at(-1)?.type === 'trial_end' && digest(await readFile(path)) === row.traceSha256,
        'TRACE_DIGEST_MISMATCH');
    }
    if (trace.length) {
      verifyTrialOptions(trace[0], manifest.researchOptions);
      requireArchive(isDeepStrictEqual(trace[0].job, manifest.jobs.find(job => job.id === row.id)), 'ARCHIVE_JOB_MISMATCH');
    }
    traces.set(row.id, trace);
    for (const event of trace) {
      const code = event.type === 'formal5_halt' ? event.code : formal5StopCode(event);
      if (code && code !== 'RUN_CANCELLED') lastHalt = code;
      if (settled.has(event.id) && unresolvedRemoteCharge(event)) {
        remoteUnresolvedRequests++;
        remoteUnresolvedAmount += event.amount;
      }
    }
  }
  verifyBudget(ledger, manifest, rows, traces, {
    capUsd: usd(snapshot.cap), spentUsd: usd(snapshot.spent), unsettledReservationsUsd: usd(snapshot.reserved),
    unsettledRequests: snapshot.pending, ...(snapshot.halted ? { halted: true } : {}),
    remoteUnresolvedRequests, remoteUnresolvedIncludedUsd: usd(remoteUnresolvedAmount),
  });
  return { lastHalt, remoteUnresolvedRequests };
}

const serialized = value => JSON.parse(JSON.stringify(value));

function verifyResearchOptions(manifest, archive) {
  if (manifest.version !== 5) return undefined;
  let options;
  try {
    options = lockedResearchOptions(manifest, archive.researchOptions, manifest.jobs);
  } catch (error) {
    throw new Error('ARCHIVE_RESEARCH_OPTIONS_MISMATCH', { cause: error });
  }
  const { protocolSha256, ...basis } = manifest.protocol ?? {};
  requireArchive(isDeepStrictEqual(manifest.researchOptions, options) &&
    isDeepStrictEqual(archive.researchOptions, options) && isDeepStrictEqual(basis.researchOptions, options),
  'ARCHIVE_RESEARCH_OPTIONS_MISMATCH');
  requireArchive(protocolSha256 === digest(JSON.stringify(basis)), 'ARCHIVE_PROTOCOL_DIGEST_MISMATCH');
  return options;
}

function verifyTrialOptions(start, options) {
  if (options) requireArchive(start?.type === 'trial_start' && isDeepStrictEqual(start.researchOptions, options),
    'TRIAL_RESEARCH_OPTIONS_MISMATCH');
}

export async function reviewArchive(directory, { tasks, runIsolated, frozenDirectory } = {}) {
  const readJson = async name => JSON.parse(await readFile(join(directory, name), 'utf8'));
  const manifest = await readJson('manifest.json');
  const archive = await readJson('public.json');
  requireArchive([2, 3, 4, 5].includes(manifest.version) && manifest.version === archive.version &&
    manifest.matrix === archive.matrix && JSON.stringify(manifest.protocol) === JSON.stringify(archive.protocol),
  'ARCHIVE_PROTOCOL_MISMATCH');
  const options = verifyResearchOptions(manifest, archive);
  const legacyReceipts = manifest.version === 2;
  const protocol = Math.max(3, manifest.version);
  if (!tasks) {
    const module = frozenDirectory ? pathToFileURL(resolve(frozenDirectory, 'tasks.mjs')).href : './tasks.mjs';
    tasks = await (await import(module)).loadTasks({ protocol });
  }
  requireArchive(digest(JSON.stringify(tasks)) === manifest.protocol?.tasksSha256, 'TASK_DIGEST_MISMATCH');
  const grade = createGrader({ protocol, legacyReceipts, runIsolated });
  const indexed = new Map(tasks.map(task => [task.id, task]));
  if (manifest.formalExecution || archive.formalExecution) {
    const phases = manifest.jobs.reduce((sum, job) => sum + indexed.get(job.task)?.phases.length, 0);
    requireArchive(isDeepStrictEqual(manifest.formalExecution, archive.formalExecution) &&
      isDeepStrictEqual(manifest.limits, limits) && isDeepStrictEqual(archive.limits, limits) &&
      ['runId', 'modelIds', 'rates', 'thinking', 'contextCalibration', 'interventionObservation'].every(key =>
        isDeepStrictEqual(manifest[key], archive[key])) &&
      manifest.freezeSha256 === archive.freezeSha256 &&
      manifest.freezeSha256 === sealFormal5(manifest, manifest.jobs, manifest.budgetNanodollars, phases),
    'FORMAL5_FREEZE_MISMATCH');
  }
  const archiveIds = new Set(archive.rows.map(row => row.id));
  requireArchive(archiveIds.size === archive.rows.length && manifest.jobs.length === archiveIds.size &&
    manifest.jobs.every(job => archiveIds.has(job.id)), 'ARCHIVE_JOBS_MISMATCH');
  const rows = [];
  const samples = [];
  const denials = [];
  const verification = { verifiedTraces: 0, unchangedStrict: 0, unchangedScientific: 0 };
  if (protocol >= 4) verification.unchangedSemantics = 0;
  const differences = [];
  const traces = new Map();
  for (const archived of archive.rows) {
    requireArchive(/^[A-Za-z0-9_-]{1,240}$/u.test(archived.id) && indexed.has(archived.task), 'INVALID_TRIAL_ID');
    const job = manifest.jobs.find(job => job.id === archived.id);
    requireArchive(['task', 'arm', 'model', 'repeat', 'ablation'].every(key => job[key] === archived[key]), 'ARCHIVE_JOB_MISMATCH');
    if (archived.status !== 'recorded') {
      if (legacyReceipts) rows.push(archived);
      else {
        const [row] = await readResults(directory, [job]);
        rows.push(row);
        if (!isDeepStrictEqual(serialized(row), archived)) differences.push({ id: row.id, field: 'status' });
        if (row.status === 'interrupted') {
          const trace = await readRows(join(directory, row.id, 'trace.jsonl'));
          if (trace.length) verifyTrialOptions(trace[0], options);
          traces.set(row.id, trace);
        }
      }
      continue;
    }
    const raw = await readFile(join(directory, archived.id, 'trace.jsonl'));
    requireArchive(digest(raw) === archived.traceSha256, 'TRACE_DIGEST_MISMATCH');
    const trace = raw.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    const start = trace[0];
    const end = trace.at(-1);
    requireArchive(start?.type === 'trial_start' && start.job?.id === archived.id && end?.type === 'trial_end', 'INCOMPLETE_TRIAL_TRACE');
    verifyTrialOptions(start, options);
    traces.set(archived.id, trace);
    const phases = trace.filter(row => row.type === 'phase_end').map(row => row.result);
    // Grade the same pre-grading error state as the live driver.
    const trial = { ...job, phases, protocol, elapsedMs: end.elapsedMs,
      error: trace.find(row => row.type === 'trial_error')?.error };
    trial.score = await grade(indexed.get(job.task), trial);
    const row = { ...publicTrial(trial, raw), attempted: true, status: 'recorded' };
    rows.push(row);
    verification.verifiedTraces++;
    verification.unchangedStrict += Number(archived.passed === row.passed);
    verification.unchangedScientific += Number(archived.benchmark && JSON.stringify(archived.benchmark.science) ===
      JSON.stringify(row.benchmark.science)) || 0;
    if (protocol >= 4) verification.unchangedSemantics += Number(isDeepStrictEqual(archived.benchmark?.semantics, row.benchmark.semantics));
    if (!legacyReceipts) {
      if (!isDeepStrictEqual(serialized(trial.score), end.score)) differences.push({ id: row.id, field: 'trace_score' });
      const { attempted, status, ...standalone } = archived;
      const stored = await readJson(join(archived.id, 'result.json'));
      if (!attempted || status !== 'recorded' || !isDeepStrictEqual(stored, standalone)) differences.push({ id: row.id, field: 'result_archive' });
      const computed = serialized(row);
      for (const field of new Set([...Object.keys(archived), ...Object.keys(computed)])) {
        if (!isDeepStrictEqual(archived[field], computed[field])) differences.push({ id: row.id, field });
      }
      continue;
    }
    const requests = new Map(trace.filter(row => row.type === 'model_request').map(request => [request.id, request]));
    for (const event of trace) {
      if (event.type === 'model_response' && event.usage) {
        const request = requests.get(event.id);
        requireArchive(request, 'MISSING_METERED_REQUEST');
        const { before } = compactContext(request.messages, request.tools, job.model);
        samples.push({ model: job.model, task: job.task, estimate: before.estimate, bytes: before.bytes,
          oldGuard: request.inputGuard, actual: event.usage.inputTokens });
      } else if (event.type === 'model_blocked' && event.code === 'INPUT_LIMIT') {
        const compacted = compactContext(event.messages, event.tools, job.model, { enabled: job.arm !== 'A' });
        denials.push({ before: compacted.before.estimate, after: compacted.after.estimate,
          references: compacted.sources.length, remaining: manifest.limits.input - event.inputTokens });
      }
    }
  }
  const summary = summarize(rows, legacyReceipts ? [] : (archive.references ?? []));
  if (!legacyReceipts && !isDeepStrictEqual(serialized(summary), archive.summary)) differences.push({ field: 'summary' });
  const budget = legacyReceipts ? null : verifyBudget(await readRows(join(directory, 'budget.jsonl')), manifest, rows, traces, archive.budget);
  return {
    version: protocol, sourceVersion: manifest.version, matrix: manifest.matrix,
    verification: { ...verification, unchangedScientific: legacyReceipts ? null : verification.unchangedScientific },
    calibration: legacyReceipts ? calibrationReport(samples, denials) : null,
    budget, differences, summary,
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [, , directory, frozenDirectory, ...extra] = process.argv;
    requireArchive(directory && !extra.length, '用法：node evaluations/e2e/review.mjs ARCHIVE_DIRECTORY [FROZEN_E2E_DIRECTORY]');
    const result = await reviewArchive(directory, { frozenDirectory });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    if (result.differences.length) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 2;
  }
}
