import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgent } from '../../packages/agent/dist/index.js';
import { createWorkspacePolicy } from '../../packages/workspace/dist/index.js';
import { createResearchToolSource, LocalResearchEvidence, ResearchEvidenceStore } from '../../packages/agent/dist/research/index.js';

const input = { leftPath: 'study-a.md', rightPath: 'study-b.md', metric: 'Accuracy' };
const header = '| Metric | Value | Unit | Dataset | Dataset Version | Split | Setting |';
const separator = '| --- | --- | --- | --- | --- | --- | --- |';
const row = (value, split = 'holdout') => `| Accuracy | ${value} | % | RSH-1 | 2026-01 | ${split} | single trial |`;
const report = (name, value, split) => [
  '# ' + name, '', '## Primary experiment', '', header, separator, row(value, split), '',
].join('\r\n');
const live = () => new AbortController().signal;

async function workspace(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ah-local-reports-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, input.leftPath), report('Experiment A', '80.10'));
  return root;
}

test('compare exact report rows, persist citations and recompute after changing one source', async t => {
  const root = await workspace(t);
  await writeFile(join(root, input.rightPath), report('Experiment B', '85.30'));
  const policy = await createWorkspacePolicy({ root });
  const store = new ResearchEvidenceStore(join(root, 'evidence.sqlite'), policy.root);
  t.after(() => store.close());
  const research = new LocalResearchEvidence(policy, store);
  const first = await research.compareReports(input, live());
  assert.equal(first.status, 'complete');
  assert.deepEqual(first.outcome, {
    kind: 'ranked', higher: 'right', difference: '5.20', unit: 'percentage points', claimId: first.claimIds[2],
  });
  const [a, b] = first.reports;
  assert.equal(a.citation.headerLine, 5);
  assert.equal(a.citation.headerQuote, header);
  assert.equal(a.citation.rowLine, 7);
  assert.equal(a.citation.tableHeading, 'Primary experiment');
  assert.equal(a.citation.quote, row('80.10'));
  assert.equal(a.measurement.value, '80.10');
  assert.equal(a.measurement.unit, '%');
  assert.ok(first.checks.every(check => check.status === 'passed'));
  assert.deepEqual((await research.compareReports(input, live())).claimIds, first.claimIds);
  store.trackDependency({ kind: 'memory', id: 'session:memory:ranking', claimIds: [first.outcome.claimId] });
  store.trackDependency({ kind: 'check', id: 'task:compare/a', claimIds: [a.claimId] });
  store.trackDependency({ kind: 'check', id: 'task:compare/b', claimIds: [b.claimId] });

  await writeFile(join(root, input.rightPath), report('Experiment B, revised', '85.30', 'cross-validation'));
  const refresh = await research.refreshSources(live());
  assert.deepEqual(new Set(refresh.invalidatedClaimIds), new Set([b.claimId, first.outcome.claimId]));
  assert.deepEqual(refresh.pendingDependencies.map(item => item.id), ['task:compare/b', 'session:memory:ranking']);
  assert.equal(store.getClaim(a.claimId).status, 'supported');
  assert.equal(store.getVersion(b.citation.version.id).text, report('Experiment B', '85.30'));

  const revised = await research.compareReports(input, live());
  assert.deepEqual(revised.outcome, {
    kind: 'incomparable', differences: ['split'], reason: 'conditions-differ', claimId: revised.claimIds[2],
  });
  assert.equal(revised.status, 'complete');
  assert.equal(revised.reports[1].citation.quote, row('85.30', 'cross-validation'));
  assert.equal(revised.reports[0].claimId, a.claimId);
  assert.notEqual(revised.reports[1].claimId, b.claimId);
  assert.deepEqual(new Set(store.currentClaims().map(claim => claim.id)), new Set(revised.claimIds));

  await writeFile(join(root, input.rightPath), report('Experiment B', '85.30'));
  const restored = await research.compareReports(input, live());
  assert.equal(restored.outcome.kind, 'ranked');
  assert.notEqual(restored.outcome.claimId, first.outcome.claimId);
  assert.equal(store.getClaim(first.outcome.claimId).status, 'pending-recheck');
});

// 左侧有真实可核验的数值，因此右侧失败不能让已核验的左侧引用随之丢失。
test('partial and blocked comparisons preserve verified rows and surface missing, ambiguous or invalid results', async t => {
  const root = await workspace(t);
  const policy = await createWorkspacePolicy({ root });
  const store = new ResearchEvidenceStore(':memory:', policy.root);
  t.after(() => store.close());
  const service = new LocalResearchEvidence(policy, store);
  const partial = await service.compareReports(input, live());
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.reports[1], { path: input.rightPath, status: 'unavailable', issue: 'missing' });
  assert.equal(partial.outcome.kind, 'unavailable');
  assert.deepEqual(partial.checks.map(check => check.status), ['passed', 'unknown', 'unknown']);
  assert.equal(partial.claimIds.length, 1);
  const fenced = '\x60\x60\x60markdown\n' + report('Embedded example', '100.0') + '\n\x60\x60\x60\n';
  await writeFile(join(root, input.rightPath), fenced + report('Report B', '101.5'));
  const invalid = await service.compareReports(input, live());
  assert.equal(invalid.reports[1].issue, 'invalid-measurement');
  assert.equal(invalid.checks[1].status, 'failed');
  await writeFile(join(root, input.rightPath), report('Report B', '85.00') + row('86.00'));
  assert.equal((await service.compareReports(input, live())).reports[1].issue, 'metric-ambiguous');
  await writeFile(join(root, input.rightPath), fenced + report('Report B', '80.100'));
  const tied = await service.compareReports(input, live());
  assert.equal(tied.outcome.kind, 'tie');
  const unlisted = await service.compareReports({ leftPath: 'unknown.md', rightPath: 'absent.md', metric: input.metric }, live());
  assert.equal(unlisted.status, 'blocked');
  assert.deepEqual(unlisted.claimIds, []);
  const abort = AbortSignal.abort();
  await assert.rejects(service.compareReports({ ...input, rightPath: 'aborted.md' }, abort), { name: 'AbortError' });
  assert.equal(store.currentVersion('aborted.md'), undefined);
  await rm(join(root, input.leftPath));
  await symlink(input.rightPath, join(root, input.leftPath));
  const refresh = await service.refreshSources(live());
  assert.ok(refresh.invalidatedClaimIds.includes(partial.claimIds[0]));
  assert.equal(store.currentVersion(input.leftPath).issue, 'unreadable');
  assert.deepEqual(store.currentClaims().filter(claim => claim.links.some(link => link.citation.version.path === input.leftPath)), []);
});

test('SDK tool registration enforces model allowlist, write approval and plan mode', async t => {
  const root = await workspace(t);
  await writeFile(join(root, input.rightPath), report('Experiment B', '85.30'));
  await writeFile(join(root, 'private.md'), report('Private report', '99.99'));
  let expected;
  for (const scenario of ['allow', 'deny', 'unlisted', 'plan']) {
    const toolResults = [];
    let asked = 0;
    let store;
    const agent = await createAgent({
      workspace: root,
      permissionMode: scenario === 'plan' ? 'plan' : 'manual',
      interaction: { request: async () => {
        asked += 1;
        return { kind: 'approve', allowed: scenario !== 'deny' };
      } },
      toolSources(policy) {
        store = new ResearchEvidenceStore(':memory:', policy.root);
        return [createResearchToolSource(new LocalResearchEvidence(policy, store), {
          allowedPaths: [input.leftPath, input.rightPath],
        })];
      },
      model: {
        async complete(request) {
          const received = request.messages.flatMap(message => message.content).filter(block => block.type === 'tool-result');
          if (!received.length) return {
            finishReason: 'tool-calls',
            calls: [{ callId: 'compare', name: 'compare_research_reports',
              arguments: scenario === 'unlisted' ? { ...input, rightPath: 'private.md' } : input }],
          };
          toolResults.push(...received);
          return { finishReason: 'stop', text: 'Comparison request handled.' };
        },
      },
    });
    try {
      await agent.prompt('Compare the explicitly listed experiments on accuracy.');
      const result = toolResults[0];
      assert.equal(result.ok, scenario === 'allow', scenario);
      assert.equal(asked, ['allow', 'deny'].includes(scenario) ? 1 : 0, scenario);
      if (scenario === 'allow') {
        assert.equal(result.value.outcome.kind, 'ranked');
        assert.equal(store.currentClaims().length, 3);
        expected = result.value.reports.map(item => item.citation.version.path);
      } else {
        const code = {
          deny: 'APPROVAL_DENIED', unlisted: 'RESEARCH_REPORT_NOT_AUTHORIZED', plan: 'PERMISSION_PLAN_READ_ONLY',
        }[scenario];
        assert.match(JSON.stringify(result), new RegExp(code, 'u'));
        assert.deepEqual(store.currentVersions(), []);
      }
    } finally {
      await agent.dispose();
      store.close();
    }
  }
  assert.deepEqual(expected, [input.leftPath, input.rightPath]);
});

// 只在真实正文行采信数值。引用行号来自原文件，即使先跳过隐藏块也不重新编号。
test('hidden Markdown tables cannot provide measurements and visible rows retain original line numbers', async t => {
  const root = await workspace(t);
  const hiddenTable = report('Template', '100.0');
  const hidden = [
    '<!-- First template', hiddenTable, '--> <!-- Second template', hiddenTable, '-->',
    '<pre class="example">', hiddenTable, '</pre>',
    '~~~markdown', hiddenTable, '~~~',
    hiddenTable.split('\r\n').map(line => '    ' + line).join('\n'), '',
  ].join('\n');
  await writeFile(join(root, input.rightPath), hidden);
  const policy = await createWorkspacePolicy({ root });
  const store = new ResearchEvidenceStore(':memory:', policy.root);
  t.after(() => store.close());
  const research = new LocalResearchEvidence(policy, store);
  const partial = await research.compareReports(input, live());
  assert.equal(partial.status, 'partial');
  assert.equal(partial.reports[1].issue, 'metric-missing');
  assert.equal(partial.outcome.kind, 'unavailable');
  await writeFile(join(root, input.rightPath), hidden + report('Actual report', '78.1'));
  const visible = await research.compareReports(input, live());
  assert.equal(visible.outcome.higher, 'left');
  assert.equal(visible.reports[1].citation.rowLine, hidden.split('\n').length + 6);
  assert.equal(visible.reports[1].citation.tableHeading, 'Primary experiment');
});
