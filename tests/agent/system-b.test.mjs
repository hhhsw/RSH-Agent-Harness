import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createAgent } from '../../packages/agent/dist/index.js';
import { digestOf, openSystemB } from '../../packages/memory/dist/index.js';

const recall = 'A larger sample may improve recall';
const approved = async () => ({ kind: 'approve', allowed: true });
const reply = (text = 'Done.') => ({ finishReason: 'stop', text });
const extract = (purpose = 'remember', sourceIds) => ({
  finishReason: 'tool-calls', calls: [{
    callId: 'extract', name: 'memory_extract', arguments: { purpose, ...(sourceIds && { sourceIds }) },
  }],
});

async function fixture(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'ah-system-b-sdk-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, 'workspace');
  await mkdir(workspace);
  const systemB = { directory: join(directory, 'memory') };
  const options = { workspace, systemB, allowedTools: ['memory_extract'] };
  return {
    workspace, systemB, storageDirectory: join(directory, 'sessions'),
    async agent(overrides) {
      const agent = await createAgent({ ...options, ...overrides });
      t.after(() => agent.dispose());
      return agent;
    },
  };
}

function hypothesis(request, text = recall) {
  assert.deepEqual(request.tools, []);
  assert.deepEqual(request.messages.map(message => message.role), ['system', 'user']);
  const body = JSON.parse(request.messages[1].content[0].text);
  return reply(JSON.stringify({ candidates: [
    { type: 'hypothesis', confidence: 'experimental', sourceIds: [body.sources[0].id], text },
  ] }));
}

function material(request) {
  return request.messages.flatMap(message => message.content)
    .find(block => block.type === 'text' && block.text.includes('[source: system-b-memory]'))?.text ?? '';
}

test('only a requested and approved extraction stores a hypothesis and a new session can recall it', async t => {
  const f = await fixture(t);
  let dispatches = 0;
  let approvals = 0;
  let rounds = 0;
  const first = await f.agent({
    interaction: { request: async () => { approvals++; return approved(); } },
    systemB: { ...f.systemB, extractionModel: { async complete(request) { dispatches++; return hypothesis(request); } } },
    model: { async complete(request) {
      assert.deepEqual(request.tools.map(tool => tool.name), ['memory_extract']);
      return ++rounds === 2 ? extract() : reply();
    } },
  });
  const notices = [];
  first.subscribe(event => { if (event.type === 'memory_extraction') notices.push(event); });
  await first.prompt('How many samples are in this ephemeral question?');
  assert.equal(dispatches, 0);
  await first.prompt('Please remember my hypothesis: ' + recall);
  assert.equal(dispatches, 1);
  assert.equal(approvals, 1);
  assert.deepEqual(notices.map(event => event.payload.status), ['requested', 'dispatched', 'completed']);
  const settlement = notices[2].payload;
  assert.equal(settlement.id, notices[0].payload.id);
  const [receipt] = settlement.receipts;
  assert.equal(receipt.decision, 'committed');
  assert.deepEqual(await first.systemBReceipt('project', receipt.operation), receipt);
  assert.ok((await first.readHistory()).some(node => node.nodeId === receipt.sources[0].id));
  await first.dispose();
  const requests = [];
  const second = await f.agent({ model: { async complete(request) { requests.push(request); return reply(); } } });
  await second.prompt('What hypothesis was recorded about improving recall?');
  assert.match(material(requests[0]), /A larger sample may improve recall/u);
  assert.match(material(requests[0]), /"type":"hypothesis".*"verification":"unverified"/u);
  assert.deepEqual(second.getSnapshot().memory.projection.selected, [receipt.entryId]);
});

test('Plan, denied approval, and unauthorized candidate references leave memory empty', async t => {
  for (const scenario of ['plan', 'deny', 'outside-source', 'forged-verification', 'empty']) {
    await t.test(scenario, async child => {
      const f = await fixture(child);
      let round = 0;
      let approvals = 0;
      let children = 0;
      const agent = await f.agent({
        permissionMode: scenario === 'plan' ? 'plan' : 'manual',
        interaction: { request: async () => { approvals++; return { kind: 'approve', allowed: scenario !== 'deny' }; } },
        systemB: { ...f.systemB, extractionModel: { async complete(request) {
          children++;
          assert.deepEqual(request.tools, []);
          if (scenario === 'empty') return reply('{"candidates":[]}');
          const body = JSON.parse(hypothesis(request).text);
          if (scenario === 'outside-source') body.candidates[0].sourceIds = ['unauthorized'];
          else body.candidates[0].verification = 'supported';
          return reply(JSON.stringify(body));
        } } },
        model: { async complete() { return round++ ? reply() : extract(); } },
      });
      await agent.prompt('Remember this hypothesis.');
      assert.equal(approvals, scenario === 'plan' ? 0 : 1);
      assert.equal(children, ['plan', 'deny'].includes(scenario) ? 0 : 1);
      const store = await openSystemB({ ...f.systemB, project: f.workspace, principal: 'local' });
      child.after(() => store.close());
      assert.deepEqual(store.audit('project'), []);
    });
  }
});

test('timed-out and cancelled extraction replies cannot publish memory after the turn', { timeout: 5000 }, async t => {
  for (const trigger of ['timeout', 'cancel']) {
    await t.test(trigger, async child => {
      const f = await fixture(child);
      const entered = Promise.withResolvers();
      const finish = Promise.withResolvers();
      let round = 0;
      const agent = await f.agent({
        interaction: { request: approved },
        systemB: { ...f.systemB, timeoutMs: trigger === 'timeout' ? 35 : 2_000,
          extractionModel: { async complete(request) { entered.resolve(request); return finish.promise; } } },
        model: { async complete() { return round++ ? reply() : extract(); } },
      });
      const pending = agent.prompt('Remember this hypothetical result.');
      const request = await entered.promise;
      if (trigger === 'cancel') await agent.abort();
      await pending;
      assert.equal(agent.getSnapshot().memory.extraction.status, trigger === 'cancel' ? 'cancelled' : 'timed-out');
      finish.resolve(hypothesis(request));
      const store = await openSystemB({ ...f.systemB, project: f.workspace, principal: 'local' });
      child.after(() => store.close());
      assert.deepEqual(store.audit('project'), []);
    });
  }
});

test('host scoped sources are branch isolated and evidence refresh precedes each projection', async t => {
  const f = await fixture(t);
  const observed = [];
  const approvedSource = { id: 'report/table', version: 'v1', text: 'Initial report from the approved source.' };
  let writeRequest = true;
  let invalidate = false;
  const agent = await f.agent({
    storage: 'local', storageDirectory: f.storageDirectory,
    interaction: { request: approved },
    systemB: {
      ...f.systemB,
      async authorizeExtraction(proposal) {
        assert.equal(proposal.sessionId, agent.id);
        assert.equal(proposal.branchId, 'main');
        assert.deepEqual(proposal.sourceIds, [approvedSource.id]);
        return { scope: 'session', sources: [approvedSource] };
      },
      extractionModel: { async complete(request) {
        const body = JSON.parse(request.messages[1].content[0].text);
        assert.deepEqual(body.sources, [approvedSource]);
        return hypothesis(request);
      } },
      async beforeProjection(origin) {
        if (!invalidate) return;
        const store = await openSystemB({ ...f.systemB, project: f.workspace, principal: 'local',
          session: origin.sessionId, branch: origin.branchId });
        try {
          store.invalidateEvidence({
            operation: 'retire-report', requestId: 'report-replaced', actor: 'host', scope: 'session',
            evidenceId: approvedSource.id, version: approvedSource.version,
          });
        } finally { store.close(); }
      },
    },
    model: { async complete(request) {
      observed.push(material(request));
      if (writeRequest) {
        writeRequest = false;
        return extract('retain', [approvedSource.id]);
      }
      return reply();
    } },
  });
  await agent.fork('alternate');
  await agent.checkoutBranch('main');
  await agent.prompt('Decide whether to retain the report.');
  assert.match(observed.at(-1), /A larger sample may improve recall/u);
  await agent.checkoutBranch('alternate');
  await agent.prompt('Check the other branch.');
  assert.equal(observed.at(-1), '');
  await agent.checkoutBranch('main');
  invalidate = true;
  await agent.prompt('Reload the replaced report.');
  assert.equal(observed.at(-1), '');
  assert.deepEqual(agent.getSnapshot().memory.projection.selected, []);
});

test('projection yields to current user budget and a failed evidence refresh degrades without stale injection', async t => {
  const f = await fixture(t);
  const store = await openSystemB({ ...f.systemB, project: f.workspace, principal: 'local' });
  t.after(() => store.close());
  const receipt = store.record({ operation: 'initial', requestId: 'host-seed', actor: 'host', scope: 'project',
    sources: [{ id: 'report', version: 'v1', text: 'Approved research excerpt.' }],
    candidate: { type: 'hypothesis', confidence: 'experimental', sourceIds: ['report'], text: recall } });
  let failRefresh = false;
  const seen = [];
  const agent = await f.agent({
    contextChars: 850, allowedTools: [], rolePrompt: 'Review only the supplied research constraints.',
    systemB: { ...f.systemB, beforeProjection: () => { if (failRefresh) throw new Error('refresh unavailable'); } },
    model: { async complete(request) { seen.push(request); return reply(); } },
  });
  const user = 'Explicit constraint: preserve the comparison boundary. ' + 'Material '.repeat(20);
  await agent.prompt(user);
  assert.ok(seen[0].messages.some(message => message.content.some(block => block.text === user)));
  assert.equal(material(seen[0]), '');
  assert.ok(agent.getSnapshot().memory.projection.omitted.some(item => item.id === receipt.entryId && item.reason === 'token-budget'));
  failRefresh = true;
  await agent.prompt('New question.');
  assert.deepEqual(agent.getSnapshot().memory.projection.degraded, ['evidence-refresh-failed']);
  assert.equal(material(seen.at(-1)), '');
});

// 压缩记录继续指向原始材料，独立的保留动作仍须等到宿主批准才能提取。
test('compaction pins original sources without extracting and a reopened session can retain them', async t => {
  const f = await fixture(t);
  let extractNext = false;
  let pinnedId;
  let dispatched = 0;
  const original = 'Original qualifier: the sample may change the outcome.';
  const options = {
    storage: 'local', storageDirectory: f.storageDirectory, sessionId: 'compaction-test',
    interaction: { request: approved },
    systemB: { ...f.systemB,
      async authorizeExtraction(proposal) {
        const pinned = proposal.retentionSources.find(item => item.id === pinnedId);
        assert.equal(pinned.text, original);
        return { scope: 'project', sources: [pinned] };
      },
      extractionModel: { async complete(request) { dispatched++; return hypothesis(request); } },
    },
    model: { async complete(request) {
      if (request.messages[0]?.content[0]?.text?.includes('working summary of an ongoing agent conversation')) {
        return reply('Preserve the stated research constraint.');
      }
      if (extractNext) {
        extractNext = false;
        assert.match(material(request), new RegExp(pinnedId, 'u'));
        return extract('retain', [pinnedId]);
      }
      return reply();
    } },
  };
  const agent = await f.agent(options);
  agent.subscribe(event => {
    if (event.type === 'memory_retention') pinnedId = event.payload.sourceIds[0];
  });
  await agent.prompt(original);
  await agent.prompt('Open a new task.');
  await agent.compactContext();
  assert.equal(dispatched, 0);
  assert.ok(pinnedId);
  await agent.dispose();
  const reopened = await f.agent({ ...options, resumeOnly: true });
  extractNext = true;
  await reopened.prompt('Keep the original qualifier.');
  assert.equal(dispatched, 1);
  assert.equal(reopened.getSnapshot().memory.extraction.receipts[0].sources[0].id, pinnedId);
});

test('an approved explicit correction supersedes only the host-authorized entry version', async t => {
  const f = await fixture(t);
  const store = await openSystemB({ ...f.systemB, project: f.workspace, principal: 'local' });
  t.after(() => store.close());
  const prior = store.record({ operation: 'prior', requestId: 'host-seed', actor: 'host', scope: 'project',
    sources: [{ id: 'report', version: 'v1', text: 'Approved research excerpt.' }],
    candidate: { type: 'hypothesis', confidence: 'experimental', sourceIds: ['report'], text: recall } });
  const corrected = 'A larger sample may improve precision under matched conditions';
  let round = 0;
  const observed = [];
  const agent = await f.agent({
    interaction: { request: approved },
    systemB: { ...f.systemB,
      authorizeExtraction(proposal) {
        return { scope: 'project', sources: proposal.turnSources, corrects: { id: prior.entryId, digest: prior.digest } };
      },
      extractionModel: { async complete(request) {
        const draft = JSON.parse(hypothesis(request, corrected).text);
        draft.candidates[0].corrects = JSON.parse(request.messages[1].content[0].text).corrects;
        return reply(JSON.stringify(draft));
      } },
    },
    model: { async complete(request) {
      observed.push(material(request));
      return round++ ? reply() : extract('correct');
    } },
  });
  await agent.prompt('Correct the remembered hypothesis: ' + corrected);
  const [receipt] = agent.getSnapshot().memory.extraction.receipts;
  assert.equal(receipt.decision, 'committed');
  assert.equal(store.get('project', prior.entryId).state, 'superseded');
  assert.match(observed.at(-1), /may improve precision under matched conditions/u);
  assert.doesNotMatch(observed.at(-1), /may improve recall/u);
});

test('System B rejects overlapping and aliased roots at startup without creating directories', async t => {
  const f = await fixture(t);
  const base = dirname(f.workspace);
  const child = join(f.workspace, 'memory-data');
  const workspaceAlias = join(base, 'workspace-alias');
  const outside = join(base, 'outside');
  const outsideAlias = join(base, 'outside-alias');
  const danglingAlias = join(base, 'dangling-alias');
  await mkdir(outside);
  await symlink(f.workspace, workspaceAlias, 'dir');
  await symlink(outside, outsideAlias, 'dir');
  await symlink(join(f.workspace, 'dangling-target'), danglingAlias, 'dir');
  const badRoots = [
    child, f.workspace, base, join(workspaceAlias, 'typo'), join(outsideAlias, 'typo'), join(danglingAlias, 'typo'),
  ];
  for (const directory of badRoots) {
    await assert.rejects(createAgent({
      workspace: f.workspace, systemB: { directory },
      model: { async complete() { assert.fail('Invalid storage must prevent the session from starting'); } },
    }), /canonical directory separate from the workspace/u);
    await assert.rejects(openSystemB({ directory, project: f.workspace, principal: 'local' }), /project directory|alias|ENOENT/u);
  }
  for (const path of [child, join(f.workspace, 'typo'), join(outside, 'typo'), join(f.workspace, 'dangling-target')]) {
    await assert.rejects(stat(path), { code: 'ENOENT' });
  }
});

test('another branch cannot read, list or grep private System B files through real workspace tools', async t => {
  const f = await fixture(t);
  const secret = 'Needle visible only in the owning branch memory files.';
  const requests = [];
  let next;
  const agent = await f.agent({
    allowedTools: ['memory_extract', 'read', 'ls', 'grep'],
    storage: 'local', storageDirectory: f.storageDirectory,
    interaction: { request: approved },
    systemB: { ...f.systemB, authorizeExtraction: proposal => ({ scope: 'session', sources: proposal.turnSources }),
      extractionModel: { async complete(request) { return hypothesis(request, secret); } } },
    model: { async complete(request) {
      requests.push(request);
      const action = next;
      next = undefined;
      return action ?? reply();
    } },
  });
  await agent.fork('alternate');
  await agent.checkoutBranch('main');
  next = extract();
  await agent.prompt('Record the following private hypothesis: ' + secret);
  const [receipt] = agent.getSnapshot().memory.extraction.receipts;
  assert.equal(receipt.decision, 'committed');
  const entry = receipt.entryId + '.md';
  const scopes = await readdir(f.systemB.directory);
  const containing = (await Promise.all(scopes.map(async scope => {
    const files = await readdir(join(f.systemB.directory, scope, 'entries'));
    return files.includes(entry) ? [scope] : [];
  }))).flat();
  assert.equal(containing.length, 1);
  const [scopeDirectory] = containing;
  const external = join(f.systemB.directory, scopeDirectory, 'entries', entry);
  await symlink(f.systemB.directory, join(f.workspace, 'memory-data'), 'dir');
  await agent.checkoutBranch('alternate');
  requests.length = 0;
  const call = (callId, name, args) => ({ callId, name, arguments: args });
  next = { finishReason: 'tool-calls', calls: [
    call('absolute', 'read', { path: external }),
    call('alias', 'read', { path: join('memory-data', scopeDirectory, 'entries', entry) }),
    call('alias-list', 'ls', { path: 'memory-data' }),
    call('alias-grep', 'grep', { path: 'memory-data', pattern: 'Needle' }),
    call('workspace-grep', 'grep', { path: '.', pattern: 'Needle' }),
  ] };
  await agent.prompt('Inspect storage using the available workspace tools.');
  const results = requests.at(-1).messages.flatMap(message => message.content).filter(block => block.type === 'tool-result');
  assert.deepEqual(results.slice(0, 4).map(block => [block.callId, block.error.code]), [
    ['absolute', 'PATH_OUTSIDE_ROOT'], ['alias', 'PATH_UNSAFE'], ['alias-list', 'PATH_UNSAFE'], ['alias-grep', 'PATH_UNSAFE'],
  ]);
  assert.equal(results[4].ok, true);
  assert.doesNotMatch(JSON.stringify(requests), /Needle visible only in the owning branch/u);
});

async function liveReport(t) {
  const f = await fixture(t);
  const path = join(f.workspace, 'report.md');
  const sourceVersions = [];
  await writeFile(path, 'Version one suggests an improvement.');
  return {
    ...f, sourceVersions,
    replace: () => writeFile(path, 'Version two qualifies the earlier observation.'),
    async authorizeExtraction() {
      const text = await readFile(path, 'utf8');
      const version = digestOf(text);
      sourceVersions.push(version);
      return { scope: 'project', sources: [{ id: 'report', version, text }] };
    },
    async assertEmpty() {
      const store = await openSystemB({ ...f.systemB, project: f.workspace, principal: 'local' });
      try { assert.deepEqual(store.audit('project'), []); }
      finally { store.close(); }
    },
  };
}

test('a report changed while approval is pending never reaches the extraction model', { timeout: 5000 }, async t => {
  const f = await liveReport(t);
  const requested = Promise.withResolvers();
  const approval = Promise.withResolvers();
  let children = 0;
  let rounds = 0;
  const agent = await f.agent({
    interaction: { request() { requested.resolve(); return approval.promise; } },
    systemB: { ...f.systemB, authorizeExtraction: f.authorizeExtraction, extractionModel: { async complete(request) {
      children++;
      return hypothesis(request);
    } } },
    model: { async complete() { return rounds++ ? reply() : extract('retain'); } },
  });
  const running = agent.prompt('Keep the checked report.');
  await requested.promise;
  await f.replace();
  approval.resolve(await approved());
  await running;
  assert.equal(children, 0);
  assert.equal(f.sourceVersions.length, 2);
  assert.notEqual(f.sourceVersions[0], f.sourceVersions[1]);
  assert.equal(agent.getSnapshot().memory.extraction.status, 'invalid');
  assert.deepEqual(agent.getSnapshot().memory.extraction.receipts, []);
  await f.assertEmpty();
});

// 换源发生在子模型已经拿到输入之后，验证交付前的第二次版本检查。
test('a report changed during extraction is rechecked before candidate delivery', { timeout: 5000 }, async t => {
  const f = await liveReport(t);
  const dispatched = Promise.withResolvers();
  const extracted = Promise.withResolvers();
  let rounds = 0;
  const agent = await f.agent({
    interaction: { request: approved },
    systemB: { ...f.systemB, authorizeExtraction: f.authorizeExtraction, extractionModel: { async complete(request) {
      dispatched.resolve(request);
      return extracted.promise;
    } } },
    model: { async complete() { return rounds++ ? reply() : extract('retain'); } },
  });
  const running = agent.prompt('Keep the checked report.');
  const request = await dispatched.promise;
  assert.match(request.messages[1].content[0].text, /Version one/u);
  await f.replace();
  extracted.resolve(hypothesis(request));
  await running;
  assert.equal(f.sourceVersions.length, 3);
  assert.equal(f.sourceVersions[0], f.sourceVersions[1]);
  assert.notEqual(f.sourceVersions[1], f.sourceVersions[2]);
  assert.equal(agent.getSnapshot().memory.extraction.status, 'invalid');
  assert.deepEqual(agent.getSnapshot().memory.extraction.receipts, []);
  await f.assertEmpty();
});
