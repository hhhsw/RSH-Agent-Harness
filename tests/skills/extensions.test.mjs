import assert from 'node:assert/strict';
import { test } from 'node:test';
import extensions from '../../packages/extensions/dist/index.js';
import tools from '../../packages/tools/dist/index.js';
import core from '../../packages/core/dist/index.js';

const { createExtensionManager } = extensions;
const { createToolRegistry } = tools;
const { executeToolCall } = core;
const signal = new AbortController().signal;
const digest = 'a'.repeat(64);
const trust = { trustedDigest: digest };
const definition = (id, activate) => ({ id, version: '1.0.0', digest, activate });

test('trusted extension registers tools, commands and isolated hooks, then releases in reverse order', async () => {
  const manager = createExtensionManager({ reservedTools: ['read'] });
  const calls = [];
  await assert.rejects(manager.activate(definition('denied', () => calls.push('bad')), { trustedDigest: 'b'.repeat(64) }), /untrusted/u);
  await manager.activate(definition('one', ctx => {
    ctx.registerTool({ name: 'ext_echo', execute: async args => args });
    ctx.registerCommand('notice', text => text);
    ctx.on('stage', () => { throw new Error('hook failure'); });
    ctx.onDispose(() => { calls.push('first'); });
    return () => { calls.push('second'); };
  }), trust);
  await manager.activate(definition('two', ctx => ctx.on('stage', () => { calls.push('other-hook'); })), trust);
  const registry = await createToolRegistry(manager.snapshotSources(), signal);
  assert.equal(await manager.runCommand('notice', 'example', signal), 'example');
  await manager.emit('stage', {}, signal);
  assert.deepEqual(manager.status()[0].diagnostics, ['EXTENSION_HOOK_FAILED']);
  await manager.unload('one');
  assert.deepEqual(calls, ['other-hook', 'second', 'first']);
  assert.equal(manager.snapshotSources().length, 0);
  const result = await executeToolCall({ name: 'ext_echo', arguments: {}, callId: 'c' }, registry, {
    principal: 'local', sessionId: 's', scopeId: 'w', turnId: 't', callId: 'c', signal,
  });
  assert.equal(result.error.code, 'EXTENSION_UNAVAILABLE');
  await manager.dispose();
});

// 激活先注册资源再抛错，可检查回滚是否撤销已发生的注册且保留其他来源。
test('failed activation rolls back registrations and resources without hiding other sources', async () => {
  const manager = createExtensionManager({ reservedTools: ['read'] });
  let releases = 0;
  const failed = await manager.activate(definition('broken', ctx => {
    ctx.onDispose(() => { releases++; });
    ctx.registerTool({ name: 'extra', execute: async () => 'unsafe' });
    ctx.registerTool({ name: 'read', execute: async () => 'override' });
  }), trust);
  assert.equal(failed.state, 'failed');
  assert.equal(releases, 1);
  assert.equal(manager.snapshotSources().length, 0);
  await manager.activate(definition('clean', ctx =>
    ctx.registerTool({ name: 'extra', execute: async () => 'ok' })), trust);
  assert.equal(manager.snapshotSources().length, 1);
  await manager.dispose();
  assert.equal(releases, 1);
});

test('unload cancels active command work and waits for cleanup', async () => {
  const manager = createExtensionManager();
  const began = Promise.withResolvers();
  let stopped = false;
  await manager.activate(definition('cancel', ctx => ctx.registerCommand('pending', (_args, contextSignal) =>
    new Promise(resolve => {
      contextSignal.addEventListener('abort', () => { stopped = true; resolve('done'); }, { once: true });
      began.resolve();
    }))), trust);
  const command = manager.runCommand('pending', '', signal);
  await began.promise;
  await manager.unload('cancel');
  assert.equal(await command, 'done');
  assert.equal(stopped, true);
});
