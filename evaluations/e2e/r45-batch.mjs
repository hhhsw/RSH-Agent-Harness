import { lstat, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { digest, makeJournal, writeJson } from './driver.mjs';
import { openR45Ledger, r45Check, strictRows } from './r45-ledger.mjs';

const raw = async path => {
  try { return await readFile(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
};
const requestCost = (usage, rates) => usage.inputTokens * rates.input + usage.outputTokens * rates.output;

function offlineScript({ job, script, ledger }) {
  let call;
  return {
    budget: {
      async reserve(id, amount) {
        await ledger.reserve(id, amount);
        const { phase, round } = ledger.records.get(id);
        call = { id, phase, round };
      },
      settle: ledger.settle,
      snapshot: ledger.snapshot,
    },
    async transport({ messages, tools, maxTokens, signal }) {
      signal.throwIfAborted();
      r45Check(call && !ledger.records.get(call.id).dispatched, 'R45_SCRIPT_OUTSIDE_RESERVATION');
      await ledger.dispatch(call.id);
      const step = await script({ task: job.task, protocol: job.protocol, repeat: job.repeat, phase: call.phase,
        round: call.round - 1, messages, tools, maxTokens });
      r45Check(typeof step === 'string' || (Array.isArray(step) && step.length > 0), 'INVALID_R45_SCRIPT_STEP');
      const toolCalls = Array.isArray(step) ? step.map(({ name, arguments: args }, i) => {
        r45Check(tools.some(item => item.function.name === name) && args && typeof args === 'object' && !Array.isArray(args),
          'R45_SCRIPT_TOOL_UNAVAILABLE');
        return { id: `${call.id.replaceAll(':', '-')}-${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) } };
      }) : undefined;
      const message = { role: 'assistant', content: toolCalls ? null : step, ...(toolCalls && { tool_calls: toolCalls }) };
      const output = Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(message)) / 4));
      const tooLong = output > maxTokens;
      return {
        choices: [{ finish_reason: tooLong ? 'length' : toolCalls ? 'tool_calls' : 'stop',
          message: tooLong ? { role: 'assistant', content: 'Scripted response reached the output limit.' } : message }],
        usage: { prompt_tokens: Math.ceil(Buffer.byteLength(JSON.stringify({ messages, tools })) / 4),
          completion_tokens: Math.min(maxTokens, output) },
      };
    },
  };
}

const ledgerDigest = records => digest(JSON.stringify(records));

function readBatch(rows, jobs) {
  const trialStates = new Map();
  for (const row of rows) {
    const active = trialStates.get(row.id);
    if (row.type === 'start') {
      r45Check(!active && jobs[trialStates.size]?.id === row.id &&
        [...trialStates.values()].every(item => item.type !== 'start'), 'INVALID_R45_BATCH_ORDER');
    } else {
      r45Check(active?.type === 'start' && ['recorded', 'interrupted'].includes(row.type), 'INVALID_R45_BATCH_STATE');
    }
    trialStates.set(row.id, row);
  }
  return trialStates;
}

async function trialEvidence(directory, job, ledger, rates, reconcile) {
  const trial = join(directory, job.id);
  const tracePath = join(trial, 'trace.jsonl');
  const traceRaw = await raw(tracePath);
  const resultRaw = await raw(join(trial, 'result.json'));
  const trace = await strictRows(tracePath);
  const result = resultRaw ? JSON.parse(resultRaw) : null;
  const requestIds = new Set();
  const responseIds = new Set();
  const uncommittedResponses = [];
  const starts = [];
  const ends = [];
  for (const row of trace) {
    if (row.type === 'phase_start') starts.push(row);
    if (row.type === 'phase_end') ends.push(row);
    if (!['model_request', 'model_response'].includes(row.type)) continue;
    const record = ledger.records.get(row.id);
    r45Check(record?.jobId === job.id && row.phase === record.phase, 'R45_TRACE_REQUEST_DRIFT');
    if (row.type === 'model_request') {
      r45Check(record.reserve === row.reserve && !requestIds.has(row.id), 'R45_TRACE_RESERVE_DRIFT');
      requestIds.add(row.id);
    } else {
      r45Check(requestIds.has(row.id) && !responseIds.has(row.id) &&
        record.dispatched === row.intervention?.transportStarted, 'R45_TRACE_DISPATCH_DRIFT');
      const amount = row.usage ? requestCost(row.usage, rates) : record.reserve;
      r45Check(row.amount === amount && amount <= record.reserve && record.reconciliation !== 'conservative-reservation' &&
        (record.settlement === undefined || record.settlement === row.amount), 'R45_TRACE_SETTLE_DRIFT');
      if (record.settlement === undefined) uncommittedResponses.push([row.id, amount]);
      responseIds.add(row.id);
    }
  }
  const pendingForJob = [...ledger.records].filter(([, item]) => item.jobId === job.id);
  r45Check(pendingForJob.every(([id, item]) => responseIds.has(id) ||
    (!result && (item.settlement === undefined || item.reconciliation === 'conservative-reservation'))), 'R45_LEDGER_TRACE_DRIFT');
  r45Check(starts.length <= job.phases && ends.length <= starts.length &&
    starts.every((row, i) => row.phase === i) && ends.every((row, i) => row.phase === i && row.result.phase === i), 'R45_PHASE_ORDER_DRIFT');
  if (trace.length) r45Check(trace[0].type === 'trial_start' && isDeepStrictEqual(trace[0].job, job), 'R45_TRACE_JOB_DRIFT');
  if (result) {
    r45Check(traceRaw && result.traceSha256 === digest(traceRaw) && result.id === job.id && result.task === job.task &&
      result.arm === job.arm && result.repeat === job.repeat && result.model === job.model &&
      trace.at(-1)?.type === 'trial_end' && result.passed === (trace.at(-1)?.score?.passed ?? null) &&
      result.phases.length === ends.length &&
      result.modelRequests === requestIds.size &&
      pendingForJob.every(([, item]) => item.settlement !== undefined) &&
      Math.round(result.costUsd * 1e9) === pendingForJob.reduce((sum, [, item]) => sum + item.settlement, 0),
    'R45_NATIVE_RESULT_DRIFT');
  }

  if (reconcile) {
    for (const [id, amount] of uncommittedResponses) await ledger.reconcile(id, amount, 'trace-response');
  }
  const reasons = [...new Set([
    ...(result?.errors ?? []), ...ends.map(row => row.result.error).filter(Boolean),
    ...trace.filter(row => row.type === 'trial_error' || row.type === 'grading_error').map(row => row.error),
  ])];
  return { result, starts, ends, traceSha256: traceRaw ? digest(traceRaw) : null,
    nativeResultSha256: resultRaw ? digest(resultRaw) : null, reasons, pendingForJob };
}

function summarizeJob(job, evidence, terminal) {
  const { result, starts, ends, traceSha256, nativeResultSha256, reasons } = evidence;
  const missingReasons = {
    interrupted: 'INTERRUPTED_UNKNOWN', active: 'RECONCILIATION_REQUIRED', recorded: 'NATIVE_PHASE_MISSING', SPEND_LIMIT: 'SPEND_LIMIT',
  };
  const missingReason = terminal === 'interrupted' || terminal === 'active'
    ? missingReasons[terminal]
    : reasons.at(-1) ?? missingReasons[terminal] ?? 'NOT_DISPATCHED';
  return { ...job, status: terminal, traceSha256, nativeResultSha256, nativePassed: result?.passed ?? null,
    errors: [...reasons, ...(terminal === 'interrupted' ? [missingReason] : [])],
    phaseCoverage: Array.from({ length: job.phases }, (_, phase) => ({
      phase, started: Boolean(starts[phase]), recorded: Boolean(ends[phase]), pid: starts[phase]?.pid,
      status: ends[phase]?.result.status ?? 'missing', error: ends[phase]?.result.error ?? (!ends[phase] ? missingReason : null),
      restarted: starts[phase]?.restart, faultPlanned: starts[phase]?.fault,
      faultObserved: ends[phase]?.result.events.some(event => event.error === 'injected transient script failure') ?? false,
    })) };
}

export async function executeOfflineBatch({ directory, manifest, sideFor, script, mode = 'run', signal }) {
  r45Check(['run', 'review', 'reconcile'].includes(mode), 'INVALID_R45_MODE');
  if (mode === 'run') await mkdir(directory, { mode: 0o700, recursive: true });
  const location = await lstat(directory);
  r45Check(location.isDirectory() && !location.isSymbolicLink() && (location.mode & 0o077) === 0, 'R45_PRIVATE_DIRECTORY_REQUIRED');
  if (mode === 'review') return readBatchEvidence({ directory, manifest, mode });
  const lock = new DatabaseSync(join(directory, 'run-lock.sqlite'));
  try {
    try { lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE'); }
    catch (error) { throw new Error('R45_RUN_LOCKED', { cause: error }); }
    return await readBatchEvidence({ directory, manifest, sideFor, script, mode, signal });
  } finally { lock.close(); }
}

async function readBatchEvidence({ directory, manifest, sideFor, script, mode, signal }) {
  const manifestPath = join(directory, 'manifest.json');
  const ledgerPath = join(directory, 'budget.jsonl');
  const batchPath = join(directory, 'batch.jsonl');
  const { jobs, capNanodollars } = manifest;
  const stored = await raw(manifestPath);
  if (stored) r45Check(isDeepStrictEqual(JSON.parse(stored), manifest), 'R45_MANIFEST_DRIFT');
  else {
    r45Check(mode === 'run' && !(await raw(ledgerPath)) && !(await raw(batchPath)), 'R45_MANIFEST_MISSING');
    await writeJson(manifestPath, manifest);
  }
  const reviewJournals = mode === 'review' ? await Promise.all([raw(ledgerPath), raw(batchPath)]) : null;
  const ledger = await openR45Ledger(ledgerPath, jobs, capNanodollars);
  const batch = makeJournal(batchPath);
  const states = readBatch(await strictRows(batchPath), jobs);
  const rows = [];

  for (const job of jobs) {
    const state = states.get(job.id);
    const { rates } = manifest;
    const evidence = await trialEvidence(directory, job, ledger, rates[job.model], mode === 'reconcile' && state?.type === 'start');
    const { result, traceSha256, nativeResultSha256, pendingForJob } = evidence;
    if (!state) {
      r45Check(!(traceSha256 || result || pendingForJob.length || await raw(join(directory, job.id, 'attempt'))), 'R45_UNSCHEDULED_EVIDENCE');
    } else if (state.type === 'recorded') {
      r45Check(result && state.traceSha256 === traceSha256 && state.nativeResultSha256 === nativeResultSha256,
        'R45_RECORDED_EVIDENCE_MISSING_OR_CHANGED');
    } else if (state.type === 'interrupted') {
      r45Check(!result && state.traceSha256 === traceSha256 &&
        pendingForJob.every(([, item]) => item.settlement !== undefined) &&
        state.ledgerSha256 === ledgerDigest(pendingForJob), 'R45_INTERRUPTED_EVIDENCE_CHANGED');
    }
    if (state?.type !== 'start') {
      rows.push(state ? summarizeJob(job, evidence, state.type) : null);
      continue;
    }
    if (result && mode !== 'review') {
      const row = { type: 'recorded', id: job.id, traceSha256, nativeResultSha256 };
      await batch.append(row);
      rows.push(summarizeJob(job, evidence, row.type));
    } else if (mode === 'reconcile') {
      for (const [id, item] of pendingForJob) {
        if (item.settlement === undefined) await ledger.reconcile(id, item.reserve, 'conservative-reservation');
      }
      await batch.append({ type: 'interrupted', id: job.id, traceSha256,
        ledgerSha256: ledgerDigest(pendingForJob) });
      rows.push(summarizeJob(job, evidence, 'interrupted'));
    } else {
      r45Check(mode === 'review', 'R45_RECONCILIATION_REQUIRED');
      rows.push(summarizeJob(job, evidence, 'active'));
    }
  }

  for (const [i, job] of jobs.entries()) {
    if (rows[i] || mode !== 'run' || signal?.aborted || rows.some(row => row?.errors.includes('SPEND_LIMIT'))) continue;
    const side = sideFor(job);
    await batch.append({ type: 'start', id: job.id });
    const { budget, transport } = offlineScript({ job, ledger, script });
    await side.runTrial({ job, directory: join(directory, job.id), task: side.tasks.find(task => task.id === job.task),
      rates: manifest.rates[job.model], budget, transport, grade: side.grade, protocol: job.protocol, signal });
    const evidence = await trialEvidence(directory, job, ledger, manifest.rates[job.model], false);
    r45Check(evidence.result, 'R45_RECONCILIATION_REQUIRED');
    await batch.append({ type: 'recorded', id: job.id, traceSha256: evidence.traceSha256,
      nativeResultSha256: evidence.nativeResultSha256 });
    rows[i] = summarizeJob(job, evidence, 'recorded');
  }

  const missingStatus = rows.some(row => row?.errors.includes('SPEND_LIMIT')) ? 'SPEND_LIMIT' : 'NOT_DISPATCHED';
  const results = rows.map((row, i) => row ?? summarizeJob(jobs[i], { starts: [], ends: [], reasons: [] }, missingStatus));
  const coverage = results.flatMap(row => row.phaseCoverage);
  const budget = ledger.snapshot();
  const summary = {
    mode: 'offline-scripted', planned: jobs.length, scheduled: results.filter(row => ['recorded', 'interrupted', 'active'].includes(row.status)).length,
    recorded: results.filter(row => row.status === 'recorded').length,
    pairsRecorded: [...new Set(jobs.map(job => job.pair))].filter(pair =>
      results.filter(row => row.pair === pair && row.status === 'recorded').length === 2).length,
    nativePassed: results.filter(row => row.nativePassed === true).length,
    phasesPlanned: coverage.length, phasesStarted: coverage.filter(row => row.started).length, phasesRecorded: coverage.filter(row => row.recorded).length,
    budget, externalRequests: 0, actualCostUsd: 0, rows: results,
  };
  if (reviewJournals) {
    const finalJournals = await Promise.all([raw(ledgerPath), raw(batchPath)]);
    r45Check(isDeepStrictEqual(reviewJournals, finalJournals), 'R45_REVIEW_CHANGED_DURING_READ');
  } else await writeJson(join(directory, 'summary.json'), summary);
  return summary;
}
