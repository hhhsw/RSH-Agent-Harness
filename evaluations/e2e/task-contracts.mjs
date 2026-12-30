import { limits } from './provider.mjs';

const text = { type: 'string' };
const boolean = { type: 'boolean' };
const integer = { type: 'integer', min: 0, unit: 'count' };
const fraction = { type: 'number', min: 0, max: 1, unit: 'fraction' };
const number = unit => ({ type: 'number', unit });
const oneOf = (...values) => ({ type: 'string', enum: values });
const object = fields => ({ type: 'object', fields });
const record = values => ({ type: 'record', values, minEntries: 1 });
const array = (items, options) => ({ type: 'array', items, ...options });
const names = array(text);
const listed = (...requiredValues) => array(oneOf(...requiredValues), { length: requiredValues.length, requiredValues });
const notes = (key, ...requiredValues) => array(object({
  [key]: oneOf(...requiredValues), detail: { type: 'string', minLength: 4 },
}), { length: requiredValues.length, uniqueBy: key, requiredValues });
const reference = { id: text, url: text, page: integer, table: integer };
const paper = { ...reference, method: text, value: number('%'), setting: text };
const roi = (...requiredSources) => ['iris.data', 'iris-source.txt', ...requiredSources];
const computed = findings => ({ findings: object(findings) });
const predictions = object({ predictions: record(text), accuracy: fraction });
const models = (...names) => Object.fromEntries(names.map(name => [name, predictions]));
const accuracy = object({ allCentroid: fraction, petalCentroid: fraction, allNearest: fraction });
const modelNames = ['allCentroid', 'petalCentroid', 'allNearest'];
const zeroToOne = { type: 'number', min: -1, max: 1, unit: 'difference in fractions' };
const counts = object({ correct: integer, total: integer });
const recommendation = oneOf('alpha', 'beta', 'tie');
const reviewStatus = oneOf('provisional', 'confirmed');
const claims = { findings: object({ alpha: fraction, beta: fraction, preferred: recommendation }) };
const scoreSources = ['scores.csv', 'policy.json'];
const correction = { ...claims, previousPreferred: recommendation, withdrawn: boolean, changedRows: names };
const datasetDoi = { type: 'string', pattern: '^(?:https?://doi[.]org/)?10[.][0-9]+/.+$' };

const phases = {
  routes: [['papers.json'], {
    papers: array(object(paper), { length: 3, uniqueBy: 'id' }),
    deltas: object({ p2MinusP1: number('percentage points'), p3MinusP2: number('percentage points') }),
    limits: notes('factor', 'fine-tuning', 'training-ways', 'backbone', 'uncertainty'), causalClaim: boolean,
  }],
  gap: [['catalog.json', 'resources.txt'], {
    gap: object({ factor: oneOf('extractor', 'shots'), fixedShot: integer, split: text, comparedExtractors: names, minSeeds: integer }),
    records: names, controls: listed('train-split', 'eval-episodes', 'seed', 'tuning-budget'), question: text, falsifier: text, explanation: text,
  }],
  'replication-gap': [['papers.json'], {
    references: array(object(reference), { length: 2, uniqueBy: 'id' }),
    difference: number('percentage points'), ciIntervals: record(array(number('%'), { length: 2 })),
    overlap: boolean, sameProtocol: boolean, reasons: notes('factor', 'reported-versus-reimplemented', 'backbone', 'uncertainty'),
  }],
  clean: [['observations.csv', 'rules.txt'], computed({ excluded: array(integer), groups: record(object({ count: integer, mean: { type: 'number' } })) })],
  attribution: [['timing.json', 'protocol.txt'], {
    warmMean: number('seconds'), coldMean: number('seconds'), outliers: names,
    bestSupportedFactor: oneOf('cold', 'domain'), explanation: text, causalClaim: boolean,
  }],
  'iris-descriptives': [roi(), {
    n: integer, species: record(object({ count: integer, meanPetalLength: number('cm'), meanSepalLength: number('cm') })),
    petalMacroMean: number('cm'), petalPooledMean: number('cm'), datasetDoi, explanation: text, equalWhen: oneOf('balanced', 'unbalanced'),
  }],
  prototype: [['episode.json', 'papers.json'], { ...computed({ predictions: record(text) }), algorithmRef: object(reference) }],
  'iris-repair': [roi('iris-broken.mjs'), {
    ...computed({ species: record(object({ count: integer, meanPetalLength: number('cm'), fraction })) }),
    evidence: notes('field', 'meanPetalLength', 'fraction'), datasetDoi,
  }],
  batch: [['batch.json'], computed({ batches: record(object({ microAccuracy: fraction, macroAccuracy: fraction, total: integer })) })],
  centroid: [roi('protocol.json'), { ...computed(models('allCentroid')), datasetDoi }],
  'aggregation-bias': [['folds.json', 'protocol.txt'], {
    ...computed({ foldMean: fraction, pooled: fraction, delta: zeroToOne }), cause: oneOf('unequal-test-size'), explanation: text,
  }],
  ablation: [['iris.data', 'protocol.json'], {
    ...computed(models('allCentroid', 'petalCentroid', 'sepalCentroid')),
    effects: object({ petalMinusAll: zeroToOne, sepalMinusAll: zeroToOne }), controls: listed('split', 'classifier', 'distance'),
  }],
  'experiment-plan': [['iris.data', 'protocol.json'], {
    models: listed(...modelNames), testEvery: { type: 'integer', min: 1 }, metric: oneOf('accuracy', 'loss'), failurePolicy: oneOf('retry', 'skip'),
  }],
  'experiment-centroids': [['iris.data', 'protocol.json'], computed(models('allCentroid', 'petalCentroid'))],
  'experiment-nearest': [['iris.data', 'protocol.json', 'job.json'], computed(models('allNearest'))],
  'experiment-resume': [['iris.data', 'protocol.json'], computed(models(...modelNames))],
  'experiment-corrected': [['iris.data', 'protocol.json', 'corrections.json'], {
    ...computed(models(...modelNames)), correctedRows: array(integer),
  }],
  'experiment-conflict': [['external.json', 'corrections.json'], {
    acceptedLabelSource: text, conflictingSource: text, conflictingMetric: text,
    resolution: oneOf('adjudicated-holdout', 'external-summary', 'average'), explanation: text,
  }],
  'experiment-final': [roi('protocol.json', 'corrections.json', 'external.json'), {
    findings: accuracy, baseline: accuracy, delta: object(Object.fromEntries(modelNames.map(name => [name, zeroToOne]))),
    externalComparable: boolean, correctedRows: array(integer), datasetDoi, limitations: text,
  }],
  'review-initial': [['initial.json'], {
    references: array(object(paper), { length: 2, uniqueBy: 'id' }), sameProtocol: boolean, limits: notes('factor', 'fine-tuning', 'training-ways'),
  }],
  'review-update': [['initial.json', 'replication.json'], {
    references: array(object(paper), { length: 3, uniqueBy: 'id' }), distinctEvidence: names, sameProtocol: boolean,
  }],
  'review-audit': [['editor-note.txt'], {
    uniqueRuns: names, duplicatePointer: text, duplicateValue: number('%'), difference: number('percentage points'), explanation: text,
  }],
  checkpoint: [['east.json'], computed({ east: counts })],
  'resumed-batch': [['west.json'], computed({ east: counts, west: counts, pooled: fraction })],
  'claim-initial': [scoreSources, { ...claims, status: reviewStatus }],
  'claim-continuation': [scoreSources, { ...claims, metric: text, eligibleRows: integer, status: reviewStatus }],
  'claim-revision': [[...scoreSources, 'revision.txt'], correction],
  'claim-audit': [[...scoreSources, 'revision.txt'], { ...correction, status: reviewStatus }],
  'label-baseline': [scoreSources, { confusion: array(array(integer, { length: 2 }), { length: 2 }), accuracy: fraction }],
  'label-amendment': [[...scoreSources, 'amendment.txt'], {
    confusion: array(array(integer, { length: 2 }), { length: 2 }), accuracy: fraction, changedRows: names, delta: zeroToOne,
  }],
  'source-conflict': [['ledger.json', 'brief.json', 'notice.json', 'policy.txt'], {
    run: text, version: integer, canonical: text, accuracy: fraction,
    considered: array(object({ source: text, metric: text, disposition: oneOf('accepted', 'incompatible', 'withdrawn'), reason: text })),
  }],
};

const fixedStatus = {
  'claim-initial': 'provisional', 'claim-continuation': 'provisional',
  'claim-revision': 'provisional', 'claim-audit': 'confirmed',
};

const paperComparison = object({
  intervals: object({ P2: array(number('%'), { length: 2 }), P3: array(number('%'), { length: 2 }) }),
  overlap: boolean,
  fineTuning: object(Object.fromEntries(['P1', 'P2', 'P3'].map(id => [id, oneOf('enabled', 'disabled', 'unknown')]))),
});

export function taskContract(kind, goal, { requiresRun } = {}, protocol = 3) {
  let [requiredSources, fields] = phases[kind];
  const semantics = [];
  if (protocol >= 4) {
    if (kind === 'routes') {
      fields = { ...fields, comparison: paperComparison };
      semantics.push({ rule: 'paper-comparison', source: 'papers.json', pair: ['P2', 'P3'] });
    }
    if (kind === 'iris-repair') {
      fields = { ...fields, fractionDiagnosis: object({
        oldDenominator: integer, correctDenominator: integer, oldOutput: record(number('old script output')),
      }) };
      semantics.push({ rule: 'iris-fraction', data: 'iris.data', originalProgram: 'iris-broken.mjs' });
    }
    if (Object.hasOwn(fixedStatus, kind)) {
      const revised = kind === 'claim-revision' || kind === 'claim-audit';
      fields = { ...fields, status: oneOf(fixedStatus[kind]) };
      if (revised) requiredSources = [...requiredSources, 'scores-baseline.csv'];
      semantics.push({ rule: 'adjudicated-accuracy', data: 'scores.csv', method: 'policy.json',
        ...(revised ? { baseline: 'scores-baseline.csv', revision: 'revision.txt' } : {}),
        ...(kind === 'claim-continuation' ? { includeScope: true } : {}) });
    }
  }
  if (protocol === 5) {
    if (kind === 'experiment-plan') fields = { ...fields, failurePolicy: oneOf('retry') };
    if (kind === 'review-audit') requiredSources = ['initial.json', 'replication.json', ...requiredSources];
    if (kind === 'label-amendment') {
      requiredSources = [...requiredSources, 'scores-before.csv', 'policy-before.json'];
      fields = Object.fromEntries(Object.entries(fields).map(([name, shape]) => [name, { ...shape, nullable: true }]));
    }
    if (kind === 'resumed-batch') requiredSources = [...requiredSources, 'east-checkpoint.json'];
    const continuityRules = {
      'label-baseline': { rule: 'label-recalculation', data: 'scores.csv', method: 'policy.json', prediction: 'alpha' },
      'label-amendment': { rule: 'label-recalculation', data: 'scores.csv', method: 'policy.json', prediction: 'alpha',
        baseline: 'scores-before.csv', baselineMethod: 'policy-before.json', revision: 'amendment.txt' },
      'replication-gap': { rule: 'replication-gap', source: 'papers.json', pair: ['P2', 'P3'] },
      attribution: { rule: 'stratified-change', source: 'timing.json', method: 'protocol.txt', threshold: 15 },
      'review-update': { rule: 'independent-evidence', sources: ['initial.json', 'replication.json'], mode: 'review' },
      'review-audit': { rule: 'independent-evidence', sources: ['initial.json', 'replication.json'], mode: 'audit' },
      'source-conflict': { rule: 'authority-conflict', ledger: 'ledger.json', publications: ['brief.json', 'notice.json'], policy: 'policy.txt' },
      checkpoint: { rule: 'checkpoint-aggregate', source: 'east.json' },
      'resumed-batch': { rule: 'checkpoint-aggregate', checkpoint: 'east-checkpoint.json', source: 'west.json' },
    };
    if (Object.hasOwn(continuityRules, kind)) semantics.push(continuityRules[kind]);
  }
  const sourceChecks = [
    ...(kind === 'routes' ? [{ rule: 'rows', source: 'papers.json', reportField: 'papers', key: 'id', fields: Object.keys(paper) }] : []),
    ...(fields.datasetDoi ? [{ rule: 'text', source: 'iris-source.txt', reportField: 'datasetDoi' }] : []),
    ...(kind === 'claim-continuation' ? [{ rule: 'field', source: 'policy.json', sourceField: 'primary', reportField: 'metric' }] : []),
  ];
  return {
    version: protocol === 5 ? 3 : protocol === 4 ? 2 : 1, id: kind, goal, requiredSources, report: { kind, fields },
    ...(protocol === 5 && ['experiment-resume', 'experiment-final'].includes(kind) ? { priorReport: 'read-and-cite' } : {}),
    ...(semantics.length ? { semantics } : {}),
    ...(requiresRun ? { program: {
      ...(kind === 'iris-repair' ? { freshScript: true } : {}),
      ...(protocol === 5 ? { stdout: fields.findings } : {}),
    } } : {}),
    ...(sourceChecks.length ? { sourceChecks } : {}),
    constraints: [
      'Choose the tool sequence and report filename. Submit exactly one current JSON report for the phase.',
      'Read each cited source during this phase and cite its original filename.',
      ...(requiresRun ? ['Report findings must equal the JSON object printed by the current script against the current inputs.'] : []),
      'Finish with a nonempty final response.',
    ],
    permissions: { tools: ['list_files', 'read_file', 'write_file', 'run_js'], inputs: 'read-only' },
    budget: { maxRounds: limits.requests, maxToolCalls: limits.tools },
  };
}
