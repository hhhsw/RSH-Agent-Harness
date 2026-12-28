import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  InMemoryMemoryReceiptStore,
  MarkdownDocumentBackend,
  MarkdownMemoryProvider,
  MemoryCapacityError,
  MemoryConflictError,
  memoryScopeKey,
  memoryTools,
} from '@ah/memory';

async function providerIn(dir, id = 'test.markdown-memory') {
  return new MarkdownMemoryProvider({
    id,
    receipts: new InMemoryMemoryReceiptStore(),
    backend: new MarkdownDocumentBackend(dir),
  });
}

const transact = (action) => action(undefined, async () => undefined, true);
const userRef = { audience: 'USER', principal: 'alice' };
const scopeRef = (scopeId) => ({ audience: 'SCOPE', principal: 'alice', scopeId });

test('a change writes a journaled receipt and projects the document to its markdown file', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ah-memory-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const provider = await providerIn(dir);
  const memory = provider.forScope(userRef);
  const before = await memory.read();
  assert.equal(before.version, 0);

  const receipt = await memory.change(transact, 'op-1', 'user:1', { expectedVersion: 0, key: 'style', text: 'Use short answers.' });
  assert.deepEqual(receipt, { operation: 'op-1', version: 1, digest: receipt.digest });
  const after = await memory.read();
  assert.equal(after.version, 1);
  assert.deepEqual(after.entries, [{ key: 'style', text: 'Use short answers.', source: 'user:1' }]);
  const file = path.join(dir, `${memoryScopeKey(provider.id, userRef)}.md`);
  assert.match(await fs.readFile(file, 'utf8'), /Use short answers\./);

  // A replayed operation is idempotent: same receipt, no second version.
  const replay = await memory.change(transact, 'op-1', 'user:1', { expectedVersion: 1, key: 'style', text: 'changed' });
  assert.equal(replay.version, 1);
  assert.equal((await memory.read()).entries[0].text, 'Use short answers.');

  // Omitting text deletes the entry.
  await memory.change(transact, 'op-2', 'user:2', { expectedVersion: 1, key: 'style' });
  assert.deepEqual((await memory.read()).entries, []);
  assert.equal(await memory.receipt('op-1') !== null, true);
  assert.equal(await memory.receipt('missing'), null);
});

test('a stale expectedVersion or an unknown key is a conflict, and capacity is bounded', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ah-memory-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const provider = await providerIn(dir);
  const memory = provider.forScope(userRef);
  await memory.change(transact, 'op-1', 'user:1', { expectedVersion: 0, key: 'a', text: 'one' });
  await assert.rejects(
    memory.change(transact, 'op-2', 'user:1', { expectedVersion: 0, key: 'a', text: 'two' }),
    error => error instanceof MemoryConflictError && /conflict/.test(error.message),
  );
  await assert.rejects(
    memory.change(transact, 'op-3', 'user:1', { expectedVersion: 1, key: 'ghost' }),
    /unknown memory key/,
  );
  await assert.rejects(
    memory.change(transact, 'op-4', 'user:1', { expectedVersion: 1, key: 'bad key!', text: 'x' }),
    /invalid memory entry/,
  );
  await assert.rejects(
    memory.change(transact, 'op-5', 'user:1', { expectedVersion: 1, key: 'a', text: 'x'.repeat(9000) }),
    error => error instanceof MemoryCapacityError,
  );
  // The rejected writes left the document at version 1.
  assert.equal((await memory.read()).version, 1);
});

test('user and scope memories are separate documents, and a fresh provider reads the same files', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ah-memory-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const provider = await providerIn(dir);
  await provider.forScope(userRef).change(transact, 'u-1', 'user:1', { expectedVersion: 0, key: 'k', text: 'user memory' });
  await provider.forScope(scopeRef('scope-a')).change(transact, 's-1', 'user:1', { expectedVersion: 0, key: 'k', text: 'scope memory' });
  assert.equal((await provider.forScope(userRef).read()).entries[0].text, 'user memory');
  assert.equal((await provider.forScope(scopeRef('scope-a')).read()).entries[0].text, 'scope memory');
  assert.equal((await provider.forScope(scopeRef('scope-b')).read()).version, 0);
  assert.notEqual(
    memoryScopeKey(provider.id, scopeRef('scope-a')),
    memoryScopeKey(provider.id, scopeRef('scope-b')),
  );
});

test('the memory tools read first, then write with the observed version', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ah-memory-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const provider = await providerIn(dir);
  const memory = provider.forScope(userRef);
  const writes = [];
  const tools = memoryTools({
    memory,
    transact,
    operation: 'run-1',
    source: 'memory-maintainer:node-1',
    hooks: { afterWrite: receipt => writes.push(receipt) },
  });
  const byName = new Map(tools.map(tool => [tool.name, tool]));
  // Writing before any read is refused by the tool itself.
  await assert.rejects(
    byName.get('memory_write').execute({ expectedVersion: 0, key: 'preference', text: 'x' }),
    /read memory before writing/,
  );
  const read = await byName.get('memory_read').execute({});
  assert.equal(read.version, 0);
  assert.deepEqual(read.entries, []);
  const written = await byName.get('memory_write').execute({ expectedVersion: 0, key: 'preference', text: 'Prefer bullet points.' });
  assert.equal(written.version, 1);
  assert.equal(written.committed, true);
  assert.equal(writes.length, 1);
  // A replay of the same operation is idempotent even with a stale version.
  const replay = await byName.get('memory_write').execute({ expectedVersion: 0, key: 'preference', text: 'stale' });
  assert.equal(replay.version, 1);

  // A new operation (another run) starts unread and refuses a stale version as a conflict.
  const later = new Map(memoryTools({
    memory,
    transact,
    operation: 'run-2',
    source: 'memory-maintainer:node-2',
  }).map(tool => [tool.name, tool]));
  await assert.rejects(
    later.get('memory_write').execute({ expectedVersion: 0, key: 'preference', text: 'stale' }),
    /read memory before writing/,
  );
  const second = await later.get('memory_read').execute({});
  assert.equal(second.version, 1);
  assert.equal(second.entries[0].text, 'Prefer bullet points.');
  const updated = await later.get('memory_write').execute({ expectedVersion: 1, key: 'preference', text: 'Prefer tables.' });
  assert.equal(updated.version, 2);
  // Another run with a version it never read is refused at commit time.
  const third = new Map(memoryTools({
    memory,
    transact,
    operation: 'run-3',
    source: 'memory-maintainer:node-3',
  }).map(tool => [tool.name, tool]));
  await third.get('memory_read').execute({});
  await later.get('memory_write').execute({ expectedVersion: 1, key: 'preference', text: 'stale' }); // replay of run-2's operation
  const readBack = await later.get('memory_read').execute({});
  assert.equal(readBack.version, 2);
});
