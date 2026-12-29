import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openSystemB, extractSystemBMemory } from '@ah/memory';
import { bindCandidate, contentKey, ftsTerms, governText, validCandidate, validateSources } from '../../packages/memory/dist/system-b/governance.js';

const report = { id: 'report', version: 'v1', text: 'Sampling recall in the control cohort.' };
const candidate = { text: 'More samples may improve recall.', type: 'hypothesis', confidence: 'experimental', sourceIds: ['report'] };
const binding = { session: 'trial', branch: 'main' };

test('candidate validation uses UTF-8 bytes and exact unique source identifiers', () => {
  const prefix = '数'.repeat(2730);
  assert.equal(validCandidate({ ...candidate, text: prefix + 'ab' }), true);
  assert.equal(validCandidate({ ...candidate, text: prefix + 'abc' }), false);
  assert.equal(validCandidate({ ...candidate, text: 'data\0value' }), false);
  assert.equal(validCandidate({ ...candidate, sourceIds: ['report', 'report'] }), false);
  assert.equal(validCandidate({ ...candidate, sourceIds: ['报告/表-1'] }), true);
  assert.equal(validCandidate({ ...candidate, sourceIds: ['first report'] }), false);
  assert.equal(validCandidate({ ...candidate, tags: ['方法', '方法'] }), false);
});

// 总量夹具紧贴上限，同时试探字节数和来源数两个独立的限制。
test('aggregate source ceiling accepts exactly 128000 bytes and rejects the next byte or source', () => {
  const block = '数'.repeat(1333) + 'a';
  const sources = Array.from({ length: 32 }, (_, i) => ({ ...report, id: 'report-' + i, text: block }));
  assert.equal(validateSources(sources, binding).size, 32);
  assert.throws(() => validateSources([...sources.slice(0, 31), { ...sources[31], text: block + 'x' }], binding),
    /source budget exceeded/u);
  assert.throws(() => validateSources([...sources, { ...report, id: 'extra' }], binding), /between one and 32/u);
});

test('evidence binding merges cited sources once, preserves version qualifiers and omits source bodies', () => {
  const source = { ...report, session: binding.session, branch: binding.branch, task: 'compare', tool: 'read' };
  const appendix = { ...report, id: 'appendix', version: 'v3' };
  const byId = validateSources([source, appendix], binding);
  assert.deepEqual(bindCandidate({ ...candidate, evidenceIds: ['report', 'appendix'] }, byId), [
    { id: 'report', version: 'v1', session: 'trial', branch: 'main', task: 'compare', tool: 'read' },
    { id: 'appendix', version: 'v3' },
  ]);
  assert.throws(() => validateSources([{ ...source, branch: 'sibling' }], binding), /source binding/u);
  assert.throws(() => bindCandidate({ ...candidate, evidenceIds: ['ungranted'] }, byId), /unauthorized source/u);
});

test('governance preserves full-width scientific text but detects disguised pollution', () => {
  const scientific = '条件Ａ，变化量＋１．２５ mV';
  assert.deepEqual(governText({ ...candidate, text: scientific, tags: ['方法'] }), { text: scientific, tags: ['方法'] });
  assert.equal(governText({ ...candidate, tags: ['ｔｅｓｔ-ｏｎｌｙ'] }).rejection, 'test-contamination');
  assert.equal(governText({ ...candidate, text: '密码： “示例秘密”' }).rejection, 'no-usable-content-after-redaction');
});

test('exact content matching preserves signs and case and multilingual terms preserve adjacent Han pairs', () => {
  assert.equal(contentKey(' ＋１．２５  mV '), contentKey('+1.25 mV'));
  assert.notEqual(contentKey('-1.25 mV'), contentKey('+1.25 mV'));
  assert.notEqual(contentKey('+1.25 mV'), contentKey('+1.25 MV'));
  assert.deepEqual(ftsTerms('Recall召回率 ０．７１'), ['recall', '召', '回', '率', '召回', '回率', '0', '71']);
});

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rsh-govern-contract-')));
  const project = join(root, 'project');
  await mkdir(project);
  const options = { directory: join(root, 'memory'), principal: 'reader', project, ...binding };
  const stores = new Set();
  t.after(async () => {
    try { for (const store of stores) store.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  return async () => {
    const store = await openSystemB(options);
    stores.add(store);
    return store;
  };
}

test('recording an identical request is idempotent but operation reuse cannot silently change source scope', async t => {
  const open = await fixture(t);
  const operation = { operation: 'retain', requestId: 'study', actor: 'host', candidate, scope: 'project', sources: [report] };
  const first = (await open()).record(operation);
  const reopened = await open();
  assert.deepEqual(reopened.record(operation), first);
  assert.throws(() => reopened.record({ ...operation, sources: [{ ...report, version: 'v2' }] }), { code: 'MEMORY_CONFLICT' });
  assert.equal(reopened.audit('project').length, 1);
  const localOnly = reopened.record({ ...operation, scope: 'session' });
  assert.equal(localOnly.decision, 'committed');
  assert.notEqual(localOnly.entryId, first.entryId);
  assert.equal(reopened.audit('session').length, 1);
});

test('partial trusted evidence cannot upgrade an observation and conflicting checks are excluded from projection', async t => {
  const open = await fixture(t);
  const store = await open();
  const other = { ...report, id: 'other' };
  const saved = store.record({ operation: 'observation', requestId: 'study', actor: 'host', scope: 'project',
    sources: [report, other], candidate: { ...candidate, type: 'experiment', confidence: 'fact', evidenceIds: [report.id, other.id] } });
  const base = { requestId: 'verification', actor: 'host', scope: 'project', id: saved.entryId, expectedDigest: saved.digest,
    evidence: [report], checkId: 'report-check' };
  assert.equal(store.verify({ ...base, operation: 'incomplete', outcome: 'supported' }).reason, 'verification-evidence-conflict');
  assert.equal(store.get('project', saved.entryId).verification, 'unverified');
  assert.equal(store.verify({ ...base, operation: 'conflict', outcome: 'conflicted' }).reason, 'verification:conflicted');
  assert.deepEqual((await open()).project({ scopes: ['project'] }).omitted, [{ id: saved.entryId, reason: 'verification-state' }]);
});

// 已持久的空候选计划也是有效结果，恢复时不能因没有候选再次调用模型。
test('a previously staged empty extraction can be recovered without calling the model again', async t => {
  const open = await fixture(t);
  let calls = 0;
  const model = { async complete() { calls++; return { finishReason: 'stop', text: '{"candidates":[]}' }; } };
  const request = { id: 'retried', purpose: 'remember', instruction: 'Preserve durable material.', scope: 'project',
    deadline: Date.now() + 10_000, sources: [report] };
  const first = await extractSystemBMemory({ store: await open(), model, request });
  assert.equal(first.status, 'empty');
  const reopened = await open();
  const second = await extractSystemBMemory({ store: reopened, model, request });
  assert.deepEqual(second, first);
  assert.equal(calls, 1);
  assert.deepEqual(reopened.audit('project'), []);
});
