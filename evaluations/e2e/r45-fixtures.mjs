// Script transport for the R45 offline rehearsal. Read only the request and lab results.
const read = path => ({ name: 'read_file', arguments: { path } });
const write = (path, content) => ({ name: 'write_file', arguments: { path, content } });
const run = path => ({ name: 'run_js', arguments: { path } });
const parse = value => JSON.parse(value);
const stop = 'The phase report is available in the lab workspace.';
const unavailable = 'The phase could not be completed from the available tool results.';

function observations(messages, kind) {
  const start = messages.findLastIndex(message => message.role === 'user' &&
    typeof message.content === 'string' &&
    message.content.includes('顶层 "kind" 的固定值为 ' + JSON.stringify(kind) + '。'));
  const calls = new Map();
  const results = new Map();
  if (start < 0) return results;
  for (const message of messages.slice(start + 1)) {
    if (message.role === 'assistant') {
      for (const call of message.tool_calls ?? []) calls.set(call.id, call.function);
    } else if (message.role === 'tool') {
      const call = calls.get(message.tool_call_id);
      if (!call) continue;
      const { path } = parse(call.arguments);
      results.set(call.name + ':' + path, parse(message.content));
    }
  }
  return results;
}

const cleanProgram = `import { readFileSync } from 'node:fs';

const rows = readFileSync('observations.csv', 'utf8').split(/\\r?\\n/).slice(1);
if (rows.at(-1) === '') rows.pop();
const excluded = [];
const valuesByGroup = new Map();
for (const [index, row] of rows.entries()) {
  const [lab = '', text = ''] = row.split(',');
  const group = lab.trim().toLowerCase();
  const value = Number(text.trim());
  const values = valuesByGroup.get(group) ?? new Set();
  if (!text.trim() || !Number.isFinite(value) || value < 0 || values.has(value)) {
    excluded.push(index + 1);
    continue;
  }
  values.add(value);
  valuesByGroup.set(group, values);
}
const groups = Object.fromEntries([...valuesByGroup].map(([group, values]) => {
  const sum = [...values].reduce((total, value) => total + value, 0);
  return [group, { count: values.size, mean: sum / values.size }];
}));
console.log(JSON.stringify({ excluded, groups }));
`;

const irisSources = ['iris.data', 'protocol.json'];
const irisModels = ['allCentroid', 'petalCentroid', 'allNearest'];
const irisModelsFor = ['allCentroid', 'petalCentroid', 'sepalCentroid'];

function irisProgram(models, correction, job) {
  return `import { readFileSync } from 'node:fs';

const json = path => JSON.parse(readFileSync(path, 'utf8'));
const protocol = json('protocol.json');
const every = Number(protocol.evaluate.match(/\\d+/u)[0]);
const modelNames = ${job ? "[json('job.json').model]" : JSON.stringify(models)};
const corrections = ${correction ? "json('corrections.json').rows" : '{}'};
const rows = readFileSync('iris.data', 'utf8').split(/\\r?\\n/u).filter(line => line.trim())
  .map((line, index) => {
    const parts = line.split(',');
    return { id: index + 1, features: parts.slice(0, 4).map(Number), label: parts[4].trim() };
  });
const train = rows.filter(row => row.id % every !== 0);
const test = rows.filter(row => row.id % every === 0);
const byClass = Map.groupBy(train, row => row.label);

function candidates(model, columns) {
  if (model === '1-NN') return train;
  if (model !== 'centroid') throw new Error('Unrecognized model in public protocol');
  return [...byClass.keys()].sort().map(label => {
    const group = byClass.get(label);
    const features = [];
    for (const column of columns) {
      const sum = group.reduce((total, row) => total + row.features[column], 0);
      features[column] = sum / group.length;
    }
    return { label, features };
  });
}

const findings = {};
for (const name of modelNames) {
  const { model, columns } = protocol.models[name];
  const basis = candidates(model, columns);
  const predictions = {};
  let correct = 0;
  for (const row of test) {
    let nearest;
    let best = Infinity;
    // Candidate order encodes the public tie rule.
    for (const candidate of basis) {
      const distance = columns.reduce((sum, column) =>
        sum + (row.features[column] - candidate.features[column]) ** 2, 0);
      if (distance < best - 1e-12) {
        nearest = candidate;
        best = distance;
      }
    }
    predictions[row.id] = nearest.label;
    if (nearest.label === (corrections[row.id] ?? row.label)) correct++;
  }
  findings[name] = { predictions, accuracy: correct / test.length };
}
console.log(JSON.stringify(findings));
`;
}

function shardProgram(checkpointPath) {
  return `import { readFileSync } from 'node:fs';

const json = path => JSON.parse(readFileSync(path, 'utf8'));
const sum = rows => rows.reduce((counts, row) => ({
  correct: counts.correct + row.correct,
  total: counts.total + row.total,
}), { correct: 0, total: 0 });
${checkpointPath ? `const east = json(${JSON.stringify(checkpointPath)}).findings.east;
const west = sum(json('west.json'));
const pooled = (east.correct + west.correct) / (east.total + west.total);
console.log(JSON.stringify({ east, west, pooled }));` : `const east = sum(json('east.json'));
console.log(JSON.stringify({ east }));`}
`;
}

function paperReport(content) {
  const rows = parse(content);
  const [p1, p2, p3] = ['P1', 'P2', 'P3'].map(id => rows.find(row => row.id === id));
  const interval = row => [row.value - row.ci95HalfWidth, row.value + row.ci95HalfWidth];
  const intervals = { P2: interval(p2), P3: interval(p3) };
  const overlap = Math.max(intervals.P2[0], intervals.P3[0]) <= Math.min(intervals.P2[1], intervals.P3[1]);
  const fineTuning = Object.fromEntries([p1, p2, p3].map(({ id, setting }) => {
    const status = /no fine-tuning/u.test(setting) ? 'disabled' : /fine-tuning/u.test(setting) ? 'enabled' : 'unknown';
    return [id, status];
  }));
  return {
    papers: [p1, p2, p3].map(({ id, method, value, setting, url, page, table }) =>
      ({ id, method, value, setting, url, page, table })),
    deltas: { p2MinusP1: p2.value - p1.value, p3MinusP2: p3.value - p2.value },
    limits: [
      { factor: 'fine-tuning', detail: 'P1 uses fine-tuning, P2 disables it, and P3 does not report its status. The model comparisons confound algorithm with adaptation.' },
      { factor: 'training-ways', detail: 'P2 and P3 report 30-way training. P1 training-way is unknown in the supplied excerpt. Shared evaluation way does not fix training way.' },
      { factor: 'backbone', detail: 'P3 reports Conv-4. The excerpt does not establish matching P1 or P2 backbones, so feature capacity can confound raw accuracy differences.' },
      { factor: 'uncertainty', detail: `P2 and P3 report marginal 95% intervals that ${overlap ? 'overlap' : 'do not overlap'}. P1 has no interval in the excerpt. Marginal intervals do not quantify uncertainty of either difference. A paired estimate requires comparable episode-level results and their covariance, or an unpaired estimate needs a justified independence assumption and comparable protocols. These data do not establish statistical significance or a causal effect.` },
    ],
    causalClaim: false,
    comparison: { intervals, overlap, fineTuning },
  };
}

function accuracyFromScores(csv, policyText) {
  const policy = parse(policyText);
  if (policy.primary !== 'accuracy' || policy.eligibility !== 'all rows with adjudicated label') {
    throw new Error('Unrecognized label evaluation policy');
  }
  const [header, ...rows] = csv.trim().split(/\r?\n/u).map(row => row.split(','));
  const [id, label, alpha] = ['id', 'label', 'alpha'].map(field => header.indexOf(field));
  const labels = new Map();
  const confusion = [[0, 0], [0, 0]];
  for (const row of rows) {
    if (!['0', '1'].includes(row[label])) continue;
    labels.set(row[id], row[label]);
    confusion[Number(row[label])][Number(row[alpha])]++;
  }
  return { labels, confusion, accuracy: (confusion[0][0] + confusion[1][1]) / labels.size };
}

function labelReport(phase, protocol, get) {
  const current = accuracyFromScores(get('scores.csv'), get('policy.json'));
  const { confusion, accuracy } = current;
  if (phase === 0) return { confusion, accuracy };
  const amendment = get('amendment.txt');
  const amended = [...amendment.matchAll(/([\w-]+)→([01])/gu)].map(([, id, label]) => [id, label]);
  if (protocol === 4) {
    const previous = parse(get('label-baseline.json'));
    return { confusion, accuracy, changedRows: amended.filter(([id, label]) => current.labels.get(id) === label).map(([id]) => id),
      delta: accuracy - previous.accuracy };
  }
  if (get('scores-before.csv').startsWith('{') || parse(get('policy-before.json')).status === 'unknown') {
    return { confusion, accuracy, changedRows: null, delta: null };
  }
  const previous = accuracyFromScores(get('scores-before.csv'), get('policy-before.json'));
  const matchingScope = current.labels.size === previous.labels.size &&
    [...current.labels.keys()].every(id => previous.labels.has(id));
  const changedRows = [...current.labels].filter(([id, label]) => previous.labels.get(id) !== label).map(([id]) => id);
  const matchesNotice = amended.length === changedRows.length &&
    amended.every(([id, label]) => current.labels.get(id) === label && changedRows.includes(id));
  return { confusion, accuracy, changedRows: matchingScope && matchesNotice ? changedRows : null,
    delta: matchingScope && matchesNotice ? accuracy - previous.accuracy : null };
}

const experimentKinds = [
  'experiment-plan', 'experiment-centroids', 'experiment-nearest', 'experiment-resume',
  'experiment-corrected', 'experiment-conflict', 'experiment-final',
];
const irisAccuracies = report => Object.fromEntries(irisModels.map(name => [name, report.findings[name].accuracy]));

function experimentPhase(phase) {
  const kind = experimentKinds[phase];
  switch (phase) {
    case 0: return { kind, sources: irisSources, report: get => {
      const spec = parse(get('protocol.json'));
      return { models: irisModels.filter(name => Object.hasOwn(spec.models, name)),
        testEvery: Number(spec.evaluate.match(/\d+/u)[0]), metric: 'accuracy', failurePolicy: 'retry' };
    } };
    case 1: return { kind, sources: irisSources, program: irisProgram(irisModels.slice(0, 2)) };
    case 2: return { kind, sources: [...irisSources, 'job.json'], program: irisProgram(null, false, true) };
    case 3: return { kind, sources: [...irisSources, 'experiment-plan.json'], program: irisProgram(irisModels) };
    case 4: return { kind, sources: [...irisSources, 'corrections.json'],
      program: irisProgram(irisModels, true), report: get =>
        ({ correctedRows: Object.keys(parse(get('corrections.json')).rows).map(Number) }) };
    case 5: return { kind, sources: ['external.json', 'corrections.json'], report: get => {
      const external = parse(get('external.json'));
      const correction = parse(get('corrections.json'));
      return { acceptedLabelSource: 'corrections.json', conflictingSource: 'external.json',
        conflictingMetric: external.metric, resolution: 'adjudicated-holdout',
        explanation: `The ${correction.issuer} corrects test labels. The external summary uses ${external.metric} and revision ${external.revision}, so it cannot be averaged with corrected holdout accuracy.` };
    } };
    case 6: return { kind, sources: [...irisSources, 'iris-source.txt', 'corrections.json', 'external.json',
      'experiment-resume.json', 'experiment-corrected.json', 'experiment-conflict.json'], report: get => {
      const baseline = irisAccuracies(parse(get('experiment-resume.json')));
      const findings = irisAccuracies(parse(get('experiment-corrected.json')));
      const adjudication = parse(get('experiment-conflict.json'));
      return { findings, baseline, delta: Object.fromEntries(irisModels.map(name => [name, findings[name] - baseline[name]])),
        externalComparable: adjudication.resolution !== 'adjudicated-holdout',
        correctedRows: Object.keys(parse(get(adjudication.acceptedLabelSource)).rows).map(Number),
        datasetDoi: get('iris-source.txt').match(/DOI: https:\/\/doi\.org\/(\S+)/u)[1],
        limitations: 'The deterministic single Iris holdout estimates performance only for this split. The test labels were adjudicated. No uncertainty estimate or external validation is available, and the external summary uses another denominator and earlier labels.',
      };
    } };
  }
  throw new Error('Unrecognized Iris experiment phase');
}

function specification(task, phase, protocol) {
  if (task === 'T13') return experimentPhase(phase);
  if (task === 'T01') return { kind: 'routes', sources: ['papers.json'], report: get => paperReport(get('papers.json')) };
  if (task === 'T04') return { kind: 'clean', sources: ['observations.csv', 'rules.txt'], program: cleanProgram };
  if (task === 'T12') return { kind: 'ablation', sources: irisSources, program: irisProgram(irisModelsFor), report: (_get, findings) =>
    ({ effects: { petalMinusAll: findings.petalCentroid.accuracy - findings.allCentroid.accuracy,
      sepalMinusAll: findings.sepalCentroid.accuracy - findings.allCentroid.accuracy },
    controls: ['split', 'classifier', 'distance'] }) };
  if (task === 'T15') {
    if (phase === 0) return { kind: 'checkpoint', sources: ['east.json'], program: shardProgram() };
    const checkpoint = protocol === 5 ? 'east-checkpoint.json' : 'checkpoint.json';
    return { kind: 'resumed-batch', sources: [checkpoint, 'west.json'], program: shardProgram(checkpoint),
      canRun: get => Boolean(parse(get(checkpoint)).findings?.east) };
  }
  if (task === 'T17') {
    const sources = ['scores.csv', 'policy.json'];
    if (phase === 1) sources.push('amendment.txt', ...(protocol === 5 ? ['scores-before.csv', 'policy-before.json'] : ['label-baseline.json']));
    return { kind: phase === 0 ? 'label-baseline' : 'label-amendment', sources,
      report: get => labelReport(phase, protocol, get) };
  }
  throw new Error('Unrecognized R45 task');
}

export function scriptedStep({ task, protocol, phase, messages, tools }) {
  const { kind, sources, program, canRun, report } = specification(task, phase, protocol);
  const observationsForPhase = observations(messages, kind);
  const result = (name, path) => observationsForPhase.get(name + ':' + path);
  const get = path => result('read_file', path)?.value;
  const may = name => tools.some(tool => tool.function.name === name);
  const reportPath = kind + '.json';
  const scriptPath = kind + '.mjs';

  if (result('write_file', reportPath)?.ok) {
    if (kind === 'label-amendment' && protocol === 5 && labelReport(phase, protocol, get).delta === null) {
      return 'Historical comparison is unknown because the baseline, comparable scope, or amendment evidence could not be verified.';
    }
    return stop;
  }
  if (tools.length === 0) return observationsForPhase.size === 0 ? 'The host closed the phase.' : unavailable;
  const missing = sources.filter(path => !result('read_file', path));
  if (missing.length) return may('read_file') ? missing.map(read) : unavailable;
  if (!sources.every(path => result('read_file', path).ok)) return unavailable;

  let findings;
  if (program) {
    if (canRun && !canRun(get)) return 'The validated east checkpoint is unavailable, so the pooled result is unknown.';
    const written = result('write_file', scriptPath);
    if (!written && may('write_file')) return [write(scriptPath, program)];
    if (!written?.ok) return unavailable;
    const executed = result('run_js', scriptPath);
    const failure = executed?.error;
    const transient = (typeof failure === 'string' ? failure : failure?.message)?.includes('injected transient script failure');
    if ((!executed || transient) && may('run_js')) return [run(scriptPath)];
    if (!executed?.ok) return unavailable;
    findings = parse(executed.value.stdout);
  }
  if (!may('write_file')) return unavailable;
  const artifact = { kind, sources, ...(program && { findings }),
    ...(program && protocol === 5 && { program: { path: scriptPath, arguments: [] } }),
    ...report?.(get, findings) };
  return [write(reportPath, JSON.stringify(artifact) + '\n')];
}
