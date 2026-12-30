import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const arms = ['L', 'D'];
const tasks = Array.from({ length: 18 }, (_, index) => 'T' + String(index + 1).padStart(2, '0'));
const replays = ['correct', 'incorrect', 'not_executed'];
const failureKinds = ['receipt_binding', 'phase_limit', 'scientific_result', 'execution_or_public_replay'];
const seed = 20_261_230;
const draws = 10_000;
const unit = 1_000_000_000;

const local = name => new URL(name, import.meta.url);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const sum = (rows, value) => rows.reduce((total, row) => total + value(row), 0);
const integer = value => Number.isSafeInteger(value) && value >= 0;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function validateTrial(trial) {
  const label = `${trial.task}/${trial.repeat}/${trial.arm}`;
  const counts = [trial.normalEnds, trial.requests, trial.extractionRequests, trial.inputTokens,
    trial.outputTokens, trial.estimatedNanodollars];
  check(counts.every(integer) && trial.extractionRequests <= trial.requests, `Invalid counts at ${label}`);
  check(trial.estimatedNanodollars === 300 * trial.inputTokens + 1200 * trial.outputTokens,
    `Usage disagrees with archived rates at ${label}`);
  check([trial.scientific, trial.engineering].every(pair =>
    Array.isArray(pair) && pair.length === 2 && pair.every(integer) && pair[0] <= pair[1]),
  `Invalid scoring denominator at ${label}`);
  check(typeof trial.strictPass === 'boolean' && typeof trial.infrastructureFailure === 'boolean' &&
    (trial.strictPass ? trial.failure === null : failureKinds.includes(trial.failure)), `Invalid verdict at ${label}`);
  check(Array.isArray(trial.pendingReview) && new Set(trial.pendingReview).size === trial.pendingReview.length &&
    trial.pendingReview.every(item => /^phase\d+\.[a-z0-9_]+$/iu.test(item)), `Invalid review status at ${label}`);
  check(Array.isArray(trial.phases) && trial.phases.length > 0 &&
    trial.normalEnds === trial.phases.filter(phase => phase.outcome === 'completed').length,
  `Invalid phase counts at ${label}`);
  for (const [index, phase] of trial.phases.entries()) {
    check(phase.phase === index + 1 && ['completed', 'incomplete', 'error'].includes(phase.outcome) &&
      typeof phase.restart === 'boolean' && typeof phase.injectedFault === 'boolean' &&
      [phase.publicReplay, phase.hiddenReplay].every(value => value === null || replays.includes(value)) &&
      integer(phase.carriedEntries) && integer(phase.staleCarriedEntries) && phase.staleCarriedEntries <= phase.carriedEntries,
    `Invalid phase ${index + 1} at ${label}`);
  }
}

function pairTrials(trials) {
  check(Array.isArray(trials) && trials.length === tasks.length * 3 * 2, 'Expected 108 trials');
  const pairs = [];
  for (const task of tasks) {
    for (let repeat = 1; repeat <= 3; repeat++) {
      const index = pairs.length;
      const ordered = trials.slice(2 * index, 2 * index + 2);
      const first = arms[index % 2];
      check(ordered.every(row => row.task === task && row.repeat === repeat) &&
        ordered[0].arm === first && ordered[1].arm !== first && arms.includes(ordered[1].arm),
      `Incorrect pair or order at ${task}/${repeat}`);
      ordered.forEach(validateTrial);
      const [L, D] = first === 'L' ? ordered : ordered.toReversed();
      check(L.phases.length === D.phases.length && L.phases.every((phase, phaseIndex) => {
        const other = D.phases[phaseIndex];
        const appliesInBoth = name => (phase[name] === null) === (other[name] === null);
        return phase.restart === other.restart && phase.injectedFault === other.injectedFault &&
          appliesInBoth('publicReplay') && appliesInBoth('hiddenReplay');
      }), `Mismatched phase design at ${task}/${repeat}`);
      pairs.push({ task, first, L, D });
    }
  }
  check(sum(trials, trial => trial.phases.length) === 186, 'Expected 186 phases');
  return pairs;
}

function compare(pairs, includedTasks) {
  const differences = includedTasks.map(task => {
    const group = pairs.filter(pair => pair.task === task);
    check(group.length > 0, 'No observed pairs for ' + task);
    return sum(group, ({ L, D }) => Number(D.strictPass) - Number(L.strictPass)) / group.length;
  });
  const mean = values => sum(values, value => value) / values.length;
  let state = seed;
  const estimates = Array.from({ length: draws }, () => mean(differences.map(() => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return differences[Math.floor(state * differences.length / 2 ** 32)];
  }))).sort((left, right) => left - right);
  const counts = { bothPass: 0, bothFail: 0, onlyLPass: 0, onlyDPass: 0 };
  for (const { L, D } of pairs) {
    const outcome = L.strictPass ? (D.strictPass ? 'bothPass' : 'onlyLPass') : (D.strictPass ? 'onlyDPass' : 'bothFail');
    counts[outcome]++;
  }
  const percentage = value => Number((100 * value).toFixed(2));
  return {
    tasks: differences.length, pairs: pairs.length, counts,
    strictPass: Object.fromEntries(arms.map(arm => [arm, pairs.filter(pair => pair[arm].strictPass).length])),
    differencePercentagePoints: percentage(mean(differences)),
    percentile95: [percentage(estimates[250]), percentage(estimates[9749])],
  };
}

function armSummary(trials) {
  const phases = trials.flatMap(trial => trial.phases);
  const pass = trials.filter(trial => trial.strictPass).length;
  const usd = sum(trials, trial => trial.estimatedNanodollars) / unit;
  const score = name => [0, 1].map(part => sum(trials, trial => trial[name][part]));
  const replay = name => Object.fromEntries(replays.map(status =>
    [status, phases.filter(phase => phase[name] === status).length]));
  const pendingTrials = trials.filter(trial => trial.pendingReview.length);
  return {
    strictPass: [pass, trials.length],
    scientific: score('scientific'), engineering: score('engineering'),
    normalEnds: [sum(trials, trial => trial.normalEnds), phases.length],
    publicReplay: replay('publicReplay'), hiddenReplay: replay('hiddenReplay'),
    requests: sum(trials, trial => trial.requests),
    extractionRequests: sum(trials, trial => trial.extractionRequests),
    inputTokens: sum(trials, trial => trial.inputTokens),
    outputTokens: sum(trials, trial => trial.outputTokens),
    estimatedUsd: usd, estimatedUsdPerStrictPass: Number((usd / pass).toFixed(7)),
    failures: Object.fromEntries(failureKinds.map(kind => [kind, trials.filter(trial => trial.failure === kind).length])),
    pendingReview: {
      trials: pendingTrials.length,
      items: sum(pendingTrials, trial => trial.pendingReview.length),
      strictPass: pendingTrials.filter(trial => trial.strictPass).length,
    },
    carriedEntries: sum(phases, phase => phase.carriedEntries),
    staleCarriedEntries: sum(phases, phase => phase.staleCarriedEntries),
  };
}

async function main(args) {
  check(args.length === 0 || (args.length === 1 && args[0] === '--verify'), 'Usage: node evaluations/paired-ld/recompute.mjs [--verify]');
  const bytes = await readFile(local('trials.json'));
  if (args.length) {
    const expected = await readFile(local('SHA256SUMS'), 'utf8');
    const patch = await readFile(local('worker-wiring.patch'));
    check(expected === `${sha256(bytes)}  trials.json\n${sha256(patch)}  worker-wiring.patch\n`, 'Archive SHA-256 mismatch');
  }
  const trials = JSON.parse(bytes);
  const pairs = pairTrials(trials);
  const longitudinal = tasks.slice(12, 17);
  const eligible = pairs.filter(({ L, D }) => !L.infrastructureFailure && !D.infrastructureFailure);
  const byArm = Object.fromEntries(arms.map(arm => [arm, armSummary(trials.filter(trial => trial.arm === arm))]));
  const savings = key => Number((100 * (1 - byArm.D[key] / byArm.L[key])).toFixed(2));
  const report = {
    method: { draws, seed, unit: 'task' },
    primary: compare(pairs, tasks),
    longitudinal: compare(pairs.filter(pair => longitudinal.includes(pair.task)), longitudinal),
    remaining: compare(pairs.filter(pair => !longitudinal.includes(pair.task)), tasks.filter(task => !longitudinal.includes(task))),
    infrastructureSensitivity: { excludedPairs: pairs.length - eligible.length, ...compare(eligible, tasks) },
    firstInPair: Object.fromEntries(arms.map(arm => [arm, pairs.filter(pair => pair.first === arm).length])),
    byArm,
    estimatedUsd: sum(trials, trial => trial.estimatedNanodollars) / unit,
    costReductionPercent: { total: savings('estimatedUsd'), perStrictPass: savings('estimatedUsdPerStrictPass') },
    byTask: Object.fromEntries(tasks.map(task => [task, Object.fromEntries(arms.map(arm =>
      [arm, trials.filter(trial => trial.task === task && trial.arm === arm && trial.strictPass).length]))])),
  };
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (args.length) process.stderr.write('Verified archive SHA-256 and trial consistency.\n');
}

main(process.argv.slice(2)).catch(error => {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
});
