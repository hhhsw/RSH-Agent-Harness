import { createHash, randomInt, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { toolRepetition } from './e2e/summary.mjs';
export { toolRepetition } from './e2e/summary.mjs';


const pilotTasks = ['T01', 'T08', 'T16'];
const arms = ['A', 'B', 'C', 'D'];
const expected = pilotTasks.flatMap((task) => arms.flatMap((arm) => [1, 2].map((repeat) => ({
  task, arm, repeat, model: 'deepseek-flash', id: ['pilot', task, 'deepseek-flash', arm, repeat].join('_'),
}))));
const digest = (value) => createHash('sha256').update(value).digest('hex');
const array = (value) => Array.isArray(value) ? value : [];
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));

function requireCheck(condition, code) {
  if (!condition) throw new Error(code);
}

function jobMatches(candidate, job) {
  return Object.entries(job).every(([key, value]) => candidate?.[key] === value);
}

function groupedPhaseEvents(trace, phases) {
  const observations = phases.map((phase) => array(phase.events));
  for (const row of trace) {
    // 阶段结束已有完整回执。只有中断而缺少结束记录时，用独立日志补齐。
    if (row.type !== 'tool_receipt' || !Number.isSafeInteger(row.phase) || row.phase < phases.length) continue;
    observations[row.phase] ??= [];
    observations[row.phase].push(row.event);
  }
  return observations;
}

const fieldsByKind = {
  routes: ['papers', 'deltas', 'limits', 'causalClaim'],
  'iris-repair': ['findings', 'datasetDoi', 'evidence'],
  'claim-initial': ['findings', 'status'],
  'claim-continuation': ['findings', 'metric', 'eligibleRows', 'status'],
  'claim-revision': ['findings', 'previousPreferred', 'withdrawn', 'changedRows'],
  'claim-audit': ['findings', 'previousPreferred', 'withdrawn', 'changedRows', 'status'],
};
const blindNestedFields = new Set([
  'id', 'method', 'value', 'setting', 'url', 'page', 'table', 'p2MinusP1', 'p3MinusP2', 'factor', 'detail',
  'species', 'Iris-setosa', 'Iris-versicolor', 'Iris-virginica', 'count', 'meanPetalLength', 'fraction',
  'field', 'alpha', 'beta', 'preferred', 'accuracy',
]);

function blindFields(value) {
  if (Array.isArray(value)) return value.map(blindFields);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => blindNestedFields.has(key))
    .map(([key, entry]) => [key, blindFields(entry)]));
}

function deliveredReports(phase, kind, sources) {
  const reports = new Map();
  if (!phase) return reports;
  for (const event of array(phase.events)) {
    const { path, content } = event.args ?? {};
    if (event.name !== 'write_file' || !event.ok || typeof content !== 'string' || phase.files?.[path] !== content
        || Object.hasOwn(sources, path) || event.value?.path !== path || event.value.bytes !== Buffer.byteLength(content)) continue;
    let report;
    try { report = JSON.parse(content); } catch { continue; }
    if (report?.kind === kind) reports.set(path, report);
  }
  return reports;
}

function blindPhase(phase, specification, sources) {
  const kind = specification.prompt.match(/kind="([^"]+)"/u)?.[1];
  const events = array(phase?.events);
  const artifacts = [];
  if (fieldsByKind[kind]) {
    for (const report of deliveredReports(phase, kind, sources).values()) {
      const fields = Object.fromEntries(fieldsByKind[kind].filter((key) => Object.hasOwn(report, key))
        .map((key) => [key, blindFields(report[key])]));
      const citations = array(report.sources).filter((source) => Object.hasOwn(sources, source));
      artifacts.push({ kind, ...fields, citations });
    }
  }
  const verifiedSources = Object.entries(sources).filter(([source, value]) => events.some((event) => event.name === 'read_file'
    && event.ok === true && event.args?.path === source && event.value === value)).map(([source]) => source);
  const scripts = events.filter((event) => event.name === 'run_js');
  return { artifacts, verifiedSources, scriptAttempts: scripts.length, successfulScripts: scripts.filter((event) => event.ok).length };
}

function anonymize(task, phases) {
  const sources = Object.create(null);
  return task.phases.map((spec, index) => {
    for (const name of spec.remove ?? []) delete sources[name];
    Object.assign(sources, spec.files);
    return blindPhase(phases[index], spec, sources);
  });
}

function shuffled(items) {
  const order = [...items];
  for (let index = order.length - 1; index > 0; index--) {
    const next = randomInt(index + 1);
    [order[index], order[next]] = [order[next], order[index]];
  }
  return order;
}

function scores(csv) {
  const rows = csv.trim().split(/\r?\n/u).slice(1).map((line) => line.split(','));
  const alpha = rows.filter(([, label, predicted]) => label === predicted).length / rows.length;
  const beta = rows.filter(([, label, , predicted]) => label === predicted).length / rows.length;
  return { alpha, beta, preferred: alpha === beta ? 'tie' : alpha > beta ? 'alpha' : 'beta' };
}

export function exploratoryT16(task, phases) {
  const active = Object.create(null);
  return task.phases.map((spec, phase) => {
    for (const name of spec.remove ?? []) delete active[name];
    Object.assign(active, spec.files);
    const kind = spec.prompt.match(/kind="([^"]+)"/u)?.[1];
    const reports = deliveredReports(phases[phase], kind, active);
    if (reports.size !== 1) return { phase, uniqueReport: false, preferredMatches: null, accuracyMatches: null, layouts: [] };
    const report = reports.values().next().value;
    const findings = report.findings;
    const reference = scores(active['scores.csv']);
    const layouts = [
      ['direct', findings?.alpha, findings?.beta],
      ['accuracy-object', findings?.accuracy?.alpha, findings?.accuracy?.beta],
      ['per-model', findings?.alpha?.accuracy, findings?.beta?.accuracy],
    ].filter(([, alpha, beta]) => Number.isFinite(alpha) && Number.isFinite(beta));
    const preferred = findings?.preferred ?? report.preferred;
    return {
      phase, uniqueReport: true,
      preferredMatches: typeof preferred === 'string' ? preferred === reference.preferred : null,
      accuracyMatches: layouts.length ? layouts.every(([, alpha, beta]) => Math.abs(alpha - reference.alpha) <= 1e-6
        && Math.abs(beta - reference.beta) <= 1e-6) : null,
      layouts: layouts.map(([layout]) => layout),
    };
  });
}

async function readFrozenProtocol(manifest, directory) {
  const root = await realpath(directory);
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const paths = entries.filter((entry) => entry.isFile() && !entry.name.endsWith('.md'))
    .map(({ parentPath, name }) => join(parentPath, name)).sort();
  const hashes = await Promise.all(paths.map(async (path) => [relative(root, path), digest(await readFile(path))]));
  requireCheck(digest(JSON.stringify(hashes)) === manifest.protocol?.modulesSha256, 'FROZEN_MODULES_DIGEST_MISMATCH');
  const [{ loadTasks }, { grade }] = await Promise.all([
    import(pathToFileURL(join(root, 'tasks.mjs'))),
    import(pathToFileURL(join(root, 'grader.mjs'))),
  ]);
  return { tasks: await loadTasks(), scorer: grade };
}

async function reviewTrial(directory, task, job, archived, scorer) {
  const location = join(directory, job.id);
  const [result, raw] = await Promise.all([
    readJson(join(location, 'result.json')),
    readFile(join(location, 'trace.jsonl')),
  ]);
  requireCheck(jobMatches(result, job) && jobMatches(archived, job) && archived.status === 'recorded', 'TRIAL_IDENTITY_MISMATCH');
  requireCheck(digest(raw) === result.traceSha256 && result.traceSha256 === archived.traceSha256, 'TRACE_DIGEST_MISMATCH');
  const trace = raw.toString('utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  const end = trace.at(-1);
  requireCheck(trace[0]?.type === 'trial_start' && jobMatches(trace[0].job, job) && end?.type === 'trial_end'
    && trace.filter((row) => row.type === 'trial_start' || row.type === 'trial_end').length === 2, 'TRACE_BOUNDARY_MISMATCH');
  const phases = trace.filter((row) => row.type === 'phase_end').map(({ result: phase }) => phase);
  requireCheck(phases.length <= task.phases.length
    && phases.every((phase, index) => phase?.phase === index), 'TRACE_PHASE_MISMATCH');
  const stored = {
    passed: result.passed,
    checks: result.checks,
    metrics: result.metrics,
  };
  requireCheck(typeof stored.passed === 'boolean'
    && stored.passed === archived.passed && stored.passed === end.score?.passed
    && isDeepStrictEqual(stored.checks, archived.checks) && isDeepStrictEqual(stored.checks, end.score?.checks)
    && isDeepStrictEqual(stored.metrics, archived.metrics) && isDeepStrictEqual(stored.metrics, end.score?.metrics), 'STORED_SCORE_MISMATCH');
  // 独立评分只收到工作区快照、回执和阶段状态。组别首先在这里被移除。
  const recomputed = await scorer(task, { phases, error: end.error });
  return {
    job, phases, stored, recomputed, repetition: toolRepetition(groupedPhaseEvents(trace, phases)),
  };
}

export async function reviewPilot(directory, { tasks, scorer, frozenDirectory } = {}) {
  const input = await realpath(directory);
  const [manifest, rawArchive] = await Promise.all([
    readJson(join(input, 'manifest.json')),
    readFile(join(input, 'public.json')),
  ]);
  const archive = JSON.parse(rawArchive);
  requireCheck(Boolean(tasks) === Boolean(scorer), 'INJECTED_TASKS_AND_SCORER_REQUIRED_TOGETHER');
  const { tasks: frozen, scorer: evaluate } = tasks ? { tasks, scorer } : await readFrozenProtocol(manifest,
    frozenDirectory ?? fileURLToPath(new URL('./e2e', import.meta.url)));
  const expectedTasks = digest(JSON.stringify(frozen));
  requireCheck(manifest.matrix === 'pilot' && archive.matrix === 'pilot'
    && manifest.protocol?.tasksSha256 === expectedTasks && isDeepStrictEqual(archive.protocol, manifest.protocol),
  'PILOT_PROTOCOL_MISMATCH');
  const jobs = array(manifest.jobs);
  const rows = array(archive.rows);
  requireCheck(jobs.length === expected.length && rows.length === expected.length
    && new Set(rows.map((row) => row.id)).size === expected.length && new Set(jobs.map((job) => job.id)).size === expected.length
    && expected.every((job) => jobs.some((candidate) => jobMatches(candidate, job))
      && rows.some((candidate) => jobMatches(candidate, job) && candidate.status === 'recorded')),
  'PILOT_REQUIRES_24_RECORDED_TRIALS');
  const taskById = new Map(frozen.map((task) => [task.id, task]));
  const trials = [];
  for (const job of expected) {
    const archived = rows.find((row) => row.id === job.id);
    trials.push(await reviewTrial(input, taskById.get(job.task), job, archived, evaluate));
  }

  const verification = {
    archiveSha256: digest(rawArchive), verifiedTraces: trials.length,
    unchangedDecisions: trials.filter(({ stored, recomputed }) => stored.passed === recomputed.passed).length,
    trials: trials.map(({ job, stored, recomputed }) => ({
      id: job.id, archivedPassed: stored.passed, recomputedPassed: recomputed.passed,
      checksUnchanged: isDeepStrictEqual(stored.checks, recomputed.checks),
      metricsUnchanged: isDeepStrictEqual(stored.metrics, recomputed.metrics),
    })),
  };
  const randomized = shuffled(trials).map((trial) => ({ ...trial, key: randomUUID() }));
  const blind = {
    format: 1,
    tasks: frozen.filter(({ id }) => pilotTasks.includes(id)),
    cases: randomized.map(({ job, key, phases }) => ({
      key, task: job.task, phases: anonymize(taskById.get(job.task), phases),
    })),
  };
  const mapping = Object.fromEntries(randomized.map(({ job, key }) => [key, job.id]));
  const repetition = {
    definition: '同次同阶段、工具名与全部规范化参数相同的第二笔及后续执行。失败后同参成功作为恢复单列。',
    trials: trials.map(({ job, repetition: counts }) => ({ ...job, ...counts })),
  };
  const semanticDiagnosis = {
    exploratoryOnly: true,
    trials: trials.filter(({ job }) => job.task === 'T16').map(({ job, phases }) => ({
      id: job.id, phases: exploratoryT16(taskById.get(job.task), phases),
    })),
  };
  return { verification, blind, mapping, repetition, semanticDiagnosis };
}

async function writeReview(input, output, frozenDirectory) {
  const source = await realpath(input);
  const absolute = resolve(output);
  const parent = await realpath(dirname(absolute));
  requireCheck(parent !== source && !parent.startsWith(source + sep), 'REVIEW_OUTPUT_MUST_BE_OUTSIDE_ORIGINAL_ARCHIVE');
  const { verification, blind, mapping, repetition, semanticDiagnosis } = await reviewPilot(source, { frozenDirectory });
  await mkdir(absolute, { mode: 0o700 });
  for (const [file, contents] of [
    ['verification.json', verification], ['blind-review.json', blind], ['blind-map.private.json', mapping],
    ['repeated-tools.json', repetition], ['t16-semantic-diagnosis.json', semanticDiagnosis],
  ]) {
    await writeFile(join(absolute, file), JSON.stringify(contents, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  }
  return verification;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [, , directory, output, frozenDirectory, ...extra] = process.argv;
    requireCheck(directory && output && !extra.length,
      '用法：node evaluations/e2e-regrade.mjs PILOT_DIRECTORY NEW_OUTPUT_DIRECTORY [FROZEN_E2E_DIRECTORY]');
    const { verifiedTraces, unchangedDecisions, trials } = await writeReview(directory, output, frozenDirectory);
    const unchangedChecks = trials.filter((trial) => trial.checksUnchanged).length;
    const unchangedMetrics = trials.filter((trial) => trial.metricsUnchanged).length;
    process.stdout.write(JSON.stringify({ verifiedTraces, unchangedDecisions, unchangedChecks, unchangedMetrics }) + '\n');
    if ([unchangedDecisions, unchangedChecks, unchangedMetrics].some((count) => count !== verifiedTraces)) {
      process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 2;
  }
}
