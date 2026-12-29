import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { appendFile, cp, mkdtemp, readdir, readFile, realpath, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { listLocalSessions, localToolIntent, openLocalSession, userTextMessage } from '../../packages/core/dist/index.js';

const fixture = fileURLToPath(new URL('./fixtures/local-session-child.mjs', import.meta.url));
const intent = { id: 'call-node:call-1', callId: 'call-1', tool: 'fixture-write', argumentsDigest: 'a'.repeat(64) };

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ah-local-session-'));
  const workspace = join(directory, 'workspace');
  await mkdir(workspace);
  const storage = join(directory, 'storage');
  const options = { directory: storage, workspace, sessionId: 'crash-fixture' };
  t.after(() => rm(directory, { force: true, recursive: true }));
  return options;
}
async function child(options, phase, effect = '') {
  const processChild = spawn(process.execPath, [fixture, options.directory, options.workspace, phase, effect], {
    env: { PATH: process.env.PATH },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let error = '';
  processChild.stderr.setEncoding('utf8').on('data', chunk => { error += chunk; });
  const [code, signal] = await once(processChild, 'close');
  return { code, signal, error };
}

// 用真实子进程跨越节点和索引各自的同步点，检查进程内清理无法参与时仍能恢复一次写入。
test('real process loss before and after node/index sync recovers exactly one committed append', async t => {
  for (const phase of ['append_intent', 'node_synced', 'index_synced']) {
    await t.test(phase, async t => {
      const options = await setup(t);
      const first = await openLocalSession(options);
      const old = await first.append(null, userTextMessage('old'));
      await first.close();
      const crashed = await child(options, phase);
      assert.equal(crashed.signal, 'SIGKILL', crashed.error);
      const index = JSON.parse(await readFile(join(first.directory, 'index.json'), 'utf8'));
      const append = JSON.parse(await readFile(join(first.directory, 'append.json'), 'utf8'));
      const file = (await readdir(first.directory)).find(name => name.endsWith('.jsonl'));
      const rows = (await readFile(join(first.directory, file), 'utf8')).trim().split('\n');
      assert.equal(append.before.headNodeId, old.nodeId);
      assert.equal(rows.length, phase === 'append_intent' ? 1 : 2);
      assert.equal(index.branches[0].headNodeId, phase === 'index_synced' ? append.nodeId : old.nodeId);
      const recovered = await openLocalSession(options);
      t.after(() => recovered.close());
      await assert.rejects(readFile(join(first.directory, 'append.json')), { code: 'ENOENT' });
      const head = await recovered.activeBranch();
      assert.equal(head.version, phase === 'append_intent' ? 1 : 2);
      if (phase === 'append_intent') assert.equal(head.headNodeId, old.nodeId);
      const repeat = await recovered.append(old.nodeId, userTextMessage('crash-window'), {
        branchId: 'main', expectedVersion: 1, requestId: 'new-request',
      });
      assert.equal(repeat.branchVersion, 2);
      const chain = await recovered.read(repeat.nodeId);
      assert.deepEqual(chain.map(node => node.message.content[0].text), ['old', 'crash-window']);
      await assert.rejects(recovered.append(old.nodeId, userTextMessage('different'), {
        requestId: 'new-request',
      }), { code: 'SESSION_CONFLICT' });
    });
  }
});

test('reads 5ddcf65 session bytes, checks out old branches, and persists a continuation', async t => {
  const options = { ...await setup(t), sessionId: 'legacy-session-5ddcf65', resumeOnly: true };
  const hash = text => createHash('sha256').update(text).digest('hex');
  const workspaceHash = hash(await realpath(options.workspace));
  const directory = join(options.directory, workspaceHash);
  await cp(new URL('./fixtures/session-5ddcf65/', import.meta.url), directory, { recursive: true });
  const original = await openLocalSession(options);
  t.after(() => original.close());
  assert.deepEqual(await listLocalSessions(options.directory, options.workspace), [
    { sessionId: options.sessionId, branch: await original.activeBranch() },
  ]);
  const main = await original.activeBranch();
  assert.equal(main.branchId, 'main');
  assert.equal(main.version, 3);
  const chain = await original.read(main.headNodeId);
  assert.equal(chain[0].message.content[0].text, 'Legacy shared root');
  const call = chain[1].message.content[0];
  assert.deepEqual(await original.toolReceipt(localToolIntent(call, chain[1].nodeId)), {
    status: 'completed', result: { callId: 'legacy-call', ok: true, value: 'legacy value' },
  });
  assert.deepEqual(await original.append(null, userTextMessage('Legacy shared root'), { requestId: 'legacy-root' }), {
    nodeId: chain[0].nodeId, parentNodeId: null, branchId: 'main', branchVersion: 1,
  });
  const side = await original.checkoutBranch('legacy-side');
  assert.deepEqual((await original.read(side.headNodeId)).map(node => node.message.content[0].text),
    ['Legacy shared root', 'Legacy side reply']);
  const fork = await original.fork('continuation', side.headNodeId, { checkout: true });
  assert.deepEqual(await original.activeBranch(), fork);
  const continuation = await original.append(fork.headNodeId, userTextMessage('Current continuation'));
  await original.close();

  const reopened = await openLocalSession(options);
  t.after(() => reopened.close());
  assert.equal((await reopened.activeBranch()).headNodeId, continuation.nodeId);
  assert.equal((await reopened.read(continuation.nodeId)).at(-1).message.content[0].text, 'Current continuation');
  assert.deepEqual(await reopened.checkoutBranch('main'), main);
  const other = join(options.workspace, 'separate-workspace');
  await mkdir(other);
  await assert.rejects(openLocalSession({ ...options, workspace: other }), { code: 'SESSION_CONFLICT' });
  await reopened.close();

  const indexPath = join(directory, hash(options.sessionId), 'index.json');
  const index = JSON.parse(await readFile(indexPath, 'utf8'));
  await writeFile(indexPath, JSON.stringify({ ...index, version: 99 }));
  await assert.rejects(openLocalSession(options), { code: 'SESSION_CORRUPTED' });
  assert.equal(JSON.parse(await readFile(indexPath, 'utf8')).version, 99);
});

test('tool intent remains unknown after a real crash and a durable result is replay-safe', async t => {
  for (const phase of ['tool_intent', 'effect', 'tool_receipt']) {
    await t.test(phase, async t => {
      const options = await setup(t);
      const effect = join(options.workspace, 'effect');
      assert.equal((await child(options, phase, effect)).signal, 'SIGKILL');
      const session = await openLocalSession(options);
      t.after(() => session.close());
      const repeated = await session.beginTool(intent);
      assert.equal(repeated.status, phase === 'tool_receipt' ? 'completed' : 'unknown');
      if (phase === 'tool_receipt') assert.equal(repeated.result.value.written, true);
      if (phase === 'tool_intent') await assert.rejects(readFile(effect), { code: 'ENOENT' });
      else assert.equal(await readFile(effect, 'utf8'), 'done once');
    });
  }
});

test('writer is exclusive across processes and branches and workspaces retain independent heads', async t => {
  const options = await setup(t);
  const session = await openLocalSession(options);
  t.after(() => session.close());
  const first = await session.append(null, userTextMessage('root'));
  const rejected = await child(options, 'competing');
  assert.equal(rejected.code, 1);
  assert.match(rejected.error, /SESSION_LOCKED/u);
  await session.fork('alternative');
  await session.checkoutBranch('alternative');
  await assert.rejects(session.append(first.nodeId, userTextMessage('stale'), {
    branchId: 'main', expectedVersion: 1,
  }), { code: 'SESSION_CONFLICT' });
  const fork = await session.append(first.nodeId, userTextMessage('alternative'), { expectedVersion: 0 });
  await session.checkoutBranch('main');
  assert.equal((await session.activeBranch()).headNodeId, first.nodeId);
  assert.deepEqual((await session.read(fork.nodeId)).map(node => node.message.content[0].text), ['root', 'alternative']);
  const other = join(options.workspace, 'other');
  await mkdir(other);
  const distinct = await openLocalSession({ ...options, workspace: other });
  t.after(() => distinct.close());
  assert.equal((await distinct.activeBranch()).headNodeId, null);
  await session.close();
  const reopened = await openLocalSession(options);
  t.after(() => reopened.close());
  assert.equal((await reopened.checkoutBranch('alternative')).headNodeId, fork.nodeId);
});

// 区分可能在掉电时截断的尾部与已换行的损坏记录，避免恢复流程静默丢弃已提交历史。
test('tail bytes are backed up while a completed malformed line is refused without repair', async t => {
  const options = await setup(t);
  const current = await openLocalSession(options);
  await current.append(null, userTextMessage('valid node'));
  await current.close();
  const name = (await readdir(current.directory)).find(path => path.endsWith('.jsonl'));
  const path = join(current.directory, name);
  await appendFile(path, '{"incomplete":');
  const fixed = await openLocalSession(options);
  await fixed.close();
  const backup = (await readdir(current.directory)).find(file => file.startsWith(name + '.tail-'));
  assert.equal(await readFile(join(current.directory, backup), 'utf8'), '{"incomplete":');
  await appendFile(path, 'invalid complete record\nanother incomplete row');
  const original = await readFile(path);
  await assert.rejects(openLocalSession(options), { code: 'SESSION_CORRUPTED' });
  assert.deepEqual(await readFile(path), original);
});

test('tool receipt binds the original call ID and rejects a mismatched or tampered completion', async t => {
  const options = await setup(t);
  const first = await openLocalSession(options);
  assert.equal((await first.beginTool(intent)).status, 'started');
  await assert.rejects(first.completeTool(intent.id, { callId: 'different', ok: true, value: 'wrong' }), { code: 'SESSION_CONFLICT' });
  await first.close();

  const restarted = await openLocalSession(options);
  assert.deepEqual(await restarted.beginTool(intent), { status: 'unknown' });
  await assert.rejects(restarted.beginTool({ ...intent, callId: 'different' }), { code: 'SESSION_CONFLICT' });
  const correct = { ...intent, id: 'next-call', callId: 'call-next' };
  assert.equal((await restarted.beginTool(correct)).status, 'started');
  await restarted.completeTool(correct.id, { callId: 'call-next', ok: true, value: 'recorded' });
  await restarted.close();

  const file = join(restarted.directory, 'tools.json');
  const records = JSON.parse(await readFile(file, 'utf8'));
  records.find(record => record.id === correct.id).result.callId = 'tampered';
  await writeFile(file, JSON.stringify(records));
  const quarantined = await openLocalSession(options);
  t.after(() => quarantined.close());
  assert.deepEqual(await quarantined.beginTool(correct), { status: 'unknown' });
});
