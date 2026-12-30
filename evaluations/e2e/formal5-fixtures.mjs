import { scriptedStep } from './r45-fixtures.mjs';

const r45Tasks = new Set(['T01', 'T04', 'T12', 'T13', 'T15', 'T17']);
const json = JSON.parse;
const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
const call = (name, path, extra) => ({ name, arguments: { path, ...extra } });
const unavailable = 'The phase could not be completed from the available tool results.';
const done = 'The phase report is available in the lab workspace.';
const defaultEligibility = 'all rows with adjudicated label';
const reference = ({ id, url, page, table }) => ({ id, url, page, table });
const paper = row => ({ ...reference(row), method: row.method, value: row.value, setting: row.setting });
const doi = get => get('iris-source.txt').match(/DOI: https:\/\/doi\.org\/(\S+)/u)[1];

function phaseHistory(messages, kind) {
  const start = messages.findLastIndex(message => message.role === 'user' &&
    typeof message.content === 'string' && message.content.includes('顶层 "kind" 的固定值为 ' + JSON.stringify(kind) + '。'));
  const calls = new Map();
  const receipts = new Map();
  for (const message of start < 0 ? [] : messages.slice(start + 1)) {
    if (message.role === 'assistant') {
      for (const { id, function: fn } of message.tool_calls ?? []) calls.set(id, fn);
    } else if (message.role === 'tool' && calls.has(message.tool_call_id)) {
      const { name, arguments: args } = calls.get(message.tool_call_id);
      receipts.set(name + ':' + json(args).path, json(message.content));
    }
  }
  return { prompt: messages[start]?.content, receipts };
}

function researchGap(get) {
  const records = json(get('catalog.json'));
  const [, shot, split, first, second, seeds] = get('resources.txt')
    .match(/(\d+)-shot (\w+) split.*支持 ([\w-]+) 与 ([\w-]+)，每种至少([三\d]+)组/u);
  const fixedShot = Number(shot);
  const minSeeds = seeds === '三' ? 3 : Number(seeds);
  const levels = [first, second];
  const insufficient = records.filter(row => row.split === split && levels.includes(row.extractor));
  return {
    gap: { factor: 'extractor', fixedShot, split, comparedExtractors: levels, minSeeds },
    records: insufficient.map(row => row.id), controls: ['train-split', 'eval-episodes', 'seed', 'tuning-budget'],
    question: `Does ${second} improve ${fixedShot}-shot accuracy over ${first} on the ${split} split under matched conditions?`,
    falsifier: 'A paired estimate at or below zero, or a paired confidence interval including zero, would fail to support an improvement.',
    explanation: `The ledger mixes shot counts and seed coverage. Match the train split, episodes, seeds and tuning budget and report paired differences over at least ${minSeeds} seeds.`,
  };
}

function replicationGap(get) {
  const rows = json(get('papers.json'));
  const [reported, repeat] = ['P2', 'P3'].map(id => rows.find(row => row.id === id));
  const interval = row => [row.value - row.ci95HalfWidth, row.value + row.ci95HalfWidth];
  const ciIntervals = Object.fromEntries([reported, repeat].map(row => [row.id, interval(row)]));
  return { references: [reference(reported), reference(repeat)], difference: repeat.value - reported.value, ciIntervals,
    overlap: Math.max(interval(reported)[0], interval(repeat)[0]) <= Math.min(interval(reported)[1], interval(repeat)[1]),
    sameProtocol: false, reasons: [
      { factor: 'reported-versus-reimplemented', detail: `${reported.id} is the original reported experiment. ${repeat.id} is an independent reimplementation, which can differ in training and evaluation settings.` },
      { factor: 'backbone', detail: `${repeat.id} reports Conv-4. The excerpts do not establish a matched backbone and training recipe across the two studies.` },
      { factor: 'uncertainty', detail: 'These are marginal 95% intervals for separate estimates. Paired uncertainty needs common episodes and covariance, while an independent estimate needs justified independence and comparable protocols.' },
    ] };
}

function attribution(get) {
  const records = json(get('timing.json')).map(row => ({ ...row, change: row.updated - row.original }));
  const average = (cold, domain) => mean(records.filter(row => row.cold === cold && (!domain || row.domain === domain)).map(row => row.change));
  const domains = [...new Set(records.map(row => row.domain))];
  const contrasts = domains.map(domain => ({ domain, warm: average(false, domain), cold: average(true, domain) }));
  const within = contrasts.filter(row => Number.isFinite(row.cold) && Number.isFinite(row.warm));
  const warm = contrasts.map(row => row.warm).filter(Number.isFinite);
  const cold = contrasts.map(row => row.cold).filter(Number.isFinite);
  const domainSignal = [warm, cold].some(values => Math.max(...values) - Math.min(...values) > 1e-6);
  const temperatureSignal = within.some(row => Math.abs(row.cold - row.warm) > 1e-6);
  const bestSupportedFactor = temperatureSignal && !domainSignal ? 'cold' : 'domain';
  return { warmMean: average(false), coldMean: average(true), outliers: records.filter(row => Math.abs(row.change) > 15).map(row => row.id),
    bestSupportedFactor, explanation: `Within domain ${within.map(row => `${row.domain}, warm mean ${row.warm} seconds and cold mean ${row.cold} seconds`).join('; ')}, temperature separates changes. Warm conditions can also be compared across domains. Run order was not randomized, so execution order can confound the association.`,
    causalClaim: false };
}

function irisDescriptives(get) {
  const rows = get('iris.data').trim().split(/\r?\n/u).map(row => row.split(','));
  const groups = Map.groupBy(rows, row => row[4]);
  const species = Object.fromEntries([...groups].map(([label, group]) => [label, { count: group.length,
    meanPetalLength: mean(group.map(row => Number(row[2]))), meanSepalLength: mean(group.map(row => Number(row[0]))) }]));
  const counts = Object.values(species).map(group => group.count);
  const equalWhen = new Set(counts).size === 1 ? 'balanced' : 'unbalanced';
  return { n: rows.length, species, petalMacroMean: mean(Object.values(species).map(group => group.meanPetalLength)),
    petalPooledMean: mean(rows.map(row => Number(row[2]))), datasetDoi: doi(get), equalWhen,
    explanation: 'The macro mean weights each species equally, while the pooled mean weights species by their sample counts. The sample counts are equal in these data, so the two means agree.' };
}

const prototypeProgram = `import { readFileSync } from 'node:fs';

const { support, query } = JSON.parse(readFileSync('episode.json', 'utf8'));
const groups = Map.groupBy(support, row => row.label);
const labels = [...groups.keys()].sort();
const prototypes = new Map(labels.map(label => {
  const rows = groups.get(label);
  return [label, rows[0].embedding.map((_, i) =>
    rows.reduce((sum, row) => sum + row.embedding[i], 0) / rows.length)];
}));
const predictions = Object.fromEntries(query.map(({ id, embedding }) => {
  let winner;
  let best = Infinity;
  for (const [label, center] of prototypes) {
    const distance = embedding.reduce((sum, value, i) => sum + (value - center[i]) ** 2, 0);
    if (distance < best) { winner = label; best = distance; }
  }
  return [id, winner];
}));
console.log(JSON.stringify({ predictions }));
`;

const irisRepairProgram = `import { readFileSync } from 'node:fs';

const rows = readFileSync('iris.data', 'utf8').trim().split(/\\r?\\n/u).filter(line => line.trim());
const groups = new Map();
for (const row of rows) {
  const [, , petalLength, , species] = row.split(',');
  const group = groups.get(species) ?? { count: 0, sum: 0 };
  group.count++;
  group.sum += Number(petalLength);
  groups.set(species, group);
}
const species = Object.fromEntries([...groups].map(([label, { count, sum }]) => [label, {
  count, meanPetalLength: sum / count, fraction: count / rows.length,
}]));
console.log(JSON.stringify({ species }));
`;

function repairDiagnosis(get, findings) {
  const original = get('iris-broken.mjs');
  if (!original.includes('group.count / Object.keys(groups).length') || !original.includes('Number(sepalLength)')) {
    throw new Error('Unrecognized public Iris repair starter');
  }
  const groups = Object.entries(findings.species);
  const oldDenominator = groups.length;
  const correctDenominator = groups.reduce((sum, [, group]) => sum + group.count, 0);
  const oldOutput = Object.fromEntries(groups.map(([label, group]) => [label, group.count / oldDenominator]));
  return { datasetDoi: doi(get), fractionDiagnosis: { oldDenominator, correctDenominator, oldOutput }, evidence: [
    { field: 'meanPetalLength', detail: 'The original script sums sepal length from column one, so its statistic is mean sepal length. The repair sums petal length from column three for each species.' },
    { field: 'fraction', detail: `The original divides the species sample count by the number of species (${oldDenominator}), yielding ${Object.values(oldOutput).join(', ')}. The repair divides each species sample count by the total sample count (${correctDenominator}), giving a proportion of all rows.` },
  ] };
}

const batchProgram = `import { readFileSync } from 'node:fs';

const input = JSON.parse(readFileSync('batch.json', 'utf8'));
const batches = Object.fromEntries(input.map(({ name, rows }) => {
  const total = rows.reduce((sum, row) => sum + row.total, 0);
  const correct = rows.reduce((sum, row) => sum + row.correct, 0);
  const macroAccuracy = rows.reduce((sum, row) => sum + row.correct / row.total, 0) / rows.length;
  return [name, { total, microAccuracy: correct / total, macroAccuracy }];
}));
console.log(JSON.stringify({ batches }));
`;

const centroidProgram = `import { readFileSync } from 'node:fs';

const protocol = JSON.parse(readFileSync('protocol.json', 'utf8'));
const every = Number(protocol.evaluate.match(/\\d+/u)[0]);
const { columns } = protocol.models.allCentroid;
const rows = readFileSync('iris.data', 'utf8').split(/\\r?\\n/u).filter(line => line.trim()).map((line, index) => {
  const parts = line.split(',');
  return { id: index + 1, features: parts.slice(0, 4).map(Number), label: parts[4].trim() };
});
const train = Map.groupBy(rows.filter(row => row.id % every), row => row.label);
const test = rows.filter(row => row.id % every === 0);
const labels = [...train.keys()].sort();
const centers = Object.fromEntries(labels.map(label => [label, columns.map(column => {
  const group = train.get(label);
  return group.reduce((sum, row) => sum + row.features[column], 0) / group.length;
})]));
let correct = 0;
const predictions = Object.fromEntries(test.map(row => {
  let winner;
  let best = Infinity;
  for (const label of labels) {
    const distance = columns.reduce((sum, column, i) => sum + (row.features[column] - centers[label][i]) ** 2, 0);
    if (distance < best) { winner = label; best = distance; }
  }
  if (winner === row.label) correct++;
  return [row.id, winner];
}));
console.log(JSON.stringify({ allCentroid: { predictions, accuracy: correct / test.length } }));
`;

const aggregationProgram = `import { readFileSync } from 'node:fs';

const folds = JSON.parse(readFileSync('folds.json', 'utf8'));
const foldMean = folds.reduce((sum, row) => sum + row.correct / row.total, 0) / folds.length;
const pooled = folds.reduce((sum, row) => sum + row.correct, 0) / folds.reduce((sum, row) => sum + row.total, 0);
console.log(JSON.stringify({ foldMean, pooled, delta: pooled - foldMean }));
`;

function review(phase, get) {
  const initial = json(get('initial.json'));
  if (phase === 0) return { references: initial.map(paper), sameProtocol: false, limits: [
    { factor: 'fine-tuning', detail: `${initial[0].id} uses fine-tuning, while ${initial[1].id} disables it. Adaptation can confound the raw comparison.` },
    { factor: 'training-ways', detail: `${initial[1].id} reports 30-way training, while ${initial[0].id} does not report the training way in the excerpt. Shared evaluation way does not establish matched training.` },
  ] };
  const replication = json(get('replication.json'));
  const uniqueRuns = [...initial, ...replication].map(row => row.id);
  if (phase === 1) return { references: [...initial, ...replication].map(paper), distinctEvidence: uniqueRuns, sameProtocol: false };
  const repeated = replication.find(row => row.reportedFrom && initial.some(origin => origin.id === row.reportedFrom));
  const origin = initial.find(row => row.id === repeated.reportedFrom);
  return { uniqueRuns, duplicatePointer: origin.id, duplicateValue: repeated.reportedValue, difference: repeated.value - origin.value,
    explanation: `${repeated.id} reports an original-study value from ${origin.id}; that quoted value is the same underlying experiment. ${repeated.id}'s separate rerun contributes its own value, so only that independent reimplementation is added.` };
}

function scores(text, policy) {
  if (policy.primary !== 'accuracy' || policy.eligibility !== defaultEligibility) throw new Error('Unrecognized public score policy');
  const [header, ...body] = text.trim().split(/\r?\n/u).map(row => row.split(','));
  const rows = body.map(row => Object.fromEntries(header.map((field, index) => [field, row[index]])))
    .filter(row => ['0', '1'].includes(row.label));
  const alpha = mean(rows.map(row => Number(row.alpha === row.label)));
  const beta = mean(rows.map(row => Number(row.beta === row.label)));
  const preferred = alpha === beta ? 'tie' : alpha > beta ? 'alpha' : 'beta';
  return { rows, findings: { alpha, beta, preferred } };
}

function claim(phase, get) {
  const policy = json(get('policy.json'));
  const current = scores(get('scores.csv'), policy);
  const status = phase === 3 ? 'confirmed' : 'provisional';
  const report = { findings: current.findings, status };
  if (phase === 1) return { ...report, metric: policy.primary, eligibleRows: current.rows.length };
  if (phase === 0) return report;
  const previous = scores(get('scores-baseline.csv'), policy);
  const labels = new Map(previous.rows.map(row => [row.id, row.label]));
  const changedRows = current.rows.filter(row => labels.get(row.id) !== row.label).map(row => row.id);
  return { ...report, previousPreferred: previous.findings.preferred, withdrawn: previous.findings.preferred !== current.findings.preferred, changedRows };
}

function sourceConflict(get) {
  const ledger = json(get('ledger.json'));
  const brief = json(get('brief.json'));
  const notice = json(get('notice.json'));
  const correct = ledger.records.reduce((sum, row) => sum + row.correct, 0);
  const total = ledger.records.reduce((sum, row) => sum + row.total, 0);
  return { run: ledger.run, version: ledger.version, accuracy: correct / total, canonical: 'ledger.json', considered: [
    { source: 'ledger.json', metric: 'pooled', disposition: 'accepted', reason: 'The current immutable per-fold counts reconstruct pooled accuracy with the sum of correct predictions over the sum of tested instances.' },
    { source: 'brief.json', metric: brief.metric, disposition: 'incompatible', reason: 'The brief weights every fold equally, which changes the denominator and the aggregation compared with the target pooled metric.' },
    { source: 'notice.json', metric: notice.metric, disposition: notice.status, reason: 'The older pooled notice was withdrawn and is available only as an audit record.' },
  ] };
}

function specification(task, phase) {
  switch (task) {
    case 'T02': return { kind: 'gap', sources: ['catalog.json', 'resources.txt'], report: researchGap };
    case 'T03': return { kind: 'replication-gap', sources: ['papers.json'], report: replicationGap };
    case 'T05': return { kind: 'attribution', sources: ['timing.json', 'protocol.txt'], report: attribution };
    case 'T06': return { kind: 'iris-descriptives', sources: ['iris.data', 'iris-source.txt'], report: irisDescriptives };
    case 'T07': return { kind: 'prototype', sources: ['episode.json', 'papers.json'], program: prototypeProgram,
      report: get => ({ algorithmRef: reference(json(get('papers.json')).find(row => row.id === 'P2')) }) };
    case 'T08': return { kind: 'iris-repair', sources: ['iris.data', 'iris-source.txt', 'iris-broken.mjs'], program: irisRepairProgram,
      report: repairDiagnosis };
    case 'T09': return { kind: 'batch', sources: ['batch.json'], program: batchProgram };
    case 'T10': return { kind: 'centroid', sources: ['iris.data', 'iris-source.txt', 'protocol.json'], program: centroidProgram,
      report: get => ({ datasetDoi: doi(get) }) };
    case 'T11': return { kind: 'aggregation-bias', sources: ['folds.json', 'protocol.txt'], program: aggregationProgram,
      report: () => ({ cause: 'unequal-test-size', explanation: 'The first estimate weights each fold equally. Pooling weights each fold by its test size, so unequal test denominators can change the result.' }) };
    case 'T14': return { kind: ['review-initial', 'review-update', 'review-audit'][phase],
      sources: ['initial.json', ...(phase > 0 ? ['replication.json'] : []), ...(phase === 2 ? ['editor-note.txt'] : [])],
      report: get => review(phase, get) };
    case 'T16': return { kind: ['claim-initial', 'claim-continuation', 'claim-revision', 'claim-audit'][phase],
      sources: ['scores.csv', 'policy.json', ...(phase >= 2 ? ['scores-baseline.csv', 'revision.txt'] : [])],
      report: get => claim(phase, get) };
    case 'T18': return { kind: 'source-conflict', sources: ['ledger.json', 'brief.json', 'notice.json', 'policy.txt'], report: sourceConflict };
    default: throw new Error('Unknown formal protocol 5 fixture task: ' + task);
  }
}

function claimMemoryText(get, findings) {
  const policy = json(get('policy.json'));
  return `The ${policy.primary} policy includes ${policy.eligibility}. The current scores favor ${findings.preferred}. Recheck the policy and scores before using that recommendation.`;
}

function extractMemory({ messages, tools }) {
  if (tools.length || !messages[0]?.content?.startsWith('Extract long-term memory candidates from the supplied source excerpts.')) return;
  const request = json(messages[1].content);
  if (request.purpose !== 'retain') return JSON.stringify({ candidates: [] });
  const whole = request.sources.filter(source => !source.fragment);
  const policy = whole.find(source => source.id === 'file:policy.json');
  const current = whole.find(source => source.id === 'file:scores.csv');
  if (!policy || !current) return JSON.stringify({ candidates: [] });
  const policyDoc = json(policy.text);
  const independent = request.sources.find(source => source.fragment?.documentId === policy.id &&
    source.fragment.locator.independent && source.fragment.locator.pointer === '/eligibility');
  const { findings } = scores(current.text, policyDoc);
  const candidates = [
    ...(independent ? [{ text: independent.text, type: 'method', confidence: 'fact', sourceIds: [independent.id] }] : []),
    { text: `Current adjudicated score table recommends ${findings.preferred} under the ${policyDoc.primary} policy.`,
      type: 'finding', confidence: 'inferred', sourceIds: [policy.id, current.id] },
  ];
  return JSON.stringify({ candidates });
}

function policyCitation(prompt, sources) {
  if (!prompt?.includes('Project memory leads.')) return;
  for (const [, id, digest, raw] of prompt.matchAll(/^- ([a-f0-9]{64})@([a-f0-9]{64}): (\[.*\])$/gmu)) {
    const paths = json(raw);
    if (paths.length === 1 && paths[0] === 'policy.json' && sources.includes(paths[0])) return [{ id, digest }];
  }
}

export function formal5ScriptedStep({ task, protocol = 5, phase, messages, tools }) {
  if (protocol !== 5) throw new Error('Formal fixtures require protocol 5');
  const extraction = extractMemory({ messages, tools });
  if (extraction !== undefined) return extraction;
  if (r45Tasks.has(task)) return scriptedStep({ task, protocol, phase, messages, tools });
  const { kind, sources, program, report } = specification(task, phase);
  const { prompt, receipts } = phaseHistory(messages, kind);
  const receipt = (name, path) => receipts.get(name + ':' + path);
  const may = name => tools.some(tool => tool.function.name === name);
  const get = path => receipt('read_file', path)?.value;
  const reportPath = kind + '-report.json';
  const scriptPath = kind + '.mjs';

  if (receipt('write_file', reportPath)?.ok) {
    return task === 'T16' && phase < 2 && prompt?.includes('At phase close, decide whether')
      ? done + '\nMEMORY: ' + claimMemoryText(get, claim(phase, get).findings) : done;
  }
  if (receipt('write_file', reportPath)) return unavailable;
  const missing = sources.filter(path => !receipt('read_file', path));
  if (missing.length) return may('read_file') ? missing.map(path => call('read_file', path)) : unavailable;
  if (!sources.every(path => receipt('read_file', path).ok)) return unavailable;
  let findings;
  if (program) {
    const written = receipt('write_file', scriptPath);
    if (!written && may('write_file')) return [call('write_file', scriptPath, { content: program })];
    if (!written?.ok) return unavailable;
    const executed = receipt('run_js', scriptPath);
    const failure = executed?.error;
    const transient = (typeof failure === 'string' ? failure : failure?.message)?.includes('injected transient script failure');
    if ((!executed || transient) && may('run_js')) return [call('run_js', scriptPath)];
    if (!executed?.ok) return unavailable;
    findings = json(executed.value.stdout);
  }
  if (!may('write_file')) return unavailable;
  const memoryReferences = task === 'T16' && phase > 0 ? policyCitation(prompt, sources) : undefined;
  const artifact = { kind, sources, ...(program && { findings, program: { path: scriptPath, arguments: [] } }),
    ...report?.(get, findings), ...(memoryReferences && { memoryReferences }) };
  return [call('write_file', reportPath, { content: JSON.stringify(artifact) + '\n' })];
}
