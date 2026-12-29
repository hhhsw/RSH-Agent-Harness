import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rename, realpath as workspaceRoot, rm, symlink, writeFile, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import core from '../../packages/core/dist/index.js';
import workspace from '../../packages/workspace/dist/index.js';
import tools from '../../packages/tools/dist/index.js';

const { executeToolCall } = core;
const { createWorkspacePolicy } = workspace;
const { createToolRegistry, createWorkspaceToolSource } = tools;
const signal = new AbortController().signal;

async function harness(t, interaction, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'ah-workspace-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'workspace');
  await mkdir(root);
  const policy = await createWorkspacePolicy({ root, interaction, approvalMaxAgeMs: options.approvalMaxAgeMs,
    writeTrust: options.untrusted ? undefined : 'exclusive',
  });
  const source = createWorkspaceToolSource(options.wrapPolicy?.(policy) ?? policy, { onWriteReceipt: options.onWriteReceipt });
  const registry = await createToolRegistry([source], signal);
  const context = {
    principal: 'local', scopeId: policy.root, sessionId: 'session', turnId: 'turn', callId: 'call', signal,
  };
  return {
    directory,
    root,
    policy,
    context,
    invoke: (name, args, runSignal = signal) => executeToolCall(
      { callId: 'call', name, arguments: args }, registry, { ...context, signal: runSignal },
    ),
  };
}

function sha256(input) {
  return createHash('sha256').update(input).digest('hex');
}

function assertCode(result, code) {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, code);
}

const approved = { kind: 'approve', allowed: true };
const declined = { kind: 'approve', allowed: false };

test('registry reports source and prevents collisions; it freezes valid settings', async () => {
  const definition = { name: 'example', parameters: { type: 'object', properties: {} }, execute: async () => 'ok' };
  const source = id => ({ id, version: '1', list: async () => [definition], dispose: async () => {} });
  const registry = await createToolRegistry([source('source-a')], signal);
  assert.deepEqual(registry.registrations(), [{ name: 'example', source: 'source-a', version: '1' }]);
  definition.parameters.properties.extra = { type: 'string' };
  assert.deepEqual(registry.list()[0].parameters.properties, {});
  assert.ok(Object.isFrozen(registry.list()[0].parameters.properties));
  await assert.rejects(createToolRegistry([source('source-a'), source('source-b')], signal), /source-a.*source-b/);
  definition.parameters.enum = [];
  await assert.rejects(createToolRegistry([source('source-a')], signal), /unsupported JSON Schema.*enum/);
});

test('reads line windows, searches recursively and withholds protected files and aliases', async t => {
  const { directory, root, invoke } = await harness(t);
  const text = 'alpha\nneedle\nomega\n';
  await mkdir(join(root, 'src'));
  await mkdir(join(root, '.git'));
  await mkdir(join(root, '.coding-agent'));
  await mkdir(join(root, '.research-agent'));
  await writeFile(join(root, 'src', 'input.md'), text);
  await writeFile(join(root, '.env.local'), 'needle secret');
  await writeFile(join(root, '.git', 'config'), 'needle secret');
  await writeFile(join(root, '.coding-agent', 'state'), 'needle secret');
  await writeFile(join(root, '.research-agent', 'state'), 'needle old secret');
  await writeFile(join(directory, 'outside.md'), 'needle outside');
  await symlink(join(directory, 'outside.md'), join(root, 'file-link.md'));
  await symlink(directory, join(root, 'dir-link'));
  await link(join(directory, 'outside.md'), join(root, 'hard-link.md'));

  const read = await invoke('read', { path: 'src/input.md', offset: 2, limit: 1 });
  assert.equal(read.ok, true);
  assert.deepEqual(read.value, {
    path: 'src/input.md', sha256: sha256(text),
    lines: [{ number: 2, text: 'needle', truncated: false }], totalLines: 3, nextOffset: 3,
    truncated: true, truncation: 'line-limit',
  });
  const result = await invoke('grep', { pattern: 'needle' });
  assert.deepEqual(result.value.matches, [{ path: 'src/input.md', line: 2, text: 'needle', lineTruncated: false }]);
  assert.deepEqual((await invoke('glob', { pattern: '**/*.md' })).value.files, ['src/input.md']);
  assert.deepEqual((await invoke('ls', {})).value.entries, [{ name: 'src', kind: 'directory' }]);
  for (const path of ['../outside.md', 'src/../.env.local', join(directory, 'outside.md'), 'C:/outside.md']) {
    assertCode(await invoke('read', { path }), 'PATH_OUTSIDE_ROOT');
  }
  for (const path of ['.env.local', '.git/config', '.coding-agent/state', '.research-agent/state']) {
    assertCode(await invoke('read', { path }), 'PATH_PROTECTED');
  }
  for (const path of ['file-link.md', 'dir-link/outside.md', 'hard-link.md']) {
    assertCode(await invoke('read', { path }), 'PATH_UNSAFE');
  }
});

test('read-only tools accept the workspace root and its descendants as native absolute paths', async t => {
  const { directory, root, policy, invoke } = await harness(t);
  const nested = join(policy.root, '配置 files');
  const input = join(nested, 'input.md');
  const sibling = policy.root + '-outside';
  await mkdir(nested);
  await mkdir(sibling);
  await writeFile(input, 'needle\n');
  await writeFile(join(sibling, 'outside.md'), 'outside');
  await writeFile(join(root, '.env'), 'secret');
  await symlink(join(sibling, 'outside.md'), join(root, 'alias.md'));
  await symlink(sibling, join(root, 'alias-dir'));
  await link(input, join(directory, 'hard.md'));
  assertCode(await invoke('read', { path: input }), 'PATH_UNSAFE');
  await rm(join(directory, 'hard.md'));
  const listed = await invoke('ls', { path: policy.root });
  assert.deepEqual(listed.value, { path: '.', entries: [{ name: '配置 files', kind: 'directory' }], truncated: false });
  const found = await invoke('glob', { path: nested, pattern: '*.md' });
  assert.deepEqual(found.value.files, ['配置 files/input.md']);
  assert.equal((await invoke('read', { path: input })).value.path, '配置 files/input.md');
  assert.equal((await invoke('grep', { path: input, pattern: 'needle' })).value.matches[0].path, '配置 files/input.md');
  assertCode(await invoke('read', { path: join(sibling, 'outside.md') }), 'PATH_OUTSIDE_ROOT');
  assertCode(await invoke('read', { path: nested + '/../配置 files/input.md' }), 'PATH_OUTSIDE_ROOT');
  assertCode(await invoke('read', { path: join(policy.root, '.env') }), 'PATH_PROTECTED');
  assertCode(await invoke('read', { path: join(policy.root, 'alias.md') }), 'PATH_UNSAFE');
  assertCode(await invoke('ls', { path: join(policy.root, 'alias-dir') }), 'PATH_UNSAFE');
  assertCode(await invoke('write', { path: input, content: 'changed', preview: true }), 'PATH_OUTSIDE_ROOT');
  assert.equal(await readFile(input, 'utf8'), 'needle\n');
});

test('rejects binary and excessive files and caps read and grep previews', async t => {
  const { root, invoke } = await harness(t);
  await writeFile(join(root, 'binary.txt'), Buffer.from([0, 255]));
  await writeFile(join(root, 'layout.pdf'), '%PDF-1.0\n');
  await writeFile(join(root, 'huge.txt'), 'x'.repeat(512 * 1024 + 1));
  await writeFile(join(root, 'wide.txt'), '🌱'.repeat(20_000) + 'mark\nlast\n');
  assertCode(await invoke('read', { path: 'binary.txt' }), 'FILE_NOT_TEXT');
  assertCode(await invoke('read', { path: 'layout.pdf' }), 'FILE_NOT_TEXT');
  assertCode(await invoke('read', { path: 'huge.txt' }), 'FILE_TOO_LARGE');
  const wide = (await invoke('read', { path: 'wide.txt' })).value;
  assert.equal(wide.lines[0].truncated, true);
  assert.equal(wide.truncation, 'output-limit');
  assert.ok(Buffer.byteLength(wide.lines[0].text) < 24 * 1024);
  assert.equal(wide.nextOffset, 2);
  assert.equal((await invoke('read', { path: 'wide.txt', offset: wide.nextOffset })).value.lines[0].text, 'last');
  const matches = (await invoke('grep', { pattern: 'mark' })).value.matches;
  assert.equal(matches.length, 1);
  assert.ok(matches[0].text.includes('mark'));
});

test('directory and search limits explain truncation and return ordered, readable paths', async t => {
  const { root, invoke } = await harness(t);
  const directory = join(root, '结果');
  await mkdir(directory);
  await Promise.all(['c.txt', 'a.txt', '中文.txt'].map(file => writeFile(join(directory, file), 'skip\nneedle\n')));
  const listed = (await invoke('ls', { path: '结果', limit: 2 })).value;
  assert.deepEqual(listed.entries.map(entry => entry.name), ['a.txt', 'c.txt']);
  assert.deepEqual(listed.truncation, ['result-limit']);
  const found = (await invoke('glob', { path: '结果', pattern: '*.txt', limit: 2 })).value;
  assert.deepEqual(found.files, ['结果/a.txt', '结果/c.txt']);
  assert.deepEqual(found.truncation, ['result-limit']);
  const searched = (await invoke('grep', { path: '结果', pattern: 'needle', limit: 2 })).value;
  assert.deepEqual(searched.truncation, ['result-limit']);
  for (const match of searched.matches) {
    const read = (await invoke('read', { path: match.path, offset: match.line })).value;
    assert.equal(read.lines[0].text, match.text);
  }
  for (let offset = 0; offset < 4_000; offset += 80) {
    await Promise.all(Array.from({ length: 80 }, (_, i) => writeFile(join(directory, `extra-${offset + i}`), '')));
  }
  assert.ok((await invoke('ls', { path: '结果' })).value.truncation.includes('scan-limit'));
  assert.deepEqual((await invoke('glob', { path: '结果', pattern: '*.missing' })).value.truncation, ['scan-limit']);
});

// 把 BOM、行尾和未触及内容留作逐字节见证，可发现逻辑替换成功但文件编码受损的情况。
test('multi-region edits match original text and preserve line endings, BOM and untouched bytes', async t => {
  const requests = [];
  const { root, invoke } = await harness(t, { async request(input) { requests.push(input); return approved; } });
  const middle = '用户未提交的行\n'.repeat(3500);
  const edits = [{ oldText: 'last', newText: '尾部' }, { oldText: 'old\nnext', newText: 'new\nupdated' }];
  for (const [bom, first, second, tail] of [
    ['', '\n', '\n', '\n'], ['', '\r\n', '\r\n', '\r\n'], ['\uFEFF', '\r\n', '\n', ''],
  ]) {
    const input = [bom + 'old', first, 'next', second, middle, 'last', tail].join('');
    const expected = [bom + 'new', first, 'updated', second, middle, '尾部', tail].join('');
    await writeFile(join(root, 'sample.txt'), input);
    const args = { path: 'sample.txt', edits };
    const preview = await invoke('edit', { ...args, preview: true });
    assert.equal(preview.ok, true, JSON.stringify(preview));
    assert.equal(preview.value.diff.match(/^@@ /gmu).length, 2);
    assert.doesNotMatch(preview.value.diff, /用户未提交的行/u);
    assert.deepEqual(await readFile(join(root, 'sample.txt')), Buffer.from(input));
    const result = await invoke('edit', args);
    assert.equal(result.ok, true);
    assert.deepEqual(await readFile(join(root, 'sample.txt')), Buffer.from(expected));
    assert.equal(result.value.diff, preview.value.diff);
    assert.equal(requests.at(-1).summary, result.value.diff);
    assert.equal(result.value.changes[0].afterSha256, sha256(Buffer.from(expected)));
  }
  assert.equal(requests.length, 3);
});

test('multi-region input conflicts fail before requesting approval or modifying bytes', async t => {
  let approvals = 0;
  const { root, invoke } = await harness(t, { async request() { approvals++; return approved; } });
  const input = 'unique overlap\r\nrepeat\nrepeat\r\n';
  const path = 'sample.txt';
  await writeFile(join(root, path), input);
  for (const oldTexts of [['unique', 'missing'], ['unique', 'unique overlap'], ['repeat\n'], ['']]) {
    assertCode(await invoke('edit', { path, edits: oldTexts.map(oldText => ({ oldText, newText: 'replacement' })) }), 'EDIT_CONFLICT');
  }
  assertCode(await invoke('edit', { path, edits: [] }), 'INVALID_ARGUMENTS');
  assertCode(await invoke('edit', { path, edits: [{ oldText: 'unique', newText: 'new' }], oldText: 'unique', newText: 'new' }), 'INVALID_ARGUMENTS');
  assert.equal(approvals, 0);
  assert.equal(await readFile(join(root, path), 'utf8'), input);
});

test('preview, confirm and then decline a Markdown comparison overwrite', async t => {
  const requests = [];
  const observed = [];
  const { root, invoke } = await harness(t, {
    async request(input) {
      requests.push(input);
      return requests.length === 1 ? approved : declined;
    },
  }, { onWriteReceipt: receipt => observed.push(receipt) });
  await writeFile(join(root, 'input-a.md'), '# Input A\n');
  await writeFile(join(root, 'input-b.md'), '# Input B\n');
  const [inputA, inputB] = await Promise.all(['input-a.md', 'input-b.md'].map(path => invoke('read', { path })));
  const content = '# Comparison\n- Input A\n- Input B\n';
  const proposed = await invoke('write', { path: 'report.md', content, preview: true });
  assert.equal(proposed.value.status, 'preview');
  assert.match(proposed.value.diff, /Create "report\.md"/);
  assert.deepEqual(requests, []);
  await assert.rejects(readFile(join(root, 'report.md')), { code: 'ENOENT' });
  const written = await invoke('write', { path: 'report.md', content });
  assert.deepEqual(written.value.changes, [{ path: 'report.md', beforeSha256: null, afterSha256: sha256(content) }]);
  assert.equal(observed.length, 1);
  assert.match(requests[0].actionDigest, /^[a-f0-9]{64}$/u);
  assert.deepEqual(requests[0].summary, proposed.value.diff);
  assert.equal(written.value.diff, proposed.value.diff);
  assert.equal(requests[0].workspaceRoot, await workspaceRoot(root));
  assert.equal(requests[0].trustRequirement, 'exclusive-workspace');

  assertCode(await invoke('write', { path: 'report.md', content: 'overwrite' }), 'APPROVAL_DENIED');
  assert.equal(await readFile(join(root, 'report.md'), 'utf-8'), content);
  assert.equal(sha256(await readFile(join(root, 'input-a.md'))), inputA.value.sha256);
  assert.equal(sha256(await readFile(join(root, 'input-b.md'))), inputB.value.sha256);
});

test('denies missing approval and aborts a pending uncooperative approval', async t => {
  const offline = await harness(t);
  assertCode(await offline.invoke('write', { path: 'new.txt', content: 'new' }), 'APPROVAL_UNAVAILABLE');
  const controller = new AbortController();
  let settle;
  const started = Promise.withResolvers();
  const pending = await harness(t, { request(_input, requestSignal) {
    started.resolve(requestSignal);
    return new Promise(resolve => { settle = resolve; });
  } });
  const writing = pending.invoke('write', { path: 'new.txt', content: 'new' }, controller.signal);
  const requestSignal = await started.promise;
  controller.abort();
  assertCode(await writing, 'CANCELLED');
  assert.equal(requestSignal.aborted, true);
  settle(approved);
  assert.deepEqual(await readdir(pending.root), []);
});

test('approvals expire, bind exact actions and cannot be replayed', async t => {
  const slow = await harness(t, { async request() {
    await setTimeout(40);
    return approved;
  } }, { approvalMaxAgeMs: 10 });
  assertCode(await slow.invoke('write', { path: 'new.txt', content: 'new' }), 'APPROVAL_EXPIRED');
  const { policy, context } = await harness(t, { async request() { return approved; } });
  const action = { tool: 'shell', source: 'local.execution', targets: ['.'], summary: 'Check tests', operationDigest: 'one' };
  const permit = await policy.approve(action, context, signal);
  assert.throws(() => permit.consume({ ...action, operationDigest: 'two' }, context), { code: 'APPROVAL_EXPIRED' });
  assert.throws(() => permit.consume(action, { ...context, callId: 'different' }), { code: 'APPROVAL_EXPIRED' });
  permit.consume(action, context);
  assert.throws(() => permit.consume(action, context), { code: 'APPROVAL_EXPIRED' });
});

test('rejects an external content change and ancestor replacement after approval', async t => {
  let change;
  const { root, directory, invoke } = await harness(t, { async request() {
    await change();
    return approved;
  } });
  await mkdir(join(root, 'nested'));
  const target = join(root, 'nested', 'input.txt');
  await writeFile(target, 'user original');
  change = () => writeFile(target, 'external edit');
  assertCode(await invoke('edit', { path: 'nested/input.txt', oldText: 'original', newText: 'agent' }), 'WORKSPACE_CHANGED');
  assert.equal(await readFile(target, 'utf-8'), 'external edit');

  change = async () => {
    await rename(target, target + '.saved');
    await writeFile(target, 'external edit');
  };
  assertCode(await invoke('edit', { path: 'nested/input.txt', oldText: 'external', newText: 'agent' }), 'WORKSPACE_CHANGED');
  assert.equal(await readFile(target, 'utf8'), 'external edit');

  await writeFile(join(directory, 'input.txt'), 'outside');
  change = async () => {
    await rename(join(root, 'nested'), join(root, 'saved'));
    await symlink(directory, join(root, 'nested'));
  };
  assertCode(await invoke('write', { path: 'nested/input.txt', content: 'overwrite' }), 'WORKSPACE_CHANGED');
  assert.equal(await readFile(join(directory, 'input.txt'), 'utf-8'), 'outside');
  assert.equal(await readFile(join(root, 'saved', 'input.txt'), 'utf-8'), 'external edit');
});

test('concurrent approved edits share a lock and preserve existing uncommitted text', async t => {
  const both = Promise.withResolvers();
  let asks = 0;
  const { root, invoke } = await harness(t, { async request() {
    if (++asks === 2) both.resolve();
    await both.promise;
    return approved;
  } });
  const original = '\uFEFFconst user = "uncommitted";\r\nconst answer = 41;\r\n';
  await writeFile(join(root, 'code.ts'), original, { mode: 0o640 });
  const edits = await Promise.all([42, 43].map(answer => invoke('edit', {
    path: 'code.ts', oldText: 'const answer = 41;', newText: `const answer = ${answer};`,
  })));
  assert.equal(edits.filter(result => result.ok).length, 1);
  assertCode(edits.find(result => !result.ok), 'WORKSPACE_CHANGED');
  assert.match(await readFile(join(root, 'code.ts'), 'utf-8'), /^\uFEFFconst user = "uncommitted";\r\nconst answer = 4[23];\r\n$/u);
  assert.deepEqual(await readdir(root), ['code.ts']);
});

test('preflights every patch path and hunk before requesting approval', async t => {
  let requests = 0;
  const { root, invoke } = await harness(t, { async request() { requests++; return approved; } });
  await writeFile(join(root, 'existing.txt'), 'first\r\nkeep\r\nlast', 'utf-8');
  const patch = (...body) => ['*** Begin Patch', ...body, '*** End Patch'].join('\n');
  const add = ['*** Add File: new.txt', '+new'];
  const update = ['*** Update File: existing.txt', '@@', ' first', '-keep', '+updated', ' last'];
  assertCode(await invoke('apply_patch', { patch: patch(...add, '*** Update File: existing.txt', '@@', '-absent', '+changed') }), 'INVALID_PATCH');
  assertCode(await invoke('apply_patch', { patch: patch(...add, '*** Add File: ../bad.txt', '+bad') }), 'PATH_OUTSIDE_ROOT');
  assertCode(await invoke('apply_patch', { patch: patch(...add, '*** Add File: ./new.txt', '+again') }), 'INVALID_PATCH');
  assert.equal(requests, 0);
  assert.deepEqual(await readdir(root), ['existing.txt']);
  const result = await invoke('apply_patch', { patch: patch(...add, ...update) });
  assert.equal(result.value.status, 'completed');
  assert.equal(requests, 1);
  assert.equal(await readFile(join(root, 'new.txt'), 'utf-8'), 'new\n');
  assert.equal(await readFile(join(root, 'existing.txt'), 'utf-8'), 'first\r\nupdated\r\nlast');
});

test('rechecks all patch targets before publishing any approved write', async t => {
  let mutate;
  const { root, invoke } = await harness(t, { async request() { await mutate(); return approved; } });
  await writeFile(join(root, 'victim.txt'), 'before');
  mutate = () => writeFile(join(root, 'victim.txt'), 'elsewhere');
  const patch = [
    '*** Begin Patch', '*** Add File: new.txt', '+new',
    '*** Delete File: victim.txt', '*** End Patch',
  ].join('\n');
  assertCode(await invoke('apply_patch', { patch }), 'WORKSPACE_CHANGED');
  assert.equal(await readFile(join(root, 'victim.txt'), 'utf-8'), 'elsewhere');
  await assert.rejects(readFile(join(root, 'new.txt')), { code: 'ENOENT' });
});

// 第二个文件变化发生在首个文件已发布后。回执需要承认前一处写入并标记停止位置。
test('a patch reports completed and stopped changes if a later target changes during publication', async t => {
  const observed = [];
  let changed = false;
  const { root, invoke } = await harness(t, { async request() { return approved; } }, {
    onWriteReceipt: receipt => observed.push(receipt),
    wrapPolicy(policy) {
      return {
        ...policy,
        async resolve(path, signal, allowMissing) {
          if (path === 'victim.txt' && !changed) {
            const previous = await readFile(join(policy.root, 'first.txt'), 'utf-8').catch(error => {
              if (error.code !== 'ENOENT') throw error;
            });
            if (previous === 'first\n') {
              changed = true;
              await writeFile(join(policy.root, 'victim.txt'), 'external');
            }
          }
          return policy.resolve(path, signal, allowMissing);
        },
      };
    },
  });
  await writeFile(join(root, 'victim.txt'), 'before');
  const patch = [
    '*** Begin Patch', '*** Add File: first.txt', '+first',
    '*** Delete File: victim.txt', '*** Add File: last.txt', '+last', '*** End Patch',
  ].join('\n');
  const result = await invoke('apply_patch', { patch });
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, {
    tool: 'apply_patch',
    status: 'partial',
    changes: [{ path: 'first.txt', beforeSha256: null, afterSha256: sha256('first\n') }],
    diff: 'Create "first.txt"\n@@ -1,0 +1,1 @@\n+ "first\\n"',
    failure: { path: 'victim.txt', code: 'WORKSPACE_CHANGED', state: 'unchanged' },
    remaining: ['last.txt'],
  });
  assert.deepEqual(observed, [result.value]);
  assert.equal(await readFile(join(root, 'victim.txt'), 'utf-8'), 'external');
  await assert.rejects(readFile(join(root, 'last.txt')), { code: 'ENOENT' });
});

test('deleting an unterminated EOF line preserves surviving context bytes', async t => {
  const { root, invoke } = await harness(t, { async request() { return approved; } });
  const file = join(root, 'lines.txt');
  for (const eol of ['\n', '\r\n']) {
    await writeFile(file, 'keep' + eol + 'remove');
    const patch = ['*** Begin Patch', '*** Update File: lines.txt', '@@', ' keep', '-remove', '*** End Patch'].join('\n');
    const result = await invoke('apply_patch', { patch });
    assert.equal(result.value.status, 'completed');
    assert.equal(await readFile(file, 'utf-8'), 'keep' + eol);
  }
});

test('read-only workspaces permit a preview but cannot publish even with an approving interaction', async t => {
  let asks = 0;
  const { root, policy, invoke } = await harness(t, { async request() { asks++; return approved; } }, { untrusted: true });
  const argumentsForWrite = { path: 'next.txt', content: 'new' };
  assert.equal(policy.writeTrust, 'read-only');
  assert.equal((await invoke('write', { ...argumentsForWrite, preview: true })).value.status, 'preview');
  assertCode(await invoke('write', argumentsForWrite), 'WORKSPACE_WRITE_UNTRUSTED');
  assert.equal(asks, 0);
  assert.deepEqual(await readdir(root), []);
});

test('Core cancellation keeps the host receipt for files already published', async t => {
  const controller = new AbortController();
  const receipts = [];
  const { root, invoke } = await harness(t, { async request() { return approved; } }, {
    onWriteReceipt(receipt, context) {
      assert.equal(context.signal, controller.signal);
      receipts.push(receipt);
    },
    wrapPolicy(policy) {
      return {
        ...policy,
        async resolve(path, signal, allowMissing) {
          if (path === 'second.txt') {
            const first = await readFile(join(policy.root, 'first.txt'), 'utf-8').catch(error => {
              if (error.code !== 'ENOENT') throw error;
            });
            if (first === 'first\n') controller.abort();
          }
          return policy.resolve(path, signal, allowMissing);
        },
      };
    },
  });
  const patch = [
    '*** Begin Patch', '*** Add File: first.txt', '+first',
    '*** Add File: second.txt', '+second', '*** End Patch',
  ].join('\n');
  assertCode(await invoke('apply_patch', { patch }, controller.signal), 'CANCELLED');
  assert.deepEqual(receipts, [{
    tool: 'apply_patch', status: 'partial',
    changes: [{ path: 'first.txt', beforeSha256: null, afterSha256: sha256('first\n') }],
    diff: 'Create "first.txt"\n@@ -1,0 +1,1 @@\n+ "first\\n"',
    failure: { path: 'second.txt', code: 'CANCELLED', state: 'unchanged' },
  }]);
  assert.deepEqual(await readdir(root), ['first.txt']);
});

test('Core cancellation keeps an unknown receipt when a published file cannot be confirmed', async t => {
  const controller = new AbortController();
  const receipts = [];
  const { invoke } = await harness(t, { async request() { return approved; } }, {
    onWriteReceipt: receipt => receipts.push(receipt),
    wrapPolicy(policy) {
      return {
        ...policy,
        async resolve(path, signal, allowMissing) {
          if (path === '.' && signal !== controller.signal) {
            controller.abort();
            throw new Error('simulated loss of directory identity during cleanup');
          }
          return policy.resolve(path, signal, allowMissing);
        },
      };
    },
  });
  assertCode(await invoke('write', { path: 'first.txt', content: 'first' }, controller.signal), 'CANCELLED');
  assert.deepEqual(receipts, [{
    tool: 'write', status: 'partial', changes: [],
    failure: { path: 'first.txt', code: 'CANCELLED', state: 'unknown' },
  }]);
});

test('a change at the publication confirmation boundary is isolated as unknown', async t => {
  const { root, invoke } = await harness(t, { async request() { return approved; } }, {
    wrapPolicy(policy) {
      return {
        ...policy,
        async resolve(path, runSignal, allowMissing) {
          if (path === 'changed.txt' && runSignal !== signal) {
            await writeFile(join(policy.root, path), 'external');
          }
          return policy.resolve(path, runSignal, allowMissing);
        },
      };
    },
  });
  const patch = [
    '*** Begin Patch', '*** Add File: changed.txt', '+candidate',
    '*** Add File: pending.txt', '+pending', '*** End Patch',
  ].join('\n');
  const result = await invoke('apply_patch', { patch });
  assert.equal(result.value.status, 'partial');
  assert.deepEqual(result.value.changes, []);
  assert.equal(result.value.diff, undefined);
  assert.deepEqual(result.value.failure, { path: 'changed.txt', code: 'WORKSPACE_CHANGED', state: 'unknown' });
  assert.deepEqual(result.value.remaining, ['pending.txt']);
  assert.equal(await readFile(join(root, 'changed.txt'), 'utf8'), 'external');
  await assert.rejects(readFile(join(root, 'pending.txt')), { code: 'ENOENT' });
});
