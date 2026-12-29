import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { digestOf, extractSystemBMemory, listSystemBLocators, makeSystemBFragmentSource, SystemBStore, systemBSourceCurrent } from '@ah/memory';

function source(path, text) {
  return { id: 'file:' + path, version: digestOf(text), text };
}

const claim = (type, text, refs, extras = {}) => ({ type, text, confidence: 'inferred',
  sourceIds: refs.map(ref => ref.id), evidenceIds: refs.map(ref => ref.id), ...extras });
const operation = (name, scope = 'project') => ({ operation: name, requestId: name, actor: 'host', scope });
const entryRef = ({ entryId, digest }) => ({ id: entryId, digest });

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'rsh-evolve-'));
  const project = join(root, 'project');
  const directory = join(root, 'memory');
  await mkdir(project);
  t.after(() => rm(root, { recursive: true, force: true }));
  const open = () => new SystemBStore({ directory, principal: 'researcher', project, session: 'session' });
  return { directory, open };
}

test('structure locators bind JSON object fields and keyed CSV records conservatively', () => {
  const json = source('protocol.json', '{"method":"Center using training values","schema":{"train~eval/metric":"ROC AUC","units":"fraction"},"rows":[{"method":"unsupported"}]}');
  const method = makeSystemBFragmentSource(json, { kind: 'json-pointer', pointer: '/method', independent: true });
  const nested = makeSystemBFragmentSource(json, { kind: 'json-pointer', pointer: '/schema/train~0eval~1metric' });
  assert.equal(nested.text, 'ROC AUC');
  assert.deepEqual(listSystemBLocators(json.text, 'json', ['method'], 4), [{ kind: 'json-pointer', pointer: '/method' }]);
  assert.equal(makeSystemBFragmentSource(json, { kind: 'json-pointer', pointer: '/rows/0/method' }), undefined);
  assert.equal(systemBSourceCurrent(method, '{"other":51,"method":"Center using training values"}'), true);
  assert.equal(systemBSourceCurrent(method, '{"method":"Center using training values","metho\\u0064":"Center using training values"}'), false);
  assert.equal(systemBSourceCurrent(method, '{"method":'), false);
  assert.equal(systemBSourceCurrent(method, json.text.replace('using training values', 'once')), false);
  assert.equal(systemBSourceCurrent(nested, json.text.replace('fraction', 'percent')), false);
  assert.equal(systemBSourceCurrent(nested, json.text.replace('unsupported', 'different')), false);
  const policy = source('policy.json', '{"primary":"accuracy","eligibility":"all rows","unit":"fraction"}');
  const primary = makeSystemBFragmentSource(policy, { kind: 'json-pointer', pointer: '/primary' });
  assert.equal(systemBSourceCurrent(primary, policy.text.replace('all rows', 'holdout')), false);
  assert.equal(systemBSourceCurrent(primary, policy.text.replace('fraction', 'percent')), false);
  assert.equal(makeSystemBFragmentSource({ ...json, version: digestOf('another document') }, method.fragment.locator), undefined);

  const csv = source('visits.csv', 'id,method,label\r\nf1,"Repeat ""split"", then fit\r\nheld out",old\r\nf2,standard,yes\r\n');
  const cell = makeSystemBFragmentSource(csv, { kind: 'csv-cell', row: 'f1', column: 'method' });
  assert.equal(cell.text, 'Repeat "split", then fit\r\nheld out');
  assert.equal(systemBSourceCurrent(cell, 'method,label,id\nstandard,no,f2\n"Repeat ""split"", then fit\r\nheld out",old,f1\n'), true);
  assert.equal(systemBSourceCurrent(cell, csv.text.replace(',old', ',new')), false);
  assert.equal(systemBSourceCurrent(cell, csv.text + 'f1,other,new\r\n'), false);
  assert.equal(systemBSourceCurrent(cell, csv.text.replace(',label', ',method')), false);
  assert.equal(systemBSourceCurrent(cell, 'id,method\nf2,standard\n'), false);
  assert.equal(systemBSourceCurrent(cell), false);
});

test('refresh retires whole inputs, retains unchanged fragments, and invalidates dependent claims across replay', async t => {
  const { directory, open } = await fixture(t);
  let store = open();
  t.after(() => store.close());
  const ledger = source('ledger.json', '{"method":"All adjudicated labels use accuracy","value":0.75}');
  const protocol = makeSystemBFragmentSource(ledger, { kind: 'json-pointer', pointer: '/method', independent: true });
  const note = source('notes.txt', 'Fixed candidates alpha and beta');
  const record = (name, candidate, sources, scope) => store.record({ ...operation(name, scope), candidate, sources });
  const method = record('method', claim('method', protocol.text, [protocol]), [protocol]);
  const old = record('accuracy', claim('finding', 'Accuracy across all rows is 0.75', [ledger],
    { conditions: ['all adjudicated rows; fraction'] }), [ledger]);
  const comparison = record('comparison', claim('observation', 'Alpha leads beta', [note],
    { upstream: [entryRef(old)] }), [note]);
  const recommendation = record('recommendation', claim('decision', 'Prefer alpha provisionally', [note, protocol],
    { upstream: [entryRef(comparison), entryRef(method)] }), [note]);
  assert.equal(recommendation.reason, 'unauthorized-source');
  const mixed = record('mixed', claim('method', protocol.text, [protocol, note],
    { evidenceIds: [note.id], upstream: [entryRef(comparison)] }), [note, protocol]);
  const preferred = record('preferred', claim('decision', 'Prefer alpha provisionally', [note],
    { upstream: [entryRef(comparison), entryRef(method)] }), [note]);
  assert.deepEqual([method, old, comparison, mixed, preferred].map(receipt => receipt.decision), Array(5).fill('committed'));
  assert.deepEqual(store.get('project', old.entryId).conditions, ['all adjudicated rows; fraction']);
  assert.deepEqual(store.get('project', preferred.entryId).upstream, [entryRef(comparison), entryRef(method)]);
  assert.equal(record('foreign', claim('decision', 'Cross-domain source', [note],
    { upstream: [entryRef(method)] }), [note], 'user').reason, 'invalid-upstream-dependency');
  assert.equal(record('correction-loop', claim('finding', 'Incorrect correction based on its own conclusions', [ledger],
    { corrects: entryRef(old), upstream: [entryRef(comparison)] }), [ledger]).reason, 'invalid-upstream-dependency');

  const replacement = ledger.text.replace('0.75', '0.50');
  const input = { ...operation('amend-labels'), document: { id: ledger.id, version: ledger.version }, replacement };
  const refreshed = store.refreshEvidence(input);
  assert.deepEqual(new Set(refreshed.affectedIds), new Set([old, comparison, mixed, preferred].map(receipt => receipt.entryId)));
  assert.deepEqual(refreshed.retainedIds, [method.entryId]);
  assert.deepEqual(store.refreshEvidence(input), refreshed);
  assert.throws(() => store.refreshEvidence({ ...input, replacement: ledger.text }), /bound to another payload/u);

  store.close();
  // The journal, Markdown and already reported verification decisions reconstruct the manifest.
  for (const scope of await readdir(directory)) await rm(join(directory, scope, 'manifest.sqlite'));
  store = open();
  assert.equal(store.get('project', comparison.entryId).verification, 'needs-review');
  assert.deepEqual(store.project({ scopes: ['project'] }).entries.map(entry => entry.id), [method.entryId]);
  assert.equal(record('stale-aggregate', claim('finding', 'Former estimate from retired inputs', [ledger]), [ledger]).reason, 'retired-source-version');
  assert.equal(record('stable-retry', claim('method', protocol.text, [protocol]), [protocol]).decision, 'duplicate');

  const deleted = store.refreshEvidence({ ...operation('delete-document'), document: { id: ledger.id, version: ledger.version } });
  assert.deepEqual(deleted.affectedIds, [method.entryId]);
  assert.deepEqual(store.project({ scopes: ['project'] }).entries, []);
  assert.equal(record('deleted-fragment', claim('method', protocol.text, [protocol]), [protocol]).reason, 'retired-source-version');
});

test('extractor cannot authorize its own dependencies and feedback cannot promote a hypothesis', async t => {
  const { open } = await fixture(t);
  const store = open();
  t.after(() => store.close());
  const notes = source('notes.txt', 'Our unconfirmed mechanism assumes invariance');
  const retain = (name, candidate) => store.record({ ...operation(name), sources: [notes], candidate });
  const hypothesis = retain('hypothesis', claim('hypothesis', 'An invariance mechanism might apply', [notes]));
  const analysis = retain('analysis', claim('finding', 'The mechanism always applies', [notes], {
    confidence: 'fact', upstream: [entryRef(hypothesis)],
  }));
  const approved = store.reviewPending({ ...operation('approved-finding'), pendingOperation: analysis.operation, checkId: 'check',
    decision: 'approve', evidence: [{ id: notes.id, version: notes.version }] });
  assert.equal(approved.decision, 'committed');
  assert.equal(store.get('project', approved.entryId).verification, 'unverified');
  assert.equal(store.verify({ ...operation('check-derived'), id: approved.entryId, expectedDigest: approved.digest, checkId: 'trusted',
    evidence: [{ id: notes.id, version: notes.version }], outcome: 'supported' }).reason, 'verification-evidence-conflict');
  const feedback = store.recordFeedback({ ...operation('citation'), items: [{ ...entryRef(hypothesis), activity: 'cited', outcome: 'current' }] });
  assert.equal(feedback.decision, 'observed');
  assert.equal(store.get('project', hypothesis.entryId).verification, 'unverified');

  const candidate = claim('decision', 'Collect additional material', [notes], { upstream: [entryRef(hypothesis)] });
  const request = { id: 'requested', purpose: 'retain', scope: 'project', instruction: candidate.text, sources: [notes], deadline: Date.now() + 3000 };
  const model = { async complete() { return { text: JSON.stringify({ candidates: [candidate] }), finishReason: 'stop' }; } };
  assert.equal((await extractSystemBMemory({ store, model, request })).status, 'invalid');
  const accepted = await extractSystemBMemory({ store, model, request: { ...request, upstream: [entryRef(hypothesis)] } });
  assert.equal(accepted.receipts[0].decision, 'committed');
  const transitioned = store.transition({ ...operation('delete-hypothesis'), id: hypothesis.entryId, expectedDigest: hypothesis.digest, state: 'deleted' });
  assert.deepEqual(new Set(transitioned.affectedIds), new Set([approved.entryId, accepted.receipts[0].entryId]));
});

test('extraction request describes valid shapes and rejects malformed conditions and ineligible fragments', async t => {
  const { open } = await fixture(t);
  const store = open();
  t.after(() => store.close());
  const ledger = source('protocol.json', '{"method":"Group by cohort before computing means","setting":"holdout"}');
  const fragment = makeSystemBFragmentSource(ledger, { kind: 'json-pointer', pointer: '/method' });
  const whole = claim('observation', 'The grouping was applied to holdout records', [ledger], { conditions: ['holdout records'] });
  const quote = claim('method', fragment.text, [fragment]);
  const cases = [
    { name: 'empty', candidates: [], status: 'empty' },
    { name: 'string-condition', candidates: [{ ...whole, conditions: 'holdout records' }, quote], status: 'invalid' },
    { name: 'wrong-fragment-text', candidates: [{ ...quote, text: 'Group before calculating means' }], status: 'invalid' },
    { name: 'wrong-fragment-type', candidates: [{ ...quote, type: 'finding' }], status: 'invalid' },
    { name: 'conditioned-fragment', candidates: [{ ...quote, conditions: ['holdout records'] }], status: 'invalid' },
    { name: 'fragment-evidence', candidates: [{ ...whole, evidenceIds: [fragment.id] }], status: 'invalid' },
    { name: 'supported-forms', candidates: [whole, quote], status: 'completed' },
  ];
  for (const { name, candidates, status } of cases) {
    const request = { id: name, purpose: 'retain', scope: 'project', instruction: 'Retain supported information',
      sources: [ledger, fragment], deadline: Date.now() + 3000 };
    const model = {
      async complete({ messages, tools }) {
        assert.deepEqual(tools, []);
        const prompt = messages[0].content[0].text;
        assert.match(prompt, /"conditions" is an array of at most eight nonempty strings.*even if there is only one/u);
        assert.match(prompt, /"tags" and "evidenceIds" are arrays of strings/u);
        assert.match(prompt, /"upstream" is an array of objects.*"id" and "digest"/u);
        assert.match(prompt, /"corrects" is one object.*"id" and "digest"/u);
        assert.match(prompt, /Prefer a whole-document source.*when unsure/u);
        assert.match(prompt, /quotes its entire supplied text exactly/u);
        for (const label of ['Empty', 'Whole document', 'Fragment quotation']) {
          const line = prompt.split('\n').find(line => line.startsWith(label + ': '));
          assert.ok(Array.isArray(JSON.parse(line.slice(label.length + 2)).candidates));
        }
        const input = JSON.parse(messages[1].content[0].text);
        assert.equal(input.sources.find(item => item.id === fragment.id).fragment.documentId, ledger.id);
        return { text: JSON.stringify({ candidates }), finishReason: 'stop' };
      },
    };
    const result = await extractSystemBMemory({ store, model, request });
    assert.equal(result.status, status, name);
    assert.deepEqual(result.receipts.map(receipt => receipt.decision), status === 'completed' ? ['committed', 'committed'] : [], name);
  }
  const active = store.project({ scopes: ['project'] }).entries;
  assert.equal(active.length, 2);
  assert.deepEqual(active.find(entry => entry.type === 'observation').conditions, ['holdout records']);
  assert.equal(active.find(entry => entry.type === 'method').sources[0].id, fragment.id);
});
