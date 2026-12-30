import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { extractSystemBMemory, openSystemB } from '@ah/memory';

const source = { id: 'memory-source', version: 'v1', text: 'Repeat the independently specified measurement.' };
const claim = { text: source.text, type: 'method', confidence: 'inferred', sourceIds: [source.id] };
const batch = JSON.stringify({ candidates: [claim] });
const fenced = body => '\x60\x60\x60json\n' + body + '\n\x60\x60\x60';

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rsh-extraction-validation-')));
  const project = join(root, 'project');
  await mkdir(project);
  const store = await openSystemB({ directory: join(root, 'memory'), principal: 'researcher', project });
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const invoke = (id, complete, options = {}) => extractSystemBMemory({ store, model: { complete }, validation: {},
    request: { id, purpose: 'retain', instruction: 'Retain the reusable method.', scope: 'project',
      sources: [source], deadline: Date.now() + 5000, ...options.request },
    ...Object.fromEntries(Object.entries(options).filter(([key]) => key !== 'request')) });
  return { invoke, store };
}

test('validated extraction repairs only a single complete JSON fence and preserves legacy opt-out', async t => {
  const { invoke, store } = await fixture(t);
  let calls = 0;
  const model = async ({ messages, tools }) => {
    calls++;
    assert.deepEqual(tools, []);
    assert.match(messages[0].content[0].text, /datasetVersion/u);
    return { finishReason: 'stop', text: fenced(batch) };
  };
  const result = await invoke('repair', model);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.diagnostics, { reasons: [], formatCorrection: 'unwrapped-json' });
  assert.equal(result.receipts[0].decision, 'committed');
  assert.equal((await invoke('repair', model)).receipts[0].operation, result.receipts[0].operation);
  assert.equal(calls, 1);
  assert.equal(store.audit('project').length, 1);
  const legacy = await invoke('legacy', async () => ({ finishReason: 'stop', text: fenced(batch) }), { validation: undefined });
  assert.equal(legacy.status, 'invalid');
  assert.equal(Object.hasOwn(legacy, 'diagnostics'), false);
});

test('validated extraction withholds whole mixed batches and reports only fixed reasons', async t => {
  const { invoke, store } = await fixture(t);
  const sensitive = 'private-source:credential';
  const mixed = JSON.stringify({ candidates: [claim, { ...claim, text: sensitive, evidenceIds: [sensitive],
    research: { dataset: 'only one research field' } }] });
  const duplicate = batch.replace('"sourceIds":', '"sourceIds":["private-source"],"source\\u0049ds":');
  const cases = [
    [fenced(mixed), 'stop', ['field-type', 'source-unauthorized']],
    [duplicate, 'stop', ['response-format']],
    [batch + ' trailing explanation', 'stop', ['response-format']],
    [JSON.stringify({ candidates: Array(17).fill(claim) }), 'stop', ['candidate-limit']],
    [batch, 'length', ['truncated']],
    [batch, 'tool-calls', ['response-format']],
  ];
  for (const [index, [text, finishReason, reasons]] of cases.entries()) {
    const result = await invoke('invalid-' + index, async () => ({ text, finishReason }),
      { validation: { admitFormatRetry: () => assert.fail('unverified output cannot enter retry admission') } });
    assert.equal(result.status, 'invalid');
    assert.deepEqual(result.diagnostics.reasons, reasons);
    assert.deepEqual(result.receipts, []);
    assert.doesNotMatch(JSON.stringify(result), /private-source|only one research field/u);
  }
  assert.deepEqual(store.audit('project'), []);
});

test('format resubmission uses the same authorized request once and checks unchanged contents', async t => {
  const { invoke, store } = await fixture(t);
  for (const [outcome, admission, retryText, count] of [
    ['completed', true, batch, 2],
    ['invalid', true, JSON.stringify({ candidates: [{ ...claim, text: 'Different conclusion.' }] }), 2],
    ['invalid', false, batch, 1],
  ]) {
    const requests = [];
    const result = await invoke('case-' + outcome + '-' + admission, async modelRequest => {
      requests.push(modelRequest);
      return { finishReason: 'stop', text: requests.length === 1 ? JSON.stringify([claim]) : retryText };
    }, { validation: { admitFormatRetry: ({ signal, deadline }) => {
      assert.equal(signal, requests[0].signal);
      assert.ok(deadline > Date.now());
      return admission;
    } } });
    assert.equal(result.status, outcome);
    assert.equal(requests.length, count);
    if (count === 2) {
      assert.equal(requests[0].signal, requests[1].signal);
      assert.deepEqual(requests[0].messages[1], requests[1].messages[1]);
      assert.doesNotMatch(requests[1].messages[0].content[0].text, /Repeat the independently specified measurement/u);
    }
  }
  assert.equal(store.audit('project').length, 1);
});

test('trusted adapter denials use fixed statuses before parsing or retrying provider payloads', async t => {
  const { invoke, store } = await fixture(t);
  const cases = [
    ['response-format', 'invalid', ['response-format']],
    ['request-blocked', 'failed', ['request-blocked']],
    ['timed-out', 'timed-out', []],
    ['cancelled', 'cancelled', []],
    ['model-error', 'failed', ['model-error']],
  ];
  for (const [extractionFailure, status, reasons] of cases) {
    const result = await invoke('adapter-' + extractionFailure, async () => ({
      extractionFailure, text: 'provider-body-must-stay-private',
    }), { validation: { admitFormatRetry: () => assert.fail('rejected response cannot enter retry admission') } });
    assert.equal(result.status, status);
    assert.deepEqual(result.diagnostics.reasons, reasons);
    assert.deepEqual(result.receipts, []);
    assert.doesNotMatch(JSON.stringify(result), /provider-body-must-stay-private/u);
  }
  const malformed = await invoke('malformed-adapter-envelope', async () => null);
  assert.equal(malformed.status, 'invalid');
  assert.deepEqual(malformed.diagnostics.reasons, ['response-format']);
  assert.deepEqual(store.audit('project'), []);
});

test('precommit checks block concurrent authorization, source retirement, and upstream invalidation', async t => {
  const { invoke, store } = await fixture(t);
  let authorized = true;
  const revoked = await invoke('revoked', async () => {
    authorized = false;
    return { finishReason: 'stop', text: batch };
  }, { revalidate: async () => authorized });
  assert.deepEqual(revoked.diagnostics.reasons, ['source-unauthorized']);
  assert.deepEqual(store.audit('project'), []);

  const upstreamSource = { ...source, id: 'upstream-source' };
  const upstream = store.record({ operation: 'prior', requestId: 'prior', actor: 'researcher', scope: 'project',
    sources: [upstreamSource], candidate: { ...claim, sourceIds: [upstreamSource.id] } });
  const invalidate = src => store.invalidateEvidence({ operation: 'invalidate-' + src.id, requestId: 'invalidate',
    actor: 'researcher', scope: 'project', evidenceId: src.id, version: src.version });
  const dependency = await invoke('check-upstream', async () => {
    invalidate(upstreamSource);
    return { finishReason: 'stop', text: batch };
  }, { request: { upstream: [{ id: upstream.entryId, digest: upstream.digest }] } });
  assert.deepEqual(dependency.diagnostics.reasons, ['dependency-invalid']);

  const version = await invoke('check-source', async () => {
    invalidate(source);
    return { finishReason: 'stop', text: batch };
  });
  assert.deepEqual(version.diagnostics.reasons, ['version-changed']);
  assert.deepEqual(store.audit('project').map(receipt => receipt.operation).sort(),
    ['invalidate-memory-source', 'invalidate-upstream-source', 'prior']);
});

test('the shared deadline and cancellation cover optional resubmission and prevent late delivery', async t => {
  const { invoke, store } = await fixture(t);
  const abort = new AbortController();
  let calls = 0;
  const cancelled = await invoke('abort-before-retry', async () => {
    calls++;
    return { finishReason: 'stop', text: JSON.stringify([claim]) };
  }, { signal: abort.signal, validation: { admitFormatRetry: () => {
    abort.abort();
    return true;
  } } });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(calls, 1);

  let retrySignal;
  let retryCalls = 0;
  const deadline = Date.now() + 250;
  const timedOut = await invoke('deadline-during-retry', async ({ signal }) => {
    retryCalls++;
    if (!retrySignal) {
      retrySignal = signal;
      return { finishReason: 'stop', text: JSON.stringify([claim]) };
    }
    assert.equal(signal, retrySignal);
    return new Promise(() => {});
  }, { request: { deadline }, validation: { admitFormatRetry: input => {
    assert.equal(input.deadline, deadline);
    return true;
  } } });
  assert.equal(timedOut.status, 'timed-out');
  assert.equal(retryCalls, 2);
  assert.equal(retrySignal.aborted, true);
  assert.deepEqual(store.audit('project'), []);
});
