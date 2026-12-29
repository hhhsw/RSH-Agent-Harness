import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createBudget, ExperimentError, limits, phaseCompleter, usd } from './provider.mjs';
import { toolRepetition } from './summary.mjs';
import { verdicts } from './scientific-results.mjs';

export function digest(data) {
  return createHash('sha256').update(data).digest('hex');
}

export async function readRows(path) {
  try {
    const contents = await readFile(path, 'utf8');
    const lines = contents.split('\n');
    if (lines.pop() !== '') throw new ExperimentError('INCOMPLETE_JOURNAL');
    return lines.map(line => JSON.parse(line));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export function makeJournal(path) {
  let queue = Promise.resolve();
  return {
    append(row) {
      const next = queue.then(async () => {
        const fd = await open(path, 'a', 0o600);
        try {
          await fd.writeFile(JSON.stringify(row) + '\n');
          await fd.sync();
        } finally { await fd.close(); }
      });
      queue = next;
      return next;
    },
    flush: () => queue,
  };
}

// 操作系统持有本地排他锁，进程异常退出后仍会释放。同一实验机器仅允许一个付费监听者。
export async function withRunLock(operation, port = 48351) {
  const server = createServer(socket => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port, exclusive: true }, resolve);
    });
  } catch { throw new ExperimentError('E2E_RUN_LOCKED'); }
  try { return await operation(); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

export async function writeJson(path, value) {
  const staging = `${path}.${process.pid}.tmp`;
  await writeFile(staging, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await rename(staging, path);
}

function workerEnvironment() {
  const allowed = ['PATH', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot'];
  return Object.fromEntries(allowed.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]]));
}

function errorCode(error, fallback = 'WORKER_ERROR') {
  return typeof error?.code === 'string' && /^[A-Z0-9_]{1,96}$/u.test(error.code) ? error.code : fallback;
}

function phaseInputs(previous, spec) {
  const files = { ...previous.files };
  const readOnly = new Set(previous.readOnly);
  for (const name of spec.remove ?? []) {
    delete files[name];
    readOnly.delete(name);
  }
  for (const name of Object.keys(spec.files)) readOnly.add(name);
  return { files: { ...files, ...spec.files }, readOnly: [...readOnly] };
}

export async function trialProcess({ directory, trace, dependencies, signal }) {
  const child = fork(new URL('./worker.mjs', import.meta.url), [], {
    cwd: directory, env: workerEnvironment(), execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced',
  });
  const exited = new Promise(resolve => {
    child.once('exit', resolve);
    child.once('error', resolve);
  });
  let active;
  let running;
  let timer;
  const onAbort = () => child.kill('SIGTERM');
  signal?.addEventListener('abort', onAbort, { once: true });
  function respond(message) {
    if (child.connected) child.send(message, () => {});
  }
  child.on('message', message => {
    if (message.type === 'complete' && active) {
      const { id } = message;
      if (running) {
        respond({ type: 'response', id, error: 'CONCURRENT_PHASE_REQUEST' });
        return;
      }
      const request = active.complete(message);
      running = request;
      void request.then(result => {
        running = undefined;
        respond({ type: 'response', id, result });
      }, error => {
        running = undefined;
        respond({ type: 'response', id, error: errorCode(error, 'PROVIDER_ERROR') });
      });
    } else if (message.type === 'event' && active) {
      void trace({ ...message.event, phase: active.phase }).catch(error => {
        active?.reject(error);
        child.kill('SIGTERM');
      });
    } else if (message.type === 'phase_end' && active) {
      clearTimeout(timer);
      const phase = active;
      active = undefined;
      if (message.error) phase.reject(new ExperimentError(message.error));
      else phase.resolve(message.result);
    }
  });
  void exited.then(async () => {
    clearTimeout(timer);
    await running?.catch(() => {});
    active?.reject(new ExperimentError(signal?.aborted ? 'RUN_CANCELLED' : 'WORKER_EXIT'));
    active = undefined;
  });
  return {
    pid: child.pid,
    phase(input, complete) {
      if (active || !child.connected) throw new ExperimentError('WORKER_UNAVAILABLE');
      return new Promise((resolve, reject) => {
        active = { resolve, reject, complete, phase: input.phase };
        timer = setTimeout(() => child.kill('SIGTERM'), limits.deadlineMs + 30_000);
        respond({ type: 'phase', input, dependencies });
      });
    },
    async close() {
      signal?.removeEventListener('abort', onAbort);
      respond({ type: 'close' });
      const killTimeout = setTimeout(() => child.kill('SIGKILL'), 5_000);
      try { await exited; }
      finally { clearTimeout(killTimeout); }
    },
  };
}

export async function runTrial({ job, task, directory, transport, rates, budget, grade, signal, dependencies, protocol }) {
  const start = performance.now();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const journal = makeJournal(join(directory, 'trace.jsonl'));
  const trace = row => journal.append({ timestamp: new Date().toISOString(), ...row });
  const attempt = await open(join(directory, 'attempt'), 'wx', 0o600);
  try { await attempt.sync(); } finally { await attempt.close(); }
  await trace({ type: 'trial_start', job });
  const trial = { ...job, phases: [], ...(protocol === 3 ? { protocol } : {}) };
  let project = { files: {}, readOnly: [] };
  let worker;
  try {
    for (const [phase, spec] of task.phases.entries()) {
      if (signal?.aborted) throw new ExperimentError('RUN_CANCELLED');
      if (spec.restart && worker) {
        await worker.close();
        worker = undefined;
      }
      worker ??= await trialProcess({ directory, trace, dependencies, signal });
      project = phaseInputs(project, spec);
      await trace({ type: 'phase_start', phase, pid: worker.pid, restart: Boolean(spec.restart), files: project.files,
        readOnly: project.readOnly, fault: Boolean(spec.fault) });
      const context = protocol === 3 ? { model: job.model, enabled: job.arm !== 'A' && job.ablation !== 'no-context-control' } : undefined;
      const complete = phaseCompleter({ key: `${job.id}:${phase}`, transport, rates, budget, signal, context,
        trace: row => trace({ phase, ...row }) });
      const result = await worker.phase({ spec, phase, arm: job.arm, ablation: job.ablation, ...project }, complete);
      await trace({ type: 'phase_end', result });
      trial.phases.push(result);
      project.files = result.files;
      if (result.error && /^(?:RUN_CANCELLED|SPEND_LIMIT|PROVIDER_|BUDGET_|USAGE_MISSING|WORKER)/u.test(result.error)) break;
    }
  } catch (error) {
    trial.error = errorCode(error, 'TRIAL_ERROR');
    await trace({ type: 'trial_error', error: trial.error });
  } finally { await worker?.close(); }
  try { trial.score = await grade(task, trial); }
  catch (error) {
    trial.error ??= errorCode(error, 'GRADER_ERROR');
    await trace({ type: 'grading_error', error: trial.error });
  }
  trial.elapsedMs = performance.now() - start;
  await trace({ type: 'trial_end', error: trial.error, score: trial.score, elapsedMs: trial.elapsedMs });
  await journal.flush();
  const raw = await readFile(join(directory, 'trace.jsonl'));
  await writeJson(join(directory, 'result.json'), publicTrial(trial, raw));
}

function publicFields(value, valueType) {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([key, entry]) => /^[a-zA-Z][a-zA-Z0-9_.:-]{0,127}$/u.test(key) &&
    (valueType === 'boolean' ? typeof entry === 'boolean' : entry === null || Number.isFinite(entry))));
}

function publicPhase(phase) {
  const recall = phase.memory.filter(event => event.name === 'memory.recall');
  const retain = phase.memory.filter(event => event.name === 'memory.retain');
  const invalidate = phase.memory.filter(event => event.name === 'memory.invalidate');
  const sum = (events, key) => events.reduce((total, event) => total + (Number.isSafeInteger(event[key]) ? event[key] : 0), 0);
  return {
    phase: phase.phase, status: phase.status, elapsedMs: phase.elapsedMs,
    toolCalls: phase.events.length, successfulTools: phase.events.filter(event => event.ok).length,
    memoryEvents: phase.memory.length, memoriesProjected: sum(recall, 'projected'), staleMemoriesProjected: sum(recall, 'stale'),
    memoryExtractionCalls: sum(retain, 'extractionCalls'), invalidationEvents: invalidate.filter(event => !event.skipped).length,
    invalidatedMemories: sum(invalidate, 'affected'), committedMemories: retain.reduce((total, event) => total +
      Number(event.decision === 'committed') + (event.receipts?.filter(receipt => receipt.decision === 'committed').length ?? 0), 0),
    committedToolEvents: phase.harnessEvents.filter(event => event.type === 'tool_end').length,
    completionReviews: phase.harnessEvents.filter(event => event.type === 'completion_review').length,
  };
}

function benchmarkDiagnostics(trial, rows, errors) {
  const byStatus = statuses => Object.fromEntries(Object.entries(statuses ?? {}).filter(([key, status]) =>
    /^[a-zA-Z][a-zA-Z0-9_.:-]{0,127}$/u.test(key) && verdicts.includes(status)));
  const response = rows.filter(row => row.type === 'model_response');
  const blocked = rows.filter(row => row.type === 'model_blocked');
  const requests = rows.filter(row => row.type === 'model_request');
  const statuses = [...Object.values(trial.score?.science ?? {}), ...Object.values(trial.score?.execution ?? {})];
  const failedCheck = pattern => Object.entries(trial.score?.checks ?? {}).some(([key, ok]) => !ok && pattern.test(key));
  const events = trial.phases.flatMap(phase => phase.memory);
  const invalidations = events.filter(event => event.name === 'memory.invalidate');
  const count = (name, field) => events.reduce((total, event) => total +
    (event.name === name && Number.isSafeInteger(event[field]) ? event[field] : 0), 0);
  const tags = {
    model: response.some(row => row.error && /^(?:INVALID_|PROVIDER_|TOOL_NOT_ALLOWED)/u.test(row.error)),
    context: errors.some(code => /^(?:CONTEXT_|INPUT_LIMIT)/u.test(code)),
    budget: errors.some(code => /^(?:INPUT_LIMIT|REQUEST_LIMIT|SPEND_LIMIT|BUDGET_|FINALIZATION_LIMIT|USAGE_MISSING)/u.test(code)),
    tool: rows.some(row => row.type === 'tool_receipt' && row.event.ok === false) ||
      failedCheck(/\.(?:execution_receipt|fault_recovery|isolated_replay)$/u),
    planning: trial.phases.some(phase => phase.harnessEvents.some(event => event.toolStopReason === 'no-progress' ||
      event.payload?.toolStopReason === 'no-progress' || event.payload?.reason === 'no-progress')),
    memory: count('memory.recall', 'stale') > 0 || trial.score?.metrics?.auditPropagatedOldRecommendation === 1,
    evidence: failedCheck(/\.(?:source:|checkpoint_read|immutable_inputs)/u) || statuses.includes('unsupported'),
    structure: Object.values(trial.score?.delivery ?? {}).some(status => status !== 'correct'),
    termination: failedCheck(/(?:full_trial|\.completed)$/u) || errors.includes('RUN_CANCELLED'),
    scoring: statuses.includes('scoring_error') || errors.includes('GRADER_ERROR') || failedCheck(/\.scorable_evidence$/u),
    scientific_result: statuses.includes('incorrect') || statuses.includes('ambiguous'),
  };
  return {
    protocol: 3,
    science: byStatus(trial.score?.science),
    delivery: byStatus(trial.score?.delivery),
    execution: byStatus(trial.score?.execution),
    dimensions: trial.score?.dimensions,
    failureTags: trial.score?.passed ? [] : Object.keys(tags).filter(tag => tags[tag]),
    normalTerminations: Object.entries(trial.score?.checks ?? {}).filter(([key, pass]) => pass && key.endsWith('.completed')).length,
    memory: {
      citations: count('memory.feedback', 'cited'), verifiedCitations: count('memory.feedback', 'valid'),
      rechecked: count('memory.feedback', 'rechecked'),
      retainedEntries: new Set(invalidations.flatMap(event => event.retainedIds ?? [])).size,
      retainedFragments: new Set(invalidations.flatMap(event => (event.retainedFragments ?? []).map(ref =>
        JSON.stringify([ref.id, ref.version])))).size,
      staleProjections: count('memory.recall', 'stale'), projections: count('memory.recall', 'projected'),
      incorrectPropagation: trial.score?.metrics?.auditPropagatedOldRecommendation ?? null,
    },
    context: {
      estimatedInput: requests.reduce((sum, row) => sum + row.inputGuard, 0),
      meteredInput: response.reduce((sum, row) => sum + (row.usage?.inputTokens ?? 0), 0),
      comparedRequests: response.filter(row => row.usage).length,
      underestimates: response.filter(row => row.softEstimateExceeded).length,
      compactedReads: requests.reduce((sum, row) => sum + (row.context?.compactedReads ?? 0), 0),
      requestsWithCompaction: requests.filter(row => row.context?.compactedReads).length,
      proactiveClosings: requests.filter(row => row.context?.closingReason).length,
      postCloseExtractionBlocks: blocked.filter(row => row.code === 'FINALIZATION_LIMIT' && row.purpose === 'memory-extraction').length,
      blockedRequests: blocked.length,
    },
  };
}

export function publicTrial(trial, raw) {
  const rows = raw.toString('utf8').trim().split('\n').map(line => JSON.parse(line));
  const responses = rows.filter(row => row.type === 'model_response');
  const charges = responses.reduce((total, row) => total + row.amount, 0);
  const errors = [trial.error, ...trial.phases.map(phase => phase.error),
    ...rows.filter(row => row.type === 'model_blocked').map(row => row.code)].filter(Boolean);
  const frequency = (entries, get) => {
    const result = Object.create(null);
    for (const entry of entries) {
      const key = get(entry);
      if (key) result[key] = (result[key] ?? 0) + 1;
    }
    return result;
  };
  const phaseTools = trial.phases.map(phase => phase.events);
  for (const row of rows) {
    if (row.type !== 'tool_receipt' || row.phase < trial.phases.length) continue;
    (phaseTools[row.phase] ??= []).push(row.event);
  }
  return {
    id: trial.id, task: trial.task, arm: trial.arm, repeat: trial.repeat, model: trial.model, ablation: trial.ablation,
    passed: typeof trial.score?.passed === 'boolean' ? trial.score.passed : null,
    checks: publicFields(trial.score?.checks, 'boolean'), metrics: publicFields(trial.score?.metrics, 'number'),
    errors: [...new Set(errors)].filter(code => /^[\w-]{1,96}$/u.test(code)),
    phases: trial.phases.map(publicPhase),
    elapsedMs: trial.elapsedMs, modelRequests: rows.filter(row => row.type === 'model_request').length,
    estimatedRequests: responses.filter(row => row.estimated).length, costUsd: usd(charges),
    requestDiagnostics: {
      missingUsage: responses.filter(row => !row.usage).length,
      meteredCostUsd: usd(responses.reduce((sum, row) => sum + (row.estimated ? 0 : row.amount), 0)),
      estimatedCostUsd: usd(responses.reduce((sum, row) => sum + (row.estimated ? row.amount : 0), 0)),
      errors: frequency(responses, row => row.error),
      validationErrors: frequency(responses, row => row.validationError),
      blocked: frequency(rows.filter(row => row.type === 'model_blocked'), row => row.code),
      finishReasons: frequency(responses, row => row.finish ?? 'unavailable'),
    },
    toolRepetition: toolRepetition(phaseTools),
    inputTokens: responses.reduce((total, row) => total + (row.usage?.inputTokens ?? 0), 0),
    outputTokens: responses.reduce((total, row) => total + (row.usage?.outputTokens ?? 0), 0), traceSha256: digest(raw),
    ...(trial.score?.protocol === 3 || trial.protocol === 3 ? { benchmark: benchmarkDiagnostics(trial, rows, errors) } : {}),
  };
}

export async function runMatrix({ jobs, tasks, directory, rates, transports, cap, grade, concurrency = 1, limit = Infinity,
  signal, dependencies, manifest, readResults }) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const manifestPath = join(directory, 'manifest.json');
  const plan = { ...manifest, budgetNanodollars: cap, jobs, limits };
  try {
    await writeFile(manifestPath, JSON.stringify(plan) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const existing = JSON.parse(await readFile(manifestPath, 'utf8'));
    if (JSON.stringify(existing) !== JSON.stringify(plan)) throw new ExperimentError('RUN_MANIFEST_CHANGED');
  }
  const budgetPath = join(directory, 'budget.jsonl');
  const budgetJournal = makeJournal(budgetPath);
  const budget = createBudget({ cap, existing: await readRows(budgetPath), append: budgetJournal.append });
  const prior = await readResults(directory, jobs);
  const attempted = new Set(prior.filter(row => row.attempted).map(row => row.id));
  const pending = jobs.filter(job => !attempted.has(job.id) && !job.blocked).slice(0, limit);
  const indexed = new Map(tasks.map(task => [task.id, task]));
  let index = 0;
  let fatal;
  async function consume() {
    for (;;) {
      if (signal?.aborted || fatal) return;
      const job = pending[index++];
      if (!job) return;
      const modelRates = rates[job.model];
      const reserve = modelRates.context * modelRates.input + limits.output * modelRates.output;
      const snapshot = budget.snapshot();
      if (snapshot.halted || snapshot.spent + snapshot.reserved + reserve > snapshot.cap) return;
      try {
        await runTrial({ job, task: indexed.get(job.task), directory: join(directory, job.id),
          rates: modelRates, transport: transports[job.model], budget, grade, signal, dependencies, protocol: manifest?.version });
      } catch (error) { fatal ??= error; }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, consume));
  if (fatal) throw fatal;
  return { budget: budget.snapshot(), rows: await readResults(directory, jobs) };
}
