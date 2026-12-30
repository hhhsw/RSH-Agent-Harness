import assert from 'node:assert/strict';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  digestOf, extractSystemBMemory, makeSystemBFragmentSource, openSystemB, systemBSourceCurrent,
} from '../../packages/memory/dist/index.js';

const scope = 'project';
const study = 'study-opaque-A';
const source = (name, text) => ({ id: 'file:' + name, version: digestOf(text), tool: 'read_file', text });
const ref = ({ id, version }) => ({ id, version });
const checked = (source, status) => ({ ...ref(source), status });
const method = source('rules/v7.json', '{"method":"private historical text","qualifier":3}');
const rule = makeSystemBFragmentSource(method, { kind: 'json-pointer', pointer: '/method', independent: true });
const prior = source('baseline.csv', 'class,count\nblue,12');
const additional = source('revision.txt', 'a second original observation');
const unselected = source('unselected.txt', 'read successfully but never selected');
const exact = { id: 'option-1', kind: 'recheck-fragment', sourceId: rule.id, sourceVersion: method.version };
const whole = (source, id) => ({ id, kind: 'recheck', sourceId: source.id });

async function harness(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rsh-evidence-coverage-')));
  const project = await realpath(await mkdtemp(join(tmpdir(), 'rsh-coverage-project-')));
  const foreign = await realpath(await mkdtemp(join(tmpdir(), 'rsh-coverage-foreign-')));
  const stores = new Set();
  const current = new Map([method, prior, additional, unselected].map(item => [item.id, item]));
  const publicIds = new Set(current.keys());
  const seen = new Map();
  const revoked = new Set();
  let exactAllowed = true;
  let readCheck;
  const policy = {
    isCurrent({ sources, offer }) {
      if (offer.kind === 'recheck-fragment' && !exactAllowed) return false;
      if (sources.some(source => !current.has(source.fragment?.documentId ?? source.id)
        || revoked.has(source.fragment?.documentId ?? source.id))) return false;
      return sources.every(source => systemBSourceCurrent(source, current.get(source.fragment?.documentId ?? source.id).text))
        || 'version-changed';
    },
    coverage: {
      wasRead({ study, stage, source }) {
        if (readCheck && !readCheck()) return false;
        return seen.get(study + ':' + stage)?.get(source.id) === source.version;
      },
      isReadable({ id }) { return current.has(id) && !revoked.has(id); },
      isPublic({ source }) { return publicIds.has(source.id) && current.get(source.id)?.version === source.version; },
    },
  };
  const open = async (options = {}) => {
    const db = await openSystemB({ directory: root, project, principal: 'sdk', evidencePolicy: policy, ...options });
    stores.add(db);
    return db;
  };
  const close = db => { db.close(); stores.delete(db); };
  const forgetManifest = async () => {
    for (const dir of await readdir(root)) await rm(join(root, dir, 'manifest.sqlite'));
  };
  t.after(async () => {
    for (const db of stores) db.close();
    await Promise.all([root, project, foreign].map(path => rm(path, { recursive: true, force: true })));
  });
  return {
    current, foreign, publicIds, revoked, open, close, forgetManifest,
    revokeLocator() { exactAllowed = false; },
    overrideReadCheck(callback) { readCheck = callback; },
    markRead(stage, sources, subject = study) {
      seen.set(subject + ':' + stage, new Map(sources.map(source => [source.id, source.version])));
    },
  };
}

function retain(store, stage, {
  id = 'retain:' + stage, sources = [method, rule, prior, unselected],
  options = [exact, whole(prior, 'option-2'), whole(unselected, 'option-3')],
  selected = [exact.id, 'option-2'], covered = true, signal, revalidate = () => true,
} = {}) {
  return extractSystemBMemory({
    store, signal, revalidate,
    model: { async complete({ messages }) {
      assert.doesNotMatch(JSON.stringify(messages), /study-opaque-A|coverage/u);
      return { finishReason: 'stop', text: JSON.stringify({ candidates: selected.map(option => ({ option })) }) };
    } },
    request: { id, scope, purpose: 'retain', instruction: 'Retain useful references.', deadline: Date.now() + 8000,
      sources, evidence: { purpose: 'method', options }, ...(covered && { coverage: { study, stage } }) },
  });
}

function compare(db, stage, sources, extra = {}) {
  return db.compareEvidenceCoverage({ scope, study, stage, sources: sources.map(ref), ...extra });
}

test('recovers selected whole and exact coverage through journal replay, with only current public versions in the result', async t => {
  const h = await harness(t);
  const db = await h.open();
  h.markRead(1, [method, prior, unselected]);
  const outcome = await retain(db, 1);
  assert.equal(outcome.status, 'completed');
  assert.deepEqual(outcome.receipts.map(item => item.decision), ['committed', 'committed']);
  assert.ok(outcome.receipts.every(item => !Object.hasOwn(item, 'coverage')));
  assert.ok(db.audit(scope).every(item => !Object.hasOwn(item, 'coverage')));
  assert.deepEqual(compare(db, 1, [method, prior, additional]), []);
  assert.deepEqual(compare(db, 2, [method, prior]), []);
  h.close(db);
  await h.forgetManifest();

  const reopened = await h.open();
  assert.deepEqual(compare(reopened, 2, [prior, additional, method, unselected]), [
    checked(prior, 'unchanged'), checked(additional, 'outside-prior-coverage'),
    checked(method, 'unchanged'), checked(unselected, 'outside-prior-coverage'),
  ]);
  assert.deepEqual(compare(reopened, 2, [additional]), []);
  h.publicIds.delete(prior.id);
  assert.deepEqual(compare(reopened, 2, [method, additional]), [
    checked(method, 'unchanged'), checked(additional, 'outside-prior-coverage'),
  ]);
  assert.deepEqual(compare(reopened, 2, [method, additional, prior]), []);

  const replacement = source('rules/v7.json', '{"method":"private historical text","qualifier":5}');
  h.current.set(replacement.id, replacement);
  const changed = reopened.refreshEvidence({ operation: 'refresh', requestId: 'refresh', actor: 'sdk',
    scope, document: method, replacement: replacement.text });
  assert.deepEqual(changed.affectedIds, [outcome.receipts[0].entryId]);
  const result = compare(reopened, 2, [additional, replacement]);
  assert.deepEqual(result, [checked(additional, 'outside-prior-coverage'), checked(replacement, 'version-changed')]);
  assert.doesNotMatch(JSON.stringify(result), /private historical text/u);
  assert.ok(!JSON.stringify(result).includes(method.version));
  assert.deepEqual(compare(reopened, 2, [additional, method]), []);
  h.revokeLocator();
  assert.deepEqual(compare(reopened, 2, [additional, replacement]), []);
});

test('respects project, principal, study, publication and live authorization on every comparison', async t => {
  const h = await harness(t);
  const db = await h.open();
  h.markRead(1, [method, prior]);
  await retain(db, 1);
  const sources = [method, prior, additional];
  assert.equal(compare(db, 2, sources).length, 3);
  assert.deepEqual(compare(db, 2, sources, { study: 'study-opaque-B' }), []);
  assert.deepEqual(compare(db, 2, sources, { scope: 'user' }), []);
  assert.deepEqual(compare(await h.open({ project: h.foreign }), 2, sources), []);
  assert.deepEqual(compare(await h.open({ principal: 'other-sdk' }), 2, sources), []);
  assert.deepEqual(compare(await h.open({ evidencePolicy: undefined }), 2, sources), []);
  h.revoked.add(prior.id);
  assert.deepEqual(compare(db, 2, [method, additional]), []);
  h.revoked.clear();
  assert.equal(compare(db, 2, sources).length, 3);
  h.current.delete(prior.id);
  assert.deepEqual(compare(db, 2, [method, additional]), []);
});

for (const { name, revoked, original, replacement } of [
  { name: 'whole source', revoked: prior, original: prior, replacement: source('baseline.csv', 'class,count\nblue,22') },
  { name: 'exact fragment', revoked: rule, original: method,
    replacement: source('rules/v7.json', '{"method":"replacement text","qualifier":3}') },
  { name: 'exact fragment parent', revoked: method, original: method,
    replacement: source('rules/v7.json', '{"method":"private historical text","qualifier":5}') },
]) {
  test('explicit version revocation for ' + name + ' suppresses historical coverage after reopen', async t => {
    const h = await harness(t);
    const db = await h.open();
    h.markRead(1, [method, prior]);
    const saved = await retain(db, 1);
    assert.deepEqual(saved.receipts.map(item => item.decision), ['committed', 'committed']);
    const anchor = original === method ? prior : method;
    h.current.set(replacement.id, replacement);
    db.refreshEvidence({ operation: 'refresh', requestId: 'refresh', actor: 'sdk',
      scope, document: original, replacement: replacement.text });
    const sources = [anchor, replacement, additional];
    assert.deepEqual(compare(db, 2, sources), [
      checked(anchor, 'unchanged'), checked(replacement, 'version-changed'),
      checked(additional, 'outside-prior-coverage'),
    ]);
    const revocation = db.invalidateEvidence({ operation: 'revoke', requestId: 'revoke', actor: 'sdk',
      scope, evidenceId: revoked.id, version: revoked.version });
    assert.equal(revocation.decision, 'transitioned');
    h.close(db);
    await h.forgetManifest();
    const reopened = await h.open();
    assert.deepEqual(compare(reopened, 2, sources), []);
    assert.deepEqual(compare(reopened, 2, [anchor, additional]), []);
  });
}

test('manually invalidated entries cannot seed coverage even if their document is later refreshed', async t => {
  const h = await harness(t);
  const db = await h.open();
  h.markRead(1, [method, prior]);
  const { receipts: [entry] } = await retain(db, 1);
  assert.deepEqual(compare(db, 2, [method, prior, additional]), [
    checked(method, 'unchanged'), checked(prior, 'unchanged'), checked(additional, 'outside-prior-coverage'),
  ]);
  const transition = db.transition({ operation: 'invalidate', requestId: 'invalidate', actor: 'sdk',
    scope, id: entry.entryId, expectedDigest: entry.digest, state: 'invalidated' });
  assert.equal(transition.decision, 'transitioned');
  assert.deepEqual(compare(db, 2, [method, prior, additional]), []);
  const replacement = source('rules/v7.json', '{"method":"private historical text","qualifier":5}');
  h.current.set(replacement.id, replacement);
  db.refreshEvidence({ operation: 'refresh', requestId: 'refresh', actor: 'sdk',
    scope, document: method, replacement: replacement.text });
  h.close(db);
  await h.forgetManifest();
  assert.deepEqual(compare(await h.open(), 2, [prior, replacement, additional]), []);
});

test('latest successful opportunity deduplicates and keeps its own sources, while legacy, empty and unknown remain unproven', async t => {
  const h = await harness(t);
  const db = await h.open();
  h.markRead(1, [method, prior]);
  assert.equal((await retain(db, 1, { covered: false })).status, 'completed');
  assert.deepEqual(compare(db, 2, [method, prior, additional]), []);
  h.markRead(2, [method, prior]);
  assert.deepEqual((await retain(db, 2)).receipts.map(item => item.decision), ['duplicate', 'duplicate']);
  h.markRead(3, [prior]);
  const latest = await retain(db, 3, { selected: ['option-2'] });
  assert.deepEqual(latest.receipts.map(item => item.decision), ['duplicate']);
  assert.deepEqual(compare(db, 4, [prior, method, additional]), [
    checked(prior, 'unchanged'), checked(method, 'outside-prior-coverage'), checked(additional, 'outside-prior-coverage'),
  ]);
  assert.equal((await retain(db, 4, { selected: [] })).status, 'empty');
  assert.equal((await retain(db, 5, { revalidate: () => false })).status, 'invalid');
  await retain(db, 2); // Idempotent replay of the older batch cannot make it latest.
  assert.deepEqual(compare(db, 6, [prior, method]), [checked(prior, 'unchanged'), checked(method, 'outside-prior-coverage')]);
  const unknown = await retain(db, 6, { selected: [exact.id] }); // No host proof at stage 6.
  assert.equal(unknown.status, 'completed');
  assert.deepEqual(compare(db, 7, [prior, method, additional]), []);
});

test('a late loss of host read proof rolls back the batch and cannot seed coverage', async t => {
  const h = await harness(t);
  const db = await h.open();
  h.markRead(1, [method, prior]);
  let readChecks = 0;
  h.overrideReadCheck(() => ++readChecks <= 2);
  const late = await retain(db, 1);
  assert.equal(late.status, 'invalid');
  assert.deepEqual(db.audit(scope), []);
  assert.deepEqual(compare(db, 2, [method, prior, additional]), []);
  h.overrideReadCheck(undefined);
  const retried = await retain(db, 1);
  assert.equal(retried.status, 'completed');
  assert.equal(compare(db, 2, [method, prior, additional]).length, 3);
});
