import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import skillPackage from '../../packages/skills/dist/index.js';
import workspace from '../../packages/workspace/dist/index.js';
import tools from '../../packages/tools/dist/index.js';
import core from '../../packages/core/dist/index.js';

const { createSkillCatalog, createSkillToolSource } = skillPackage;
const { createWorkspacePolicy } = workspace;
const { createToolRegistry, createWorkspaceToolSource } = tools;
const { executeToolCall } = core;
const requireFromSkills = createRequire(new URL('../../packages/skills/package.json', import.meta.url));
const Ajv = requireFromSkills('ajv');
const signal = new AbortController().signal;
const availableTools = new Set(['read']);
const fixtureRoot = fileURLToPath(new URL('../fixtures/skills', import.meta.url));

async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ah-skill-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const discover = (path, id = 'user', trusted = true) => createSkillCatalog({ signal, roots: [{ path, id, trusted }] });

test('minimal third-party skill uses YAML, is source-qualified, and has no implicit authority', async t => {
  const root = await temporary(t);
  await mkdir(join(root, 'minimal'));
  await writeFile(join(root, 'minimal', 'SKILL.md'), [
    '---', 'name: minimal', 'description: >-', '  Describe a simple', '  task.', 'allowed-tools: shell',
    '---', 'Only in the skill body.', '',
  ].join('\n'));
  const catalog = await createSkillCatalog({
    roots: [{ id: 'project', path: root, trusted: false }, { id: 'user', path: root, trusted: true }], signal,
  });
  assert.equal(catalog.list().length, 2);
  assert.throws(() => catalog.resolve('minimal'), { code: 'SKILL_AMBIGUOUS' });
  assert.doesNotMatch(catalog.promptIndex(), /Only in the skill body|project:minimal/u);
  assert.match(catalog.promptIndex(), /Describe a simple task\./u);
  await assert.rejects(catalog.load('project:minimal', { tools: availableTools, signal }), { code: 'SKILL_UNTRUSTED' });
  const loaded = await catalog.load('user:minimal', { tools: availableTools, signal });
  assert.equal(loaded.body, 'Only in the skill body.');
  assert.deepEqual(loaded.skill.requiredTools, []);
  assert.equal(loaded.pin.version, 'unversioned');
});

test('skill pins detect method replacement and block non-text, missing and escaping paths', async t => {
  const root = await temporary(t);
  await cp(join(fixtureRoot, 'config-review'), join(root, 'config-review'), { recursive: true });
  const original = await discover(root);
  const loaded = await original.load('config-review', { tools: availableTools, signal });
  assert.equal(loaded.pin.version, '1.0.0');
  assert.deepEqual(loaded.missingOptionalTools, ['grep', 'glob']);
  await assert.rejects(original.load('config-review', { tools: new Set(), signal }), { code: 'SKILL_BLOCKED' });
  for (const path of ['../secret.md', 'scripts/fake.py', 'references/missing.md', '/tmp/fake.md']) {
    await assert.rejects(original.resource(loaded.pin, path, signal), { code: 'SKILL_RESOURCE_DENIED' });
  }
  const method = 'references/review-method.md';
  await writeFile(join(root, 'config-review', method), '# Group findings by subsystem\n');
  await assert.rejects(original.resource(loaded.pin, method, signal), { code: 'SKILL_CHANGED' });
  const updated = await discover(root);
  await assert.rejects(updated.load('config-review', { tools: availableTools, signal, expectedDigest: loaded.pin.digest }), { code: 'SKILL_CHANGED' });
  const next = await updated.load('config-review', { tools: availableTools, signal });
  assert.notEqual(next.pin.digest, loaded.pin.digest);
  assert.match((await updated.resource(next.pin, method, signal)).text, /Group findings by subsystem/u);

  await symlink(join(root, 'config-review', 'SKILL.md'), join(root, 'config-review', 'references', 'external.md'));
  const invalid = await discover(root);
  assert.equal(invalid.list().length, 0);
  assert.equal(invalid.diagnostics()[0].code, 'SKILL_RESOURCE_INVALID');
});

// 目录发现只给出可选元数据，只有显式加载后的回合才能看到正文和许可资源。
test('tool source keeps skill bodies and approved resources within the selected turn', async t => {
  const catalog = await discover(fixtureRoot);
  const roots = await temporary(t);
  const policy = await createWorkspacePolicy({ root: roots });
  let selection = [];
  const loadedIds = [];
  const source = createSkillToolSource(catalog, {
    selected: () => selection, toolNames: () => availableTools,
    onLoaded: ({ pin }) => loadedIds.push(pin.id),
  });
  const registry = await createToolRegistry([createWorkspaceToolSource(policy), source], signal);
  const context = { sessionId: 'session', turnId: 'turn-one', scopeId: roots, principal: 'local', callId: 'call', signal };
  const invoke = (name, args, turnId = context.turnId) => executeToolCall({ name, arguments: args, callId: 'call' }, registry, { ...context, turnId });
  const id = 'user:config-review';
  const resource = { id, path: 'references/review-method.md' };
  assert.equal((await invoke('load_skill', { id })).error.code, 'SKILL_NOT_SELECTED');
  selection = [id];
  assert.equal((await invoke('read_skill_resource', resource)).error.code, 'SKILL_NOT_LOADED');
  assert.equal((await invoke('load_skill', { id })).value.pin.id, id);
  assert.equal((await invoke('load_skill', { id })).error.code, 'SKILL_ALREADY_LOADED');
  assert.deepEqual(loadedIds, [id]);
  assert.match((await invoke('read_skill_resource', resource)).value.text, /Record the file and line/u);
  assert.equal((await invoke('read_skill_resource', resource, 'turn-two')).error.code, 'SKILL_NOT_LOADED');
  await source.dispose();
  assert.equal((await invoke('load_skill', { id })).error.code, 'SKILL_UNAVAILABLE');
});

test('a skill output schema is available only with the tool source and validates structured findings', async t => {
  const catalog = await discover(fixtureRoot);
  const root = await temporary(t);
  const policy = await createWorkspacePolicy({ root });
  const files = createWorkspaceToolSource(policy);
  const skill = createSkillToolSource(catalog, { toolNames: () => availableTools });
  const without = await createToolRegistry([files], signal);
  const withSkill = await createToolRegistry([files, skill], signal);
  assert.equal(without.get('load_skill'), undefined);
  assert.ok(without.get('edit'));
  assert.doesNotMatch(catalog.promptIndex(), /Check each configuration file separately/u);

  const context = { sessionId: 'session', turnId: 'review', scopeId: root, principal: 'local', callId: 'call', signal };
  const invoke = (name, args) => executeToolCall({ name, arguments: args, callId: 'call' }, withSkill, context);
  const loaded = await invoke('load_skill', { id: 'config-review' });
  assert.match(loaded.value.body, /Check each configuration file separately/u);
  const schema = await invoke('read_skill_resource', { id: 'config-review', path: loaded.value.skill.outputSchema });
  const validate = new Ajv().compile(JSON.parse(schema.value.text));
  const findings = { setting: 'port', conflicts: ['3000', '8080'], locations: ['app.ini:1', 'app.ini:2'] };
  assert.equal(validate(findings), true, JSON.stringify(validate.errors));
  assert.equal(validate({ ...findings, locations: [] }), false);
  assert.equal(validate({ ...findings, setting: 42 }), false);
});

test('startup discovery bounds file bytes, aggregate resource reads and selected model metadata', async t => {
  const root = await temporary(t);
  const body = 'MARKER IN SKILL BODY';
  const names = Array.from({ length: 40 }, (_, index) => 'skill-' + index);
  for (const name of names) {
    const directory = join(root, name);
    await mkdir(directory);
    await writeFile(join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: ${'x'.repeat(500)}\n---\n${body}`);
  }
  const oversized = join(root, 'oversized');
  await mkdir(oversized);
  await writeFile(join(oversized, 'SKILL.md'), Buffer.alloc(49 * 1024, 'x'));
  const catalog = await discover(root);
  assert.deepEqual(catalog.diagnostics(), [{ source: 'user', skill: 'oversized', code: 'SKILL_LIMIT' }]);
  const selected = names.map(name => 'user:' + name);
  const index = catalog.promptIndex(availableTools, new Set(selected));
  assert.equal(JSON.parse(index.split('\n')[1]).length, 32);
  assert.doesNotMatch(index, /MARKER IN SKILL BODY/u);
  assert.ok(JSON.parse(index.split('\n')[1]).every(entry => entry.description.length === 300));

  const giant = await temporary(t);
  const bytes = Buffer.alloc(47 * 1024, 'x');
  for (const name of ['first', 'second']) {
    const resources = join(giant, name, 'references');
    await mkdir(resources, { recursive: true });
    await writeFile(join(giant, name, 'SKILL.md'), `---\nname: ${name}\ndescription: resource limit fixture\n---\nTest.`);
    for (let i = 0; i < 91; i++) await writeFile(join(resources, i + '.md'), bytes);
  }
  const limited = await discover(giant);
  assert.equal(limited.list().length, 1);
  assert.equal(limited.diagnostics().length, 1);
  assert.equal(limited.diagnostics()[0].code, 'SKILL_LIMIT');
});
