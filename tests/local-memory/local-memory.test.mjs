import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  assistantTextMessage, BranchSummaryMemory, createLayeredContextBuilder, openLocalSession, userTextMessage,
} from '../../packages/core/dist/index.js';
import { openWorkspaceMemory } from '../../packages/memory/dist/index.js';

test('small context triggers branch compression and restores the same grounded summary after opening again', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'local-working-memory-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const scopeId = await realpath(directory);
  const sessionId = 'memory-fixture';
  const options = { directory: join(directory, 'state'), workspace: scopeId, sessionId };
  let session = await openLocalSession(options);
  t.after(() => session.close());
  const one = await session.append(null, userTextMessage('BUILD17. '.repeat(70)));
  const two = await session.append(one.nodeId, assistantTextMessage('Archive note. '.repeat(30)));
  const head = await session.append(two.nodeId, userTextMessage('What is the build ID?'));
  const blueprint = {
    principal: 'local', scopeId, sessionId, location: 'conversation',
    profile: { key: 'local', version: 1, rolePrompt: 'Coding agent', model: 'fixture', tools: [], executionPolicy: { maxTurns: 2 } },
  };
  let summaryCalls = 0;
  const model = { async complete(request) {
    summaryCalls++;
    assert.match(JSON.stringify(request.messages), /BUILD17/u);
    return { finishReason: 'stop', text: JSON.stringify({
      goal: 'Recall the build ID', constraints: [],
      verifiedFacts: [{ fact: 'Build ID is BUILD17', sourceNodeIds: [one.nodeId] }], todos: [],
    }) };
  } };
  const memoryFor = target => new BranchSummaryMemory({
    blueprint, model, modelInfo: { implementation: 'fixture', provider: null, model: 'fixture' },
    chain: nodeId => target.read(nodeId), store: target.workingMemory,
  });
  const build = async () => {
    const context = createLayeredContextBuilder({
      memory: memoryFor(session), scopeId, sessionId, summaryMaxChars: 240, summaryMaxInputChars: 2500,
    });
    return context.build({
      history: await session.read(head.nodeId), rolePrompt: 'Coding agent', branchId: 'main',
      budget: { maxChars: 470, reservedOutputChars: 60 },
    });
  };
  const summarized = await build();
  assert.equal(summaryCalls, 1);
  assert.equal(summarized.summary.coveredThroughNodeId, two.nodeId);
  assert.match(JSON.stringify(summarized.messages), /Build ID is BUILD17/u);
  await session.close();

  session = await openLocalSession(options);
  const recovered = await build();
  assert.deepEqual(recovered.summary, summarized.summary);
  assert.equal(summaryCalls, 1);
  await session.fork('earlier', one.nodeId);
  const fork = await memoryFor(session).read({ scopeId, sessionId, branchId: 'earlier', headNodeId: one.nodeId });
  assert.equal(fork.latest, null);
  await assert.rejects(session.workingMemory.branch({ scopeId: '/unrelated', sessionId, branchId: 'main' }), { code: 'MEMORY_CONFLICT' });
});

test('Markdown receipts survive reopen, recover the projection, and preserve classified scope', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'local-markdown-memory-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, 'workspace');
  await mkdir(workspace);
  const options = { directory: join(directory, 'memory'), workspace, principal: 'local' };
  const entries = [
    { operation: 'preference-1', expectedVersion: 0, kind: 'preference', key: 'style', text: 'Use short summaries.', source: 'User request' },
    { operation: 'fact-1', expectedVersion: 1, kind: 'fact', key: 'node-version', text: 'BUILD17 uses Node 22.', source: 'config.txt:2' },
    { operation: 'assumption-1', expectedVersion: 2, kind: 'assumption', key: 'baseline', text: 'The old configuration may be compatible.', source: 'Working hypothesis' },
  ];
  const failed = await openWorkspaceMemory({ ...options, hooks: { beforeCommit() { throw Error('reservation interrupted'); } } });
  await assert.rejects(failed.change(entries[0]), /reservation interrupted/u);
  const initial = await openWorkspaceMemory(options);
  assert.equal((await initial.read()).version, 0);
  assert.equal(await initial.receipt(entries[0].operation), null);
  for (const entry of entries) assert.equal((await initial.change(entry)).version, entry.expectedVersion + 1);
  const documents = join(options.directory, 'documents');
  const artifacts = await readdir(documents);
  assert.equal(artifacts.length, 1);
  const artifact = join(documents, artifacts[0]);
  await rm(artifact);
  const reopened = await openWorkspaceMemory(options);
  const recovered = await reopened.read();
  assert.equal(recovered.version, 3);
  assert.equal(recovered.scope.workspace, await realpath(workspace));
  assert.deepEqual(recovered.receipt, await reopened.receipt('assumption-1'));
  assert.deepEqual(recovered.entries, entries.map(({ kind, key, source, text }) => ({ kind, key, source, text })));
  assert.match(await readFile(artifact, 'utf8'), /config\.txt:2/u);
  const receipt = await reopened.receipt(entries[0].operation);
  assert.equal(receipt.version, 1);
  assert.deepEqual(receipt.scope, recovered.scope);
  assert.deepEqual(await reopened.change(entries[0]), receipt);
  const other = await openWorkspaceMemory({ ...options, principal: 'another-user' });
  assert.deepEqual((await other.read()).entries, []);
  const otherWorkspace = join(directory, 'other-workspace');
  await mkdir(otherWorkspace);
  const separate = await openWorkspaceMemory({ ...options, workspace: otherWorkspace });
  const separateState = await separate.read();
  assert.equal(separateState.version, 0);
  assert.equal(separateState.receipt, null);
  assert.notEqual(separateState.scope.id, recovered.scope.id);
  assert.equal(await separate.receipt(entries[0].operation), null);
});

// 同一分支点创建同级分支，比较仅属于分支的摘要和允许共享的工作区记忆。
test('siblings from the same head retain distinct summaries and share only workspace memory', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'local-sibling-summaries-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const scopeId = await realpath(directory);
  const sessionId = 'sibling-summaries';
  const options = { directory: join(directory, 'state'), workspace: scopeId, sessionId };
  const blueprint = {
    principal: 'local', scopeId, sessionId, location: 'conversation',
    profile: { key: 'local', version: 1, rolePrompt: 'Coding agent', model: 'fixture', tools: [], executionPolicy: { maxTurns: 2 } },
  };
  const memoryOptions = { directory: join(directory, 'memory'), workspace: scopeId, principal: 'local' };
  const workspaceMemory = await openWorkspaceMemory(memoryOptions);
  const receipt = await workspaceMemory.change({
    operation: 'style', expectedVersion: 0, kind: 'preference', key: 'style', text: 'Brief', source: 'User',
  });
  let session = await openLocalSession(options);
  t.after(() => session.close());
  const start = await session.append(null, userTextMessage('Common project goal.'));
  const summaries = new Map();
  const workingMemory = model => new BranchSummaryMemory({
    blueprint, model, modelInfo: { implementation: 'fixture', provider: null, model: 'fixture' },
    chain: nodeId => session.read(nodeId), store: session.workingMemory,
  });
  for (const branchId of ['bravo', 'delta']) {
    await session.fork(branchId, start.nodeId, { checkout: true });
    const fact = 'Unique result for ' + branchId;
    const reply = await session.append(start.nodeId, assistantTextMessage(fact));
    const memory = workingMemory({ async complete(request) {
      assert.match(JSON.stringify(request.messages), new RegExp(fact, 'u'));
      return { finishReason: 'stop', text: JSON.stringify({
        goal: 'Keep branch evidence', constraints: [], todos: [],
        verifiedFacts: [{ fact, sourceNodeIds: [reply.nodeId] }],
      }) };
    } });
    const summary = await memory.compact({
      scopeId, sessionId, branchId, headNodeId: reply.nodeId, turns: await session.read(reply.nodeId),
      coveredThroughNodeId: reply.nodeId, prior: null, maxSummaryChars: 400, maxInputChars: 4000,
    });
    summaries.set(branchId, { headNodeId: reply.nodeId, summary });
  }
  await session.close();

  session = await openLocalSession({ ...options, resumeOnly: true });
  const restoredWorkspace = await openWorkspaceMemory(memoryOptions);
  const restoredWorking = workingMemory({ async complete() { assert.fail('Reading must use committed summaries.'); } });
  for (const [branchId, { headNodeId, summary }] of summaries) {
    assert.equal((await session.checkoutBranch(branchId)).headNodeId, headNodeId);
    const restored = await restoredWorking.read({ scopeId, sessionId, branchId, headNodeId });
    assert.deepEqual(restored, { latest: summary, applicable: [summary] });
    assert.equal(summary.branchId, branchId);
    assert.equal(summary.version, 1);
    assert.deepEqual(summary.sourceNodeIds, [start.nodeId, headNodeId]);
    assert.deepEqual(summary.verifiedFacts[0].sourceNodeIds, [headNodeId]);
    assert.deepEqual((await restoredWorkspace.read()).receipt, receipt);
    assert.deepEqual(await restoredWorkspace.receipt('style'), receipt);
  }
});
