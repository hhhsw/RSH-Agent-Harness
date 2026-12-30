import { lstat, mkdir, open, readFile, readdir, realpath, rename } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { digest, makeJournal } from './driver.mjs';
import { deepseekModels, ExperimentError, phaseCompleter, responseMetadata, usageLimitExceeded } from './provider.mjs';
import { openR45Ledger, r45Check, strictRows } from './r45-ledger.mjs';
import { r46LoopbackTransport } from './r46-loopback-transport.mjs';
import { scheduleTrials } from './trial-scheduler.mjs';

const modeName = 'local-transport-simulation';
const model = 'deepseek-flash';
const rates = deepseekModels[model];
const haltErrors = new Set(['USAGE_MISSING', 'INVALID_USAGE', 'PROVIDER_LIMIT_VIOLATION', 'R46_HALT_JOURNAL_FAILED']);
const terminalStatuses = new Set(['completed', 'failed', 'interrupted']);
const parse = value => JSON.parse(value.toString('utf8'));
const bounded = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

async function privateEntry(path, directory) {
  const info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
  const rightType = directory ? info?.isDirectory() : info?.isFile() && info.nlink === 1;
  r45Check(!info || rightType && (info.mode & 0o077) === 0 && info.uid === process.getuid(), 'R46_PRIVATE_OUTPUT_REQUIRED');
  return info;
}

async function raw(path) {
  return await privateEntry(path, false) ? readFile(path) : null;
}

async function syncPath(path, flags = 'r') {
  const file = await open(path, flags, 0o600);
  try { await file.sync(); }
  finally { await file.close(); }
}

// Pre-create journal inodes before the first write, then persist their directory entries.
async function prepareJournals(directory, paths) {
  for (const path of paths) await syncPath(path, 'a');
  await syncPath(directory);
}

async function durableJson(path, value) {
  const staging = path + '.' + process.pid + '.tmp';
  const file = await open(staging, 'wx', 0o600);
  try {
    await file.writeFile(JSON.stringify(value, null, 2) + '\n');
    await file.sync();
  } finally { await file.close(); }
  await rename(staging, path);
  await syncPath(dirname(path));
}

function sealedPlan(plan, sides) {
  r45Check(exactKeys(plan, ['version', 'port', 'timeoutMs', 'capNanodollars', 'concurrency', 'jobs']) && plan.version === 1 &&
    bounded(plan.port, 1, 65_535) && bounded(plan.timeoutMs, 1, 60_000) && bounded(plan.capNanodollars, 1, 1_500_000_000) &&
    bounded(plan.concurrency, 1, 4) && Array.isArray(plan.jobs) && bounded(plan.jobs.length, 1, 36), 'INVALID_R46_PLAN');
  const ids = new Set();
  const jobs = plan.jobs.map(job => {
    r45Check((job?.kind === 'probe' ? exactKeys(job, ['id', 'kind']) :
      exactKeys(job, ['id', 'kind', 'protocol', 'task', 'repeat']) && job.kind === 'trial') &&
      typeof job.id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/u.test(job.id) && !ids.has(job.id), 'INVALID_R46_JOB');
    ids.add(job.id);
    if (job.kind === 'probe') return { ...job, phases: 1 };
    const side = sides?.[job.protocol];
    const task = side?.tasks?.find(item => item.id === job.task);
    r45Check([4, 5].includes(job.protocol) && /^T(?:0[1-9]|1[0-8])$/u.test(job.task) && bounded(job.repeat, 1, 3) &&
      typeof side?.runTrial === 'function' && typeof side?.grade === 'function' &&
      /^[a-f0-9]{64}$/u.test(side.binding ?? '') && bounded(task?.phases?.length, 1, 10) &&
      isDeepStrictEqual(side.rates?.[model], rates), 'INVALID_R46_TRIAL_SIDE');
    return { ...job, model, arm: 'B', phases: task.phases.length, sideSha256: side.binding, taskSha256: digest(JSON.stringify(task)) };
  });
  return { ...plan, mode: modeName, jobs, rates };
}

function rolledUp(rows, jobs) {
  const states = new Map();
  const ids = new Set(jobs.map(job => job.id));
  let usageHalt = false;
  for (const row of rows) {
    if (row.type === 'usage-halt') {
      r45Check(!usageHalt && exactKeys(row, ['type']), 'INVALID_R46_BATCH');
      usageHalt = true;
      continue;
    }
    const prior = states.get(row.id);
    r45Check(ids.has(row.id) && (row.type === 'start' ? !prior && exactKeys(row, ['type', 'id']) :
      prior?.type === 'start' && row.type === 'end' && terminalStatuses.has(row.status) &&
      exactKeys(row, ['type', 'id', 'status', 'traceSha256', 'resultSha256', 'ledgerSha256'])), 'INVALID_R46_BATCH');
    states.set(row.id, row);
  }
  return { states, usageHalt };
}

function settlement(row, request) {
  const reservation = request.reserve;
  const usage = row.usage;
  const actual = usage && usage.inputTokens * rates.input + usage.outputTokens * rates.output;
  const violation = row.error === 'PROVIDER_LIMIT_VIOLATION';
  const amount = violation || !usage ? reservation :
    bounded(usage.inputTokens, 1, rates.context) && bounded(usage.outputTokens, 0, request.maxTokens) ? actual : NaN;
  r45Check(bounded(amount, 0, reservation) && (violation ? row.amount >= reservation && row.estimated === true :
    row.amount === amount && row.estimated === !usage), 'R46_METERING_DRIFT');
  return amount;
}

async function evidence(directory, job, state, ledger) {
  const unit = join(directory, job.id);
  const unitInfo = await privateEntry(unit, true);
  const tracePath = join(unit, 'trace.jsonl');
  const resultPath = join(unit, 'result.json');
  const [traceRaw, resultRaw] = await Promise.all([raw(tracePath), raw(resultPath)]);
  const trace = traceRaw ? await strictRows(tracePath) : [];
  const result = resultRaw ? parse(resultRaw) : null;
  const records = [...ledger.records].filter(([, record]) => record.jobId === job.id);
  r45Check(state || !unitInfo && records.length === 0, 'R46_UNSCHEDULED_EVIDENCE');
  r45Check(!records.length || traceRaw, 'R46_TRACE_MISSING');
  const requests = new Map();
  const responses = new Map();
  for (const row of trace) {
    if (!['model_request', 'model_response'].includes(row.type)) continue;
    const record = ledger.records.get(row.id);
    r45Check(record?.jobId === job.id && row.phase === record.phase, 'R46_REQUEST_DRIFT');
    if (row.type === 'model_request') {
      r45Check(!requests.has(row.id) && bounded(row.maxTokens, 1, 4096) && row.reserve === record.reserve &&
        row.reserve === rates.context * rates.input + rates.output * row.maxTokens, 'R46_RESERVE_DRIFT');
      requests.set(row.id, row);
    } else {
      r45Check(requests.has(row.id) && !responses.has(row.id) &&
        (!record.dispatched || row.intervention?.transportStarted === true), 'R46_DISPATCH_DRIFT');
      const amount = settlement(row, requests.get(row.id));
      r45Check((record.settlement === undefined || record.settlement === amount) &&
        record.reconciliation !== 'conservative-reservation', 'R46_SETTLEMENT_DRIFT');
      responses.set(row.id, { row, amount });
    }
  }
  r45Check(records.every(([id, record]) => !record.dispatched || requests.has(id)), 'R46_REQUEST_TRACE_MISSING');
  const traceSha256 = traceRaw ? digest(traceRaw) : null;
  const resultSha256 = resultRaw ? digest(resultRaw) : null;
  const pendingWithoutResponse = ([id, record]) => !responses.has(id) && record.settlement !== undefined &&
    (record.dispatched ? record.reconciliation !== 'conservative-reservation' : record.settlement !== 0);
  r45Check(!records.some(pendingWithoutResponse), 'R46_SETTLEMENT_DRIFT');
  if (result) {
    r45Check(result.id === job.id && result.traceSha256 === traceSha256 &&
      records.every(([id, record]) => responses.has(id) && record.settlement !== undefined) &&
      (job.kind === 'probe' || result.task === job.task && result.arm === job.arm && result.repeat === job.repeat &&
        result.model === job.model && trace[0]?.type === 'trial_start' && isDeepStrictEqual(trace[0].job, job) &&
        trace.at(-1)?.type === 'trial_end' && result.passed === (trace.at(-1).score?.passed ?? null) &&
        result.modelRequests === requests.size &&
        Math.round(result.costUsd * 1e9) === [...responses.values()].reduce((sum, { row }) => sum + row.amount, 0)),
    'R46_RESULT_DRIFT');
  }
  if (state?.type === 'end') {
    r45Check(state.traceSha256 === traceSha256 && state.resultSha256 === resultSha256 &&
      state.ledgerSha256 === digest(JSON.stringify(records)) &&
      state.status === (result ? result.passed ? 'completed' : 'failed' : 'interrupted') &&
      records.every(([, record]) => record.settlement !== undefined), 'R46_TERMINAL_DRIFT');
  }
  return { traceSha256, resultSha256, result, records, responses };
}

async function probe({ job, directory, budget, transport, signal }) {
  const tracePath = join(directory, 'trace.jsonl');
  const journal = makeJournal(tracePath);
  const complete = phaseCompleter({ key: `${job.id}:0`, rates, budget, transport, signal, observeInterventions: true,
    trace: row => journal.append({ phase: 0, ...row }) });
  let error;
  try {
    const result = await complete({ messages: [{ role: 'user', content: 'Reply to this synthetic transport probe.' }],
      tools: [], purpose: 'main' });
    if (result.finish === 'length') error = 'MODEL_TRUNCATED';
    else if (!result.message.content?.trim()) error = 'MODEL_EMPTY';
  } catch (failure) {
    error = failure instanceof ExperimentError ? failure.code : failure?.code;
    if (typeof error !== 'string' || error.startsWith('BUDGET_') || error.startsWith('INVALID_R45_')) throw failure;
  }
  await durableJson(join(directory, 'result.json'), { id: job.id, passed: !error, errors: error ? [error] : [],
    traceSha256: digest(await readFile(tracePath)) });
}

function unitConnection(job, directory, ledger, send, shouldHalt, halt) {
  let id;
  let attemptSynced = job.kind === 'probe';
  return {
    budget: {
      async reserve(next, amount) {
        if (shouldHalt()) throw new ExperimentError('R46_USAGE_HALT');
        r45Check(!id && next.startsWith(job.id + ':'), 'R46_REQUEST_OUTSIDE_TRIAL');
        await ledger.reserve(next, amount);
        id = next;
      },
      async settle(key, amount, violation) {
        const record = ledger.records.get(key);
        r45Check(id === key && record, 'R46_SETTLEMENT_OUTSIDE_TRIAL');
        if (violation) await halt();
        await ledger.settle(key, violation ? record.reserve : amount);
        id = undefined;
        if (violation) throw new ExperimentError('PROVIDER_LIMIT_VIOLATION');
      },
      snapshot: ledger.snapshot,
    },
    async transport(input) {
      if (shouldHalt()) throw new ExperimentError('R46_USAGE_HALT');
      input.signal?.throwIfAborted();
      r45Check(id, 'R46_REQUEST_OUTSIDE_RESERVATION');
      if (!attemptSynced) {
        r45Check(await privateEntry(join(directory, 'attempt'), false), 'R46_ATTEMPT_MISSING');
        await syncPath(directory);
        attemptSynced = true;
      }
      if (shouldHalt()) throw new ExperimentError('R46_USAGE_HALT');
      await ledger.dispatch(id);
      if (shouldHalt()) throw new ExperimentError('R46_USAGE_HALT');
      input.signal?.throwIfAborted();
      const response = await send({ ...input, id });
      const metadata = responseMetadata(response);
      if (!metadata.usage || usageLimitExceeded(metadata, rates, input.maxTokens, job.kind === 'trial')) {
        try { await halt(); }
        catch { throw new ExperimentError('R46_HALT_JOURNAL_FAILED'); }
      }
      return response;
    },
  };
}

async function runLocked({ action, directory, manifest, manifestBytes, sides, signal }) {
  const ledgerPath = join(directory, 'budget.jsonl');
  const batchPath = join(directory, 'batch.jsonl');
  const ledgerInfo = await privateEntry(ledgerPath, false);
  const batchInfo = await privateEntry(batchPath, false);
  if (!manifestBytes) {
    r45Check(action === 'run' && !ledgerInfo?.size && !batchInfo?.size, 'R46_BOOTSTRAP_DRIFT');
    await syncPath(dirname(directory));
    await prepareJournals(directory, [ledgerPath, batchPath]);
    await durableJson(join(directory, 'manifest.json'), manifest);
  } else r45Check(ledgerInfo && batchInfo, 'R46_JOURNAL_MISSING');
  const ledger = await openR45Ledger(ledgerPath, manifest.jobs, manifest.capNanodollars);
  const journal = makeJournal(batchPath);
  const { states, usageHalt } = rolledUp(await strictRows(batchPath), manifest.jobs);
  const rows = new Map();
  let halted = usageHalt;
  let haltRecorded;
  const shouldHalt = () => halted;
  function halt() {
    halted = true;
    if (!usageHalt) haltRecorded ??= journal.append({ type: 'usage-halt' });
    return haltRecorded;
  }

  async function summarize(job, state) {
    const { traceSha256, resultSha256, result, records, responses } = await evidence(directory, job, state, ledger);
    const errors = [...new Set([...(result?.errors ?? []), ...[...responses.values()].map(({ row }) => row.error).filter(Boolean)])];
    if (errors.some(error => haltErrors.has(error))) {
      if (action === 'review') halted = true;
      else await halt();
    }
    let status = state?.status ?? (state ? 'active' : 'not-dispatched');
    if (state?.type === 'start' && (action === 'reconcile' || result && action === 'run')) {
      if (result) {
        const unit = join(directory, job.id);
        await syncPath(join(unit, 'result.json'));
        await syncPath(unit);
      }
      for (const [id, item] of records) {
        if (item.settlement !== undefined) continue;
        if (responses.has(id)) await ledger.reconcile(id, responses.get(id).amount, 'trace-response');
        else if (item.dispatched) await ledger.reconcile(id, item.reserve, 'conservative-reservation');
        else await ledger.settle(id, 0);
      }
      status = result ? result.passed ? 'completed' : 'failed' : 'interrupted';
      await journal.append({ type: 'end', id: job.id, status, traceSha256, resultSha256,
        ledgerSha256: digest(JSON.stringify(records)) });
    }
    rows.set(job.id, { id: job.id, status, errors: status === 'interrupted' ? [...errors, 'INTERRUPTED_UNKNOWN'] : errors,
      traceSha256, resultSha256 });
  }

  for (const job of manifest.jobs) await summarize(job, states.get(job.id));
  if (action === 'run') {
    r45Check([...rows.values()].every(row => row.status !== 'active'), 'R46_RECONCILIATION_REQUIRED');
    const send = r46LoopbackTransport(manifest);
    await scheduleTrials({
      jobs: manifest.jobs.filter(job => !states.has(job.id)), concurrency: manifest.concurrency, signal,
      canStart: () => !halted,
      async execute(job) {
        const start = { type: 'start', id: job.id };
        await journal.append(start);
        const unit = join(directory, job.id);
        await mkdir(unit, { mode: 0o700 });
        await prepareJournals(unit, [join(unit, 'trace.jsonl')]);
        await syncPath(directory);
        const connection = unitConnection(job, unit, ledger, send, shouldHalt, halt);
        const side = sides?.[job.protocol];
        if (job.kind === 'probe') await probe({ job, directory: unit, ...connection, signal });
        else await side.runTrial({ job, task: side.tasks.find(item => item.id === job.task), grade: side.grade,
          protocol: job.protocol, rates, directory: unit, ...connection, signal, observeInterventions: true });
        await summarize(job, start);
        r45Check(rows.get(job.id).status !== 'active', 'R46_RECONCILIATION_REQUIRED');
      },
    });
  }
  return { mode: modeName, budget: ledger.snapshot(), usageHalt: halted, externalRequests: 0, actualCostUsd: 0, rows: [...rows.values()] };
}

// Host-only entry. Sides are trusted, already-loaded RSH drivers and public/synthetic task fixtures.
export async function runR46Controlled(options = {}) {
  r45Check(options && Object.keys(options).every(key => ['action', 'authorization', 'directory', 'plan', 'sides', 'signal'].includes(key)),
    'INVALID_R46_OPTIONS');
  const { action, authorization, directory, plan, sides, signal } = options;
  r45Check(authorization === 'authorized-local-simulation' && ['run', 'review', 'reconcile'].includes(action),
    'R46_SIMULATION_AUTHORIZATION_REQUIRED');
  const manifest = sealedPlan(plan, sides);
  r45Check(typeof directory === 'string' && resolve(directory) === directory && await realpath(directory) === directory &&
    await privateEntry(directory, true), 'R46_PRIVATE_OUTPUT_REQUIRED');
  const manifestPath = join(directory, 'manifest.json');
  const lockPath = join(directory, 'run-lock.sqlite');
  const existing = await raw(manifestPath);
  const entries = await readdir(directory);
  r45Check(existing ? isDeepStrictEqual(parse(existing), manifest) :
    action === 'run' && entries.every(name => ['run-lock.sqlite', 'budget.jsonl', 'batch.jsonl'].includes(name)), 'R46_MANIFEST_DRIFT');
  if (!(await privateEntry(lockPath, false))) {
    try { await (await open(lockPath, 'wx', 0o600)).close(); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  await privateEntry(lockPath, false);
  const lock = new DatabaseSync(lockPath);
  try {
    try { lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE'); }
    catch (error) { throw new Error('R46_RUN_LOCKED', { cause: error }); }
    const manifestBytes = await raw(manifestPath);
    r45Check(!manifestBytes || isDeepStrictEqual(parse(manifestBytes), manifest), 'R46_MANIFEST_DRIFT');
    return await runLocked({ action, directory, manifest, manifestBytes, sides, signal });
  } finally { lock.close(); }
}
