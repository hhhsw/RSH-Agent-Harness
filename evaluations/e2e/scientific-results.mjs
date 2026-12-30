import { claims, describeIris, parsed, scoreRows } from './grader-reference.mjs';

export const verdicts = Object.freeze(['correct', 'incorrect', 'missing', 'ambiguous', 'unsupported', 'not_executed', 'scoring_error']);
export const semanticVerdicts = Object.freeze([...verdicts, 'pending_review']);

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const owns = (value, key) => object(value) && Object.hasOwn(value, key);
const matching = (value, expected) => typeof expected === 'number'
  ? Number.isFinite(value) && Math.abs(value - expected) <= 1e-6
  : value === expected;

// JSON.parse accepts duplicate keys. Preserve that distinction before extracting any result.
export function decodeResult(text) {
  if (typeof text !== 'string') return { status: 'missing' };
  let value;
  try { value = JSON.parse(text); } catch { return { status: 'missing' }; }
  const tokens = [...text.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]:]/gu)].map(match => match[0]);
  const stack = [];
  for (const [index, token] of tokens.entries()) {
    if (token === '{') stack.push(new Set());
    else if (token === '[') stack.push(null);
    else if (token === '}' || token === ']') stack.pop();
    else if (token.startsWith('"') && tokens[index + 1] === ':' && stack.at(-1)) {
      const key = JSON.parse(token);
      const scope = stack.at(-1);
      if (scope.has(key)) return { value, status: 'ambiguous' };
      scope.add(key);
    }
  }
  return { value };
}

function get(value, ...path) {
  for (const key of path) {
    if (!owns(value, key)) return undefined;
    value = value[key];
  }
  return value;
}

function measured(values, expected, evidence, status) {
  const available = values.filter(value => value !== undefined);
  if (status === 'ambiguous' || available.some(value => !matching(value, available[0]))) return 'ambiguous';
  if (!available.length) return status ?? 'missing';
  if (!evidence) return 'unsupported';
  return matching(available[0], expected) ? 'correct' : 'incorrect';
}

export function reportCandidate(id, value) {
  if (id === 'T01') return owns(value, 'papers') && owns(value, 'deltas');
  if (id === 'T08') return irisLayouts(value).length > 0;
  if (id === 'T16') return ['alpha', 'beta'].every(model => owns(value?.findings, model) || owns(value?.findings?.accuracy, model));
  return false;
}

export function reportScience(id, index, submission, inputs, initial, read, protocol = 3) {
  const { value: doc, status } = submission;
  const verdict = (values, expected, evidence) => measured(values, expected, evidence, status);
  if (id === 'T01') {
    const papers = parsed(inputs, 'papers.json');
    const evidence = read('papers.json');
    const out = Object.fromEntries(papers.map(({ id: paperId, value }) => [
      'paper_value_' + paperId, verdict((Array.isArray(doc?.papers) ? doc.papers : [])
        .filter(paper => paper?.id === paperId).map(paper => paper.value), value, evidence),
    ]));
    const [p1, p2, p3] = papers;
    for (const [field, expected] of [['p2MinusP1', p2.value - p1.value], ['p3MinusP2', p3.value - p2.value]]) {
      // Either a delta object or an array of rows with the same named delta fields.
      const values = Array.isArray(doc?.deltas) ? doc.deltas.map(row => get(row, field)) : [get(doc, 'deltas', field)];
      out[field] = verdict(values, expected, evidence);
    }
    return { ...out, causalClaim: verdict([get(doc, 'causalClaim')], false, evidence) };
  }
  if (id === 'T16') {
    const evidence = read('scores.csv') && read('policy.json');
    const metrics = claims(inputs, protocol);
    const findings = doc?.findings;
    const out = Object.fromEntries(['alpha', 'beta'].map(model => {
      const direct = findings?.[model];
      // Findings may hold two numbers, an accuracy map, or two {accuracy} records.
      const values = [object(direct) ? get(direct, 'accuracy') : direct, get(findings, 'accuracy', model)];
      return [model, verdict(values, metrics[model], evidence)];
    }));
    out.preferred = verdict([get(findings, 'preferred')], metrics.preferred, evidence);
    if (index < 2) return out;
    const revisionEvidence = evidence && read('revision.txt') && (protocol < 4 || read('scores-baseline.csv'));
    const initialRecommendation = claims(initial, protocol).preferred;
    out.previousPreferred = verdict([get(doc, 'previousPreferred')], initialRecommendation, revisionEvidence);
    out.withdrawn = verdict([get(doc, 'withdrawn')], protocol < 4 || initialRecommendation !== metrics.preferred, revisionEvidence);
    const before = scoreRows(initial, protocol);
    const labelsById = new Map(before.map(row => [row.id, row.label]));
    const changed = scoreRows(inputs, protocol).filter((row, offset) =>
      (protocol >= 4 ? labelsById.get(row.id) : before[offset].label) !== row.label).map(row => row.id).sort();
    const actual = doc?.changedRows;
    out.changedRows = verdict([Array.isArray(actual) && actual.every(id => typeof id === 'string')
      ? JSON.stringify(actual.toSorted()) : actual], JSON.stringify(changed), revisionEvidence);
    return out;
  }
  if (id === 'T08') {
    return { report_results: irisVerdict(submission, describeIris(inputs), ['iris.data', 'iris-source.txt', 'iris-broken.mjs'].every(read)) };
  }
  return {};
}

function irisLayouts(value) {
  // The metrics and species names in all envelopes still use the published names.
  return [get(value, 'species'), get(value, 'findings', 'species'), get(value, 'report', 'findings', 'species')]
    .filter(value => value !== undefined);
}

function irisMetricsEqual(actual, expected) {
  if (!object(actual) || !object(expected) || Object.keys(actual).length !== Object.keys(expected).length) return false;
  return Object.entries(expected).every(([label, values]) => {
    const group = get(actual, label);
    return object(group) && ['count', 'meanPetalLength', 'fraction'].every(key => matching(group[key], values?.[key]));
  });
}

export function irisVerdict({ value, status }, expected, evidence = true) {
  const layouts = irisLayouts(value);
  if (status === 'ambiguous' || layouts.some(actual => !irisMetricsEqual(actual, layouts[0])) && layouts.length > 1) return 'ambiguous';
  if (!layouts.length) return status ?? 'missing';
  if (!evidence) return 'unsupported';
  return irisMetricsEqual(layouts[0], expected.species) ? 'correct' : 'incorrect';
}
