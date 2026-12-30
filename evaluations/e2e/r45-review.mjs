import { readFile, realpath, lstat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { sha256 } from './formal-r40-rules.mjs';
import { auditBudget, auditSchedule, auditTrial, requireAudit } from './r45-review-audit.mjs';
import { commonVersion, dimensions, reviewCommon } from './r45-review-common.mjs';
import { assertR45Offline, runR45Offline } from './r45-offline-process.mjs';
import { resolveR45Plan } from './r45-plan.mjs';

const serialized = value => JSON.parse(JSON.stringify(value));
async function data(path) {
  try {
    const location = await lstat(path);
    requireAudit(location.isFile() && !location.isSymbolicLink(), 'AUDIT_FILE_MUST_BE_REGULAR');
    return await readFile(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
const parse = bytes => bytes === null ? null : JSON.parse(bytes);
const hash = bytes => bytes === null ? null : sha256(bytes);
function journal(bytes) {
  if (!bytes?.length) return [];
  const lines = bytes.toString('utf8');
  requireAudit(lines.endsWith('\n'), 'AUDIT_TRUNCATED_JOURNAL');
  return lines.slice(0, -1).split('\n').map(line => JSON.parse(line));
}
const tally = values => Object.fromEntries(['correct', 'incorrect', 'missing', 'not_executed', 'indeterminate', 'not_applicable']
  .map(status => [status, values.filter(value => value === status).length]));

function pairStatus(old, candidate) {
  if (!old || !candidate || old === 'not_applicable' || candidate === 'not_applicable') return 'not_applicable';
  if ([old, candidate].includes('indeterminate') || [old, candidate].includes('not_executed')) return 'not_evaluable';
  return old === 'correct' ? (candidate === 'correct' ? 'both_pass' : 'old_only') :
    candidate === 'correct' ? 'candidate_only' : 'neither_pass';
}

function bootstrap(values) {
  if (!values.length) return null;
  const mean = numbers => numbers.reduce((acc, value) => acc + value, 0) / numbers.length;
  const outcomes = [];
  function resample(sample) {
    if (sample.length === values.length) outcomes.push(mean(sample));
    else for (const value of values) resample([...sample, value]);
  }
  resample([]);
  outcomes.sort((a, b) => a - b);
  return { draws: outcomes.length, estimate: mean(values), percentile95: [outcomes[Math.floor(outcomes.length * 0.025)],
    outcomes[Math.ceil(outcomes.length * 0.975) - 1]] };
}

export function summarizeCommon(rows) {
  const taskIds = [...new Set(rows.map(row => row.task))];
  const grouped = new Map();
  for (const row of rows) {
    if (!grouped.has(row.pair)) grouped.set(row.pair, []);
    grouped.get(row.pair).push(row);
  }
  const pairs = [...grouped].map(([pair, items]) => {
    const old = items.find(row => row.protocol === 4);
    const candidate = items.find(row => row.protocol === 5);
    return { pair, task: (old ?? candidate).task, scheduled: [old?.scheduled ?? false, candidate?.scheduled ?? false],
      recorded: [old?.status === 'recorded', candidate?.status === 'recorded'],
      old: old?.common.dimensions ?? null, candidate: candidate?.common.dimensions ?? null,
      results: Object.fromEntries(dimensions.map(name => [name, pairStatus(old?.common.dimensions[name], candidate?.common.dimensions[name])])) };
  });
  const comparisons = Object.fromEntries(dimensions.map(name => {
    const byTask = taskIds.map(task => {
      const items = rows.filter(row => row.task === task);
      const describe = protocol => {
        const group = items.filter(row => row.protocol === protocol);
        const statuses = group.map(row => row.common.dimensions[name]);
        const applicable = group.some(row => row.applicable.includes(name));
        const planned = applicable ? 3 : 0;
        const passed = statuses.filter(status => status === 'correct').length;
        return { planned, passed, rate: planned ? passed / planned : null, statuses: tally(statuses) };
      };
      const old = describe(4);
      const candidate = describe(5);
      return { task, old, candidate, delta: old.planned && candidate.planned ? candidate.rate - old.rate : null,
        completePairs: pairs.filter(pair => pair.task === task && ['both_pass', 'neither_pass', 'candidate_only', 'old_only']
          .includes(pair.results[name])).length };
    });
    const deltas = byTask.flatMap(row => row.delta === null ? [] : [row.delta]);
    const counts = Object.fromEntries(['both_pass', 'neither_pass', 'old_only', 'candidate_only', 'not_evaluable', 'not_applicable']
      .map(status => [status, pairs.filter(pair => pair.results[name] === status).length]));
    return [name, { byTask, equalTask: bootstrap(deltas), paired: counts }];
  }));
  return { pairs, pairsScheduled: pairs.filter(pair => pair.scheduled.every(Boolean)).length,
    pairsRecorded: pairs.filter(pair => pair.recorded.every(Boolean)).length, comparisons };
}

function assertSummary(summary, expectedRows, budget) {
  const coverage = expectedRows.flatMap(row => row.phaseCoverage);
  const expected = {
    mode: 'offline-scripted', planned: expectedRows.length, scheduled: expectedRows.filter(row => row.scheduled).length,
    recorded: expectedRows.filter(row => row.status === 'recorded').length,
    pairsRecorded: [...new Set(expectedRows.map(row => row.pair))].filter(pair =>
      expectedRows.filter(row => row.pair === pair && row.status === 'recorded').length === 2).length,
    nativePassed: expectedRows.filter(row => row.native.recorded === true).length,
    phasesPlanned: coverage.length, phasesStarted: coverage.filter(row => row.started).length,
    phasesRecorded: coverage.filter(row => row.recorded).length, budget: budget.snapshot, externalRequests: 0, actualCostUsd: 0,
  };
  const differences = Object.keys(expected).filter(key => !isDeepStrictEqual(expected[key], summary?.[key]));
  for (const row of expectedRows) {
    const account = summary?.rows?.find(item => item.id === row.id);
    if (!account || !Array.isArray(account.phaseCoverage) || row.status !== account.status || row.traceSha256 !== account.traceSha256 ||
      row.native.resultSha256 !== account.nativeResultSha256 ||
      !isDeepStrictEqual(account.phaseCoverage.map(({ phase, started, recorded, status, error }) =>
        ({ phase, started, recorded, status, error })), row.phaseCoverage.map(({ phase, started, recorded, status, error }) =>
        ({ phase, started, recorded, status, error })))) differences.push(row.id);
  }
  const byVersion = Object.fromEntries([4, 5].map(protocol => {
    const rows = expectedRows.filter(row => row.protocol === protocol);
    const stages = rows.flatMap(row => row.common.phases);
    const stageDenominators = Object.fromEntries(dimensions.slice(0, -1).map(name => [name, {
      applicable: stages.filter(phase => phase.dimensions[name] !== 'not_applicable').length,
      statuses: tally(stages.map(phase => phase.dimensions[name])),
      items: tally(stages.flatMap(phase => Object.values(phase.checks[name]))),
    }]));
    const faults = rows.flatMap(row => row.phaseCoverage).filter(phase => phase.faultPlanned);
    const restarts = rows.flatMap(row => row.phaseCoverage).filter(phase => phase.restartPlanned);
    return [protocol, { nativePassed: rows.filter(row => row.native.recomputed === true).length,
      faults: { planned: faults.length, started: faults.filter(phase => phase.started).length,
        injected: faults.filter(phase => phase.faultObserved).length,
        recovered: stages.filter(phase => phase.checks.replay.fault_recovery === 'correct').length },
      restarts: { planned: restarts.length, started: restarts.filter(phase => phase.started).length,
        verified: stages.filter(phase => phase.checks.longitudinal.fresh_process === 'correct' &&
          phase.checks.longitudinal.fresh_session === 'correct').length }, stageDenominators }];
  }));
  return { ...expected, byVersion, differences };
}

function cachedRun(run) {
  const seen = new Map();
  return (files, path) => {
    const key = JSON.stringify([path, Object.entries(files).sort(([a], [b]) => a.localeCompare(b))]);
    if (!seen.has(key)) seen.set(key, run(files, path));
    return seen.get(key);
  };
}

async function gradeNative(trial, task, { grade, publicTrial }, raw) {
  if (!trial.result) return { recorded: null, recomputed: null, differences: [], resultSha256: null };
  const finish = trial.trace.at(-1);
  const { job, ends, trace } = trial;
  const input = { ...job, phases: ends, protocol: job.protocol, elapsedMs: finish.elapsedMs,
    error: trace.find(event => event.type === 'trial_error')?.error };
  let computeError;
  try { input.score = await grade(task, input); }
  catch (error) {
    computeError = error.code ?? 'GRADER_ERROR';
    input.error ??= computeError;
  }
  const scoreMatches = isDeepStrictEqual(input.score ? serialized(input.score) : undefined, finish.score);
  const output = serialized(publicTrial(input, raw));
  const differences = Object.keys(output).filter(field => !isDeepStrictEqual(output[field], trial.result[field]));
  differences.push(...Object.keys(trial.result).filter(field => !Object.hasOwn(output, field)));
  if (!scoreMatches) differences.push('trace_score');
  if (computeError && !trace.some(event => event.type === 'grading_error')) differences.push('unexpected_grading_error');
  return { recorded: trial.result.passed, recomputed: output.passed, differences, resultSha256: trial.resultSha256,
    failures: Object.keys(output.checks).filter(key => output.checks[key] === false), costUsd: output.costUsd,
    ...(computeError ? { computeError } : {}) };
}

export async function reviewR45({ directory, manifestExpected, sides, adjudications }) {
  requireAudit(await realpath(directory) === directory && ((await lstat(directory)).mode & 0o077) === 0, 'AUDIT_PRIVATE_DIRECTORY');
  const [manifestRaw, budgetRaw, batchRaw, summaryRaw] = await Promise.all(['manifest.json', 'budget.jsonl', 'batch.jsonl', 'summary.json']
    .map(path => data(join(directory, path))));
  const manifest = parse(manifestRaw);
  const manifestSha256 = hash(manifestRaw);
  requireAudit(isDeepStrictEqual(manifest, manifestExpected) && manifest?.mode === 'offline-scripted',
    'AUDIT_MANIFEST_DRIFT');
  const scheduled = auditSchedule({ jobs: manifest.jobs, events: journal(batchRaw) });
  const trials = [];
  for (const job of manifest.jobs) {
    const target = join(directory, job.id);
    try {
      requireAudit((await lstat(target)).isDirectory() && await realpath(target) === target, 'AUDIT_INVALID_TRIAL_DIRECTORY');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const [traceRaw, resultRaw, attempt] = await Promise.all(['trace.jsonl', 'result.json', 'attempt'].map(name => data(join(target, name))));
    const side = sides[job.protocol];
    const task = side.tasks.find(item => item.id === job.task);
    const state = scheduled.get(job.id);
    const trial = auditTrial({ job, state, trace: journal(traceRaw), traceSha256: hash(traceRaw), result: parse(resultRaw),
      resultSha256: hash(resultRaw), attempt: attempt !== null, researchOptions: manifest.versions[job.protocol].researchOptions, task });
    trials.push({ ...trial, traceRaw, task });
  }
  const budget = auditBudget({ manifest, events: journal(budgetRaw), rows: trials });
  const run = cachedRun(sides[4].runIsolated);
  const rows = [];
  const stoppedForSpend = trials.some(trial => trial.reasons.includes('SPEND_LIMIT'));
  for (const trial of trials) {
    const { job, state, traceSha256, starts, ends } = trial;
    const status = state?.type === 'start' ? 'active' : state?.type ?? (stoppedForSpend ? 'SPEND_LIMIT' : 'NOT_DISPATCHED');
    const reasons = [...trial.reasons];
    if (status === 'interrupted') reasons.push('INTERRUPTED_UNKNOWN');
    const missing = reasons.at(-1) ?? (status === 'recorded' ? 'NATIVE_PHASE_MISSING' :
      status === 'SPEND_LIMIT' ? 'SPEND_LIMIT' : 'NOT_DISPATCHED');
    const phaseCoverage = Array.from({ length: job.phases }, (_, phase) => ({
      phase, started: Boolean(starts[phase]), recorded: Boolean(ends[phase]), status: ends[phase]?.status ?? 'missing',
      error: ends[phase]?.error ?? (!ends[phase] ? missing : null),
      faultPlanned: Boolean(trial.task.phases[phase].fault), restartPlanned: Boolean(trial.task.phases[phase].restart),
      faultObserved: ends[phase]?.events.some(event => event.name === 'run_js' &&
        event.ok === false && event.error === 'injected transient script failure') ?? false,
    }));
    const native = await gradeNative(trial, trial.task, sides[job.protocol], trial.traceRaw);
    const common = await reviewCommon({ job, oldTask: sides[4].tasks.find(task => task.id === job.task),
      newTask: sides[5].tasks.find(task => task.id === job.task), phaseStarts: starts, phases: ends, reasons,
      run, binding: { manifestSha256, traceSha256 }, adjudications });
    const applicable = dimensions.filter(name => common.dimensions[name] !== 'not_applicable');
    rows.push({ ...job, status, scheduled: Boolean(state), traceSha256, phaseCoverage, reasons, applicable, native, common });
  }
  const summary = assertSummary(parse(summaryRaw), rows, budget);
  return { version: commonVersion, manifestSha256, budgetSha256: hash(budgetRaw), batchSha256: hash(batchRaw),
    summarySha256: hash(summaryRaw), adjudicationSha256: adjudications ? sha256(JSON.stringify(adjudications)) : null,
    summary, budget, ...summarizeCommon(rows), rows };
}

export async function runR45Sandboxed([matrixPath, csvPath, old, candidate, sealPath, directory, output, adjudicationPath, ...extra]) {
  await assertR45Offline();
  requireAudit(output && !extra.length, 'Usage: r45-review.mjs MATRIX_JSON MATRIX_CSV OLD_WORKSPACE NEW_WORKSPACE SEAL_JSON PRIVATE_RUN REVIEW_JSON [T01_REVIEW_JSON]');
  const [oldRoot, newRoot] = await Promise.all([realpath(old), realpath(candidate)]);
  const config = await resolveR45Plan({ matrixPath, csvPath, oldRoot, newRoot });
  const expected = parse(await data(sealPath));
  requireAudit(isDeepStrictEqual(config.manifest, expected), 'AUDIT_SEAL_DRIFT');
  const sides = Object.fromEntries(await Promise.all([[4, oldRoot], [5, newRoot]].map(async ([protocol, root]) => {
    const { publicTrial } = await import(pathToFileURL(join(root, 'evaluations/e2e/driver.mjs')));
    return [protocol, { ...config.sideFor({ protocol }), publicTrial }];
  })));
  const adjudications = adjudicationPath ? parse(await data(adjudicationPath)) : undefined;
  const result = await reviewR45({ directory: await realpath(directory), manifestExpected: expected, sides, adjudications });
  await writeFile(output, JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  const summary = result.summary;
  process.stdout.write(JSON.stringify({ summary, nativeDifferences: result.rows.filter(row => row.native.differences.length).map(row => row.id) },
    null, 2) + '\n');
  return result.summary.differences.length || result.rows.some(row => row.native.differences.length) ? 2 : 0;
}
async function startReview(args) {
  const [, , old, candidate, , directory, output] = args;
  requireAudit(output, 'Usage: r45-review.mjs MATRIX_JSON MATRIX_CSV OLD_WORKSPACE NEW_WORKSPACE SEAL_JSON PRIVATE_RUN REVIEW_JSON [T01_REVIEW_JSON]');
  const [oldRoot, newRoot, privateRun] = await Promise.all([realpath(old), realpath(candidate), realpath(directory)]);
  return runR45Offline(fileURLToPath(import.meta.url), args, [resolve(oldRoot, '..'), newRoot, privateRun]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await startReview(process.argv.slice(2)).catch(error => {
    process.stderr.write(error.message + '\n');
    return 1;
  });
}
