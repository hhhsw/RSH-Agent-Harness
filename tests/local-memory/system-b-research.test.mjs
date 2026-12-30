import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { digestOf, extractSystemBMemory, makeSystemBFragmentSource, openSystemB } from '../../packages/memory/dist/index.js';

async function fixture(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'rsh-system-b-research-')));
  const store = await openSystemB({ directory, principal: 'local', session: 'test' });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  return store;
}

function source(id, text) {
  return { id, text, version: digestOf(text) };
}

test('structured conditions keep differing splits and versions; exact normalized duplicate needs matching provenance', async t => {
  const store = await fixture(t);
  const evidence = source('metrics', 'alpha accuracy in Cohort v1 v2 validation test was 80% or 0.80 ratio; 85%.');
  const context = { subject: 'alpha', metric: 'accuracy', dataset: 'Cohort', datasetVersion: 'v1', split: 'test', unit: '%' };
  const record = (operation, text, research, sources = [evidence]) => store.record({
    operation, requestId: operation, actor: 'local', scope: 'user', sources,
    candidate: { text, research, type: 'experiment', confidence: 'inferred',
      sourceIds: [sources[0].id], evidenceIds: [sources[0].id] },
  });
  const first = record('base', 'Accuracy was 80%.', context);
  assert.equal(first.decision, 'committed');
  const same = record('normalization', 'Accuracy was 0.80.', { ...context, unit: 'ratio' });
  assert.equal(same.decision, 'duplicate');
  assert.equal(same.entryId, first.entryId);
  assert.equal(record('split', 'Accuracy was 85%.', { ...context, split: 'validation' }).decision, 'committed');
  assert.equal(record('version', 'Accuracy was 85%.', { ...context, datasetVersion: 'v2' }).decision, 'committed');
  assert.equal(record('conflict', 'Accuracy was 85%.', context).reason, 'conflicting-evidence');
  assert.equal(record('unknown', 'Accuracy could not be compared.', { ...context, split: 'unknown' }).decision, 'pending');
  assert.equal(record('unbound', 'Accuracy was 85%.', { ...context, split: 'external' }).decision, 'pending');
  const ranked = store.search({ scopes: ['user'], query: 'accuracy', research: context }).entries;
  assert.equal(ranked[0].id, first.entryId);
  assert.equal(ranked.some(entry => entry.research.split === 'validation'), true);
});

test('hybrid search recalls supported vocabulary equivalents after the scope filter', async t => {
  const store = await fixture(t);
  const evidence = source('docs', 'Replicate the study with the current cohort.');
  for (const scope of ['user', 'session']) {
    store.record({ operation: 'method', requestId: 'method', actor: 'local', scope, sources: [evidence],
      candidate: { text: evidence.text, sourceIds: [evidence.id], type: 'method', confidence: 'inferred' } });
  }
  const result = store.search({ scopes: ['session'], query: 'reproducibility', ranking: 'hybrid' });
  assert.deepEqual(result.entries.map(entry => entry.scope), ['session']);
  assert.deepEqual(store.search({ scopes: ['session'], query: 'drosophila', ranking: 'hybrid' }).entries, []);
});

test('grounded batch sizes permit coexistence; a missing, ambiguous or unbound batch stays conservative', async t => {
  const store = await fixture(t);
  const evidence = source('batch-results', 'Accuracy for alpha on Cohort v1 test set, batch 8 is 75%, batch 16 is 80%.');
  const research = { subject: 'alpha', metric: 'Accuracy', dataset: 'Cohort', datasetVersion: 'v1', split: 'test', unit: '%' };
  const record = (operation, value, conditions) => store.record({
    operation, requestId: operation, actor: 'local', scope: 'user', sources: [evidence],
    candidate: { text: 'Accuracy is ' + value + '%.', research, conditions, type: 'experiment', confidence: 'inferred',
      sourceIds: [evidence.id], evidenceIds: [evidence.id] },
  });
  const baseline = record('batch-8', 75, ['batch 8']);
  const changed = record('batch-16', 80, ['batch 16']);
  assert.equal(baseline.decision, 'committed');
  assert.equal(changed.decision, 'committed');
  assert.deepEqual([baseline, changed].map(receipt => store.get('user', receipt.entryId).research.batchSize), ['8', '16']);
  for (const [id, conditions] of [
    ['absent', []], ['ambiguous', ['batch 8', 'batch 16']], ['ungrounded', ['batch 32']], ['same', ['batch 8']],
  ]) {
    assert.equal(record(id, 85, conditions).reason, 'conflicting-evidence');
  }
});

test('atomic extraction rejects unbound narrowed evidence and conservatively binds downstream claims', async t => {
  const store = await fixture(t);
  const method = 'Accuracy counts adjudicated examples only.';
  const rules = source('rules', JSON.stringify({ method, limitation: 'Compare the current data.' }));
  const table = source('table', 'id,label\ns01,0\n');
  const fragment = makeSystemBFragmentSource(rules, { kind: 'json-pointer', pointer: '/method', independent: true });
  const ordinary = makeSystemBFragmentSource(rules, { kind: 'json-pointer', pointer: '/limitation' });
  const candidates = [
    { type: 'method', text: method, sourceIds: [fragment.id] },
    { type: 'method', text: ordinary.text, sourceIds: [ordinary.id] },
    { type: 'experiment', text: 'Accuracy is 0.75.', sourceIds: [table.id] },
  ].map(candidate => ({ ...candidate, confidence: 'inferred' }));
  const run = (id, sources, drafts, upstream) => extractSystemBMemory({
    store, model: { async complete() { return { finishReason: 'stop', text: JSON.stringify({ candidates: drafts }) }; } },
    request: { id, purpose: 'retain', instruction: 'Assess supported durable materials.', scope: 'user',
      sources, upstream, requiredWholeSources: sources.filter(item => !item.fragment).map(item => item.id),
      deadline: Date.now() + 10_000, dependencyMode: 'atomic' },
  });
  const invalid = await run('injected', [table, fragment], [{ ...candidates[0], text: method + ' Use alpha.' }]);
  assert.equal(invalid.status, 'invalid');
  assert.equal(store.audit('user').length, 0);
  const retained = await run('retain', [table, rules, fragment, ordinary], candidates);
  assert.deepEqual(retained.receipts.map(item => item.decision), ['committed', 'committed', 'committed']);
  assert.deepEqual(retained.receipts[0].sources.map(item => item.id), [fragment.id]);
  assert.deepEqual(retained.receipts[1].sources.map(item => item.id), [ordinary.id, table.id, rules.id]);
  const upstream = [{ id: retained.receipts[2].entryId, digest: retained.receipts[2].digest }];
  const downstream = await run('decision', [rules], [{ type: 'decision', text: 'Temporarily recommend alpha.',
    confidence: 'inferred', sourceIds: [rules.id] }], upstream);
  assert.deepEqual(downstream.receipts[0].upstream, upstream);
  const refresh = store.refreshEvidence({ operation: 'refresh', requestId: 'refresh', actor: 'local', scope: 'user',
    document: table, replacement: 'id,label\ns01,1\n', classify: true });
  const outcomes = new Map(refresh.evidenceActions.map(item => [item.id, item.action]));
  assert.equal(outcomes.get(retained.receipts[1].entryId), 'recheck');
  assert.equal(outcomes.get(retained.receipts[2].entryId), 'recompute');
  assert.equal(outcomes.get(downstream.receipts[0].entryId), 'suspend');
  assert.deepEqual(store.project({ scopes: ['user'] }).entries.map(item => item.id), [retained.receipts[0].entryId]);
  assert.equal(store.get('user', downstream.receipts[0].entryId).evidenceAction, 'suspend');
});
