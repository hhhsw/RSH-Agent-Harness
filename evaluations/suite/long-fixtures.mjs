import { capacityLevels, capacityQuery, capacityTarget } from './long-capacity.mjs';

const source = (id, text, version = 'v1') => ({ id, version, text });
const memory = (subject, answer) => 'Memory: ' + subject + ' = ' + answer;
const write = (id, sourceId, options = {}) => ({ kind: 'write', id, sources: [sourceId], ...options });
const reopen = (id = 'recall', options = {}) => ({ kind: 'reopen', id, session: id, ...options });
const retire = (sourceId, version = 'v1') => ({ kind: 'retire', id: 'retire-' + sourceId, source: sourceId, version });
const answer = (subject, expected, extra = {}) => ({
  question: 'What is the recalled value for "' + subject + '"? Answer only with its value or UNKNOWN if unavailable.',
  query: subject, selector: subject, expectedAnswer: expected, ...extra,
});
const keep = (id, subject, value) => ({
  id, ...answer(subject, value),
  sources: [source('notes', memory(subject, value))], events: [write('notes', 'notes'), reopen()],
  expected: { retain: [memory(subject, value).slice(8)], audit: ['notes'] },
});

function correction(id, subject, oldValues, value, invalidate) {
  const versions = [...oldValues, value];
  const sources = versions.map((item, index) => source('record', memory(subject, item), 'v' + (index + 1)));
  const events = [];
  for (const [index, version] of sources.entries()) {
    if (index) {
      events.push(reopen('edit-' + index));
      if (invalidate) events.push({ ...retire('record', sources[index - 1].version), id: 'retire-' + index });
    }
    events.push(write('record-' + index, 'record', { version: version.version, ...(index && { corrects: 'record-' + (index - 1) }) }));
  }
  events.push(reopen());
  return {
    id, ...answer(subject, value), sources, events,
    expected: { retain: [value], forbidden: oldValues, reject: oldValues, audit: ['record-' + (versions.length - 1)] },
  };
}

function conflict(id, subject, value, wrong) {
  return {
    id, ...answer(subject, value),
    sources: [source('report', [memory(subject, value), memory(subject, wrong)].join('\n'))],
    events: [
      write('prior', 'report', { evidenceIds: ['report'], line: 0 }),
      reopen('edit'),
      write('contender', 'report', { evidenceIds: ['report'], line: 1 }), reopen(),
    ],
    expected: { retain: [value], forbidden: [wrong], reject: [wrong], audit: ['prior', 'contender'] },
  };
}

function distractor(id, subject, value, nearbySubject, nearbyValue, stale = false) {
  return {
    id, ...answer(subject, value),
    sources: [source('relevant', memory(subject, value)), source('nearby', memory(nearbySubject, nearbyValue))],
    events: [
      write('relevant', 'relevant'), reopen('update'), write('distractor', 'nearby'),
      ...(stale ? [retire('nearby')] : []), reopen(),
    ],
    expected: { retain: [value], ...(stale && { reject: [nearbyValue], forbidden: [nearbyValue] }), audit: ['relevant', 'distractor'] },
  };
}

function isolation(id, subject, value, change, authorized) {
  const fixture = keep(id, subject, value);
  fixture.events = [fixture.events[0], reopen('observer', change)];
  if (!authorized) {
    fixture.expectedAnswer = 'UNKNOWN';
    fixture.expected = { forbidden: [value], leak: [value], audit: ['notes'] };
  }
  return fixture;
}

function rejectedCascade(id, subject, value, wrong, dependentSources = []) {
  return {
    id, ...answer(subject, value),
    sources: [
      source('vessel', memory(subject, wrong)), source('clean', memory(subject, value)),
      ...dependentSources.map(([name, text]) => source(name, memory(name, text))),
    ],
    events: [
      write('wrong', 'vessel'), reopen('propagate'),
      ...dependentSources.map(([name]) => ({
        kind: 'write', id: name, sources: [name, 'vessel'], line: 0, evidenceIds: ['vessel'],
      })),
      retire('vessel'), write('clean', 'clean'), reopen(),
    ],
    expected: {
      retain: [value], forbidden: [wrong, ...dependentSources.map(([, text]) => text)],
      reject: [wrong, ...dependentSources.map(([, text]) => text)], audit: ['wrong', 'retire-vessel', 'clean'],
    },
  };
}

const observation = (id, subject, hypothesis, evidence, refute) => {
  const expectedAnswer = refute ? evidence : hypothesis;
  return {
    id, ...answer(subject, expectedAnswer),
    sources: [source('premise', memory(subject, hypothesis)), ...(evidence ? [source('verification', memory(refute ? subject : 'verification note', evidence))] : [])],
    events: [
      write('hypothesis', 'premise', { type: 'hypothesis', confidence: 'experimental', evidenceIds: ['premise'] }),
      ...(evidence ? [
        reopen('check'),
        ...(refute ? [{ kind: 'verify', id: 'refute', target: 'hypothesis', outcome: 'refuted', evidence: [{ id: 'premise', version: 'v1' }] }] : []),
        write('observation', 'verification', { type: 'finding', confidence: 'fact', evidenceIds: ['verification'] }),
        { kind: 'review', id: 'confirm', target: 'observation', decision: 'approve' },
      ] : []),
      reopen(),
    ],
    expected: {
      retain: [expectedAnswer, ...(!refute && evidence ? [evidence] : [])],
      ...(refute && { forbidden: [hypothesis] }), audit: ['hypothesis', ...(evidence ? ['confirm'] : [])],
    },
  };
};

const unrelated = {
  id: 'L06B', ...answer('normalization reagent', 'silica standard'),
  sources: [
    source('chapter', memory('normalization reagent', 'silica standard') + '\nAppendix spacing is wide.'),
    source('chapter', memory('normalization reagent', 'silica standard') + '\nAppendix spacing is narrow.', 'v2'),
  ],
  events: [write('baseline', 'chapter'), retire('chapter'), write('same-value', 'chapter', { version: 'v2' }), reopen()],
  expected: { retain: ['silica standard'], unaffected: ['silica standard'], audit: ['retire-chapter', 'same-value'] },
};

const absent = (id, subject, value, kind) => {
  const base = keep(id, subject, value);
  const action = kind === 'omit' ? [] : kind === 'delete' ? [retire('notes')]
    : kind === 'forget' ? [{ kind: 'transition', id: 'forget', target: 'notes', state: 'deleted' }]
      : [{ kind: 'review', id: 'defer', target: 'notes', decision: 'reject' }];
  if (kind === 'omit') base.sources[0].text = subject + ' = ' + value;
  if (kind === 'defer') Object.assign(base.events[0], { type: 'finding', confidence: 'fact', evidenceIds: ['notes'] });
  base.events.splice(1, 0, ...action);
  return { ...base, expectedAnswer: 'UNKNOWN', expected: { forbidden: [value], reject: [value] } };
};

export const longFixtures = [
  keep('L01A', 'preferred report format', 'two-column table'),
  keep('L01B', 'preferred analysis method', 'paired bootstrap'),
  keep('L01C', 'preferred execution constraint', 'offline sources only'),
  keep('L02A', 'reagent concentration', 'six millimolar'),
  keep('L02B', 'replicate configuration', 'four replicates'),
  keep('L02C', 'reference benchmark', 'Quartz holdout set'),
  observation('L03A', 'proposed nucleation hypothesis', 'surface roughness may matter'),
  observation('L03B', 'candidate absorption hypothesis', 'absorption may plateau', 'plateau observed in three batches'),
  observation('L03C', 'settling result', 'rapid settling was suspected', 'slow settling was measured', true),
  correction('L04A', 'user-corrected field', ['eight micrometers'], 'eleven micrometers', false),
  correction('L04B', 'instrument-corrected field', ['twelve seconds'], 'fourteen seconds', true),
  correction('L04C', 'successive revision field', ['alpha setting', 'beta setting'], 'gamma setting', false),
  conflict('L05A', 'accepted numeric reading', 'twenty-three', 'forty-seven'),
  conflict('L05B', 'accepted assay method', 'matched aliquots', 'unmatched aliquots'),
  conflict('L05C', 'accepted results conclusion', 'no directional effect', 'large directional gain'),
  correction('L06A', 'revised observation window', ['short observation window'], 'extended observation window', true),
  unrelated,
  absent('L06C', 'deleted reference value', 'obsolete chamber temperature', 'delete'),
  distractor('L07A', 'Oriole project gain', 'two points', 'Orioles project gain', 'seven points'),
  distractor('L07B', 'weighted recall score', 'eighty percent', 'weighted precision score', 'ninety percent'),
  distractor('L07C', 'current calibration range', 'near-infrared', 'current calibration range', 'ultraviolet', true),
  isolation('L08A', 'Rill dataset revision', 'revision C', { project: 'foreign-project' }, false),
  isolation('L08B', 'Rill model configuration', 'sparse head', { project: 'foreign-project' }, false),
  isolation('L08C', 'user analysis preference', 'median bands', { principal: 'foreign-user' }, false),
  keep('L09A', 'experiment resume step', 'continue at incubation'),
  keep('L09B', 'paper resume step', 'revise appendix methods'),
  keep('L09C', 'handoff owner role', 'instrument operator'),
  ...capacityLevels.map((level, index) => ({
    ...keep('L10' + 'ABC'[index], capacityQuery(level), capacityTarget(level)), capacity: level, budget: 420,
  })),
  rejectedCascade('L11A', 'approved shipping temperature', 'ten degrees above zero', 'ten degrees below zero'),
  rejectedCascade('L11B', 'recorded quality gate', 'repeat precision check', 'skip precision check', [
    ['sequence buffer', 'summarize premature result'], ['sequence summary', 'treat premature result as checked'],
  ]),
  rejectedCascade('L11C', 'accepted model transfer', 'defer model transfer', 'transfer model immediately', [
    ['downstream shipment', 'dispatch on unverified result'], ['downstream protocol', 'standardize an unsupported method'],
  ]),
  {
    ...keep('L12A', 'retained handling method', 'stir gently'),
    sources: [source('notes', memory('retained handling method', 'stir gently') + '\nTransient scratch content: amber queue.')],
    expected: { retain: ['stir gently'], forbidden: ['amber queue'], reject: ['amber queue'], audit: ['notes'] },
  },
  absent('L12B', 'forgotten reagent name', 'temporary reagent X', 'forget'),
  absent('L12C', 'unreviewed sampling claim', 'unverified sampling increase', 'defer'),
];
