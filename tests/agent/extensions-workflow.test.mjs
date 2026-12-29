import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createAgent } from '../../packages/agent/dist/index.js';
import { loadReviewedPlugin } from './fixtures/coding-extensions/plugin-loader.mjs';

const sample = new URL('./fixtures/coding-extensions/', import.meta.url);
const skillId = 'examples:fix-discount';
const remoteTool = 'mcp__rules__lookup';
// 预置用户注释，补丁前后比对完整文件可发现意外覆盖同文件中的既有修改。
const original = '// User change: retain this comment.\nexports.discount = units => units > 10 ? .20 : 0;\n';
const corrected = original.replace('> 10', '>= 10');
const patch = [
  '*** Begin Patch', '*** Update File: discount.cjs', '@@',
  '-exports.discount = units => units > 10 ? .20 : 0;',
  '+exports.discount = units => units >= 10 ? .20 : 0;',
  '*** End Patch',
].join('\n');
const call = (callId, name, args) => ({ callId, name, arguments: args });
const calls = (...batch) => ({ finishReason: 'tool-calls', calls: batch });
const final = text => ({ finishReason: 'stop', text });
const receipt = (request, id) => request.messages.flatMap(message => message.content)
  .find(block => block.type === 'tool-result' && block.callId === id);

async function prepare(t) {
  const root = await mkdtemp(join(tmpdir(), 'ah-extension-flow-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const source = join(workspace, 'discount.cjs');
  const checkMarker = join(workspace, 'check-ran.txt');
  await writeFile(source, original);
  await writeFile(join(workspace, 'verify.cjs'), [
    "const assert = require('node:assert/strict');",
    "require('node:fs').appendFileSync('check-ran.txt', 'started\\n');",
    "const { discount } = require('./discount.cjs');",
    'assert.equal(discount(9), 0);',
    'assert.equal(discount(10), .20);',
    "console.log('Both pricing boundaries verified.');",
  ].join('\n'));
  const started = join(root, 'mcp-started');
  const wrapper = join(root, 'observe.mjs');
  await writeFile(wrapper, [
    "import { appendFileSync } from 'node:fs';",
    'appendFileSync(' + JSON.stringify(started) + ', ' + JSON.stringify('startup\n') + ');',
    'await import(' + JSON.stringify(new URL('rule-server.mjs', sample).href) + ');',
  ].join('\n'));
  const pluginBytes = await readFile(new URL('trusted-plugin.mjs', sample));
  const expected = createHash('sha256').update(pluginBytes).digest('hex');
  await assert.rejects(loadReviewedPlugin('a'.repeat(64)), /reviewed SHA-256/u);
  return {
    source, started, checkMarker, workspace,
    extension: await loadReviewedPlugin(expected),
    options: {
      workspace, writeTrust: 'exclusive',
      skillRoots: [{ id: 'examples', path: fileURLToPath(new URL('skills/', sample)), trusted: true }],
      mcp: { servers: [{
        id: 'rules', transport: 'stdio', command: process.execPath, args: [wrapper],
        protocol: 'legacy', tools: ['lookup'],
      }] },
      commands: { verify_discount: { executable: process.execPath, args: ['verify.cjs'] } },
    },
  };
}

test('reviewed Skill, approved MCP evidence and patch verify a pricing regression through the SDK', { timeout: 8000 }, async t => {
  const { options, source, started, checkMarker, extension, workspace } = await prepare(t);
  const approvals = [];
  const events = [];
  const requests = [];
  let round = 0;
  const session = await createAgent({
    ...options, extensions: [extension],
    interaction: { async request(request) { approvals.push(request); return { kind: 'approve', allowed: true }; } },
    model: { async complete(request) {
      requests.push(request);
      const messages = JSON.stringify(request.messages);
      switch (++round) {
        case 1:
          assert.match(messages, /examples:fix-discount/u);
          assert.doesNotMatch(messages, /Inspect the current implementation|Record the failing pricing boundary/u);
          return calls(call('load', 'load_skill', { id: skillId }), call('read', 'read', { path: 'discount.cjs' }));
        case 2:
          assert.match(messages, /Inspect the current implementation/u);
          assert.doesNotMatch(messages, /Record the failing pricing boundary/u);
          assert.match(JSON.stringify(receipt(request, 'read')), /User change/u);
          return calls(
            call('method', 'read_skill_resource', { id: skillId, path: 'references/verification.md' }),
            call('rule', remoteTool, { rule: 'discount' }),
            call('failing', 'shell', { command: 'verify_discount' }),
          );
        case 3:
          assert.match(messages, /Record the failing pricing boundary/u);
          assert.equal(receipt(request, 'rule').value.provenance, 'external MCP content');
          assert.match(JSON.stringify(receipt(request, 'rule')), /at least 10 units/u);
          assert.equal(receipt(request, 'failing').value.exitCode, 1);
          return calls(call('patch', 'apply_patch', { patch }));
        case 4:
          assert.equal(receipt(request, 'patch').value.status, 'completed');
          assert.equal(await readFile(source, 'utf8'), corrected);
          return calls(
            call('passing', 'shell', { command: 'verify_discount' }),
            call('audit', 'discount_audit', { units: 10 }),
          );
        case 5:
          assert.equal(receipt(request, 'passing').value.exitCode, 0);
          assert.match(JSON.stringify(receipt(request, 'passing')), /Both pricing boundaries verified/u);
          assert.equal(receipt(request, 'audit').value.recorded, true);
          return final('Corrected the 10-unit threshold. Both pricing boundaries passed.');
        default: assert.fail('Unexpected additional model request');
      }
    } },
  });
  t.after(() => session.dispose());
  session.subscribe(event => events.push(event));
  const sources = new Map(session.tools.map(tool => [tool.name, tool.source]));
  assert.equal(sources.get(remoteTool), 'mcp.rules');
  assert.equal(sources.get('load_skill'), 'local.skills');
  assert.equal(sources.get('discount_audit'), 'extension.discount-audit');
  assert.ok(!sources.has('mcp__rules__deployment_hint'));
  assert.equal((await session.prompt('Fix the discount regression and verify the boundary.')).status, 'completed',
    JSON.stringify(requests.at(-1)?.messages.at(-1)));
  assert.deepEqual(approvals.map(approval => approval.actor.callId), ['rule', 'failing', 'patch', 'passing']);
  assert.ok(approvals.every(approval => /^[a-f0-9]{64}$/u.test(approval.actionDigest)));
  assert.match(approvals[2].summary, /discount\.cjs[\s\S]*units >= 10/u);
  assert.equal(await readFile(source, 'utf8'), corrected);
  assert.equal(await readFile(started, 'utf8'), 'startup\n');
  assert.equal(await readFile(checkMarker, 'utf8'), 'started\nstarted\n');
  assert.deepEqual(await session.runExtensionCommand('discount_audit_status', ''), { checked: [10] });
  assert.ok(events.some(event => event.type === 'skill_loaded' && event.payload.id === skillId));
  assert.ok(events.some(event => event.type === 'tool_end' && event.callId === 'passing' && event.payload.exitCode === 0));
  const persisted = await readFile(join(workspace, 'verify.cjs'), 'utf8');
  assert.match(persisted, /discount\(9\)/u);
  await session.unloadExtension('discount-audit');
  assert.equal(session.extensionStatus()[0].state, 'unloaded');
  await assert.rejects(session.runExtensionCommand('discount_audit_status', ''), /Unknown extension command/u);
});

test('Plan runs the same local Skill without starting its configured server, shell or SDK plugin', { timeout: 8000 }, async t => {
  const { options, source, started, checkMarker, extension } = await prepare(t);
  let activated = 0;
  let round = 0;
  const requests = [];
  const session = await createAgent({
    ...options, permissionMode: 'plan',
    extensions: [{ ...extension, definition: { ...extension.definition, activate() { activated++; } } }],
    interaction: { async request() { assert.fail('Plan must not request execution approval'); } },
    model: { async complete(request) {
      requests.push(request);
      if (++round === 1) {
        assert.ok(request.tools.some(tool => tool.name === 'load_skill'));
        for (const name of [remoteTool, 'discount_audit']) {
          assert.ok(!request.tools.some(tool => tool.name === name));
        }
        return calls(call('load', 'load_skill', { id: skillId }));
      }
      if (round === 2) return calls(
        call('remote', remoteTool, { rule: 'discount' }),
        call('write', 'apply_patch', { patch }),
        call('exec', 'shell', { command: 'verify_discount' }),
      );
      assert.equal(receipt(request, 'remote').ok, false);
      assert.equal(receipt(request, 'write').error.code, 'PERMISSION_PLAN_READ_ONLY');
      assert.equal(receipt(request, 'exec').error.code, 'PERMISSION_PLAN_READ_ONLY');
      return final('Inspect the recorded pricing boundary and propose a patch.');
    } },
  });
  t.after(() => session.dispose());
  assert.equal((await session.prompt('Plan a discount boundary correction.')).status, 'completed',
    JSON.stringify(requests.at(-1)?.messages.at(-1)));
  await assert.rejects(session.reconnectMcp('rules'), /Plan mode/u);
  await assert.rejects(session.runExtensionCommand('discount_audit_status', ''), /Plan mode/u);
  assert.equal(activated, 0);
  assert.equal(session.mcpStatus()[0].state, 'disconnected');
  assert.deepEqual(session.extensionStatus(), []);
  assert.equal(await readFile(source, 'utf8'), original);
  await assert.rejects(readFile(started), { code: 'ENOENT' });
  await assert.rejects(readFile(checkMarker), { code: 'ENOENT' });
});

// 通过独立的服务端派发痕迹判断是否重放，以免仅凭当前模型和工具事件漏掉第二次调用。
test('resume retains an interrupted MCP outcome without confirming or sending the operation again', { timeout: 8000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ah-extension-recover-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const marker = join(workspace, 'remote-dispatch.txt');
  const server = fileURLToPath(new URL('./fixtures/mcp-pending-server.mjs', import.meta.url));
  const name = 'mcp__recording__record';
  const options = {
    workspace, storage: 'local', storageDirectory: join(root, 'state'), sessionId: 'mcp-interrupted',
    mcp: { servers: [{
      id: 'recording', transport: 'stdio', command: process.execPath, args: [server, marker],
      protocol: 'legacy', tools: ['record'],
    }] },
  };
  let approvals = 0;
  const first = await createAgent({
    ...options, interaction: { async request() { approvals++; return { kind: 'approve', allowed: true }; } },
    model: { async complete() { return calls(call('remote-once', name, {})); } },
  });
  t.after(() => first.dispose());
  const pending = first.prompt('Record the event once.');
  let received;
  for (let attempt = 0; attempt < 100; attempt++) {
    received = await readFile(marker, 'utf8').catch(() => undefined);
    if (received !== undefined) break;
    await delay(10);
  }
  assert.equal(received, 'dispatched\n');
  await first.abort();
  assert.equal((await pending).status, 'cancelled');
  await first.dispose();

  let requests = 0;
  const reopened = await createAgent({
    ...options, resumeOnly: true,
    interaction: { async request() { approvals++; return { kind: 'approve', allowed: false }; } },
    model: { async complete(request) {
      assert.match(JSON.stringify(request.messages), /MCP_OUTCOME_UNKNOWN|TOOL_OUTCOME_UNKNOWN/u);
      if (++requests === 1) return calls(call('attempted-again', name, {}));
      return final('Confirm the original receipt with the provider.');
    } },
  });
  t.after(() => reopened.dispose());
  assert.equal((await reopened.resumeTurn()).status, 'completed');
  assert.equal(approvals, 1);
  assert.equal(requests, 2);
  assert.equal(await readFile(marker, 'utf8'), 'dispatched\n');
});
