import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const baseline = '891065d751b53b28b14d9969749ea1915407f989';
const files = ['scientific-semantics.mjs', 'grader-reference.mjs'];
// These hashes were checked against the documented V5 source archive.
const frozen = [
  '3233f4d4b34a541673836c0766f9fbc9e32bb82560209bb3548f0018462710a1',
  'ea187e7fceca8caa067c596427b2be0b2c27cd61c579f4692221c4220c187291',
];
const usage = [
  'node evaluations/scoring-blind/compare.mjs predict FROZEN_WORKSPACE',
  'node evaluations/scoring-blind/compare.mjs summarize PREDICTIONS_JSON HIDDEN_LABELS_JSON',
].join('\n');
const worker = fileURLToPath(new URL('score-worker.mjs', import.meta.url));
const statuses = ['correct', 'incorrect', 'missing', 'pending_review'];
const expectedModels = ['v5-frozen', 'current'];

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const parse = bytes => JSON.parse(bytes.toString('utf8'));
const rate = (count, total) => ({ count, total, rate: total ? count / total : null });
const finalize = value => process.stdout.write(JSON.stringify(value, null, 2) + '\n');

function check(condition, reason) {
  if (!condition) throw new Error(reason);
}

async function loadCases() {
  const input = await readFile(new URL('cases.json', import.meta.url));
  const { version, sources, cases } = parse(input);
  const ids = new Set();
  for (const sample of cases) {
    const { id, task, check: target, source, document, readEvidence, language, risk } = sample;
    check(typeof id === 'string' && !ids.has(id), 'Duplicate or invalid blind case ID');
    check(Object.hasOwn(sources, source) && typeof readEvidence === 'boolean', 'Invalid blind case evidence');
    check(['en', 'zh'].includes(language) && typeof risk === 'string', 'Invalid blind case metadata');
    check(Object.keys(sample).length === 8 && typeof task === 'string' && typeof target === 'string' &&
      document && typeof document === 'object', 'Invalid blind case');
    ids.add(id);
  }
  check(ids.size > 0, 'Empty blind corpus');
  return { version, inputsSha256: hash(input), sources, cases };
}

export async function predictModel(paths, sourceTree, payload) {
  const contents = await Promise.all(paths.map(path => readFile(path)));
  const sha256 = contents.map(hash);
  check(!sourceTree || sha256.every((digest, offset) => digest === frozen[offset]), 'V5 source does not match frozen digests');
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'rsh-r29-scorer-'));
  try {
    const entryPoint = await realpath(worker);
    const modules = files.map(file => join(directory, file));
    await Promise.all(modules.map((file, index) => writeFile(file, contents[index])));
    const result = parse(execFileSync(process.execPath, [
      '--permission', ...[entryPoint, ...modules].map(file => '--allow-fs-read=' + file),
      entryPoint, pathToFileURL(modules[0]).href,
    ], { cwd: directory, input: payload, env: {}, timeout: 10_000 }));
    return { sourceTree, modules: Object.fromEntries(files.map((file, index) => [file, sha256[index]])), ...result };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function predict(frozenRoot, input) {
  // Pass only scoring arguments. Language, risk, administrative paths and hidden annotations stay outside the child.
  const payload = JSON.stringify({
    sources: input.sources,
    cases: input.cases.map(({ id, task, check, source, document, readEvidence }) =>
      ({ id, task, check, source, document, readEvidence })),
  });
  const root = resolve(frozenRoot);
  const originals = files.map(file => join(root, 'evaluations', 'e2e', file));
  const current = files.map(file => new URL('../e2e/' + file, import.meta.url));
  const models = {
    'v5-frozen': await predictModel(originals, baseline, payload),
    current: await predictModel(current, null, payload),
  };
  return { version: input.version, inputsSha256: input.inputsSha256, node: process.version, models };
}

function indexed(records, input, description) {
  const entries = new Map(records.map(record => [record.id, record]));
  check(records.length === input.cases.length && entries.size === records.length &&
    input.cases.every(({ id }) => entries.has(id)), description + ' does not match the held-out IDs');
  return entries;
}

function nativeStatus(verdict) {
  return verdict === 'unsupported' ? 'pending_review' : verdict;
}

function counts(cases) {
  const matrix = Object.fromEntries(statuses.map(expected => [
    expected, Object.fromEntries(statuses.map(predicted => [predicted, 0])),
  ]));
  for (const { expected, predicted } of cases) matrix[expected][predicted]++;
  const total = cases.length;
  const count = (predicate) => cases.filter(predicate).length;
  return {
    total,
    matrix,
    exactMatch: rate(count(row => row.predicted === row.expected), total),
    mismatch: rate(count(row => row.predicted !== row.expected), total),
    wrongAutoDecision: rate(count(row => ['correct', 'incorrect'].includes(row.predicted) && row.predicted !== row.expected),
      count(row => ['correct', 'incorrect'].includes(row.predicted))),
    falseAcceptance: rate(count(row => row.predicted === 'correct' && row.expected !== 'correct'), count(row => row.expected !== 'correct')),
    falseRejection: rate(matrix.correct.incorrect, count(row => row.expected === 'correct')),
    pendingReview: rate(count(row => row.predicted === 'pending_review'), total),
    missing: rate(count(row => row.predicted === 'missing'), total),
    unsupported: rate(count(row => row.native === 'unsupported'), total),
  };
}

function partitions(cases, by) {
  return Object.fromEntries([...new Set(cases.map(row => row[by]))].sort()
    .map(value => [value, counts(cases.filter(row => row[by] === value))]));
}

async function summarize(predictionsPath, labelPath, input) {
  const [predictionBytes, labelBytes] = await Promise.all([readFile(predictionsPath), readFile(labelPath)]);
  const predictions = parse(predictionBytes);
  const labels = parse(labelBytes);
  for (const result of [predictions, labels]) {
    check(result.version === input.version && result.inputsSha256 === input.inputsSha256, 'Artifact belongs to a different blind corpus');
  }
  const expected = indexed(labels.cases, input, 'Hidden labels');
  const byModel = Object.fromEntries(expectedModels.map(name => {
    const prediction = predictions.models[name];
    const records = indexed(prediction.observations, input, name);
    const cases = input.cases.map(({ id, language, risk, source, check: target }) => {
      const label = expected.get(id);
      const native = records.get(id).verdict;
      const predicted = nativeStatus(native);
      check(statuses.includes(label.expected) && typeof label.basis === 'string' && label.basis.trim(), 'Invalid hidden label for ' + id);
      check(statuses.includes(predicted), 'Unexpected native verdict for ' + id);
      return { id, language, risk, source, target, expected: label.expected, predicted, native, basis: label.basis };
    });
    const { sourceTree, modules, version } = prediction;
    const scorer = { sourceTree, modules, version };
    return [name, { scorer, overall: counts(cases), byLanguage: partitions(cases, 'language'), byRisk: partitions(cases, 'risk'), cases }];
  }));
  const differences = input.cases.flatMap(({ id }, index) => {
    const old = byModel['v5-frozen'].cases[index];
    const current = byModel.current.cases[index];
    return old.native === current.native ? [] : [{ id, expected: old.expected, v5Frozen: old.native, current: current.native }];
  });
  return {
    version: input.version,
    inputsSha256: input.inputsSha256,
    predictionsSha256: hash(predictionBytes),
    labelsSha256: hash(labelBytes),
    node: predictions.node,
    annotationRules: labels.rules,
    nativeMapping: { unsupported: 'pending_review' },
    models: byModel,
    differences,
  };
}

async function main([command, ...args]) {
  check(command === 'predict' && args.length === 1 || command === 'summarize' && args.length === 2, usage);
  const input = await loadCases();
  finalize(command === 'predict' ? await predict(args[0], input) : await summarize(...args, input));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
