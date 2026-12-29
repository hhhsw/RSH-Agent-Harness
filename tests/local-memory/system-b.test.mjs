import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { extractSystemBMemory, openSystemB, openWorkspaceMemory, trialMigrateSystemB } from '@ah/memory';

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rsh-system-b-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  await mkdir(project);
  const options = { directory: join(root, 'memory'), principal: 'researcher', project, session: 'session-1', branch: 'main' };
  const stores = new Set();
  t.after(() => { for (const store of stores) store.close(); });
  const open = async override => {
    const store = await openSystemB({ ...options, ...override });
    stores.add(store);
    return store;
  };
  return { root, options, open };
}

const source = { id: 'article', version: 'v1', text: 'Samples and recall at multiple operating points.' };
const candidate = { type: 'hypothesis', confidence: 'inferred', text: '扩大样本可能改善召回率', sourceIds: [source.id] };
const record = (operation, extra = {}) => ({
  operation, requestId: operation, actor: 'researcher', scope: 'project', sources: [source], candidate, ...extra,
});

test('scopes isolate principals, projects and branches and reject aliased paths', async t => {
  const { root, options, open } = await fixture(t);
  const store = await open();
  for (const scope of ['user', 'project', 'session']) store.record(record('declaration', { scope }));
  const expected = { user: 1, project: 1, session: 1 };
  for (const [scope, count] of Object.entries(expected)) {
    const { entries, degraded } = store.search({ scopes: [scope], query: '召回率' });
    assert.equal(entries.length, count);
    assert.equal(entries[0].scope, scope);
    assert.deepEqual(degraded, []);
  }
  const sibling = await open({ branch: 'sibling' });
  assert.equal(sibling.search({ scopes: ['user', 'project', 'session'], query: '召回率' }).entries.length, 2);
  const otherUser = await open({ principal: 'other' });
  assert.deepEqual(otherUser.search({ scopes: ['user', 'project', 'session'], query: '召回率' }).entries, []);
  const otherProject = join(root, 'other');
  await mkdir(otherProject);
  const unrelated = await open({ project: otherProject });
  assert.equal(unrelated.search({ scopes: ['user', 'project', 'session'], query: '召回率' }).entries.length, 1);
  assert.throws(() => unrelated.record(record('bad-source', { sources: [{ ...source, branch: 'sibling' }] })), /source binding/u);
  const projectAlias = join(root, 'alias');
  await symlink(options.project, projectAlias);
  await assert.rejects(open({ project: projectAlias }), /alias/u);
  await assert.rejects(open({ directory: root }), /contain/u);
  const restricted = await open({ project: undefined, session: undefined, branch: undefined });
  assert.throws(() => restricted.project({ scopes: ['project'] }), /not authorized/u);
});

test('governance redacts, rejects contamination, deduplicates exact scientific values and stages conflicts', async t => {
  const { open, options } = await fixture(t);
  const store = await open();
  const accepted = record('redaction', { candidate: { ...candidate, text: 'Observe change -1.25 mV; api_key=some-secret-value' } });
  const receipt = store.record(accepted);
  assert.equal(receipt.decision, 'committed');
  assert.equal(store.get('project', receipt.entryId).text, 'Observe change -1.25 mV; [redacted]');
  assert.deepEqual(store.record(accepted), receipt);
  assert.deepEqual(store.receipt('project', accepted.operation), receipt);
  assert.throws(() => store.record({ ...accepted, candidate }), { code: 'MEMORY_CONFLICT' });
  assert.equal(store.record(record('duplicate', { candidate: { ...accepted.candidate, text: ' Observe change -1.25 mV; [redacted] ' } })).decision, 'duplicate');
  assert.equal(store.record(record('positive', { candidate: { ...candidate, text: 'Observe change +1.25 mV; [redacted]' } })).decision, 'committed');
  assert.equal(store.record(record('other-unit', { candidate: { ...candidate, text: 'Observe change -1.25 V; [redacted]' } })).decision, 'committed');
  assert.equal(store.record(record('contamination', { candidate: {
    ...candidate, text: 'test-fixture api_key=should-not-appear',
  } })).reason, 'test-contamination');
  assert.equal(store.record(record('secret-only', { candidate: { ...candidate, text: 'password=should-also-stay-hidden' } })).decision, 'rejected');
  const first = store.record(record('evidence-one', { candidate: { ...candidate, type: 'experiment', evidenceIds: [source.id] } }));
  const conflicting = store.record(record('evidence-two', { candidate: { ...candidate, type: 'experiment', text: 'Affected recall decreased', evidenceIds: [source.id] } }));
  assert.equal(first.decision, 'committed');
  assert.equal(conflicting.decision, 'pending');
  assert.equal(store.audit('project').find(item => item.operation === 'evidence-two').pending.text, 'Affected recall decreased');
  const finding = store.record(record('finding', { candidate: { ...candidate, type: 'finding', confidence: 'fact', evidenceIds: [source.id] } }));
  assert.equal(finding.decision, 'pending');
  const review = { operation: 'review', requestId: 'human-review', actor: 'host', scope: 'project',
    pendingOperation: 'finding', checkId: 'check-1', decision: 'approve' };
  assert.equal(store.reviewPending({ ...review, operation: 'wrong-version', evidence: [{ id: source.id, version: 'v2' }] }).decision, 'rejected');
  const approved = store.reviewPending({ ...review, evidence: [{ id: source.id, version: source.version }] });
  assert.equal(approved.decision, 'committed');
  assert.equal(approved.checkId, 'check-1');
  assert.equal(store.get('project', approved.entryId).verification, 'supported');
  const [scope] = await readdir(options.directory);
  const files = await readdir(join(options.directory, scope, 'entries'));
  const bodies = await Promise.all(files.map(file => readFile(join(options.directory, scope, 'entries', file), 'utf8')));
  const durable = JSON.stringify([store.audit('project'), bodies])
    + await readFile(join(options.directory, scope, 'manifest.sqlite'), 'utf8')
    + await readFile(join(options.directory, scope, 'audit.jsonl'), 'utf8');
  assert.doesNotMatch(durable, /some-secret-value|should-not-appear|should-also-stay-hidden/u);
});

test('correction, stale evidence, access counts and rebuild preserve canonical bodies', async t => {
  const { open, options } = await fixture(t);
  const store = await open();
  const input = { ...candidate, type: 'experiment', confidence: 'fact', evidenceIds: [source.id] };
  const original = store.record(record('baseline', { candidate: input }));
  const check = store.verify({ operation: 'checked', requestId: 'verified', actor: 'host', scope: 'project',
    id: original.entryId, expectedDigest: original.digest, checkId: 'check-1',
    evidence: [{ id: source.id, version: source.version }], outcome: 'supported' });
  assert.equal(check.decision, 'transitioned');
  assert.match(store.materialize('project').text, /fact; supported/u);
  const [scope] = await readdir(options.directory);
  const directory = join(options.directory, scope);
  const documents = join(directory, 'entries');
  const path = join(documents, original.entryId + '.md');
  const bytes = await readFile(path);
  const invalidation = { operation: 'stale', requestId: 'changed-source', actor: 'host', scope: 'project', evidenceId: source.id };
  assert.deepEqual(store.invalidateEvidence({ ...invalidation, operation: 'other-version', version: 'v3' }).affectedIds, []);
  assert.deepEqual(store.invalidateEvidence({ ...invalidation, version: 'v1' }).affectedIds, [original.entryId]);
  assert.equal(store.get('project', original.entryId).verification, 'needs-review');
  assert.equal(store.project({ scopes: ['project'] }).text, '');
  await assert.rejects(readFile(join(directory, 'MEMORY.md')), { code: 'ENOENT' });
  const revision = { candidate: { ...input, text: '扩大样本也可能降低召回率', corrects: { id: original.entryId, digest: original.digest } },
    sources: [{ ...source, version: 'v2' }] };
  assert.equal(store.record(record('wrong-digest', {
    ...revision, candidate: { ...revision.candidate, corrects: { id: original.entryId, digest: 'a'.repeat(64) } },
  })).decision, 'rejected');
  const replacement = store.record(record('corrected', revision));
  assert.equal(replacement.decision, 'committed');
  assert.equal(store.get('project', original.entryId).state, 'superseded');
  assert.equal(store.get('project', original.entryId).nextId, replacement.entryId);
  assert.equal(store.get('project', replacement.entryId).previousId, original.entryId);
  assert.deepEqual(store.project({ scopes: ['project'], budget: 1 }).omitted, [{ id: replacement.entryId, reason: 'token-budget' }]);
  assert.match(store.project({ scopes: ['project'] }).text, /unverified observation/u);
  assert.equal(store.search({ scopes: ['project'], query: '召回率' }).entries[0].accesses, 1);
  const index = new DatabaseSync(join(directory, 'manifest.sqlite'));
  index.exec('DROP TABLE memory_fts');
  assert.deepEqual(store.search({ scopes: ['project'], query: '召回率' }).degraded, ['project:fts-unavailable']);
  assert.equal(store.reconcile('project').indexed, 1);
  assert.equal(store.search({ scopes: ['project'], query: '召回率' }).entries[0].accesses, 2);
  assert.deepEqual(await readFile(path), bytes);
  const corrupt = join(documents, replacement.entryId + '.md');
  await writeFile(corrupt, 'tampered');
  assert.deepEqual(store.reconcile('project').degraded, [replacement.entryId + ':document']);
  assert.equal(store.project({ scopes: ['project'] }).entries.length, 0);
  index.close();
});

function child(script, environment) {
  const proc = spawn(process.execPath, ['-e', script], {
    env: { ...process.env, NODE_NO_WARNINGS: '1', ...environment }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  proc.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  return once(proc, 'exit').then(([code, signal]) => ({ code, signal, stderr }));
}

const childWrite = `
const { openSystemB } = require('@ah/memory');
const fs = require('node:fs');
const input = JSON.parse(process.env.RSH_TEST_RECORD);
(async () => {
  const store = await openSystemB(JSON.parse(process.env.RSH_TEST_STORAGE));
  if (process.env.RSH_TEST_INTERRUPT === 'yes') {
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to.endsWith('.md')) process.kill(process.pid, 'SIGKILL');
    };
  }
  store.record(input);
  store.close();
})().catch(error => { console.error(error); process.exitCode = 1; });
`;

// 多写者和中止写者使用同一持久化边界，验证竞争结果与孤儿文件恢复都能对账。
test('competing writers commit once and a terminated writer leaves a recoverable orphan', async t => {
  const { open, options } = await fixture(t);
  const environment = { RSH_TEST_STORAGE: JSON.stringify(options), RSH_TEST_RECORD: JSON.stringify(record('same-op')) };
  const results = await Promise.all(Array.from({ length: 4 }, () => child(childWrite, environment)));
  for (const result of results) assert.equal(result.code, 0, result.stderr);
  const crashing = record('interrupted', { candidate: { ...candidate, text: 'The interrupted write can be retried' } });
  const terminated = await child(childWrite, {
    ...environment, RSH_TEST_RECORD: JSON.stringify(crashing), RSH_TEST_INTERRUPT: 'yes',
  });
  assert.equal(terminated.signal, 'SIGKILL', terminated.stderr);
  const store = await open();
  assert.equal(store.receipt('project', crashing.operation), undefined);
  assert.equal(store.audit('project').length, 1);
  const reconciliation = store.reconcile('project');
  assert.equal(reconciliation.repairedOrphans.length, 1);
  assert.equal(reconciliation.entries, 1);
  assert.deepEqual(reconciliation.degraded, []);
  assert.equal(store.record(crashing).decision, 'committed');
  assert.equal(store.reconcile('project').indexed, 2);
});

test('read-only extraction rejects overreach and replays a partial delivery without calling the model again', async t => {
  const { open } = await fixture(t);
  const store = await open();
  const request = { id: 'learn', purpose: 'remember', instruction: 'Remember the tentative result', scope: 'project',
    deadline: Date.now() + 5000, sources: [source] };
  const invoke = (id, candidates, output = {}) => extractSystemBMemory({ store,
    model: { async complete() { return { finishReason: 'stop', text: JSON.stringify({ candidates }), ...output }; } },
    request: { ...request, id },
  });
  assert.equal((await invoke('foreign', [{ ...candidate, sourceIds: ['foreign'] }])).status, 'invalid');
  assert.equal((await invoke('falsified', [{ ...candidate, verification: 'supported' }])).status, 'invalid');
  assert.equal((await invoke('write', [candidate], { calls: [{ name: 'write', callId: 'a', arguments: {} }] })).status, 'invalid');
  assert.equal((await invoke('empty', [])).status, 'empty');
  assert.deepEqual(store.audit('project'), []);
  const controller = new AbortController();
  let calls = 0;
  const model = { async complete(modelRequest) {
    calls++;
    assert.deepEqual(modelRequest.tools, []);
    assert.equal(modelRequest.messages.length, 2);
    assert.match(JSON.stringify(modelRequest.messages), /Samples and recall/u);
    return { finishReason: 'stop', text: JSON.stringify({ candidates: [candidate, candidate, {
      ...candidate, type: 'finding', confidence: 'fact', evidenceIds: [source.id],
    }] }) };
  } };
  const deliver = store.deliverExtraction.bind(store);
  store.deliverExtraction = (...args) => {
    const result = deliver(...args);
    controller.abort();
    throw new Error('response lost after durable commit: ' + result.operation);
  };
  assert.equal((await extractSystemBMemory({ request, model, store, signal: controller.signal })).status, 'cancelled');
  assert.equal(store.audit('project').length, 1);
  store.deliverExtraction = deliver;
  const recovered = await extractSystemBMemory({ request, model, store });
  assert.equal(recovered.status, 'completed');
  assert.deepEqual(recovered.receipts.map(receipt => receipt.decision), ['committed', 'duplicate', 'pending']);
  assert.equal(calls, 1);
  assert.deepEqual(store.audit('project').map(item => item.requestId), ['learn', 'learn', 'learn']);
  assert.equal(store.get('project', recovered.receipts[0].entryId).verification, 'unverified');
});

test('extractor discards late output after timeout and cancellation', async t => {
  const { open } = await fixture(t);
  const store = await open();
  assert.deepEqual(store.audit('project'), []);
  const request = { id: 'slow', purpose: 'remember', instruction: 'Remember this', scope: 'project',
    deadline: Date.now() + 150, sources: [source] };
  let release;
  const model = { complete() { return new Promise(resolve => { release = resolve; }); } };
  assert.equal((await extractSystemBMemory({ store, model, request })).status, 'timed-out');
  release({ finishReason: 'stop', text: JSON.stringify({ candidates: [candidate] }) });
  const controller = new AbortController();
  const second = extractSystemBMemory({ store, model, request: { ...request, id: 'cancelled', deadline: Date.now() + 5000 }, signal: controller.signal });
  controller.abort();
  assert.equal((await second).status, 'cancelled');
  release({ finishReason: 'stop', text: JSON.stringify({ candidates: [candidate] }) });
  assert.deepEqual(store.audit('project'), []);
});

test('trial migration validates committed source snapshots and leaves legacy usable on failure', async t => {
  const { root, open, options } = await fixture(t);
  const legacy = await openWorkspaceMemory({
    directory: join(root, 'legacy'), workspace: options.project, principal: options.principal,
  });
  const changes = [
    { kind: 'preference', key: 'style', text: 'Use concise summaries', source: 'user turn 4' },
    { kind: 'fact', key: 'result', text: 'Observed 5 mV', source: 'report:2' },
    { kind: 'assumption', key: 'method', text: 'Increasing data might help', source: 'working notes' },
  ];
  for (const [index, change] of changes.entries()) {
    await legacy.change({ ...change, expectedVersion: index, operation: 'operation-' + index });
  }
  const parameters = { legacyDirectory: join(root, 'legacy'), trialDirectory: join(root, 'trial'),
    project: options.project, principal: options.principal, legacyFrozen: true };
  const projectContents = await readdir(options.project);
  await assert.rejects(trialMigrateSystemB({ ...parameters, trialDirectory: join(options.project, 'trial') }), /project directory/u);
  assert.deepEqual(await readdir(options.project), projectContents);
  const migrated = await trialMigrateSystemB(parameters);
  assert.equal(migrated.legacyVersion, 3);
  assert.deepEqual(migrated.mapped.map(entry => entry.source), changes.map(change => change.source));
  const trial = await open({ directory: migrated.directory });
  assert.equal(trial.project({ scopes: ['project'] }).entries.length, 3);
  assert.match(trial.project({ scopes: ['project'] }).text, /hypothesis; unverified/u);
  assert.match(trial.project({ scopes: ['project'] }).text, /unverified observation/u);
  const expectedBefore = await legacy.read();
  await assert.rejects(trialMigrateSystemB(parameters), /new destination/u);
  assert.deepEqual(await legacy.read(), expectedBefore);
  await legacy.change({ kind: 'fact', key: 'bad', text: 'test-fixture', source: 'bad input', expectedVersion: 3, operation: 'bad' });
  const failed = join(root, 'failed');
  await assert.rejects(trialMigrateSystemB({ ...parameters, trialDirectory: failed }), /test-contamination/u);
  assert.equal((await legacy.read()).version, 4);
  assert.ok(!(await readdir(root)).some(name => name.includes('failed')));
});

test('retired source versions block pending review, new records and late extraction across reopen', async t => {
  const { open } = await fixture(t);
  const writer = await open();
  const finding = { ...candidate, type: 'finding', confidence: 'fact', evidenceIds: [source.id] };
  assert.equal(writer.record(record('pending-v1', { candidate: finding })).decision, 'pending');
  let releaseModel;
  const extraction = extractSystemBMemory({
    store: writer, model: { complete() { return new Promise(resolve => { releaseModel = resolve; }); } },
    request: { id: 'late-source', purpose: 'remember', instruction: 'Keep this', scope: 'project',
      deadline: Date.now() + 5000, sources: [source] },
  });
  const other = await open();
  const retire = (operation, evidenceId, version) => other.invalidateEvidence({
    operation, requestId: operation, actor: 'host', scope: 'project', evidenceId, version,
  });
  assert.deepEqual(retire('retire-v1', source.id, source.version).affectedIds, []);
  assert.deepEqual(retire('retire-before-use', 'unseen-input', 'v1').affectedIds, []);
  releaseModel({ finishReason: 'stop', text: JSON.stringify({ candidates: [candidate] }) });
  assert.equal((await extraction).receipts[0].reason, 'retired-source-version');

  const resumed = await open();
  const review = resumed.reviewPending({ operation: 'approve-old', requestId: 'approve-old', actor: 'host', scope: 'project',
    pendingOperation: 'pending-v1', checkId: 'approved', decision: 'approve', evidence: [{ id: source.id, version: 'v1' }],
  });
  assert.equal(review.reason, 'retired-source-version');
  assert.equal(resumed.record(record('direct-old')).reason, 'retired-source-version');
  assert.equal(resumed.record(record('previously-unseen', {
    sources: [{ ...source, id: 'unseen-input' }], candidate: { ...candidate, sourceIds: ['unseen-input'] },
  })).reason, 'retired-source-version');
  assert.deepEqual(resumed.project({ scopes: ['project'] }).entries, []);
  const fresh = resumed.record(record('direct-new', { sources: [{ ...source, version: 'v2' }] }));
  assert.equal(fresh.decision, 'committed');
  retire('retire-v2', source.id, 'v2');
  assert.equal(resumed.verify({ operation: 'late-check', requestId: 'late-check', actor: 'host', scope: 'project',
    id: fresh.entryId, expectedDigest: fresh.digest, checkId: 'approved', outcome: 'supported',
    evidence: [{ id: source.id, version: 'v2' }],
  }).decision, 'rejected');
  assert.deepEqual(resumed.project({ scopes: ['project'] }).entries, []);
});

test('credential-like identities cannot reach audit or projection and excerpts are redacted before inference', async t => {
  const { open } = await fixture(t);
  const store = await open();
  const token = 'sk-proj-' + 'a'.repeat(33);
  for (const field of ['actor', 'requestId', 'operation']) {
    assert.throws(() => store.record(record('identity', { [field]: token })), /operation, request or actor identity/u);
  }
  for (const field of ['id', 'version', 'session', 'branch', 'tool', 'task']) {
    assert.throws(() => store.record(record('metadata', { sources: [{ ...source, [field]: token }] })), /source binding/u);
  }
  for (const field of ['principal', 'session', 'branch']) {
    await assert.rejects(open({ [field]: token }), /principal, session or branch/u);
  }
  const credentials = 'postgresql://alice:hunterpass@database.local/research';
  const result = await extractSystemBMemory({ store, model: { async complete(request) {
    const serialized = JSON.stringify(request);
    assert.ok(!serialized.includes(token));
    assert.ok(!serialized.includes(credentials));
    assert.match(serialized, /\[redacted\]/u);
    return { finishReason: 'stop', text: JSON.stringify({ candidates: [candidate] }) };
  } }, request: { id: 'model-redaction', purpose: 'remember', scope: 'project', deadline: Date.now() + 5000,
    instruction: 'Summarize without retaining ' + token,
    sources: [{ ...source, text: source.text + '\n' + credentials }],
  } });
  assert.equal(result.status, 'completed');
  const persisted = JSON.stringify([store.audit('project'), store.project({ scopes: ['project'] })]);
  assert.ok(!persisted.includes(token));
  assert.ok(!persisted.includes(credentials));
});

test('projection default ranking uses elapsed days, logarithmic access and original confidence weights', async t => {
  const { open } = await fixture(t);
  const store = await open();
  const epoch = Date.now();
  const now = Date.now;
  const day = 86_400_000;
  try {
    Date.now = () => epoch - 2 * day;
    const older = store.record(record('older-fact', { candidate: { ...candidate, text: 'Older fact', confidence: 'fact' } }));
    Date.now = () => epoch - day;
    const inferred = store.record(record('recent-inference', { candidate: { ...candidate, text: 'Recent inference' } }));
    Date.now = () => epoch;
    const experimental = store.record(record('today-experiment', {
      candidate: { ...candidate, text: 'Today experiment', confidence: 'experimental' },
    }));
    assert.deepEqual(store.project({ scopes: ['project'] }).entries.map(entry => entry.id),
      [experimental.entryId, inferred.entryId, older.entryId]);
    // 同一旧事实命中一次，访问权重增加 0.3，其他权重保持原值。
    assert.equal(store.search({ scopes: ['project'], query: 'older' }).entries.length, 1);
    assert.deepEqual(store.project({ scopes: ['project'] }).entries.map(entry => entry.id),
      [older.entryId, experimental.entryId, inferred.entryId]);
  } finally { Date.now = now; }
});

test('Chinese keys, full-width separators and URL tokens are redacted before inference and storage', async t => {
  const { open, options } = await fixture(t);
  const store = await open();
  const credentials = ['sample-db-k91', 'sample-line-q73', 'sample-url-u32', 'sample-english-e16'];
  const text = [
    '数据库 密码：' + credentials[0] + '；实验采用独立数据库。',
    '密钥: ' + credentials[1],
    '来源 https://example.test/report?token=' + credentials[2] + '&page=3',
    'password=' + credentials[3],
  ].join('\n');
  const extraction = await extractSystemBMemory({
    store,
    model: { async complete(request) {
      const messages = JSON.stringify(request.messages);
      for (const credential of credentials) assert.ok(!messages.includes(credential));
      assert.match(messages, /实验采用独立数据库/u);
      assert.match(messages, /page=3/u);
      return { finishReason: 'stop', text: JSON.stringify({ candidates: [{ ...candidate, text }] }) };
    } },
    request: { id: 'translated-redaction', purpose: 'remember', scope: 'project',
      deadline: Date.now() + 5000, instruction: text, sources: [{ ...source, text }] },
  });
  assert.equal(extraction.status, 'completed');
  assert.equal(extraction.receipts[0].decision, 'committed');
  const entry = store.get('project', extraction.receipts[0].entryId);
  assert.match(entry.text, /实验采用独立数据库/u);
  assert.match(entry.text, /page=3/u);
  const [scope] = await readdir(options.directory);
  const durable = JSON.stringify([entry, store.audit('project'), store.project({ scopes: ['project'] })])
    + await readFile(join(options.directory, scope, 'manifest.sqlite'), 'utf8')
    + await readFile(join(options.directory, scope, 'audit.jsonl'), 'utf8');
  for (const credential of credentials) assert.ok(!durable.includes(credential));
});

// 移除清单后只能采纳有已提交日志的文档，防止重建误将未提交正文升为正式记忆。
test('Markdown and the independent governance journal rebuild a removed manifest without adopting orphans', async t => {
  const { options } = await fixture(t);
  const writer = await openSystemB(options);
  const base = writer.record(record('rebuild-old', { candidate: { ...candidate, evidenceIds: [source.id] } }));
  const corrected = writer.record(record('rebuild-corrected', {
    sources: [{ ...source, version: 'v2' }],
    candidate: { ...candidate, evidenceIds: [source.id], text: 'New report recall ranking',
      corrects: { id: base.entryId, digest: base.digest } },
  }));
  const pending = writer.record(record('rebuild-pending', {
    candidate: { ...candidate, type: 'finding', confidence: 'fact', evidenceIds: [source.id] },
  }));
  const versioned = writer.invalidateEvidence({ operation: 'rebuild-retire-v2', requestId: 'refresh', actor: 'host',
    scope: 'project', evidenceId: source.id, version: 'v2' });
  writer.invalidateEvidence({ operation: 'rebuild-retire-unseen', requestId: 'refresh', actor: 'host',
    scope: 'project', evidenceId: 'unseen', version: 'v1' });
  const independent = { id: 'different-report', version: 'v1', text: 'Independent calibration value' };
  const retainedInput = record('rebuild-retained', {
    sources: [independent], candidate: { ...candidate, text: independent.text, sourceIds: [independent.id] },
  });
  const retained = writer.record(retainedInput);
  const before = writer.audit('project');
  const user = writer.record(record('separate-user-scope', { scope: 'user' }));
  writer.search({ scopes: ['project'], query: 'calibration' });
  writer.close();
  assert.equal(corrected.decision, 'committed');
  assert.equal(pending.decision, 'pending');
  assert.deepEqual(versioned.affectedIds, [corrected.entryId]);

  const scopes = await readdir(options.directory);
  const journals = await Promise.all(scopes.map(scope => readFile(join(options.directory, scope, 'audit.jsonl'), 'utf8')));
  const scope = scopes[journals.findIndex(journal => journal.includes('"operation":"rebuild-retained"'))];
  const paths = { manifest: join(options.directory, scope, 'manifest.sqlite'),
    documents: join(options.directory, scope, 'entries'), audit: join(options.directory, scope, 'audit.jsonl') };
  const files = await readdir(paths.documents);
  const bodies = await Promise.all(files.map(file => readFile(join(paths.documents, file))));
  assert.ok((await readFile(paths.audit, 'utf8')).includes('"operation":"rebuild-retire-unseen"'));
  assert.ok(!(await readFile(paths.audit, 'utf8')).includes('# System B memory entry'));
  const orphan = 'f'.repeat(64) + '.md';
  await writeFile(join(paths.documents, orphan), '# System B memory entry\n\nOrphan must stay excluded\n');
  await rm(paths.manifest);

  const recovered = await openSystemB(options);
  t.after(() => recovered.close());
  const reconciliation = recovered.reconcile('project');
  assert.equal(reconciliation.entries, 3);
  assert.equal(reconciliation.indexed, 1);
  assert.deepEqual(reconciliation.repairedOrphans, [orphan]);
  assert.deepEqual(reconciliation.degraded, []);
  assert.deepEqual(await Promise.all(files.map(file => readFile(join(paths.documents, file)))), bodies);
  assert.deepEqual(recovered.audit('project'), before);
  assert.deepEqual(recovered.record(retainedInput), retained);
  assert.deepEqual(recovered.receipt('user', user.operation), user);
  assert.equal(recovered.get('project', retained.entryId).accesses, 0);
  assert.equal(recovered.get('project', base.entryId).nextId, corrected.entryId);
  assert.equal(recovered.get('project', corrected.entryId).state, 'invalidated');
  assert.equal(recovered.get('project', corrected.entryId).previousId, base.entryId);
  assert.equal(recovered.get('project', corrected.entryId).verification, 'needs-review');
  assert.deepEqual(recovered.search({ scopes: ['project'], query: 'calibration' }).entries.map(item => item.id), [retained.entryId]);
  assert.equal(recovered.record(record('rebuild-retired-source', { sources: [{ ...source, id: 'unseen' }],
    candidate: { ...candidate, sourceIds: ['unseen'] } })).reason, 'retired-source-version');
});

test('journal boundary recovers a completed append, drops a torn tail and rejects corrupt complete records', async t => {
  const { options } = await fixture(t);
  const stable = await openSystemB(options);
  stable.record(record('journal-baseline'));
  stable.close();
  const childJournal = childWrite.replace("if (process.env.RSH_TEST_INTERRUPT === 'yes') {", `
  if (process.env.RSH_TEST_JOURNAL) {
    const write = fs.writeFileSync;
    const sync = fs.fsyncSync;
    fs.writeFileSync = (fd, body, ...args) => {
      if (typeof body !== 'string' || !body.includes('"changes":')) return write(fd, body, ...args);
      if (process.env.RSH_TEST_JOURNAL === 'torn') write(fd, body.slice(0, body.length / 2), ...args);
      else write(fd, body, ...args);
      sync(fd);
      process.kill(process.pid, 'SIGKILL');
    };
  }
  if (process.env.RSH_TEST_INTERRUPT === 'yes') {
  `);
  const writeAfterJournal = (mode, input) => child(childJournal, {
    RSH_TEST_STORAGE: JSON.stringify(options), RSH_TEST_RECORD: JSON.stringify(input), RSH_TEST_JOURNAL: mode,
  });
  const complete = record('journal-complete', { candidate: { ...candidate, text: 'Committed before SQLite reply' } });
  const torn = record('journal-torn', { candidate: { ...candidate, text: 'Partial record before SQLite reply' } });
  const afterComplete = await openSystemB(options);
  assert.equal(afterComplete.receipt('project', complete.operation), undefined);
  assert.equal((await writeAfterJournal('complete', complete)).signal, 'SIGKILL');
  assert.equal(afterComplete.receipt('project', complete.operation).decision, 'committed');
  assert.equal(afterComplete.search({ scopes: ['project'], query: 'committed' }).entries.length, 1);
  afterComplete.close();
  assert.equal((await writeAfterJournal('torn', torn)).signal, 'SIGKILL');
  const afterTorn = await openSystemB(options);
  assert.equal(afterTorn.receipt('project', torn.operation), undefined);
  assert.equal(afterTorn.reconcile('project').repairedOrphans.length, 1);
  assert.equal(afterTorn.record(torn).decision, 'committed');
  afterTorn.close();

  const [scope] = await readdir(options.directory);
  const journal = join(options.directory, scope, 'audit.jsonl');
  const documents = join(options.directory, scope, 'entries');
  const before = await readdir(documents);
  await writeFile(journal, '{"corrupt":true}\n', { flag: 'a' });
  const corrupted = await openSystemB(options);
  t.after(() => corrupted.close());
  assert.throws(() => corrupted.reconcile('project'), /journal checksum or sequence mismatch/u);
  assert.deepEqual(await readdir(documents), before);
});
