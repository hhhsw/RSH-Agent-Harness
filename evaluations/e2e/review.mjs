import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { compactContext, contextCalibration } from './context.mjs';
import { digest, publicTrial, readRows } from './driver.mjs';
import { createGrader } from './grader.mjs';
import { usd } from './provider.mjs';
import { readResults, summarize } from './summary.mjs';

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

function verifyBudget(ledger, manifest, rows, traces, archivedBudget) {
  const pending = new Map();
  const completed = new Map();
  const ids = new Set();
  let spent = 0;
  let reserved = 0;
  let halted = false;
  const cap = manifest.budgetNanodollars;
  const validAmount = value => Number.isSafeInteger(value) && value >= 0;
  requireArchive(validAmount(cap) && cap > 0, 'INVALID_BUDGET_CAP');
  const requests = new Map();
  const responses = new Map();
  for (const row of rows) {
    for (const event of traces.get(row.id) ?? []) {
      if (event.type !== 'model_request' && event.type !== 'model_response') continue;
      const prefix = `${row.id}:${event.phase}:`;
      requireArchive(typeof event.id === 'string' && event.id.startsWith(prefix) &&
        /^[1-9][0-9]*$/u.test(event.id.slice(prefix.length)), 'INVALID_REQUEST_ID');
      const index = event.type === 'model_request' ? requests : responses;
      requireArchive(!index.has(event.id), 'DUPLICATE_METERED_REQUEST');
      index.set(event.id, { event, model: row.model });
    }
  }
  for (const entry of ledger) {
    requireArchive(entry && typeof entry.id === 'string' && validAmount(entry.amount), 'INVALID_BUDGET_ENTRY');
    if (entry.type === 'reserve') {
      requireArchive(!ids.has(entry.id) && !halted && spent + reserved + entry.amount <= cap, 'INVALID_BUDGET_RESERVATION');
      const request = requests.get(entry.id);
      const trial = rows.find(row => entry.id.startsWith(row.id + ':'));
      const rate = manifest.rates?.[trial?.model];
      requireArchive(rate && trial?.attempted && (request || trial.status === 'interrupted') &&
        entry.amount === rate.context * rate.input + manifest.limits.output * rate.output &&
        (!request || request.event.reserve === entry.amount && request.event.maxTokens === manifest.limits.output), 'RESERVATION_TRACE_MISMATCH');
      ids.add(entry.id);
      pending.set(entry.id, entry.amount);
      reserved += entry.amount;
    } else {
      const reserve = pending.get(entry.id);
      const response = responses.get(entry.id);
      requireArchive(entry.type === 'settle' && reserve !== undefined &&
        Boolean(response) && (entry.amount <= reserve || entry.violation === true), 'INVALID_BUDGET_SETTLEMENT');
      const { event, model } = response;
      const rate = manifest.rates[model];
      const metered = event.usage ? event.usage.inputTokens * rate.input + event.usage.outputTokens * rate.output : null;
      const expected = entry.violation === true ? Math.max(metered ?? 0, reserve) : metered ?? reserve;
      requireArchive(event.amount === entry.amount && expected === entry.amount &&
        event.estimated === (!event.usage || entry.violation === true) &&
        (entry.violation === true) === (event.error === 'PROVIDER_LIMIT_VIOLATION'), 'SETTLEMENT_TRACE_MISMATCH');
      pending.delete(entry.id);
      completed.set(entry.id, entry.amount);
      reserved -= reserve;
      spent += entry.amount;
      halted ||= entry.violation === true;
    }
  }
  requireArchive([...requests.keys()].every(id => ids.has(id)) && [...responses].every(([id, { event }]) =>
    requests.has(id) && (completed.has(id) || pending.has(id) &&
      rows.some(row => row.status === 'interrupted' && id.startsWith(`${row.id}:${event.phase}:`)))), 'METERED_REQUEST_NOT_ACCOUNTED');
  const result = { capUsd: usd(cap), spentUsd: usd(spent), unsettledReservationsUsd: usd(reserved),
    unsettledRequests: pending.size, ...(halted ? { halted: true } : {}) };
  requireArchive(isDeepStrictEqual(archivedBudget, result), 'ARCHIVE_BUDGET_MISMATCH');
  return { ...result, reservations: ids.size, settlements: completed.size };
}

const serialized = value => JSON.parse(JSON.stringify(value));

export async function reviewArchive(directory, { tasks, runIsolated, frozenDirectory } = {}) {
  const readJson = async name => JSON.parse(await readFile(join(directory, name), 'utf8'));
  const manifest = await readJson('manifest.json');
  const archive = await readJson('public.json');
  requireArchive([2, 3].includes(manifest.version) && manifest.version === archive.version &&
    manifest.matrix === archive.matrix && JSON.stringify(manifest.protocol) === JSON.stringify(archive.protocol),
  'ARCHIVE_PROTOCOL_MISMATCH');
  const legacyReceipts = manifest.version === 2;
  if (!tasks) {
    const module = frozenDirectory ? pathToFileURL(resolve(frozenDirectory, 'tasks.mjs')).href : './tasks.mjs';
    tasks = await (await import(module)).loadTasks();
  }
  requireArchive(digest(JSON.stringify(tasks)) === manifest.protocol?.tasksSha256, 'TASK_DIGEST_MISMATCH');
  const grade = createGrader({ protocol: 3, legacyReceipts, runIsolated });
  const indexed = new Map(tasks.map(task => [task.id, task]));
  const archiveIds = new Set(archive.rows.map(row => row.id));
  requireArchive(archiveIds.size === archive.rows.length && manifest.jobs.length === archiveIds.size &&
    manifest.jobs.every(job => archiveIds.has(job.id)), 'ARCHIVE_JOBS_MISMATCH');
  const rows = [];
  const samples = [];
  const denials = [];
  const verification = { verifiedTraces: 0, unchangedStrict: 0, unchangedScientific: 0 };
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
        if (row.status === 'interrupted') traces.set(row.id, await readRows(join(directory, row.id, 'trace.jsonl')));
      }
      continue;
    }
    const raw = await readFile(join(directory, archived.id, 'trace.jsonl'));
    requireArchive(digest(raw) === archived.traceSha256, 'TRACE_DIGEST_MISMATCH');
    const trace = raw.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    const start = trace[0];
    const end = trace.at(-1);
    requireArchive(start?.type === 'trial_start' && start.job?.id === archived.id && end?.type === 'trial_end', 'INCOMPLETE_TRIAL_TRACE');
    traces.set(archived.id, trace);
    const phases = trace.filter(row => row.type === 'phase_end').map(row => row.result);
    // Grade the same pre-grading error state as the live driver.
    const trial = { ...job, phases, protocol: 3, elapsedMs: end.elapsedMs,
      error: trace.find(row => row.type === 'trial_error')?.error };
    trial.score = await grade(indexed.get(job.task), trial);
    const row = { ...publicTrial(trial, raw), attempted: true, status: 'recorded' };
    rows.push(row);
    verification.verifiedTraces++;
    verification.unchangedStrict += Number(archived.passed === row.passed);
    verification.unchangedScientific += Number(archived.benchmark && JSON.stringify(archived.benchmark.science) ===
      JSON.stringify(row.benchmark.science)) || 0;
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
    version: 3, sourceVersion: manifest.version, matrix: manifest.matrix,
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
