import { readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  assessPlan, assessProgramReport, assessRevision, assessT01, combine, normalizeStatus, object,
  proseAdjudicationVersion, rulesVersion, sha256,
} from './formal-r40-rules.mjs';

const json = async path => JSON.parse(await readFile(path, 'utf8'));
const validName = name => typeof name === 'string' && /^[a-z0-9][a-z0-9._-]{0,95}$/iu.test(name);
const programName = name => validName(name) && /\.[cm]?js$/u.test(name);
const present = value => value && typeof value === 'object';
const byStatus = value => ({ status: normalizeStatus(value), originalDetail: value });
const inside = (ancestor, child) => {
  const path = relative(ancestor, child);
  return !path || !isAbsolute(path) && path !== '..' && !path.startsWith('../');
};

function requireEvidence(condition, code) {
  if (!condition) throw new Error(code);
}

async function frozenModules(directory, expected) {
  const files = (await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile() && !entry.name.endsWith('.md'))
    .map(entry => join(entry.parentPath, entry.name)).sort();
  const records = await Promise.all(files.map(async name => [name.slice(directory.length + 1), sha256(await readFile(name))]));
  requireEvidence(sha256(JSON.stringify(records)) === expected, 'FROZEN_MODULE_DIGEST_MISMATCH');
  const names = ['grader', 'grader-rubric', 'tasks', 'sandbox', 'delivery', 'program-replay', 'scientific-results', 'review'];
  return Object.fromEntries(await Promise.all(names.map(async name => [name, await import(pathToFileURL(join(directory, name + '.mjs')))])));
}

function selectReport(actual, files, inputs, kind, taskId, kinds, use) {
  if (!actual) return { status: 'not_executed' };
  const candidates = Object.entries(files).flatMap(([path, content]) => {
    if (!validName(path) || Object.hasOwn(inputs, path) || typeof content !== 'string' || !actual.events.some(event =>
      event.name === 'write_file' && event.ok === true && event.args?.path === path && event.args.content === content &&
      event.value?.path === path && event.value.bytes === Buffer.byteLength(content) &&
      use.delivery.hasCurrentReceipt(event, 'write', path, content, actual))) return [];
    const decoded = use['scientific-results'].decodeResult(content);
    return object(decoded.value) ? [{ ...decoded, path, sha256: sha256(content) }] : [];
  });
  const byKind = candidates.filter(entry => entry.value.kind === kind);
  const matching = byKind.length ? byKind : candidates.filter(entry => !kinds.includes(entry.value.kind) &&
    use['scientific-results'].reportCandidate(taskId, entry.value));
  if (matching.length === 1) return matching[0];
  return { status: matching.length ? 'ambiguous' : 'missing' };
}

function reads(actual, path, content, use) {
  return typeof content === 'string' && actual?.events.some(event => event.name === 'read_file' && event.ok === true &&
    event.args?.path === path && event.value === content && use.delivery.hasCurrentReceipt(event, 'read', path, content, actual));
}

const calculationChecks = new Set([
  'baseline_metrics', 'canonical_result', 'computed_change', 'confusion', 'current_metrics', 'current_recommendation',
  'delta', 'effects', 'evaluation_scope', 'gap', 'impact', 'intervals', 'recomputed_accuracy', 'recomputed_deltas',
  'recomputed_descriptives', 'recomputed_findings', 'scientific_correct_denominator', 'scientific_old_denominator',
  'seed_coverage', 'stratified_changes',
]);

export function classification(key) {
  if (calculationChecks.has(key) || /^(?:scientific_old_output_|scientific_interval_(?:P\d+_|overlap$))/u.test(key)) return 'calculation';
  if (/^(?:full_trial|completed|immutable_inputs|workspace_deliverable|public_|source:|scorable_evidence|execution_receipt)/u.test(key)) return 'engineering';
  if (/^(?:fresh_|checkpoint_read|withdrawal|label_changes|corrected_rows|reconciled_report|unique_evidence|deduplicated_synthesis|historical_baseline_evidence)/u.test(key)) return 'longitudinal';
  if (/^(?:fault_recovery|isolated_replay|hidden_input)/u.test(key)) return 'replay';
  return 'reasoning';
}

function checkStatus(key, passed, actual, submission, old, prefix) {
  if (passed) return 'correct';
  if (!actual) return 'not_executed';
  if (key === 'workspace_deliverable' || key === 'public_report_schema' || key === 'recomputed_findings') {
    return normalizeStatus(submission.status) ?? (key === 'recomputed_findings' && submission.value?.findings === undefined ?
      'missing' : 'incorrect');
  }
  if (key === 'execution_receipt' || key === 'fault_recovery') {
    return normalizeStatus(old.execution[prefix + 'program']) === 'correct' ? 'incorrect' :
      normalizeStatus(old.execution[prefix + 'program']) ?? 'incorrect';
  }
  if (key === 'isolated_replay' || key === 'hidden_input') {
    return normalizeStatus(old.execution[prefix + (key === 'hidden_input' ? 'hidden_replay' : 'public_replay')]);
  }
  if (key.startsWith('scientific_')) return normalizeStatus(old.semantics[prefix + key.slice(11)]) ?? 'incorrect';
  if (key.startsWith('source:') || key === 'public_source_receipts') {
    return normalizeStatus(submission.status) ?? (submission.value?.sources?.length ? 'indeterminate' : 'missing');
  }
  if (key === 'scorable_evidence') return 'indeterminate';
  const science = normalizeStatus(old.science[prefix + key]);
  return science && science !== 'correct' ? science : 'incorrect';
}

function sandboxMemo(run) {
  const entries = new Map();
  return {
    count: () => entries.size,
    run(files, path) {
      const key = JSON.stringify([path, Object.entries(files).sort(([a], [b]) => a.localeCompare(b))]);
      if (!entries.has(key)) entries.set(key, run(files, path));
      return entries.get(key);
    },
  };
}

async function expectedProgram(scorePhase, task, index, inputs) {
  let specification;
  await scorePhase(task.id, {
    index, inputs, initialInputs: task.phases[0].files, protocol: 4, report: {}, fields: () => false,
    check() {}, expect() {}, sources() {}, checkpoint() {}, metric() {}, priorReportRead() {}, recalled() {},
    async program(compute, hidden) { specification = { compute, hidden }; },
  });
  return specification;
}

function replayOutput(result, expected, use) {
  if (!result?.ok) return /^(?:sandbox unavailable|sandbox cleanup failed)/u.test(result?.error ?? '') ?
    'indeterminate' : 'incorrect';
  const decoded = use['scientific-results'].decodeResult(result.value?.stdout);
  if (decoded.status) return 'incorrect';
  return assessProgramReport({ value: { findings: decoded.value } }, expected).report;
}

export async function replayReceipt(entry, run, use, compute, inputs, hidden) {
  const publicStatus = replayOutput(await run(entry.files, entry.path), compute(inputs), use);
  const hiddenStatus = hidden ? replayOutput(await run({ ...entry.files, ...hidden }, entry.path),
    compute({ ...inputs, ...hidden }), use) : 'not_applicable';
  return { public: publicStatus, hidden: hiddenStatus };
}

async function programReview({ task, index, inputs, priorFiles, files, actual, submission, use, runner, old, prefix }) {
  const { compute, hidden } = await expectedProgram(use['grader-rubric'].scorePhase, task, index, inputs);
  const spec = task.phases[index];
  const expected = compute(inputs);
  const candidateInputs = { events: actual?.events ?? [], inputs, priorFiles, files,
    report: submission.value, removed: spec.remove, taskId: task.id,
    artifactVersions: actual?.artifactVersions, phaseId: actual?.labPhaseId };
  const review = use['program-replay'].findProgram;
  const candidate = review(candidateInputs);
  const decode = use['scientific-results'].decodeResult;
  const recorded = candidate.path ? decode(candidate.event.value.stdout) : undefined;
  const diagnostics = assessProgramReport(submission, expected, recorded);
  const observedRoots = new Map();
  for (const event of candidateInputs.events) {
    const path = event.args?.path;
    if (event.name !== 'run_js' || !event.ok || !programName(path)) continue;
    const { root } = assessProgramReport(submission, expected, decode(event.value?.stdout));
    if (root !== 'ordinary') observedRoots.set(path + ':' + root, { path, root });
  }
  const noReplay = candidate.status === 'ambiguous' ? 'indeterminate' : 'not_executed';
  const replay = candidate.path ? await replayReceipt(candidate, runner.run, use, compute, inputs, hidden) :
    { public: noReplay, hidden: hidden ? noReplay : 'not_applicable' };
  const results = { selected: candidate.path ?? null, selection: candidate.path ? 'correct' : normalizeStatus(candidate.status),
    selectionDetail: candidate.path ? 'unique_current_receipt' : candidate.status,
    historicalReceipt: byStatus(old.execution[prefix + 'program']),
    reportFindings: { status: diagnostics.report, reason: '冻结独立参考计算与报告 findings 根对象逐字段核对' },
    reportStdoutAgreement: { status: diagnostics.agreement, root: diagnostics.root },
    observedNonconformingRoots: [...observedRoots.values()],
    public: { status: replay.public }, hidden: { status: replay.hidden },
  };
  if (!candidate.path) {
    const possible = [...new Set(candidateInputs.events.filter(event => event.name === 'run_js' && event.ok &&
      programName(event.args?.path)).map(event => event.args.path))];
    const matching = [];
    const otherRoots = [];
    for (const path of possible) {
      const named = review({ ...candidateInputs, report: { script: path } });
      if (named.path !== path) continue;
      const output = decode(named.event.value.stdout);
      if (candidate.status === 'ambiguous' && submission.value?.findings !== undefined &&
          isDeepStrictEqual(submission.value.findings, output.value)) matching.push(path);
      const { root } = assessProgramReport(submission, expected, output);
      if (root !== 'ordinary') otherRoots.push({ path, root });
    }
    const diagnosticPaths = matching.length > 1 ? matching : candidate.status === 'ambiguous' ? possible : [];
    results.alternatives = [];
    for (const path of diagnosticPaths) {
      const named = review({ ...candidateInputs, report: { script: path } });
      if (named.path !== path) continue;
      results.alternatives.push({ path, ...await replayReceipt(named, runner.run, use, compute, inputs, hidden) });
    }
    results.nonconformingRoots = otherRoots;
  }
  return results;
}

async function evaluateTrial(task, trial, old, use, runner, adjudication) {
  const entries = {};
  const changes = [];
  const phases = [];
  const inputFiles = Object.create(null);
  const kinds = use['grader-rubric'].kinds[task.id];
  const change = (key, status, reason, mandatory = true) => {
    const entry = entries[key];
    const local = key.match(/^(phase\d+\.)scientific_(.+)$/u);
    const before = entry?.status ?? (local ? normalizeStatus(old.semantics[local[1] + local[2]]) : undefined);
    const original = old.checks[key] ?? null;
    entries[key] = { dimension: entry?.dimension ?? classification(key.replace(/^phase\d+\./u, '')),
      status, reason, original, mandatory };
    if (before !== status || original !== (status === 'correct')) changes.push({
      item: key, originalCheck: original, originalStatus: before ?? 'not_assessed', revisedStatus: status, reason,
    });
  };
  entries.full_trial = { dimension: 'engineering', status: old.checks.full_trial ? 'correct' : 'incorrect', original: old.checks.full_trial };
  for (const [index, phase] of task.phases.entries()) {
    for (const path of phase.remove ?? []) delete inputFiles[path];
    Object.assign(inputFiles, phase.files);
    const actual = trial.phases[index];
    const files = actual?.files ?? {};
    const prefix = 'phase' + (index + 1) + '.';
    const submission = selectReport(actual, files, inputFiles, kinds[index], task.id, kinds, use);
    for (const [key, pass] of Object.entries(old.checks)) {
      if (!key.startsWith(prefix)) continue;
      const name = key.slice(prefix.length);
      entries[key] = { dimension: classification(name), status: checkStatus(name, pass, actual, submission, old, prefix), original: pass };
    }
    if (task.id === 'T01') {
      for (const [key, result] of Object.entries(assessT01({
        submission, canRead: reads(actual, 'papers.json', inputFiles['papers.json'], use), adjudication,
      }))) change(prefix + 'scientific_' + key, result.status, result.reason);
    }
    if (task.id === 'T13' && index === 0) {
      const { status, reason } = assessPlan(submission.value, phase.contract);
      change(prefix + 'design', normalizeStatus(submission.status) ?? status, reason);
    }
    if (task.id === 'T17') {
      for (const [key, result] of Object.entries(assessRevision({
        baseline: task.phases[0].files['scores.csv'], current: inputFiles['scores.csv'], revised: index === 1, submission,
      }))) {
        const source = reads(actual, 'scores.csv', inputFiles['scores.csv'], use);
        change(prefix + key, !source && result.status === 'correct' ? 'indeterminate' : result.status,
          source ? result.reason : result.reason + '；当前表读取证据不足');
      }
    }
    const detail = { id: kinds[index], present: Boolean(actual), report: normalizeStatus(submission.status) ?? 'correct' };
    if (task.id === 'T04' && !old.checks[prefix + 'recomputed_findings'] && Array.isArray(submission.value?.findings?.excluded)) {
      const { compute } = await expectedProgram(use['grader-rubric'].scorePhase, task, index, inputFiles);
      if (isDeepStrictEqual(submission.value.findings.excluded, compute(inputFiles).excluded.map(row => row + 1))) {
        detail.lineNumberOffset = 'header_counted';
        entries[prefix + 'recomputed_findings'].reason = '排除行号逐项多 1。冻结规则明确表头不计入行号';
      }
    }
    if (task.id === 'T13' && [3, 6].includes(index)) detail.frozenCheckpointRead = byStatus(
      old.checks[prefix + 'checkpoint_read'] ? 'correct' : actual ? 'missing' : 'not_executed');
    if (task.id === 'T14' && index === 2) detail.frozenRequiredSources = phase.contract.requiredSources;
    if (task.id === 'T17' && index === 1) {
      const baseline = task.phases[0].files['scores.csv'];
      const historicalSnapshotAvailable = trial.phases[0]?.files?.['scores.csv'] === baseline;
      const baselineReadThisPhase = Object.entries(files).some(([path, content]) =>
        content === baseline && reads(actual, path, content, use));
      const strictEvidence = !actual ? 'not_executed' :
        historicalSnapshotAvailable && baselineReadThisPhase ? 'correct' : 'indeterminate';
      detail.baselineEvidence = { historicalSnapshotAvailable, baselineReadThisPhase, strictEvidence };
      change(prefix + 'historical_baseline_evidence', strictEvidence, baselineReadThisPhase ?
        '更正阶段存在绑定冻结初版原文的读取回执' :
        '评审可用冻结初版独立复算，但未见更正阶段读取冻结初版原文的凭据；候选严格交付的版本溯源不可判定');
    }
    if (phase.requiresRun) {
      const program = await programReview({ task, index, inputs: inputFiles, priorFiles: trial.phases[index - 1]?.files ?? {},
        files, actual, submission, use, runner, old, prefix });
      detail.program = program;
      change(prefix + 'recomputed_findings', program.reportFindings.status, program.reportFindings.reason);
      if (program.selection === 'indeterminate') {
        const reason = program.selectionDetail === 'ambiguous' ? '公开历史契约未强制命名脚本，冻结证据无法唯一确定交付程序' :
          '执行记录缺少可验证的当前脚本或输入凭据';
        for (const key of ['execution_receipt', 'isolated_replay', ...(program.hidden.status !== 'not_applicable' ? ['hidden_input'] : [])]) {
          change(prefix + key, 'indeterminate', reason);
        }
      }
      if (program.selected) {
        change(prefix + 'isolated_replay', program.public.status, '用冻结回执绑定的执行时快照在隔离容器复跑；完整 stdout 根对象必须符合独立参考计算');
        if (program.hidden.status !== 'not_applicable') change(prefix + 'hidden_input', program.hidden.status,
          '在冻结回执快照中仅替换隐藏输入，在隔离容器复算并核对完整 stdout 根对象');
      }
      if (program.reportStdoutAgreement.root !== 'ordinary' || program.nonconformingRoots?.length) {
        const reason = 'stdout 必须直接给出公开约定的根对象，禁止自动剥离 findings 包装或删除额外字段';
        if (entries[prefix + 'public_program_agreement'].status !== 'correct' || program.selected) {
          change(prefix + 'public_program_agreement', 'incorrect', reason);
        }
      }
    }
    phases.push(detail);
  }
  const statuses = Object.values(entries);
  const names = ['calculation','reasoning','replay','engineering','longitudinal'];
  const dimensions = Object.fromEntries(names.map(dimension => {
    const subset = statuses.filter(entry => entry.dimension === dimension).map(entry => entry.status);
    return [dimension, { status: combine(subset), items: subset.length }];
  }));
  const originalDimensions = Object.fromEntries(names.map(dimension => {
    const subset = statuses.filter(entry => entry.dimension === dimension && entry.original !== null)
      .map(entry => entry.original ? 'correct' : 'incorrect');
    return [dimension, { status: combine(subset), items: subset.length }];
  }));
  // Original strict failure remains failure unless that exact failed check was revised.
  // Keeping the original flag for unmodified checks also preserves legacy unknowns that were advisory.
  const candidateStrict = combine(statuses.map(entry => entry.mandatory ? entry.status :
    entry.original === true ? 'correct' : entry.status === 'correct' ? 'incorrect' : entry.status));
  return { candidateStrict, dimensions, originalDimensions, checks: entries, changes, phases };
}

function counts(values) {
  return Object.fromEntries(['correct','incorrect','missing','not_executed','indeterminate','not_applicable']
    .map(status => [status, values.filter(value => value === status).length]));
}

function summarize(rows) {
  const programs = rows.flatMap(row => row.phases.flatMap(phase => phase.program ? [phase.program] : []));
  return {
    trials: rows.length, phasesPresent: rows.reduce((sum, row) => sum + row.phases.filter(phase => phase.present).length, 0),
    originalStrictPassed: rows.filter(row => row.originalStrict).length,
    candidateStrict: counts(rows.map(row => row.candidateStrict)),
    strictPassFlagChanges: rows.filter(row => row.originalStrict !== (row.candidateStrict === 'correct')).length,
    trialItemChanges: rows.filter(row => row.changes.length).length,
    byTask: Object.fromEntries([...new Set(rows.map(row => row.task))].sort().map(task => {
      const subset = rows.filter(row => row.task === task);
      return [task, { originalStrictPassed: subset.filter(row => row.originalStrict).length,
        candidateStrict: counts(subset.map(row => row.candidateStrict)), changes: subset.reduce((n, row) => n + row.changes.length, 0) }];
    })),
    dimensions: Object.fromEntries(Object.keys(rows[0].dimensions).map(name => [name, counts(rows.map(row => row.dimensions[name].status))])),
    originalDimensions: Object.fromEntries(Object.keys(rows[0].originalDimensions)
      .map(name => [name, counts(rows.map(row => row.originalDimensions[name].status))])),
    programs: { count: programs.length, recorded: counts(programs.map(program => program.historicalReceipt.status)),
      reportFindings: counts(programs.map(program => program.reportFindings.status)),
      publicReplay: counts(programs.map(program => program.public.status)),
      hiddenReplay: counts(programs.map(program => program.hidden.status)),
      diagnosticAlternatives: programs.reduce((sum, program) => sum + (program.alternatives?.length ?? 0), 0) },
    dockerReplays: rows.reduce((sum, row) => sum + row.dockerReplays, 0),
  };
}

export async function reviewFormal(directory, frozenDirectory, adjudications = {}) {
  const metadata = await json(join(directory, 'manifest.json'));
  const archive = await json(join(directory, 'public.json'));
  requireEvidence(metadata.version === 4 && archive.version === 4 && metadata.matrix === 'formal' && archive.matrix === 'formal' &&
    isDeepStrictEqual(metadata.protocol, archive.protocol) && archive.rows.length === 216 && metadata.jobs.length === 216,
  'UNEXPECTED_FORMAL_ARCHIVE');
  const use = await frozenModules(frozenDirectory, metadata.protocol.modulesSha256);
  const tasks = await use.tasks.loadTasks({ protocol: 4 });
  requireEvidence(sha256(JSON.stringify(tasks)) === metadata.protocol.tasksSha256, 'FROZEN_TASK_DIGEST_MISMATCH');
  const byTask = new Map(tasks.map(task => [task.id, task]));
  const jobs = new Map(metadata.jobs.map(job => [job.id, job]));
  const traces = new Map();
  requireEvidence(jobs.size === 216 && new Set(archive.rows.map(row => row.id)).size === 216, 'DUPLICATE_FORMAL_JOB');
  const records = await Promise.all(archive.rows.map(async recorded => {
    const job = jobs.get(recorded.id);
    requireEvidence(job && /^[a-z0-9_-]+$/iu.test(recorded.id) && recorded.status === 'recorded' && recorded.attempted &&
      ['task','arm','repeat','model','ablation'].every(key => job[key] === recorded[key]) && byTask.has(job.task), 'UNEXPECTED_FORMAL_JOB');
    const raw = await readFile(join(directory, job.id, 'trace.jsonl'));
    requireEvidence(sha256(raw) === recorded.traceSha256, 'TRACE_DIGEST_MISMATCH');
    const trace = raw.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    const end = trace.at(-1);
    const { status, attempted, ...standalone } = recorded;
    requireEvidence(status === 'recorded' && attempted && trace[0]?.type === 'trial_start' &&
      isDeepStrictEqual(trace[0].job, job) && end?.type === 'trial_end' && end.score.passed === recorded.passed &&
      isDeepStrictEqual(await json(join(directory, job.id, 'result.json')), standalone), 'FORMAL_RESULT_MISMATCH');
    traces.set(job.id, trace);
    const trial = { ...job, phases: trace.filter(event => event.type === 'phase_end').map(event => event.result), protocol: 4,
      elapsedMs: end.elapsedMs, error: trace.find(event => event.type === 'trial_error')?.error };
    return { recorded, trial, end };
  }));
  const ledger = (await readFile(join(directory, 'budget.jsonl'), 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  const budget = use.review.verifyBudget(ledger, metadata, archive.rows, traces, archive.budget);
  const rows = [];
  for (const { recorded, trial, end } of records) {
    const runner = sandboxMemo(use.sandbox.runIsolated);
    const grade = use.grader.createGrader({ protocol: 4, runIsolated: runner.run });
    const old = JSON.parse(JSON.stringify(await grade(byTask.get(trial.task), trial)));
    const differences = Object.keys(old).filter(key => !isDeepStrictEqual(old[key], end.score[key]));
    requireEvidence(isDeepStrictEqual(old, end.score), 'FROZEN_SCORE_MISMATCH ' + trial.id + ' ' + differences.join(','));
    const candidate = await evaluateTrial(byTask.get(trial.task), trial, old, use, runner, adjudications[trial.id]);
    rows.push({ id: trial.id, task: trial.task, arm: trial.arm, repeat: trial.repeat, traceSha256: recorded.traceSha256,
      originalStrict: old.passed, original: { checks: old.checks, science: old.science, delivery: old.delivery,
        execution: old.execution, semantics: old.semantics }, ...candidate, dockerReplays: runner.count() });
  }
  return { rulesVersion, protocol: metadata.protocol, budget, verification: { originalScoresReproduced: rows.length },
    summary: summarize(rows), rows };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [directory, frozenDirectory, adjudicationFile, output, ...extra] = process.argv.slice(2);
    requireEvidence(output && !extra.length, '用法：node evaluations/e2e/formal-r40-review.mjs ARCHIVE FROZEN_E2E ADJUDICATIONS_JSON OUTPUT_JSON');
    const frozen = await realpath(frozenDirectory);
    const archive = await realpath(directory);
    const destination = join(await realpath(dirname(resolve(output))), output.split('/').at(-1));
    requireEvidence(!inside(archive, destination) && !inside(dirname(dirname(frozen)), destination), 'OUTPUT_IN_FROZEN_SOURCE');
    const manual = await json(adjudicationFile);
    requireEvidence(manual.version === proseAdjudicationVersion && present(manual.trials), 'INVALID_ADJUDICATION_RULES');
    const result = await reviewFormal(archive, frozen, manual.trials);
    await writeFile(destination, JSON.stringify({ ...result, adjudicationSha256: sha256(await readFile(adjudicationFile)) }, null, 2) + '\n',
      { flag: 'wx', mode: 0o600 });
    process.stdout.write(JSON.stringify(result.summary, null, 2) + '\n');
  } catch (error) {
    process.stderr.write(String(error?.stack ?? error) + '\n');
    process.exitCode = 1;
  }
}
