import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { memoryAblations, openMemory } from '../../evaluations/e2e/memory.mjs';
import { limits } from '../../evaluations/e2e/sandbox.mjs';
import { createLab, runIsolated } from '../../evaluations/e2e/tools.mjs';

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'rsh-e2e-lab-test-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('lab exposes four tools, protects sources and keeps per-attempt receipts', async () => {
  const lab = createLab({ files: { 'input.txt': 'source', 'broken.js': 'bad JS', 'prior.json': '{}' },
    readOnly: ['input.txt', 'broken.js'], fault: true });
  assert.deepEqual(lab.tools.map(tool => tool.function.name), ['list_files', 'read_file', 'write_file', 'run_js']);
  assert.deepEqual(await lab.call('list_files'), { ok: true, value: ['broken.js', 'input.txt', 'prior.json'] });
  for (const name of ['../outside', '/db', 'dir/file', 'dir\\file', 'K', 'line\n']) {
    assert.deepEqual(await lab.call('write_file', { path: name, content: 'bad' }), { ok: false, error: 'invalid filename' });
  }
  assert.equal((await lab.call('write_file', { path: 'input.txt', content: 'changed' })).error, 'input file is read-only');
  assert.equal((await lab.call('write_file', { path: 'INPUT.txt', content: 'changed' })).error, 'invalid or colliding filename');
  assert.equal((await lab.call('write_file', { path: 'broken.js', content: 'fixed' })).ok, false);
  assert.equal((await lab.call('write_file', { path: 'repair.js', content: 'console.log(42)' })).ok, true);
  assert.equal((await lab.call('write_file', { path: 'prior.json', content: '{"fixed":true}' })).ok, true);
  assert.equal((await lab.call('read_file', { path: 'input.txt', extra: true })).ok, false);
  assert.deepEqual(await lab.call('read_file', { path: 'input.txt' }), { ok: true, value: 'source' });
  assert.equal((await lab.call('shell', {})).ok, false);
  assert.equal((await lab.call('run_js', { path: 'missing.js' })).error, 'script file not found');
  assert.equal((await lab.call('run_js', { path: 'repair.js' })).error, 'injected transient script failure');
  assert.equal(lab.events.filter(event => event.error === 'injected transient script failure').length, 1);
  assert.ok(lab.events.every(event => Number.isFinite(event.ms) && typeof event.ok === 'boolean'));
  assert.equal(lab.files['input.txt'], 'source');
  assert.equal(lab.files['prior.json'], '{"fixed":true}');
});

test('lab and independent replay reject oversized or unsafe workspaces offline', async () => {
  const lab = createLab({ files: { 'source.txt': 'original' } });
  assert.equal((await lab.call('write_file', { path: 'large.txt', content: '中'.repeat(limits.fileBytes / 3 + 1) })).ok, false);
  assert.equal(Object.hasOwn(lab.files, 'large.txt'), false);
  const files = Object.fromEntries(Array.from({ length: limits.files + 1 }, (_, index) => [index + '.txt', 'x']));
  assert.throws(() => createLab({ files }), /file count/u);
  assert.throws(() => createLab({ files: Object.fromEntries(Array.from({ length: 5 }, (_, index) =>
    [index + '.txt', 'x'.repeat(limits.fileBytes)])) }), /workspace size/u);
  assert.deepEqual(await runIsolated({ 'nested/a.js': 'process.exit(0)' }, 'nested/a.js'),
    { ok: false, error: 'invalid or colliding filename' });
  assert.deepEqual(await runIsolated({ 'safe.json': '{}' }, 'safe.json'),
    { ok: false, error: 'expected a JavaScript filename' });
});

// CI 默认只执行离线契约。显式选入时，没有本机 Docker 或固定摘要镜像就是失败。
test('real Docker isolates JS and stops runaway output', { skip: process.env.RSH_E2E_DOCKER_TEST !== '1' }, async () => {
  const files = {
    'source.txt': 'isolated copy',
    'test.cjs': `const fs = require('node:fs');
const os = require('node:os');
const assert = require('node:assert/strict');
assert.equal(process.getuid(), 65534);
assert.equal(process.getgid(), 65534);
assert.equal(process.cwd(), '/lab');
assert.equal(fs.readFileSync('/lab/source.txt', 'utf8'), 'isolated copy');
assert.equal(fs.existsSync('/var/run/docker.sock'), false);
assert.equal(fs.existsSync('/lab/../.env'), false);
assert.deepEqual(Object.keys(process.env).sort(), ['HOME','HOSTNAME','NODE_VERSION','PATH','YARN_VERSION']);
assert.ok(Object.values(os.networkInterfaces()).flat().every(iface => iface.internal));
assert.throws(() => fs.writeFileSync('/lab/source.txt', 'changed'), {code:'EROFS'});
assert.throws(() => fs.writeFileSync('/tmp/escaped', 'changed'), {code:'EROFS'});
assert.match(fs.readFileSync('/proc/self/status', 'utf8'), /^CapEff:\\s+0+$/m);
assert.match(fs.readFileSync('/proc/self/status', 'utf8'), /^NoNewPrivs:\\s+1$/m);
console.log('inside');`,
  };
  const lab = createLab({ files, fault: true });
  assert.equal((await lab.call('run_js', { path: 'test.cjs' })).error, 'injected transient script failure');
  assert.deepEqual(await lab.call('run_js', { path: 'test.cjs' }), { ok: true, value: { stdout: 'inside\n', stderr: '' } });
  assert.equal(lab.files['source.txt'], 'isolated copy');
  const output = await runIsolated({
    'spam.js': 'process.stdout.write("x".repeat(100000), () => setTimeout(() => {}, 1000));',
  }, 'spam.js');
  assert.equal(output.ok, false);
  assert.equal(output.error, 'sandbox output limit');
  assert.equal(Buffer.byteLength(output.value.stdout), limits.outputBytes);
  assert.equal(lab.events.filter(event => event.name === 'run_js').length, 2);
});

test('real Docker stops a script that never exits', { skip: process.env.RSH_E2E_DOCKER_TEST !== '1' }, async () => {
  const output = await runIsolated({ 'hang.js': 'setInterval(() => {}, 1000);' }, 'hang.js');
  assert.equal(output.ok, false);
  assert.match(output.error, /script killed by sandbox|sandbox timeout/u);
});

test('A and B never persist a memory proposal', async () => {
  for (const arm of ['A', 'B']) {
    const memory = await openMemory({ arm, complete: () => assert.fail('unexpected extraction') });
    assert.deepEqual(await memory.retain({ answer: 'MEMORY: observed fact', phase: 0 }), { events: [] });
    assert.deepEqual(await memory.recall({ phase: 1 }), { text: '', events: [] });
    await memory.close();
  }
});

test('direct C preserves model-proposed text across restart and reports stale sources', async t => {
  const path = await directory(t);
  const files = { 'study.txt': 'initial' };
  const lab = createLab({ files });
  await lab.call('read_file', { path: 'study.txt' });
  let memory = await openMemory({ arm: 'C', directory: path, complete: () => assert.fail('unexpected extraction') });
  const retain = { files, phase: 0, answer: 'Main answer.\nMEMORY: original finding with caveat', events: lab.events };
  assert.equal((await memory.retain(retain)).events[0].decision, 'committed');
  assert.deepEqual(await memory.retain({ ...retain, answer: 'Non-standalone MEMORY: cannot retain' }), { events: [] });
  await memory.close();
  memory = await openMemory({ arm: 'C', directory: path });
  t.after(() => memory.close());
  const projection = await memory.recall({ files: { 'study.txt': 'replacement' }, phase: 1 });
  assert.equal(projection.text, '- original finding with caveat');
  assert.equal(projection.events[0].stale, 1);
});

test('direct C counts stale entries only when projected and still considers older entries', async t => {
  const memory = await openMemory({ arm: 'C', directory: await directory(t) });
  t.after(() => memory.close());
  const files = { 'old.txt': 'first', 'middle.txt': 'second', 'latest.txt': 'third' };
  const latest = 'latest '.repeat(900).trim();
  const omitted = 'excluded '.repeat(700).trim();
  const proposals = [
    { path: 'old.txt', text: 'older finding' },
    { path: 'middle.txt', text: omitted },
    { path: 'latest.txt', text: latest },
  ];
  for (const [phase, { path, text }] of proposals.entries()) {
    const lab = createLab({ files });
    await lab.call('read_file', { path });
    await memory.retain({ files, phase, answer: 'MEMORY: ' + text, events: lab.events });
  }
  const projection = await memory.recall({
    files: { ...files, 'old.txt': 'revised first', 'middle.txt': 'revised second' }, phase: 3,
  });
  assert.equal(projection.text, '- ' + latest + '\n- older finding');
  const { entries, projected, omitted: omittedCount, stale } = projection.events[0];
  assert.deepEqual({ entries, projected, omitted: omittedCount, stale }, { entries: 3, projected: 2, omitted: 1, stale: 1 });
});

async function retainSystem(memory, { phase, text, files, paths = Object.keys(files), readOnly = [] }) {
  const lab = createLab({ files, readOnly });
  for (const path of paths) await lab.call('read_file', { path });
  const retained = await memory.retain({ files, phase, answer: 'MEMORY: ' + text, events: lab.events, readOnly });
  return retained.events[0];
}

function deterministicExtraction({ overrideSource, type = 'method' } = {}) {
  return async (messages, tools) => {
    assert.deepEqual(tools, []);
    const { instruction, sources } = JSON.parse(messages[1].content);
    const sourceIds = overrideSource ? [overrideSource] : sources.map(source => source.id);
    return { role: 'assistant', content: JSON.stringify({ candidates: [{
      text: instruction, type, confidence: 'inferred', sourceIds, evidenceIds: sourceIds,
    }] }) };
  };
}

test('D extracts through real System B against observed versions and invalidates after restart', async t => {
  const path = await directory(t);
  const files = { 'sample.txt': 'phase 1 measurement', 'unread.txt': 'unobserved data' };
  const complete = deterministicExtraction();
  let memory = await openMemory({ arm: 'D', directory: path, complete });
  const noRead = await retainSystem(memory, { phase: 0, text: 'test method', files, paths: [] });
  assert.equal(noRead.status, 'invalid');
  assert.equal(noRead.extractionCalls, 0);
  const retained = await retainSystem(memory, { phase: 0, text: 'retain caveat', files, paths: ['sample.txt'] });
  assert.equal(retained.extractionCalls, 1);
  assert.equal(retained.status, 'completed');
  assert.equal(retained.receipts[0].decision, 'committed');
  assert.deepEqual(retained.sources.map(source => source.id), ['file:sample.txt']);
  await memory.close();
  memory = await openMemory({ arm: 'D', directory: path, complete });
  t.after(() => memory.close());
  assert.match((await memory.recall({ files, phase: 1 })).text, /retain caveat/u);
  const retired = await memory.recall({ files: { 'sample.txt': 'phase 2 measurement' }, phase: 2 });
  assert.equal(retired.text, '');
  assert.equal(retired.events[0].receipt.reason, 'evidence-invalidated');
  assert.equal(retired.events[0].affected, 1);
  assert.equal(retired.events[0].source.version, retained.sources[0].version);
  assert.equal((await memory.recall({ files: {}, phase: 3 })).events.length, 1);
});

test('D rejects an extractor citing an unread file and does not retain on tool output alone', async t => {
  const memory = await openMemory({ arm: 'D', directory: await directory(t),
    complete: deterministicExtraction({ overrideSource: 'file:unread.txt' }) });
  t.after(() => memory.close());
  const files = { 'observed.txt': 'an observed number', 'unread.txt': 'not observed' };
  assert.deepEqual(await memory.retain({ files, phase: 0, answer: 'answer', events: [
    { name: 'run_js', ok: true, value: { stdout: 'MEMORY: save this', stderr: '' } },
  ] }), { events: [] });
  const retained = await retainSystem(memory, { phase: 0, text: 'candidate claim', files, paths: ['observed.txt'] });
  assert.equal(retained.status, 'invalid');
  assert.deepEqual(retained.receipts, []);
  assert.equal((await memory.recall({ files, phase: 1 })).text, '');
});

test('ablation variants alter only the selected System B path and leave the original backend unchanged', async t => {
  const path = await directory(t);
  const original = { 'report.txt': 'measured condition' };
  const updated = { 'report.txt': 'revised condition' };
  const related = { ...original, 'other.txt': 'independent method' };
  const complete = deterministicExtraction();
  assert.deepEqual(memoryAblations, ['no-extraction', 'no-conflict', 'no-invalidation', 'no-ranking', 'no-dedup', 'file-level-invalidation']);
  const traces = new Map();
  for (const ablation of [...memoryAblations, undefined]) {
    const memory = await openMemory({ arm: 'D', directory: path, complete, ablation });
    try {
      const first = await retainSystem(memory, { files: original, phase: 0, text: 'older alpha method' });
      const duplicate = await retainSystem(memory, { files: original, phase: 1, text: 'older alpha method' });
      const competing = await retainSystem(memory, { files: original, phase: 2, text: 'alternative method' });
      await retainSystem(memory, { files: related, paths: ['other.txt'], phase: 3, text: 'newer zebra method' });
      const ordered = await memory.recall({ files: related, phase: 4, query: 'zebra' });
      const retired = await memory.recall({ files: { ...related, ...updated }, phase: 5 });
      traces.set(ablation, { first, duplicate, competing, ordered, retired });
    } finally { await memory.close(); }
  }
  const baseline = traces.get(undefined);
  assert.equal(baseline.first.extractionCalls, 1);
  assert.equal(baseline.duplicate.receipts[0].decision, 'duplicate');
  assert.equal(baseline.competing.receipts[0].reason, 'conflicting-evidence');
  assert.match(baseline.ordered.text.split('\n')[0], /newer zebra method/u);
  assert.doesNotMatch(baseline.retired.text, /older alpha method/u);
  assert.equal(traces.get('no-extraction').first.extractionCalls, 0);
  assert.equal(traces.get('no-extraction').first.receipts[0].decision, 'committed');
  assert.equal(traces.get('no-conflict').competing.receipts[0].decision, 'committed');
  assert.equal(traces.get('no-conflict').duplicate.receipts[0].decision, 'duplicate');
  assert.match(traces.get('no-invalidation').retired.text, /older alpha method/u);
  assert.equal(traces.get('no-invalidation').retired.events[0].skipped, true);
  assert.match(traces.get('no-ranking').ordered.text.split('\n')[0], /older alpha method/u);
  // 精确去重关闭后，同来源重复候选仍受真实的证据冲突门控。
  assert.equal(traces.get('no-dedup').duplicate.receipts[0].reason, 'conflicting-evidence');
  assert.equal(traces.get('no-dedup').first.extractionCalls, 1);
  await assert.rejects(openMemory({ arm: 'D', directory: path, ablation: 'unknown' }), /ablation/u);
});

test('no-dedup commits two equivalent claims with independent sources', async t => {
  const memory = await openMemory({ arm: 'D', directory: await directory(t), ablation: 'no-dedup',
    complete: deterministicExtraction() });
  t.after(() => memory.close());
  const files = { 'a.txt': 'method one', 'b.txt': 'method two' };
  for (const [phase, path] of ['a.txt', 'b.txt'].entries()) {
    const result = await retainSystem(memory, { files, paths: [path], phase, text: 'same method' });
    assert.equal(result.receipts[0].decision, 'committed');
  }
  assert.equal((await memory.recall({ files, phase: 2 })).events[0].projected, 2);
});

test('D extracts atomic protocol and aggregate separately, with single-factor file granularity ablation', async t => {
  const baseline = { 'ledger.json': '{"method":"Count all adjudicated observations","measurements":[1,0]}' };
  const revised = { 'ledger.json': '{"method":"Count all adjudicated observations","measurements":[1,1]}' };
  const complete = async messages => {
    const { sources } = JSON.parse(messages[1].content);
    const method = sources.find(source => source.fragment?.locator.pointer === '/method');
    const file = sources.find(source => !source.fragment);
    assert.equal(method.text, 'Count all adjudicated observations');
    return { content: JSON.stringify({ candidates: [
      { text: method.text, type: 'method', confidence: 'inferred', sourceIds: [method.id] },
      { text: 'The pooled accuracy is 0.5', type: 'finding', confidence: 'inferred', sourceIds: [file.id] },
    ] }) };
  };
  const path = await directory(t);
  for (const ablation of [undefined, 'file-level-invalidation']) {
    const options = { arm: 'D', directory: path, complete, ablation, independentJsonFields: { 'ledger.json': ['/method'] } };
    let memory = await openMemory(options);
    try {
      const retained = await retainSystem(memory, { files: baseline, phase: 0, text: 'Preserve method and estimate', readOnly: ['ledger.json'] });
      assert.deepEqual(retained.receipts.map(receipt => receipt.decision), ['committed', 'committed']);
      await memory.close();
      memory = await openMemory(options);
      const projection = await memory.recall({ files: revised, phase: 1 });
      assert.doesNotMatch(projection.text, /pooled accuracy/u);
      const retirement = projection.events.find(event => event.name === 'memory.invalidate');
      assert.equal(retirement.retained, ablation ? 0 : 1);
      assert.equal(retirement.retainedFragments.length, ablation ? 0 : 1);
      assert.equal(retirement.affected, ablation ? 2 : 1);
      if (ablation) assert.equal(projection.text, '');
      else assert.match(projection.text, /Count all adjudicated observations/u);
      assert.equal(projection.events.at(-1).stale, 0);
    } finally { await memory.close(); }
  }
});

test('D grants narrow provenance only to exact atomic claims from observed immutable inputs', async t => {
  const files = {
    'ledger.json': '{"method":"Use only verified records","accuracy":0.75}',
    'unobserved.json': '{"method":"Use an alternate criterion"}',
  };
  const complete = async messages => {
    const { instruction, sources } = JSON.parse(messages[1].content);
    assert.equal(sources.some(source => source.id.includes('unobserved')), false);
    const fragment = sources.find(source => source.fragment);
    const id = fragment?.id ?? 'fragment:forged';
    return { content: JSON.stringify({ candidates: [
      { text: instruction, type: 'method', confidence: 'inferred', sourceIds: [id] },
    ] }) };
  };
  const memory = await openMemory({ arm: 'D', directory: await directory(t), complete });
  t.after(() => memory.close());
  const input = { files, paths: ['ledger.json'], text: 'Use only verified records' };
  assert.equal((await retainSystem(memory, { ...input, phase: 0 })).status, 'invalid');
  assert.equal((await retainSystem(memory, { ...input, text: 'The score is 0.75', phase: 1, readOnly: Object.keys(files) })).status, 'invalid');
  assert.equal((await retainSystem(memory, { ...input, phase: 2, readOnly: ['ledger.json'] })).receipts[0].decision, 'committed');
});

test('D measures projection, actual report citation, and current source rereads separately', async t => {
  const files = { 'observed.txt': 'a fixed protocol document' };
  const memory = await openMemory({ arm: 'D', directory: await directory(t), complete: deterministicExtraction() });
  t.after(() => memory.close());
  const retained = await retainSystem(memory, { files, phase: 0, text: 'Protocol uses accuracy' });
  const { entryId: id, digest } = retained.receipts[0];
  const phases = [
    { reads: true, listed: true, refs: [], expected: [0, 0, 1] },
    { reads: false, listed: true, refs: [{ id, digest }], expected: [1, 0, 0] },
    { reads: true, listed: false, refs: [{ id, digest }], expected: [1, 0, 1] },
    { reads: true, listed: true, refs: [{ id, digest }, { id, digest: '0'.repeat(64) }], expected: [2, 1, 1] },
  ];
  for (const [index, { reads, listed, refs, expected }] of phases.entries()) {
    const phase = index + 1;
    const lab = createLab({ files, readOnly: Object.keys(files) });
    const recall = await memory.recall({ files: lab.files, phase });
    assert.equal(recall.events[0].projected, 1);
    if (reads) await lab.call('read_file', { path: 'observed.txt' });
    await lab.call('write_file', { path: 'report.json', content: JSON.stringify({
      kind: 'test-report', sources: listed ? ['observed.txt'] : [], memoryReferences: refs,
    }) });
    const input = { files: lab.files, phase, events: lab.events };
    assert.deepEqual(await memory.feedback(input), { events: [] });
    const acceptedReport = { path: 'report.json', sha256: createHash('sha256').update(lab.files['report.json']).digest('hex') };
    assert.deepEqual(await memory.feedback({ ...input, acceptedReport: { ...acceptedReport, sha256: '0'.repeat(64) } }), { events: [] });
    const { events } = await memory.feedback({ ...input, acceptedReport });
    assert.deepEqual([events[0].cited, events[0].valid, events[0].rechecked], expected);
  }
});

test('D rejects a parseable extraction returned with the provider length finish reason', async t => {
  const files = { 'observed.txt': 'an observed protocol' };
  const extract = deterministicExtraction();
  const memory = await openMemory({ arm: 'D', directory: await directory(t),
    complete: async (...args) => ({ message: await extract(...args), finish: 'length' }) });
  t.after(() => memory.close());
  const retention = await retainSystem(memory, { files, phase: 0, text: 'Use protocol with fixed groups' });
  assert.equal(retention.status, 'invalid');
  assert.deepEqual(retention.receipts, []);
  assert.equal((await memory.recall({ files, phase: 1 })).text, '');
});
