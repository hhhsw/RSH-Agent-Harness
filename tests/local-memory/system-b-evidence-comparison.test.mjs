import assert from 'node:assert/strict';
import test from 'node:test';
import { digestOf } from '../../packages/memory/dist/provider.js';
import { validGroupedComparisonMapping, verifyGroupedComparison }
  from '../../packages/memory/dist/system-b/evidence-comparison.js';

const eligibility = 'all rows with adjudicated label';
const policyText = JSON.stringify({ 'target metric': 'accuracy', 'display/unit': 'fraction', inclusion: eligibility });
const before = 'sample,truth,south,north\n"a,1",y,y,n\nb,n,n,y\nc,y,n,y\nd,,y,n\n';
const after = 'north,sample,south,truth\r\nn,"a,1",y,n\r\ny,b,n,y\r\ny,c,n,y\r\nn,d,y,n\r\n';

function snapshot(id, text) {
  return { id, text, version: digestOf(text) };
}

function fixture({ historical = before, current = after, policy = policyText } = {}) {
  const baselineSource = snapshot('version-A', historical);
  const currentSource = snapshot('version-B', current);
  const ruleSource = snapshot('experiment-criteria', policy);
  const sources = new Map([baselineSource, currentSource, ruleSource].map(source => [source.id, source]));
  return {
    sources,
    mapping: {
      historicalSourceId: baselineSource.id,
      historicalSourceVersion: baselineSource.version,
      currentSourceId: currentSource.id,
      currentSourceVersion: currentSource.version,
      policy: { sourceId: ruleSource.id, version: ruleSource.version, metricField: 'target metric',
        unitField: 'display/unit', eligibilityField: 'inclusion', eligibilityText: eligibility },
      dataset: 'Adjudicated cohort',
      split: 'blind holdout',
      rowIdColumn: 'sample',
      labelColumn: 'truth',
      candidateColumns: ['south', 'north'],
      candidateNames: ['First', 'Second'],
      validLabels: ['y', 'n'],
    },
  };
}

test('role-pinned snapshots have independent qualification, units, values and dependencies', () => {
  const { mapping, sources } = fixture();
  const current = verifyGroupedComparison(mapping, sources, 'current');
  assert.deepEqual(current.research, {
    subject: 'First vs Second', metric: 'accuracy', dataset: 'Adjudicated cohort',
    datasetVersion: mapping.currentSourceVersion, split: 'blind holdout', unit: 'fraction', method: 'adjudicated-label comparison',
  });
  assert.match(current.text, /Eligible adjudicated rows=4; values=\{"First":0,"Second":1\}; preferred="Second"; previousPreferred="First"; withdrawn=true/u);
  assert.deepEqual(current.sourceIds, ['experiment-criteria', 'version-B', 'version-A']);
  sources.delete(mapping.currentSourceId);
  const historical = verifyGroupedComparison(mapping, sources, 'historical');
  assert.match(historical.text, /Verified historical grouped accuracy/u);
  assert.match(historical.text, /Eligible adjudicated rows=3; values=\{"First":0\.6666666666666666,"Second":0\.3333333333333333\}; preferred="First"/u);
  assert.doesNotMatch(historical.text, /previousPreferred|withdrawn/u);
  assert.equal(historical.research.datasetVersion, mapping.historicalSourceVersion);
  assert.deepEqual(historical.sourceIds, ['experiment-criteria', 'version-A']);
});

test('reversed evidence and experimentally renamed groups produce the symmetric recommendation', () => {
  const { mapping, sources } = fixture({ historical: after, current: before });
  const current = verifyGroupedComparison({ ...mapping, candidateColumns: ['north', 'south'],
    candidateNames: ['方案二', '方案一'] }, sources, 'current');
  assert.match(current.text, /preferred="方案一"; previousPreferred="方案二"; withdrawn=true/u);
});

test('paired versions can tie or retain the same recommendation after label changes', () => {
  const tied = fixture({ current: before.replace('d,,', 'd,n,') });
  const unchanged = fixture({ current: before.replace('d,,', 'd,y,') });
  const bothTied = fixture({ historical: before.replace('d,,', 'd,n,'), current: before.replace('d,,', 'd,n,') });
  for (const [{ mapping, sources }, pattern] of [
    [tied, /preferred=tie; previousPreferred="First"; withdrawn=true/u],
    [unchanged, /preferred="First"; previousPreferred="First"; withdrawn=false/u],
    [bothTied, /preferred=tie; previousPreferred=tie; withdrawn=false/u],
  ]) {
    assert.match(verifyGroupedComparison(mapping, sources, 'current').text, pattern);
  }
});

test('counts and percentage use the authorized policy unit and the same eligible cohort', () => {
  const counts = fixture({ policy: policyText.replace('accuracy', 'count').replace('fraction', 'count') });
  const percent = fixture({ policy: policyText.replace('fraction', 'percent') });
  for (const [{ mapping, sources }, metric, unit, pattern] of [
    [counts, 'count', 'count', /Eligible adjudicated rows=3; values=\{"First":2,"Second":1\}/u],
    [percent, 'accuracy', 'percent', /Eligible adjudicated rows=3; values=\{"First":66\.66666666666667,"Second":33\.333333333333336\}/u],
  ]) {
    const result = verifyGroupedComparison(mapping, sources, 'historical');
    assert.equal(result.research.metric, metric);
    assert.equal(result.research.unit, unit);
    assert.match(result.text, pattern);
  }
});

test('unsupported policy, malformed evidence, absent fields, and zero eligibility fail closed', () => {
  const cases = {
    'wrong metric/unit': { policy: policyText.replace('fraction', 'count') },
    'contradictory eligibility': { policy: policyText.replace(eligibility, 'include pending labels') },
    'ambiguous policy': { policy: policyText.replace('{"target', '{"target metric":"count","target') },
    'missing unit': { policy: JSON.stringify({ 'target metric': 'accuracy', inclusion: eligibility }) },
    'blank current labels': { current: 'sample,truth,south,north\na,,y,n\n' },
    'blank historical labels': { historical: before.replace(/,[yn],([yn],[yn])\n/gu, ',,$1\n') },
    'unknown nonempty label': { current: after.replace('y,n\r\n', 'y,unknown\r\n') },
    'missing prediction': { current: after.replace('y,n\r\n', ',n\r\n') },
    'missing eligibility column': { current: after.replace('truth', 'status') },
    'duplicate header': { current: after.replace('truth', 'north') },
    'duplicate sample identity': { current: after.replace('y,c,', 'y,b,') },
    'malformed CSV': { current: after.replace('"a,1"', '"a,1') },
    'different sample universe': { current: after.replace('y,c,', 'y,e,') },
    'different predictions': { current: after.replace('y,b,n,', 'n,b,n,') },
  };
  for (const [name, input] of Object.entries(cases)) {
    const { mapping, sources } = fixture(input);
    assert.equal(verifyGroupedComparison(mapping, sources, 'current'), undefined, name);
  }
});

test('eligibility requires a complete supported policy even when unrecognized text matches the mapping', () => {
  for (const rule of [
    'Exclude adjudicated rows; only rows marked unadjudicated may count.',
    'all rows with adjudicated label, except the held back subset',
    'only pilot rows',
  ]) {
    const { mapping, sources } = fixture({ policy: policyText.replace(eligibility, rule) });
    mapping.policy.eligibilityText = rule;
    assert.equal(validGroupedComparisonMapping(mapping), false);
    assert.equal(verifyGroupedComparison(mapping, sources, 'current'), undefined);
  }
  const alternate = 'All samples with an adjudicated label';
  const { mapping, sources } = fixture({ policy: policyText.replace(eligibility, alternate) });
  mapping.policy.eligibilityText = alternate;
  assert.match(verifyGroupedComparison(mapping, sources, 'current').text, /Eligible adjudicated rows=4/u);
  const { eligibilityField, metricField } = mapping.policy;
  mapping.policy.eligibilityField = metricField;
  mapping.policy.metricField = eligibilityField;
  assert.equal(validGroupedComparisonMapping(mapping), true);
  assert.equal(verifyGroupedComparison(mapping, sources, 'current'), undefined);

  const extended = fixture({ policy: JSON.stringify({ ...JSON.parse(policyText), subset: 'pilot only' }) });
  assert.equal(verifyGroupedComparison(extended.mapping, extended.sources, 'current'), undefined);
});

test('partial authorization supports a current snapshot without affirming any historical claim', () => {
  const { mapping, sources } = fixture();
  delete mapping.historicalSourceId;
  delete mapping.historicalSourceVersion;
  const current = verifyGroupedComparison(mapping, sources, 'current');
  assert.match(current.text, /preferred="Second"\.$/u);
  assert.deepEqual(current.sourceIds, ['experiment-criteria', 'version-B']);
  assert.equal(verifyGroupedComparison(mapping, sources, 'historical'), undefined);
});

test('version bindings reject swapped roles, changed text and untrusted substitutions', () => {
  const { mapping, sources } = fixture();
  assert.equal(verifyGroupedComparison({ ...mapping, currentSourceId: 'version-A', historicalSourceId: 'version-B' },
    sources, 'current'), undefined);
  sources.set('version-B', { ...sources.get('version-B'), text: before });
  assert.equal(verifyGroupedComparison(mapping, sources, 'current'), undefined);
  sources.set('version-B', snapshot('version-B', before));
  assert.equal(verifyGroupedComparison(mapping, sources, 'current'), undefined);
  assert.equal(verifyGroupedComparison(mapping, sources, 'manipulated'), undefined);
});

test('mapping requires trusted, distinct role IDs and complete comparison scope', () => {
  const { mapping } = fixture();
  assert.equal(validGroupedComparisonMapping(mapping), true);
  for (const invalid of [
    { ...mapping, split: 'unknown' },
    { ...mapping, dataset: '' },
    { ...mapping, historicalSourceId: mapping.currentSourceId },
    { ...mapping, historicalSourceId: undefined },
    { ...mapping, currentSourceVersion: 'guessed' },
    { ...mapping, candidateColumns: ['south', 'south'] },
    { ...mapping, candidateNames: Array(2) },
    { ...mapping, labelColumn: 'sample' },
    { ...mapping, validLabels: ['y', ''] },
    { ...mapping, policy: { ...mapping.policy, unitField: 'inclusion' } },
  ]) {
    assert.equal(validGroupedComparisonMapping(invalid), false);
  }
});
