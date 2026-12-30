import { access, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function readResults(directory, jobs) {
  return Promise.all(jobs.map(async job => {
    if (job.blocked) return { ...job, attempted: false, passed: null, status: 'blocked' };
    let attempted = false;
    try {
      await access(join(directory, job.id, 'attempt'), constants.F_OK);
      attempted = true;
      const row = JSON.parse(await readFile(join(directory, job.id, 'result.json'), 'utf8'));
      if (row.id !== job.id || row.arm !== job.arm || row.task !== job.task || row.repeat !== job.repeat || row.model !== job.model ||
          row.ablation !== job.ablation) throw new Error('实验结果与编号不符');
      return { ...row, attempted, status: 'recorded' };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { ...job, attempted, passed: null, status: attempted ? 'interrupted' : 'pending' };
    }
  }));
}

function mean(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function normalizeArgs(value) {
  if (Array.isArray(value)) return value.map(normalizeArgs);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, normalizeArgs(value[key])]));
}

export function toolRepetition(phaseEvents) {
  const blank = () => ({ executed: 0, successful: 0, repeated: 0, repeatedAfterSuccess: 0, recoveredAfterFailure: 0 });
  const totals = blank();
  const byTool = Object.create(null);
  for (const events of phaseEvents) {
    const seen = new Map();
    for (const event of Array.isArray(events) ? events : []) {
      if (!['list_files', 'read_file', 'write_file', 'run_js'].includes(event?.name) || typeof event.ok !== 'boolean') continue;
      const key = JSON.stringify([event.name, normalizeArgs(event.args)]);
      const previous = seen.get(key);
      for (const target of [totals, byTool[event.name] ??= blank()]) {
        target.executed++;
        if (event.ok) target.successful++;
        if (!previous) continue;
        target.repeated++;
        if (previous.ok && event.ok) target.repeatedAfterSuccess++;
        if (!previous.ok && event.ok) target.recoveredAfterFailure++;
      }
      seen.set(key, event);
    }
  }
  return { ...totals, repeatedRate: totals.executed ? totals.repeated / totals.executed : null, byTool };
}

function counts(rows, field) {
  const output = Object.create(null);
  for (const row of rows) {
    for (const [key, count] of Object.entries(row?.[field] ?? {})) output[key] = (output[key] ?? 0) + count;
  }
  return output;
}

function sum(rows, get) {
  return rows.reduce((total, row) => total + (get(row) ?? 0), 0);
}

function measured(correct, required) {
  return { correct, required, rate: required ? correct / required : null };
}

function benchmarkSummary(eligible, recorded) {
  const scored = recorded.filter(row => row.benchmark).map(row => row.benchmark);
  if (!scored.length) return undefined;
  const ratio = (dimension, numerator, denominator) => measured(
    sum(scored, row => row.dimensions?.[dimension]?.[numerator]),
    sum(scored, row => row.dimensions?.[dimension]?.[denominator]),
  );
  const replay = suffix => {
    const verdicts = scored.flatMap(row => Object.entries(row.execution ?? {}))
      .filter(([name]) => name.endsWith('.' + suffix)).map(([, status]) => status);
    const attempted = verdicts.filter(status => status !== 'not_executed').length;
    return { required: verdicts.length, attempted, ...measured(verdicts.filter(status => status === 'correct').length, verdicts.length),
      statuses: counts(verdicts.map(status => ({ statuses: { [status]: 1 } })), 'statuses') };
  };
  const failures = eligible.filter(row => row.attempted && !row.passed).flatMap(row => (
    row.benchmark?.failureTags ?? (row.status === 'interrupted' ? ['termination'] : ['scoring'])
  ));
  const semanticCounts = counts(scored.map(row => row.semanticDimension), 'counts');
  const semanticRequired = sum(scored, row => row.semanticDimension?.required);
  return {
    scientific: ratio('scientific', 'correct', 'required'),
    engineering: ratio('engineering', 'correct', 'required'),
    strict: measured(eligible.filter(row => row.passed).length, eligible.filter(row => row.attempted).length),
    scientificStatuses: counts(scored.map(row => row.dimensions?.scientific), 'counts'),
    engineeringStatuses: counts(scored.map(row => row.dimensions?.engineering), 'counts'),
    ...(semanticRequired ? { semantics: {
      required: semanticRequired,
      decidable: measured(semanticCounts.correct ?? 0, (semanticCounts.correct ?? 0) + (semanticCounts.incorrect ?? 0)),
      statuses: semanticCounts,
    } } : {}),
    execution: {
      scheduledFaults: sum(recorded, row => row.metrics?.scheduledFaults),
      injectedFaults: sum(recorded, row => row.metrics?.injectedFaults),
      successfulRetries: sum(recorded, row => row.metrics?.recoveredFaults),
      programResults: replay('program'),
      publicReplay: replay('public_replay'), hiddenReplay: replay('hidden_replay'),
      normalTerminations: sum(scored, row => row.normalTerminations),
      requiredTerminations: sum(recorded, row => row.metrics?.requiredPhases),
    },
    evidence: {
      citations: ratio('evidence', 'validCitations', 'actualCitations'),
      claims: ratio('evidence', 'supportedClaims', 'requiredClaims'),
    },
    memory: {
      staleProjections: measured(sum(scored, row => row.memory.staleProjections), sum(scored, row => row.memory.projections)),
      incorrectPropagations: measured(sum(scored, row => row.memory.incorrectPropagation),
        scored.filter(row => typeof row.memory.incorrectPropagation === 'number').length),
      verifiedCitations: measured(sum(scored, row => row.memory.verifiedCitations), sum(scored, row => row.memory.citations)),
      retainedFragments: sum(scored, row => row.memory.retainedFragments),
      retainedEntries: sum(scored, row => row.memory.retainedEntries),
    },
    context: counts(scored, 'context'),
    cost: {
      inputTokens: sum(recorded, row => row.inputTokens),
      outputTokens: sum(recorded, row => row.outputTokens),
      elapsedMs: sum(recorded, row => row.elapsedMs),
    },
    failureTags: counts(failures.map(tag => ({ tags: { [tag]: 1 } })), 'tags'),
  };
}

function diagnostics(eligible, scored) {
  const recorded = eligible.filter(row => row.status === 'recorded');
  const passed = scored.filter(row => row.passed).length;
  const costUsd = sum(recorded, row => row.costUsd);
  const toolRows = recorded.filter(row => row.toolRepetition);
  const tools = toolRows.length === recorded.length && recorded.length ? {
    executed: sum(toolRows, row => row.toolRepetition.executed),
    successful: sum(toolRows, row => row.toolRepetition.successful),
    repeated: sum(toolRows, row => row.toolRepetition.repeated),
    repeatedAfterSuccess: sum(toolRows, row => row.toolRepetition.repeatedAfterSuccess),
    recoveredAfterFailure: sum(toolRows, row => row.toolRepetition.recoveredAfterFailure),
  } : null;
  if (tools) {
    tools.successRate = tools.executed ? tools.successful / tools.executed : null;
    tools.repeatedRate = tools.executed ? tools.repeated / tools.executed : null;
  }
  const requestDetails = recorded.length > 0 && recorded.every(row => row.requestDiagnostics);
  const completeCost = recorded.length === eligible.filter(row => row.attempted).length;
  const benchmark = benchmarkSummary(eligible, recorded);
  return {
    passed, costUsd, costPerSuccessUsd: passed && completeCost ? costUsd / passed : null, costCoverage: recorded.length,
    failed: scored.length - passed, interrupted: eligible.filter(row => row.status === 'interrupted').length,
    modelRequests: sum(recorded, row => row.modelRequests),
    meteredCostUsd: requestDetails ? sum(recorded, row => row.requestDiagnostics.meteredCostUsd) : null,
    estimatedCostUsd: requestDetails ? sum(recorded, row => row.requestDiagnostics.estimatedCostUsd) : null,
    missingUsageTotal: requestDetails ? sum(recorded, row => row.requestDiagnostics.missingUsage) : null,
    unmeteredOrEstimatedResponses: sum(recorded, row => row.estimatedRequests),
    requestErrors: requestDetails ? counts(recorded.map(row => row.requestDiagnostics), 'errors') : null,
    responseValidationErrors: requestDetails ? counts(recorded.map(row => row.requestDiagnostics), 'validationErrors') : null,
    blockedRequestReasons: requestDetails ? counts(recorded.map(row => row.requestDiagnostics), 'blocked') : null,
    finishReasons: requestDetails ? counts(recorded.map(row => row.requestDiagnostics), 'finishReasons') : null,
    failedTaskReasons: counts(scored.filter(row => !row.passed).map(row => ({ reasons: Object.fromEntries(
      (row.errors?.length ? row.errors : ['CHECKS_FAILED']).map(code => [code, 1]),
    ) })), 'reasons'),
    tools,
    ...(benchmark ? { benchmark } : {}),
  };
}

function bootstrap(values, iterations = 4000) {
  if (values.length < 2) return null;
  let state = 0x821b7234;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 4294967296 * values.length);
  };
  const sampled = Array.from({ length: iterations }, () => mean(values.map(() => values[next()]))).sort((a, b) => a - b);
  return [sampled[Math.floor(iterations * 0.025)], sampled[Math.ceil(iterations * 0.975) - 1]];
}

// 在相同任务、重复和模型中配对，再以任务为单位重采样。
export function paired(rows, treatment, control) {
  const key = row => `${row.task}:${row.repeat}:${row.model}`;
  const controlRows = new Map(rows.filter(row => control(row) && typeof row.passed === 'boolean').map(row => [key(row), row]));
  const deltas = new Map();
  let pairs = 0;
  for (const row of rows.filter(treatment)) {
    const match = controlRows.get(key(row));
    if (typeof row.passed !== 'boolean' || !match) continue;
    const values = deltas.get(row.task) ?? [];
    values.push(Number(row.passed) - Number(match.passed));
    deltas.set(row.task, values);
    pairs++;
  }
  const taskDeltas = [...deltas].sort(([a], [b]) => a.localeCompare(b)).map(([task, differences]) => ({ task, difference: mean(differences) }));
  const values = taskDeltas.map(item => item.difference);
  return { pairs, tasks: taskDeltas.length, difference: mean(values), interval95: bootstrap(values), taskDeltas };
}

export function summarize(rows, references = []) {
  const groups = [];
  const models = [...new Set(rows.map(row => row.model))];
  for (const model of models) {
    for (const arm of [...new Set(rows.filter(row => row.model === model).map(row => row.arm))]) {
      for (const ablation of [...new Set(rows.filter(row => row.model === model && row.arm === arm).map(row => row.ablation))]) {
        const eligible = rows.filter(row => row.model === model && row.arm === arm && row.ablation === ablation);
        const scored = eligible.filter(row => typeof row.passed === 'boolean');
        groups.push({ model, arm, ablation, planned: eligible.length, attempted: eligible.filter(row => row.attempted).length,
          scored: scored.length, passRate: mean(scored.map(row => Number(row.passed))), ...diagnostics(eligible, scored) });
      }
    }
  }
  const contrasts = [];
  for (const model of models) {
    const selected = rows.filter(row => row.model === model);
    if (selected.some(row => row.ablation)) {
      const matchingReferences = references.filter(row => row.model === model && row.arm === 'D' && !row.ablation);
      for (const ablation of [...new Set(selected.map(row => row.ablation).filter(Boolean))]) {
        contrasts.push({ model, treatment: ablation, control: 'formal:D', ...paired([...selected, ...matchingReferences],
          row => row.ablation === ablation, row => row.arm === 'D' && !row.ablation) });
      }
      continue;
    }
    for (const [treatment, control] of [['B', 'A'], ['C', 'B'], ['D', 'C'], ['D', 'A']]) {
      contrasts.push({ model, treatment, control, ...paired(selected, row => row.arm === treatment, row => row.arm === control) });
    }
  }
  return { groups, contrasts };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [, , archive, ...extra] = process.argv;
    if (!archive || extra.length) throw new Error('用法：node evaluations/e2e/summary.mjs ARCHIVE.json');
    const { rows, references } = JSON.parse(await readFile(archive, 'utf8'));
    process.stdout.write(JSON.stringify(summarize(rows, references), null, 2) + '\n');
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 2;
  }
}
