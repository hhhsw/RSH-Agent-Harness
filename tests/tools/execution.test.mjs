import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createExecutionToolSource, createWorkspaceToolSource } from '../../packages/tools/dist/index.js';
import { createWorkspacePolicy } from '../../packages/workspace/dist/index.js';

const posix = process.platform === 'linux' || process.platform === 'darwin';

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'ah-execution-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function toolContext(root, overrides = {}) {
  return {
    principal: 'local', scopeId: root, sessionId: 'test-session', turnId: 'test-turn', callId: 'test-call',
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function openSource(t, root, commands, approval) {
  const interaction = approval ? { request: approval } : undefined;
  const policy = await createWorkspacePolicy({ root, interaction, writeTrust: 'exclusive' });
  const source = createExecutionToolSource(policy, { commands });
  t.after(() => source.dispose());
  const tools = new Map((await source.list(new AbortController().signal)).map(tool => [tool.name, tool]));
  return { source, policy, tools };
}

const allow = async () => ({ kind: 'approve', allowed: true });

test('an unavailable command backend leaves only the workspace diff', async t => {
  const root = await workspace(t);
  const { source, policy, tools } = await openSource(t, root);
  assert.deepEqual([...tools.keys()], ['diff']);
  assert.ok(source.unavailable.shell);
  assert.ok(source.unavailable.process);
  await writeFile(join(root, 'before.txt'), 'shared\nold\nend');
  await writeFile(join(root, 'after.txt'), 'shared\nnew\nend');
  const result = await tools.get('diff').execute({ before: 'before.txt', after: 'after.txt' }, toolContext(root));
  assert.equal(result.changed, true);
  assert.match(result.diff, /-old\n\+new/);
  assert.deepEqual(await tools.get('diff').execute({
    before: join(policy.root, 'before.txt'), after: join(policy.root, 'after.txt'),
  }, toolContext(root)), result);
  assert.equal(await readFile(join(root, 'before.txt'), 'utf8'), 'shared\nold\nend');
  await assert.rejects(
    tools.get('diff').execute({ before: '../outside.txt', after: 'after.txt' }, toolContext(root)),
    { code: 'PATH_OUTSIDE_ROOT' },
  );
});

test('a trusted test command reports a real failure, then passes after one approved workspace edit', { skip: !posix }, async t => {
  const root = await workspace(t);
  const approvals = [];
  const { tools, policy } = await openSource(t, root, {
    tests: { executable: process.execPath, args: ['--test', 'calculator.test.cjs'] },
  }, async request => { approvals.push(request.summary); return allow(); });
  const target = join(root, 'calculator.cjs');
  await writeFile(target, "// preserve this local note\nexports.add = (a, b) => a - b;\n");
  await writeFile(join(root, 'calculator.test.cjs'), [
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    "const { add } = require('./calculator.cjs');",
    "test('addition', () => assert.equal(add(2, 3), 5));",
  ].join('\n'));
  const actor = toolContext(root);
  const shell = tools.get('shell');
  assert.match(shell.parameters.properties.command.description, /exact registered alias.*fixed.*"tests"/u);
  await assert.rejects(shell.execute({ command: 'tests', cwd: policy.root }, actor), { code: 'PATH_OUTSIDE_ROOT' });
  assert.equal(approvals.length, 0);
  const failure = await shell.execute({ command: 'tests' }, actor);
  assert.equal(failure.status, 'exited');
  assert.equal(failure.exitCode, 1);
  assert.match(failure.stdout.text, /addition/);
  const workspaceSource = createWorkspaceToolSource(policy);
  t.after(() => workspaceSource.dispose());
  const edit = (await workspaceSource.list(actor.signal)).find(tool => tool.name === 'edit');
  await edit.execute({ path: 'calculator.cjs', oldText: 'a - b', newText: 'a + b' }, actor);
  const success = await shell.execute({ command: 'tests' }, { ...actor, callId: 'retest' });
  assert.equal(success.status, 'exited');
  assert.equal(success.exitCode, 0);
  assert.equal(await readFile(target, 'utf8'), '// preserve this local note\nexports.add = (a, b) => a + b;\n');
  assert.equal(approvals.length, 3);
  assert.match(approvals[0], /--test.*calculator\.test\.cjs/);
});

test('unapproved aliases, absent approval and changed cwd cannot start a process', { skip: !posix }, async t => {
  const root = await workspace(t);
  const command = { executable: process.execPath, args: ['-e', "require('node:fs').writeFileSync('unexpected', 'x')"] };
  const { tools } = await openSource(t, root, { sentinel: command });
  await assert.rejects(tools.get('shell').execute({ command: 'node -e process.exit()' }, toolContext(root)), {
    code: 'COMMAND_UNAVAILABLE',
  });
  await assert.rejects(tools.get('shell').execute({ command: 'sentinel' }, toolContext(root)), {
    code: 'APPROVAL_UNAVAILABLE',
  });
  await assert.rejects(access(join(root, 'unexpected')), { code: 'ENOENT' });

  const refused = await openSource(t, root, { sentinel: command }, async () => ({ kind: 'approve', allowed: false }));
  await assert.rejects(refused.tools.get('shell').execute({ command: 'sentinel' }, toolContext(root)), {
    code: 'APPROVAL_DENIED',
  });

  await mkdir(join(root, 'inside'));
  await mkdir(join(root, 'replacement'));
  const changed = await openSource(t, root, { sentinel: command }, async () => {
    await rename(join(root, 'inside'), join(root, 'previous'));
    await symlink('replacement', join(root, 'inside'));
    return allow();
  });
  await assert.rejects(changed.tools.get('shell').execute({ command: 'sentinel', cwd: 'inside' }, toolContext(root)), {
    code: 'PATH_UNSAFE',
  });
  await assert.rejects(access(join(root, 'replacement', 'unexpected')), { code: 'ENOENT' });

  const executable = join(root, 'approved-command');
  await writeFile(executable, '#!/bin/sh\nexit 0\n', { mode: 0o600 });
  const unavailable = await openSource(t, root, { sentinel: { executable } }, async () => {
    assert.fail('A non-executable file should fail before asking for approval');
  });
  await assert.rejects(unavailable.tools.get('shell').execute({ command: 'sentinel' }, toolContext(root)), {
    code: 'COMMAND_UNAVAILABLE',
  });
  await rm(executable);
  await writeFile(executable, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const replaced = await openSource(t, root, { sentinel: { executable } }, async () => {
    await writeFile(executable, '#!/bin/sh\necho x > unexpected\n', { mode: 0o700 });
    return allow();
  });
  await assert.rejects(replaced.tools.get('shell').execute({ command: 'sentinel' }, toolContext(root)), {
    code: 'COMMAND_CHANGED',
  });
  await assert.rejects(access(join(root, 'unexpected')), { code: 'ENOENT' });
});

test('an expired command approval cannot launch a process after a late answer', { skip: !posix }, async t => {
  const root = await workspace(t);
  const answer = Promise.withResolvers();
  let received;
  const policy = await createWorkspacePolicy({
    root, approvalMaxAgeMs: 40,
    interaction: { request(_request, signal) { received = signal; return answer.promise; } },
  });
  const source = createExecutionToolSource(policy, { commands: {
    sentinel: { executable: process.execPath, args: ['-e', "require('node:fs').writeFileSync('unexpected', 'x')"] },
  } });
  t.after(() => source.dispose());
  const actor = toolContext(root);
  const shell = (await source.list(actor.signal)).find(tool => tool.name === 'shell');
  // 审批期限的计时器不阻止 Node 退出，由本夹具维持进程直到收到超时结果。
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  await assert.rejects(shell.execute({ command: 'sentinel' }, actor), { code: 'APPROVAL_EXPIRED' });
  assert.equal(received.aborted, true);
  answer.resolve(await allow());
  await assert.rejects(access(join(root, 'unexpected')), { code: 'ENOENT' });
});

// 注册和批准限制可启动的命令。此处的受信任进程仍使用宿主权限读取文件及请求本机服务。
test('an approved registered process keeps its host access to sibling files and loopback', { skip: !posix }, async t => {
  const base = await workspace(t);
  const root = join(base, 'project');
  const sibling = join(base, 'sibling.txt');
  await mkdir(root);
  await writeFile(sibling, 'temporary fixture');
  let received = '';
  const server = createServer((request, response) => {
    received = request.url;
    response.end('loopback fixture');
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const { tools } = await openSource(t, root, { probe: {
    executable: process.execPath,
    args: ['-e', [
      "const fs = require('node:fs');",
      "const value = fs.readFileSync(process.argv[1], 'utf8');",
      "fetch(process.argv[2]).then(res => res.text()).then(body => fs.writeFileSync(process.argv[1], value + ': ' + body));",
    ].join('\n'), sibling, `http://127.0.0.1:${server.address().port}/fixture`],
  } }, allow);
  const result = await tools.get('shell').execute({ command: 'probe' }, toolContext(root));
  assert.equal(result.exitCode, 0);
  assert.equal(received, '/fixture');
  assert.equal(await readFile(sibling, 'utf8'), 'temporary fixture: loopback fixture');
});

test('large output is captured privately and given back in bounded session-owned windows', { skip: !posix }, async t => {
  const root = await workspace(t);
  const marker = 'P3_SYNTHETIC_PARENT_MARKER';
  const previous = process.env[marker];
  process.env[marker] = 'synthetic secret marker';
  t.after(() => { if (previous === undefined) delete process.env[marker]; else process.env[marker] = previous; });
  const { tools, source } = await openSource(t, root, {
    emit: {
      executable: process.execPath,
      args: ['-e', `process.stdout.write((process.env.${marker} ?? 'clean') + ':' + 'x'.repeat(700000));`],
    },
    unicode: { executable: process.execPath, args: ['-e', "process.stdout.write('甲乙🍃')"] },
    bom: { executable: process.execPath, args: ['-e', "process.stdout.write('\uFEFFprefix\uFEFFsuffix')"] },
    unicodeLimit: {
      executable: process.execPath,
      args: ['-e', "process.stdout.write('a'.repeat(512 * 1024 - 2) + '🍃')"],
    },
  }, allow);
  const actor = toolContext(root);
  const output = await tools.get('shell').execute({ command: 'emit' }, actor);
  assert.equal(output.exitCode, 0);
  assert.match(output.stdout.text, /^clean:/u);
  assert.equal(output.stdout.bytes, 512 * 1024);
  assert.equal(output.stdout.truncated, true);
  assert.equal(output.stdout.captureTruncated, true);
  assert.deepEqual(output.stdout.outputRef, { id: output.id, channel: 'stdout' });
  assert.ok(Buffer.byteLength(output.stdout.text) <= 8192);

  const processOutput = tools.get('process');
  const page = await processOutput.execute({ id: output.id, channel: 'stdout', offset: 8200, limit: 11 }, actor);
  assert.equal(page.text, 'x'.repeat(11));
  assert.equal(page.nextOffset, 8211);
  assert.equal(page.captureTruncated, true);
  assert.equal(Buffer.from(page.dataBase64, 'base64').toString('utf8'), page.text);
  const unicode = await tools.get('shell').execute({ command: 'unicode' }, actor);
  const pages = [];
  let offset = 0;
  do {
    const page = await processOutput.execute({ id: unicode.id, channel: 'stdout', offset, limit: 2 }, actor);
    assert.doesNotMatch(page.text, /�/u);
    assert.equal(page.captureTruncated, false);
    pages.push(Buffer.from(page.dataBase64, 'base64'));
    offset = page.nextOffset;
  } while (offset !== null);
  assert.ok(pages.every(page => page.length === 2));
  assert.equal(Buffer.concat(pages).toString('utf8'), '甲乙🍃');
  const bom = await tools.get('shell').execute({ command: 'bom' }, actor);
  assert.equal(bom.stdout.text, '\uFEFFprefix\uFEFFsuffix');
  const secondBom = await processOutput.execute({ id: bom.id, channel: 'stdout', offset: 9 }, actor);
  assert.equal(secondBom.text, '\uFEFFsuffix');
  assert.equal(Buffer.from(secondBom.dataBase64, 'base64').toString('utf8'), secondBom.text);
  const limited = await tools.get('shell').execute({ command: 'unicodeLimit' }, actor);
  const clipped = await processOutput.execute({ id: limited.id, channel: 'stdout', offset: 512 * 1024 - 4 }, actor);
  assert.equal(clipped.text, 'aa');
  assert.equal(clipped.captureTruncated, true);
  assert.equal(clipped.nextOffset, null);
  assert.deepEqual(Buffer.from(clipped.dataBase64, 'base64'), Buffer.from([0x61, 0x61, 0xf0, 0x9f]));
  await assert.rejects(processOutput.execute({ id: output.id }, { ...actor, sessionId: 'other' }), { code: 'PROCESS_NOT_FOUND' });
  await source.dispose();
  await assert.rejects(processOutput.execute({ id: output.id }, actor), { name: 'AbortError' });
});

const spawnDescendant = [
  "const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(()=>{},100)'], {stdio:'ignore'});",
  "require('node:fs').writeFileSync('child.pid', JSON.stringify([process.pid, child.pid]));",
  "let stopping = false; child.on('exit', () => { if (stopping) process.exit(0); });",
  "process.on('SIGTERM', () => { stopping = true; if (child.exitCode !== null || child.signalCode !== null) process.exit(0); });",
  'setInterval(()=>{},100);',
].join('\n');

async function savedPid(root) {
  for (let attempts = 0; attempts < 100; attempts += 1) {
    const content = await readFile(join(root, 'child.pid'), 'utf8').catch(() => '');
    if (content) return JSON.parse(content);
    await delay(10);
  }
  assert.fail('command did not publish its synthetic child PID');
}

test('timeout and mid-process cancellation terminate a POSIX child group', { skip: !posix, timeout: 5_000 }, async t => {
  for (const reason of ['timed-out', 'cancelled']) {
    await t.test(reason, async child => {
      const root = await workspace(child);
      const { tools } = await openSource(child, root, {
        inspect: { executable: process.execPath, args: ['-e', spawnDescendant] },
      }, allow);
      const controller = new AbortController();
      const actor = toolContext(root, { signal: controller.signal });
      const pending = tools.get('shell').execute({
        command: 'inspect', timeoutMs: reason === 'timed-out' ? 500 : 3_000,
      }, actor);
      const pids = await savedPid(root);
      for (const pid of pids) assert.doesNotThrow(() => process.kill(pid, 0));
      if (reason === 'cancelled') controller.abort();
      const result = await pending;
      assert.equal(result.status, reason);
      for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    });
  }
});
