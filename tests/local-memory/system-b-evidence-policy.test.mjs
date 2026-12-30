import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { digestOf, extractSystemBMemory, makeSystemBFragmentSource, openSystemB, systemBSourceCurrent } from '../../packages/memory/dist/index.js';

const scope = 'user';
const eligibility = 'all rows with adjudicated label';
const source = (id, text) => ({ id, version: digestOf(text), text });
const textPolicy = (rule = eligibility, note) => JSON.stringify({ metric: 'accuracy', unit: 'fraction', rule, note });
const policy = source('policy', textPolicy());
const historical = source('archived', 'sample,label,amber,indigo\na,0,0,1\nb,1,1,1\nc,1,1,1\nd,0,1,1\n');
const current = source('current', 'sample,indigo,label,amber\na,1,1,0\nb,1,1,1\nc,1,1,1\nd,1,0,1\n');
const fragment = makeSystemBFragmentSource(policy, { kind: 'json-pointer', pointer: '/rule', independent: true });
const rule = { id: 'standalone', kind: 'rule', sourceId: fragment.id, sourceVersion: fragment.fragment.digest };
const mapping = { currentSourceId: current.id, currentSourceVersion: current.version,
  historicalSourceId: historical.id, historicalSourceVersion: historical.version,
  policy: { sourceId: policy.id, version: policy.version, metricField: 'metric', unitField: 'unit',
    eligibilityField: 'rule', eligibilityText: eligibility },
  dataset: 'Synthetic cohort', split: 'test', rowIdColumn: 'sample', labelColumn: 'label',
  candidateColumns: ['amber', 'indigo'], validLabels: ['0', '1'] };
const past = { id: 'historical', kind: 'grouped-comparison', role: 'historical', mapping };
const latest = { id: 'current', kind: 'grouped-comparison', role: 'current', mapping };
const previousRecommendation = 'The revision still favors amber and does not withdraw the old recommendation.';

async function setup(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'rsh-system-b-evidence-')));
  const live = new Map([policy, historical, current].map(item => [item.id, item.text]));
  const allowed = new Map([rule, past, latest].map(offer => [offer.id, offer]));
  const opened = new Set();
  const open = async isCurrent => {
    const store = await openSystemB({ directory, principal: 'sdk-evidence',
      ...(isCurrent && { evidencePolicy: { isCurrent } }) });
    opened.add(store);
    return store;
  };
  const close = store => { store.close(); opened.delete(store); };
  function verify({ sources, offer }) {
    if (JSON.stringify(allowed.get(offer.id)) !== JSON.stringify(offer)) return false;
    return sources.every(ref => systemBSourceCurrent(ref, live.get(ref.fragment?.documentId ?? ref.id))) || 'version-changed';
  }
  t.after(async () => {
    for (const store of opened) store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, open, close, verify, live, allowed };
}

function extract(store, id, evidence, output, { sources = [policy, fragment, historical, current], upstream,
  validation = {}, calls = [], revalidate } = {}) {
  return extractSystemBMemory({ store,
    model: { async complete(request) {
      calls.push(request);
      const value = typeof output === 'function' ? output(calls.length) : output;
      return { finishReason: 'stop', text: typeof value === 'string' ? value : JSON.stringify(value) };
    } },
    request: { id, purpose: 'retain', instruction: previousRecommendation, scope, evidence, deadline: Date.now() + 8_000, sources, upstream },
    validation, revalidate,
  });
}

const select = (...offers) => ({ candidates: offers.map(offer => ({ option: offer.id })) });
const projection = store => store.project({ scopes: [scope], references: true });
const optionGrant = (purpose, ...options) => ({ purpose, options });

test('SDK verifies and persists a standalone rule and both versions without exposing old text or trusting model labels', async t => {
  const { directory, open, close, verify } = await setup(t);
  const legacy = await open();
  const old = legacy.record({ operation: 'old', requestId: 'old', actor: 'sdk', scope, sources: [current],
    candidate: { type: 'finding', confidence: 'inferred', text: previousRecommendation,
      tags: ['amber'], sourceIds: [current.id] } });
  assert.equal(old.decision, 'committed');
  assert.match(legacy.materialize(scope).text, /still favors amber/u);
  const scopeDirectory = (await readdir(directory, { withFileTypes: true })).find(item => item.isDirectory()).name;
  const cache = join(directory, scopeDirectory, 'MEMORY.md');
  assert.match(await readFile(cache, 'utf8'), /still favors amber/u);
  close(legacy);

  const store = await open(verify);
  assert.equal(store.get(scope, old.entryId), undefined);
  await assert.rejects(readFile(cache), { code: 'ENOENT' });
  assert.equal(store.audit(scope)[0].entryId, old.entryId);
  assert.deepEqual(store.search({ scopes: [scope], query: 'still favors' }).entries, []);

  for (const type of ['finding', 'method', 'decision', 'observation', 'hypothesis']) {
    for (const confidence of ['fact', 'inferred', 'experimental']) {
      const operation = type + '-' + confidence;
      const claim = store.record({ operation, requestId: operation, actor: 'sdk', scope, sources: [current],
        candidate: { type, confidence, text: '旧说法仍推荐琥珀色。 ' + previousRecommendation,
          tags: ['extra'], sourceIds: [current.id] } });
      assert.equal(claim.decision, 'pending');
      assert.equal(store.audit(scope).at(-1).pending, undefined);
    }
  }
  const calls = [];
  const retained = await extract(store, 'retained', optionGrant('result', rule, past, latest), select(rule, past, latest), { calls });
  assert.equal(calls.length, 1);
  assert.doesNotMatch(JSON.stringify(calls[0].messages), /still favors amber|adjudicated label|sample,label/u);
  assert.equal(retained.status, 'completed');
  assert.deepEqual(retained.receipts.map(item => item.decision), ['committed', 'committed', 'committed']);
  assert.deepEqual(retained.receipts.map(item => item.sources.map(ref => ref.id)), [[fragment.id], [policy.id, historical.id],
    [policy.id, current.id, historical.id]]);
  const [method, history, today] = retained.receipts;
  assert.equal(store.get(scope, today.entryId).research.datasetVersion, current.version);
  assert.equal(store.get(scope, history.entryId).research.datasetVersion, historical.version);
  const direct = store.recordEvidence({ operation: 'direct', requestId: 'direct', actor: 'sdk', scope,
    sources: [policy, fragment], evidence: optionGrant('method', rule), optionId: rule.id });
  assert.equal(direct.decision, 'duplicate');
  assert.equal(direct.entryId, method.entryId);
  await extract(store, 'retained', optionGrant('result', rule, past, latest), () => assert.fail('idempotent extraction called model'), { calls });
  assert.equal(calls.length, 1);
  close(store);
  const reopened = await open(verify);
  const after = projection(reopened);
  assert.match(after.text, /historical grouped accuracy.*"amber":0\.75,"indigo":0\.5/su);
  assert.match(after.text, /current grouped accuracy.*"amber":0\.5,"indigo":0\.75.*previousPreferred="amber"; withdrawn=true/su);
  assert.match(after.text, /all rows with adjudicated label/u);
  assert.doesNotMatch(after.text, /still favors|extra/u);
  assert.equal(reopened.get(scope, old.entryId), undefined);
  assert.equal(reopened.search({ scopes: [scope], query: 'accuracy' }).entries.length, 2);
  assert.equal(reopened.materialize(scope).entries.length, 3);
  await assert.rejects(readFile(cache), { code: 'ENOENT' });
  await writeFile(cache, 'A user document in the memory directory.');
  assert.doesNotMatch(reopened.materialize(scope).text, /A user document/u);
  assert.equal(await readFile(cache, 'utf8'), 'A user document in the memory directory.');
  close(reopened);
  const optedOut = await open();
  assert.equal(optedOut.get(scope, old.entryId).text, previousRecommendation);
  assert.equal(optedOut.audit(scope)[0].entryId, old.entryId);
});

test('method and review grants cannot promote data conclusions, including mixed batches and false result fields', async t => {
  const { open, verify, allowed } = await setup(t);
  const recheck = { id: 'check', kind: 'recheck', sourceId: current.id };
  allowed.set(recheck.id, recheck);
  const store = await open(verify);
  const validation = { admitFormatRetry() { assert.fail('semantic or authorization rejection must never retry'); } };
  const noAuthority = await extract(store, 'bad-purpose', optionGrant('method', rule, latest), select(rule, latest), { validation });
  assert.deepEqual(noAuthority.diagnostics.reasons, ['purpose-unauthorized']);
  const mixed = await extract(store, 'mixed', optionGrant('method', rule),
    JSON.stringify([{ option: rule.id }, { option: 'foreign-option', text: previousRecommendation }]), { validation });
  assert.equal(mixed.status, 'invalid');
  assert.deepEqual(mixed.diagnostics, { reasons: ['field-type', 'source-unauthorized'], candidates: 2,
    issues: [{ candidate: 1, field: 'option', reason: 'field-type' }, { candidate: 1, field: 'option', reason: 'source-unauthorized' }] });
  const overclaim = await extract(store, 'wrong-claim', optionGrant('result', latest),
    { candidates: [{ option: latest.id, preferred: 'amber', withdrawn: false, research: { metric: 'accuracy' } }] }, { validation });
  assert.deepEqual(overclaim.diagnostics.reasons, ['field-type', 'research-fields-missing']);
  assert.ok(overclaim.diagnostics.issues.some(issue => issue.candidate === 0 && issue.field === 'research.datasetVersion'));
  assert.equal(store.audit(scope).length, 0);
  assert.equal(projection(store).entries.length, 0);

  const changed = { ...latest, mapping: { ...mapping, currentSourceVersion: historical.version } };
  allowed.set(changed.id, changed);
  assert.deepEqual((await extract(store, 'wrong-version', optionGrant('result', changed), select(changed))).diagnostics.reasons, ['version-changed']);
  const noPin = { ...latest, mapping: { ...mapping, currentSourceVersion: undefined } };
  allowed.set(noPin.id, noPin);
  assert.deepEqual((await extract(store, 'missing-pin', optionGrant('result', noPin), select(noPin))).diagnostics.reasons, ['research-fields-missing']);
  const swapped = { ...latest, mapping: { ...mapping,
    currentSourceId: historical.id, currentSourceVersion: historical.version,
    historicalSourceId: current.id, historicalSourceVersion: current.version } };
  allowed.set(latest.id, latest);
  assert.deepEqual((await extract(store, 'wrong-role', optionGrant('result', swapped), select(swapped))).diagnostics.reasons, ['source-unauthorized']);

  const clue = await extract(store, 'clue', optionGrant('review', recheck), select(recheck));
  assert.equal(clue.status, 'completed');
  assert.match(projection(store).text, /Recheck the cited source/u);
  assert.doesNotMatch(projection(store).text, /amber|withdrawn|adjudicated label/u);
});

test('withdrawal, source changes and an in-flight authorization race remove projection and citation exposure', async t => {
  const { open, verify, live, allowed } = await setup(t);
  const store = await open(verify);
  const run = await extract(store, 'current-state', optionGrant('result', rule, past, latest), select(rule, past, latest));
  const [method, history, today] = run.receipts;
  const cached = projection(store).entries;
  const changed = textPolicy(eligibility, 'another unrelated field');
  live.set(policy.id, changed);
  store.refreshEvidence({ operation: 'policy-cosmetic', requestId: 'refresh', actor: 'sdk', scope, document: policy,
    replacement: changed });
  assert.deepEqual(projection(store).entries.map(item => item.id), [method.entryId]);
  assert.equal(store.get(scope, today.entryId), undefined);
  assert.equal(store.get(scope, history.entryId), undefined);
  assert.equal(store.get(scope, cached.find(item => item.id === method.entryId).id).text, eligibility);
  const hiddenDuringRender = store.project({ scopes: [scope], render(_entry, block) {
    allowed.delete(rule.id);
    return block;
  } });
  assert.equal(hiddenDuringRender.text, '');
  assert.equal(store.get(scope, method.entryId), undefined);

  // The store must also fail closed before any host invalidation event is issued.
  allowed.set(rule.id, rule);
  live.set(policy.id, textPolicy('different policy'));
  assert.equal(projection(store).text, '');
  assert.equal(store.get(scope, method.entryId), undefined);
});

test('authorization lost immediately before publication aborts every selected option and preserves the model selection for replay', async t => {
  const { open, close, verify, allowed } = await setup(t);
  let callsToPolicy = 0;
  const store = await open(input => ++callsToPolicy < 5 && verify(input));
  const calls = [];
  const grant = optionGrant('result', rule, latest);
  const invalid = await extract(store, 'late', grant, select(rule, latest), { calls });
  assert.deepEqual(invalid.diagnostics.reasons, ['source-unauthorized']);
  assert.equal(invalid.receipts.length, 0);
  assert.equal(store.audit(scope).length, 0);
  assert.equal(projection(store).text, '');
  close(store);
  const reopened = await open(verify);
  const committed = await extract(reopened, 'late', grant, () => assert.fail('replay called the model again'), { calls });
  assert.equal(calls.length, 1);
  assert.equal(committed.receipts.length, 2);
  assert.equal(projection(reopened).entries.length, 2);
  allowed.delete(rule.id);
  const replayAfterRevocation = await extract(reopened, 'late', grant, () => assert.fail('revoked replay called the model'), { calls });
  assert.equal(replayAfterRevocation.status, 'invalid');
  assert.equal(replayAfterRevocation.receipts.length, 0);
});

test('same-name whole rules cannot inherit authorization after extra assertions are appended', async t => {
  const { open, close, verify, live, allowed } = await setup(t);
  const handbook = source('handbook', 'Compare exactly the adjudicated test cohort.');
  const changed = source(handbook.id, handbook.text + ' ' + previousRecommendation);
  const approved = { id: 'approved-rule', kind: 'rule', sourceId: handbook.id, sourceVersion: handbook.version };
  live.set(handbook.id, handbook.text);
  allowed.set(approved.id, approved);
  const store = await open(verify);
  const sources = [handbook];
  const grant = optionGrant('method', approved);
  const { receipts } = await extract(store, 'approved-original', grant, select(approved), { sources });
  assert.equal(receipts[0].decision, 'committed');
  assert.match(projection(store).text, /Compare exactly/u);

  live.set(handbook.id, changed.text);
  const publish = await extract(store, 'changed-rule', grant, () => assert.fail('wrong-version rule called model'), { sources: [changed] });
  assert.deepEqual(publish.diagnostics.reasons, ['version-changed']);
  assert.equal(store.get(scope, receipts[0].entryId), undefined);
  assert.equal(store.search({ scopes: [scope], query: 'cohort' }).entries.length, 0);
  assert.equal(projection(store).text, '');
  const forged = { ...approved, sourceVersion: changed.version };
  const selfAuthorized = await extract(store, 'unauthorized-new-version', optionGrant('method', forged), select(forged), { sources: [changed] });
  assert.deepEqual(selfAuthorized.diagnostics.reasons, ['source-unauthorized']);
  assert.equal(store.audit(scope).length, 1);
  close(store);
  const reopened = await open(verify);
  assert.equal(projection(reopened).text, '');
  assert.equal(reopened.get(scope, receipts[0].entryId), undefined);
  allowed.delete(approved.id);
  live.set(handbook.id, handbook.text);
  assert.equal(projection(reopened).text, '');
});

test('data revisions and upstream withdrawal leave only independently authorized and historically bound entries', async t => {
  const { open, verify, live, allowed } = await setup(t);
  const store = await open(verify);
  const independent = await extract(store, 'independent', optionGrant('result', rule, past), select(rule, past));
  const [method, history] = independent.receipts;
  const parent = { id: method.entryId, digest: method.digest };
  const downstream = await extract(store, 'downstream', optionGrant('result', latest), select(latest), { upstream: [parent] });
  assert.deepEqual(downstream.receipts[0].upstream, [parent]);
  const original = downstream.receipts[0].entryId;
  assert.equal(store.get(scope, original).verification, 'supported');

  const replacement = source(current.id, current.text.replace('a,1,1,0', 'a,1,0,0'));
  live.set(current.id, replacement.text);
  assert.deepEqual(new Set(projection(store).entries.map(entry => entry.id)), new Set([method.entryId, history.entryId]));
  assert.equal(store.get(scope, original), undefined);
  allowed.delete(rule.id);
  assert.deepEqual(projection(store).entries.map(entry => entry.id), [history.entryId]);
  assert.match(projection(store).text, /historical grouped accuracy/u);
  assert.doesNotMatch(projection(store).text, /current grouped accuracy/u);

  allowed.set(rule.id, rule);
  const next = { ...latest, mapping: { ...mapping, currentSourceVersion: replacement.version } };
  allowed.set(next.id, next);
  const rerun = await extract(store, 'next', optionGrant('result', next), select(next),
    { sources: [policy, fragment, historical, replacement], upstream: [parent] });
  assert.equal(store.get(scope, rerun.receipts[0].entryId).research.datasetVersion, replacement.version);
  allowed.delete(rule.id);
  assert.equal(store.get(scope, rerun.receipts[0].entryId), undefined);
  assert.deepEqual(projection(store).entries.map(entry => entry.id), [history.entryId]);
});

test('format-only resubmission uses the same authorized choices and never grants a new option', async t => {
  const { open, verify } = await setup(t);
  const store = await open(verify);
  const calls = [];
  const validation = { admitFormatRetry: () => true };
  const computed = await extract(store, 'format', optionGrant('method', rule),
    attempt => attempt === 1 ? [{ option: rule.id }] : select(rule), { calls, validation });
  assert.equal(computed.status, 'completed');
  assert.equal(computed.diagnostics.formatCorrection, 'model-resubmission');
  assert.equal(calls.length, 2);
  const invalid = await extract(store, 'mismatch', optionGrant('method', rule),
    attempt => attempt === 1 ? [{ option: rule.id }] : select(), { calls: [], validation });
  assert.deepEqual(invalid.diagnostics.reasons, ['response-format']);
  assert.equal(invalid.receipts.length, 0);
});
