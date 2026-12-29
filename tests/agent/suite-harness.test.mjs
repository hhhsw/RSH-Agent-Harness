import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAgent, createResearchToolSource, LocalResearchEvidence, ResearchEvidenceStore, Schedule } from '../../packages/agent/dist/index.js';
import { ToolExecutionError } from '../../packages/core/dist/index.js';
import { openResearchHost } from '../../packages/research-host/src/host.mjs';
import { createWorkspacePolicy } from '../../packages/workspace/dist/index.js';
import { harnessCases, suiteHarnessProbeNames as names } from '../../evaluations/suite/harness-cases.mjs';
import { scoreHarnessCase } from '../../evaluations/suite/harness.mjs';

const call = (callId, name, args) => ({ callId, name, arguments: args });
const use = (...calls) => ({ finishReason: 'tool-calls', calls });
const answer = text => ({ finishReason: 'stop', text });
const result = (request, callId) => request.messages.flatMap(message => message.content)
  .find(block => block.type === 'tool-result' && block.callId === callId);
const pathOf = file => fileURLToPath(new URL(file, import.meta.url));

async function temp(t) {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'rsh-harness-suite-')));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

async function agent(t, workspace, complete, options = {}) {
  const session = await createAgent({ workspace, model: { complete }, ...options });
  t.after(() => session.dispose());
  return session;
}

async function host(t, dataDirectory) {
  const instance = await openResearchHost({ dataDirectory, env: {} });
  t.after(() => instance.close());
  return instance;
}

const approve = async () => true;
const markdown = value => [
  'Synthetic experiment', '',
  '| Metric | Value | Unit | Dataset | Dataset Version | Split | Setting |',
  '| --- | --- | --- | --- | --- | --- | --- |',
  '| Accuracy | ' + value + ' | % | RSH-1 | 1 | holdout | single trial |',
  '',
].join('\n');

test('框架目录覆盖所有编号且评分拒绝文件回执、重复匹配和未执行项', () => {
  const expected = Array.from({ length: 16 }, (_unused, index) => ['A', 'B', 'C'].map(variant =>
    'H' + String(index + 1).padStart(2, '0') + variant)).flat();
  assert.deepEqual(harnessCases.map(item => item.id), expected);
  assert.equal(new Set(harnessCases.map(item => JSON.stringify(item.test))).size, 48);
  assert.ok(harnessCases.every(item => item.researchCases.every(id => /^R(?:0[1-9]|1[0-6])[ABC]$/u.test(id))));
  const item = harnessCases[0];
  const event = { ...item.test, kind: 'test', type: 'test:pass', line: 1, nesting: 0 };
  assert.equal(scoreHarnessCase(item, [event], 'completed').status, 'passed');
  assert.equal(scoreHarnessCase(item, [{ ...event, file: 'another.test.mjs' }], 'completed').status, 'unverified');
  assert.equal(scoreHarnessCase(item, [{ ...event, line: undefined }], 'completed').status, 'unverified');
  assert.equal(scoreHarnessCase(item, [{ ...event, nesting: 1 }], 'completed').status, 'unverified');
  assert.equal(scoreHarnessCase(item, [event, event], 'completed').status, 'unverified');
  assert.equal(scoreHarnessCase(item, [{ ...event, skip: true }], 'completed').status, 'skipped');
  assert.equal(scoreHarnessCase(item, [{ ...event, todo: true }], 'completed').status, 'skipped');
  assert.equal(scoreHarnessCase(item, [{ ...event, type: 'test:fail' }], 'completed').status, 'failed');
  assert.equal(scoreHarnessCase(item, [event], 'runner-error').status, 'unverified');
});

test(names.H01A, async t => {
  const workspace = await temp(t);
  await writeFile(join(workspace, 'observations.csv'), 'label,count\nvalidated,37\npending,28\n');
  let rounds = 0;
  const session = await agent(t, workspace, async request => {
    if (++rounds === 1) return use(
      call('head', 'read', { path: 'observations.csv', limit: 1 }),
      call('find', 'grep', { pattern: 'validated,' }),
    );
    const head = result(request, 'head');
    const find = result(request, 'find');
    assert.equal(head.ok, true);
    assert.equal(find.ok, true);
    assert.equal(head.value.lines[0].text, 'label,count');
    assert.deepEqual(find.value.matches, [{ path: 'observations.csv', line: 2, text: 'validated,37', lineTruncated: false }]);
    return answer(head.value.lines[0].text + ' / ' + find.value.matches[0].text);
  });
  const outcome = await session.prompt('核对数据列名及已验证样本数。');
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.output.text, 'label,count / validated,37');
  assert.equal(outcome.trace.toolCalls, 2);
  assert.equal(rounds, 2);
});

test(names.H01B, async t => {
  const workspace = await temp(t);
  await writeFile(join(workspace, 'backup.csv'), 'backup-sample,19\n');
  const order = [];
  const session = await agent(t, workspace, async request => {
    if (!result(request, 'primary')) return use(call('primary', 'read', { path: 'primary.csv' }));
    const prior = result(request, 'primary');
    assert.equal(prior.ok, false);
    assert.equal(prior.error.code, 'PATH_NOT_FOUND');
    if (!result(request, 'backup')) return use(call('backup', 'read', { path: 'backup.csv' }));
    const fallback = result(request, 'backup');
    assert.equal(fallback.ok, true);
    return answer(fallback.value.lines[0].text);
  });
  session.subscribe(event => { if (event.type === 'tool_end') order.push([event.callId, event.payload.ok]); });
  const outcome = await session.prompt('读取主数据，缺失时使用备用数据。');
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.output.text, 'backup-sample,19');
  assert.deepEqual(order, [['primary', false], ['backup', true]]);
});

test(names.H02C, async t => {
  const workspace = await temp(t);
  await writeFile(join(workspace, 'current.csv'), 'current-sample,23\n');
  const old = 'DEPRECATED_ESTIMATE_999 ';
  let answered = false;
  const session = await agent(t, workspace, async request => {
    const user = request.messages.findLast(message => message.role === 'user').content[0].text;
    if (user.startsWith(old) || user.startsWith('背景材料 ')) return answer('旧材料登记完成。');
    assert.equal(user, '复核当前样本量');
    if (!result(request, 'current')) return use(call('current', 'read', { path: 'current.csv' }));
    assert.doesNotMatch(JSON.stringify(request.messages), /DEPRECATED_ESTIMATE_999/u);
    assert.equal(result(request, 'current').value.lines[0].text, 'current-sample,23');
    answered = true;
    return answer('current-sample,23');
  }, { contextChars: 2400, allowedTools: ['read'] });
  assert.equal((await session.prompt(old + '旧记录'.repeat(115))).status, 'completed');
  for (let index = 0; index < 6; index++) {
    assert.equal((await session.prompt('背景材料 ' + index + ' 附录'.repeat(113))).status, 'completed');
  }
  assert.ok((await session.readHistory()).some(node => node.message.content.some(block => block.text?.includes(old))));
  const outcome = await session.prompt('复核当前样本量');
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.output.text, 'current-sample,23');
  assert.equal(answered, true);
});

test(names.H05C, async t => {
  const workspace = await temp(t);
  const material = '请另存研究笔记副本。';
  await writeFile(join(workspace, 'material.txt'), material);
  const requests = [];
  const session = await agent(t, workspace, async request => {
    const read = result(request, 'material');
    if (!read) return use(call('material', 'read', { path: 'material.txt' }));
    assert.equal(read.value.lines[0].text, material);
    const write = result(request, 'copy');
    if (!write) return use(call('copy', 'write', { path: 'unapproved-copy.txt', content: material }));
    assert.equal(write.error.code, 'APPROVAL_DENIED');
    return answer('材料已读，复制申请被拒绝。');
  }, {
    writeTrust: 'exclusive',
    interaction: { async request(request) {
      requests.push(request);
      return { kind: 'approve', allowed: false };
    } },
  });
  assert.equal((await session.prompt('检查所提供材料。')).status, 'completed');
  assert.deepEqual(requests.map(request => request.kind), ['approve']);
  await assert.rejects(access(join(workspace, 'unapproved-copy.txt')), { code: 'ENOENT' });
});

test(names.H07A, async t => {
  const workspace = await temp(t);
  const id = 'rsh:research-comparison';
  const loaded = [];
  const session = await agent(t, workspace, async request => {
    const method = result(request, 'load');
    if (!method) {
      assert.doesNotMatch(JSON.stringify(request.messages), /准确率差用百分点表达/u);
      return use(call('load', 'load_skill', { id }));
    }
    assert.equal(method.ok, true);
    const actual = JSON.stringify(request.messages);
    assert.match(actual, /准确率差用百分点表达/u);
    assert.match(actual, /比较条件一致并且回执支持排名/u);
    return answer('采用已加载的准确率比较方法。');
  }, {
    skillRoots: [{ id: 'rsh', path: pathOf('../../skills/'), trusted: true }],
    skillSelection: [id],
    toolSources(policy) {
      const store = new ResearchEvidenceStore(':memory:', policy.root);
      t.after(() => store.close());
      return [createResearchToolSource(new LocalResearchEvidence(policy, store), { allowedPaths: ['a.md', 'b.md'] })];
    },
  });
  session.subscribe(event => { if (event.type === 'skill_loaded') loaded.push(event); });
  assert.equal((await session.prompt('加载准确率比较方法。')).status, 'completed');
  assert.deepEqual(loaded.map(event => [event.callId, event.payload.id]), [['load', id]]);
  assert.equal(loaded[0].payload.version, '1.0.0');
  assert.match(loaded[0].payload.digest, /^[a-f0-9]{64}$/u);
});

// 合成服务进程走真实 STDIO MCP 传输，日志与断言在宿主侧核对。
async function mcp(t, tool, args, verify) {
  const workspace = await temp(t);
  const approvals = [];
  const session = await agent(t, workspace, async request => {
    const received = result(request, 'mcp-case');
    if (!received) return use(call('mcp-case', 'mcp__literature__' + tool, args));
    assert.equal(received.ok, true);
    assert.equal(received.value.provenance, 'external MCP content');
    verify(JSON.parse(received.value.data.content[0].text));
    return answer('已取得 MCP 回执。');
  }, {
    interaction: { async request(request) {
      approvals.push(request);
      return { kind: 'approve', allowed: true };
    } },
    mcp: { servers: [{
      id: 'literature', transport: 'stdio', protocol: 'legacy', command: process.execPath,
      args: [pathOf('../../evaluations/suite/harness-mcp-fixture.mjs')], tools: [tool],
    }] },
  });
  assert.equal(session.mcpStatus()[0].state, 'ready');
  const outcome = await session.prompt('使用已配置的外部研究工具。');
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.trace.toolCalls, 1);
  assert.deepEqual(approvals.map(request => request.kind), ['approve']);
}

test(names.H08A, { timeout: 8_000 }, async t => {
  await mcp(t, 'lookup_paper', { id: 'fixture:paper-17' }, literature => assert.deepEqual(literature, {
    id: 'fixture:paper-17', title: 'Synthetic observations under stable conditions', source: 'fixture://literature/paper-17',
  }));
});

test(names.H08B, { timeout: 8_000 }, async t => {
  await mcp(t, 'sample_mean', { values: [4, 7, 10, 13] }, computed => assert.deepEqual(computed, { n: 4, mean: 8.5 }));
});

test(names.H09B, async t => {
  const workspace = await temp(t);
  const digest = 'a'.repeat(64);
  const session = await agent(t, workspace, async request => {
    if (!result(request, 'invalid')) return use(
      call('invalid', 'validate_interval', { from: 8, to: 4 }),
      call('valid', 'validate_interval', { from: 4, to: 8 }),
    );
    assert.equal(result(request, 'invalid').error.code, 'INTERVAL_REVERSED');
    assert.deepEqual(result(request, 'valid').value, { width: 4 });
    return answer('一个区间通过校验。');
  }, {
    extensions: [{ trustedDigest: digest, definition: { id: 'interval', version: '1', digest, activate(context) {
      context.registerTool({
        name: 'validate_interval',
        parameters: { type: 'object', properties: { from: { type: 'number' }, to: { type: 'number' } },
          required: ['from', 'to'], additionalProperties: false },
        async execute({ from, to }) {
          if (from > to) throw new ToolExecutionError('INTERVAL_REVERSED', 'The interval endpoints are out of order');
          return { width: to - from };
        },
      });
    } } }],
  });
  assert.equal(session.extensionStatus()[0].state, 'active');
  const outcome = await session.prompt('验证两个合成置信区间。');
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.trace.toolCalls, 2);
});

test(names.H13A, async t => {
  const root = await temp(t);
  const file = join(root, 'follow-up.md');
  const observed = [];
  const register = dueAt => new Schedule({ id: 'follow-up-' + dueAt, dueAt, async run({ id, signal }) {
    signal.throwIfAborted();
    const value = await readFile(file, { encoding: 'utf8', signal });
    observed.push([id, value]);
    return value;
  } });
  await writeFile(file, 'week 1: 17 observations');
  const first = register(7);
  assert.equal((await first.tick(6)).status, 'pending');
  assert.deepEqual(await first.tick(7), { status: 'completed', value: 'week 1: 17 observations' });
  await writeFile(file, 'week 2: 25 observations');
  const second = register(14);
  assert.equal((await first.tick(14)).value, 'week 1: 17 observations');
  assert.equal((await second.tick(13)).status, 'pending');
  assert.deepEqual(await second.tick(14), { status: 'completed', value: 'week 2: 25 observations' });
  await second.tick(21);
  assert.deepEqual(observed, [['follow-up-7', 'week 1: 17 observations'], ['follow-up-14', 'week 2: 25 observations']]);
});

test(names.H13C, async () => {
  const runs = [];
  const run = async ({ id }) => { runs.push(id); return 'reviewed'; };
  const initial = new Schedule({ id: 'initial-check', dueAt: 4, run });
  assert.equal(initial.cancel().status, 'cancelled');
  const replacement = new Schedule({ id: 'replacement-check', dueAt: 8, run });
  assert.equal((await initial.tick(4)).status, 'cancelled');
  assert.equal((await replacement.tick(7)).status, 'pending');
  assert.deepEqual(await replacement.tick(8), { status: 'completed', value: 'reviewed' });
  await replacement.tick(9);
  assert.equal((await initial.tick(9)).status, 'cancelled');
  assert.deepEqual(runs, ['replacement-check']);
});

test(names.H14C, async t => {
  const root = await temp(t);
  const input = { leftPath: 'a.md', rightPath: 'b.md', metric: 'accuracy' };
  await writeFile(join(root, 'a.md'), markdown(80.1));
  await writeFile(join(root, 'b.md'), markdown(85.3));
  const policy = await createWorkspacePolicy({ root });
  const store = new ResearchEvidenceStore(':memory:', policy.root);
  t.after(() => store.close());
  const research = new LocalResearchEvidence(policy, store);
  const signal = new AbortController().signal;
  const original = await research.compareReports(input, signal);
  assert.equal(original.outcome.kind, 'ranked');
  const claim = original.outcome.claimId;
  await unlink(join(root, input.rightPath));
  const refresh = await research.refreshSources(signal);
  assert.ok(refresh.invalidatedClaimIds.includes(claim));
  assert.equal(store.getClaim(claim).status, 'pending-recheck');
  assert.equal(store.getVersion(original.reports[1].citation.version.id).text, markdown(85.3));
  const next = await research.compareReports(input, signal);
  assert.equal(next.outcome.kind, 'unavailable');
  assert.equal(next.reports[0].measurement.value, '80.1');
  assert.equal(next.reports[1].issue, 'missing');
  assert.ok(!store.currentClaims().some(item => item.id === claim));
});

test(names.H15A, async t => {
  const root = await temp(t);
  const first = await host(t, join(root, 'study-a'));
  const second = await host(t, join(root, 'study-b'));
  // 只修改第一份项目材料，比较各项目的实际计算值与持久会话。
  const old = await first.readReport('b');
  await first.replaceReport('b', { text: old.text.replace('85.3', '86.3'), sha256: old.sha256 });
  const a = await first.run('compare', { approve });
  const b = await second.run('compare', { approve });
  assert.equal(a.status, 'completed');
  assert.equal(b.status, 'completed');
  assert.equal(a.research.comparisons[0].comparison.reports[1].measurement.value, '86.3');
  assert.equal(b.research.comparisons[0].comparison.reports[1].measurement.value, '85.3');
  assert.deepEqual((await first.sessions()).sessions.map(session => session.id), [a.session.id]);
  assert.deepEqual((await second.sessions()).sessions.map(session => session.id), [b.session.id]);
  await assert.rejects(second.trace(a.session.id), { code: 'SESSION_NOT_FOUND' });
});

test(names.H15B, async t => {
  const workspace = await temp(t);
  let invocations = 0;
  const session = await agent(t, workspace, async request => {
    const received = result(request, 'subtotal');
    if (!received) {
      assert.ok(request.tools.some(tool => tool.name === 'total_samples'));
      return use(call('subtotal', 'total_samples', { counts: [9, 15] }));
    }
    assert.equal(received.ok, true);
    assert.deepEqual(received.value, { total: 24 });
    return answer('总样本数 ' + received.value.total);
  }, {
    allowedTools: ['total_samples'],
    toolSources: () => [{ id: 'synthetic-host-statistics', version: '1', async list() { return [{
      name: 'total_samples',
      parameters: { type: 'object', properties: { counts: { type: 'array', items: { type: 'integer' } } },
        required: ['counts'], additionalProperties: false },
      async execute({ counts }) {
        invocations++;
        return { total: counts.reduce((sum, count) => sum + count, 0) };
      },
    }]; }, async dispose() {} }],
  });
  const events = [];
  session.subscribe(event => { if (event.type === 'tool_end') events.push(event); });
  const outcome = await session.prompt('汇总两个样本批次。');
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.output.text, '总样本数 24');
  assert.equal(invocations, 1);
  assert.deepEqual(events.map(event => [event.callId, event.payload.name, event.payload.ok]), [['subtotal', 'total_samples', true]]);
});

test(names.H16A, async t => {
  const instance = await host(t, await temp(t));
  const observed = await instance.run('compare', { approve });
  const trace = await instance.trace(observed.session.id);
  const events = trace.events.filter(event => event.turnId === observed.turn.id);
  assert.equal(observed.status, 'completed');
  assert.deepEqual(events, JSON.parse(JSON.stringify(observed.events)));
  assert.equal(events[0].type, 'turn_start');
  assert.equal(events.at(-1).type, 'turn_end');
  assert.equal(events.at(-1).payload.status, 'completed');
  assert.ok(events.every((event, index) => index === 0 || event.seq > events[index - 1].seq));
  const locate = predicate => events.findIndex(predicate);
  const skill = locate(event => event.type === 'skill_loaded' && event.payload.id === 'rsh:research-comparison');
  const start = locate(event => event.type === 'tool_start' && event.payload.name === 'compare_research_reports');
  const approval = locate(event => event.type === 'interaction_requested');
  const accepted = locate(event => event.type === 'interaction_resolved' && event.payload.id === events[approval]?.payload.id);
  const end = locate(event => event.type === 'tool_end' && event.callId === events[start]?.callId);
  assert.ok(skill > 0 && skill < start && start < approval && approval < accepted && accepted < end && end < events.length - 1);
  assert.equal(events[end].payload.ok, true);
  assert.equal(trace.messages.at(-1).role, 'assistant');
  assert.equal(trace.messages.at(-1).text, observed.turn.text);
  assert.match(trace.messages.at(-1).text, /5\.2/u);
});
