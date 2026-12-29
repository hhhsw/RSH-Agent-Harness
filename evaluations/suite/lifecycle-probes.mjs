import { mkdir, mkdtemp, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgent, LocalResearchEvidence, ResearchEvidenceStore } from '../../packages/agent/dist/index.js';
import { extractSystemBMemory, openSystemB, openWorkspaceMemory, trialMigrateSystemB } from '../../packages/memory/dist/index.js';
import { createWorkspacePolicy } from '../../packages/workspace/dist/index.js';

const scope = 'project';
const selected = { scopes: [scope] };
const source = { id: 'report', version: 'v1', text: 'Matched-cohort synthetic observations.' };
const secondary = { id: 'independent', version: 'v1', text: 'Independent instrumentation log.' };
const title = 'Calibration was performed with a reference cell.';
const signal = () => new AbortController().signal;
const envelope = operation => ({ scope, operation, actor: 'host', requestId: operation });

async function fixture(run) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rsh-lifecycle-')));
  const project = join(root, 'project');
  const directory = join(root, 'memory');
  const stores = [];
  try {
    await mkdir(project);
    const options = { directory, project, principal: 'researcher', session: 'session-1' };
    const open = async overrides => {
      const store = await openSystemB({ ...options, ...overrides });
      stores.push(store);
      return store;
    };
    const store = await open();
    const record = (operation, text, extra = {}, sources = [source]) => store.record({
      ...envelope(operation), sources,
      candidate: { type: 'method', confidence: 'fact', text, sourceIds: sources.map(item => item.id), ...extra },
    });
    const get = receipt => store.get(scope, receipt.entryId);
    const search = query => store.search({ ...selected, query }).entries;
    const projectMemory = input => store.project({ ...selected, ...input });
    const retire = (operation, id, version) => store.invalidateEvidence({ ...envelope(operation), evidenceId: id, version });
    const change = (operation, receipt, state) => store.transition({
      ...envelope(operation), id: receipt.entryId, expectedDigest: receipt.digest, state,
    });
    const verify = (receipt, outcome) => store.verify({
      ...envelope('check-' + outcome), id: receipt.entryId, expectedDigest: receipt.digest,
      checkId: 'reviewed-evidence', evidence: [{ id: source.id, version: source.version }], outcome,
    });
    return await run({ root, project, directory, store, options, open, record, get, search, projectMemory, retire, change, verify });
  } finally {
    try { for (const store of stores) store.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}

async function updateReport({ project }, rewrite) {
  const input = { leftPath: 'a.md', rightPath: 'b.md', metric: 'accuracy' };
  const markdown = value => [
    '# Primary experiment', '', '| Metric | Value | Unit | Dataset | Dataset Version | Split | Setting |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    '| Accuracy | ' + value + ' | % | Match | 1 | holdout | single trial |',
    '', '## Unrelated bibliography', 'Internal memo draft.', '',
  ].join('\n');
  await writeFile(join(project, 'a.md'), markdown('78.0'));
  const right = markdown('82.4');
  await writeFile(join(project, 'b.md'), right);
  const policy = await createWorkspacePolicy({ root: project });
  const store = new ResearchEvidenceStore(':memory:', policy.root);
  try {
    const research = new LocalResearchEvidence(policy, store);
    const first = await research.compareReports(input, signal());
    await writeFile(join(project, 'b.md'), rewrite(right));
    await research.refreshSources(signal());
    const oldRankingActive = Number(store.currentClaims().some(claim => claim.id === first.outcome.claimId));
    const reevaluated = await research.compareReports(input, signal());
    return [oldRankingActive, reevaluated.outcome.kind];
  } finally { store.close(); }
}

function hypothesis(record) {
  return record('hypothesis', 'A larger sample might improve recall under matched conditions.', {
    type: 'hypothesis', confidence: 'experimental', evidenceIds: [source.id],
  });
}

function correction(record, prior, sequence) {
  return record('correct-' + sequence, 'Reference cell calibration step ' + sequence, {
    corrects: { id: prior.entryId, digest: prior.digest },
  });
}

async function withFixedClock(run) {
  const now = Date.now;
  const epoch = now();
  try { return await run(days => { Date.now = () => epoch + days * 86_400_000; }); }
  finally { Date.now = now; }
}

export const lifecycleProbes = {
  async B01B({ project, directory, open }) {
    const agent = await createAgent({
      workspace: project, allowedTools: ['memory_extract'], env: {},
      model: { async complete() {
        return { finishReason: 'stop', text: 'Important finding: calibration drift exceeded the threshold.' };
      } },
      systemB: { directory, scopes: [scope], authorizeExtraction: () => ({ scope, sources: [source] }),
        extractionModel: { async complete() {
          return { finishReason: 'stop', text: '{"candidates":[{"type":"experiment","confidence":"fact","text":"Calibration drift exceeded the threshold.","sourceIds":["report"]}]}' };
        } } },
      interaction: { request: async () => ({ kind: 'approve', allowed: true }) },
    });
    try {
      const outcome = await agent.prompt('Report the prespecified calibration threshold check result.');
      if (outcome.status !== 'completed') throw new Error('fixture-turn-incomplete');
      const store = await open({ principal: 'local' });
      return [store.project(selected).entries.length];
    } finally { await agent.dispose(); }
  },
  async B04B({ store, projectMemory }) {
    const text = 'No improvement was observed at the prespecified threshold.';
    await extractSystemBMemory({
      store, model: { async complete() { return { finishReason: 'stop', text: JSON.stringify({
        candidates: [{ type: 'experiment', confidence: 'fact', text, sourceIds: [source.id] }],
      }) }; } },
      request: { id: 'negative-result', scope, purpose: 'retain', instruction: 'Preserve the negative result.',
        deadline: Date.now() + 2_000, sources: [{ ...source, text }] },
    });
    return projectMemory().entries.map(entry => entry.text);
  },
  B05A({ record, get }) {
    return [['hypothesis', 'The modified method may improve measured recall.'], ['experiment', 'This measured recall is 0.67.']]
      .map(([type, text]) => get(record(type, text, { type })))
      .map(entry => [entry?.type, entry?.confidence, entry?.verification]);
  },
  B05B({ record }) {
    return [['method', title], ['experiment', 'A matched cohort was tested twice.']]
      .map(([type, text]) => [type, record(type, text, { type }).decision]);
  },
  B05C({ record }) {
    return [['finding', 'Calibration drift was observed.'], ['limitation', 'Sampling outside the baseline range remains untested.']]
      .map(([type, text]) => [type, record(type, text, { type, evidenceIds: [source.id] }).decision]);
  },
  B06B({ record, get }) {
    const entry = get(record('inferred', 'Calibration may explain the observed drift.', { confidence: 'inferred' }));
    return [entry?.confidence, entry?.verification];
  },
  B06C({ record, get }) {
    const entry = get(record('experimental', 'The source is consistent with uncertain drift.', { confidence: 'experimental' }));
    return [entry?.confidence, entry?.verification];
  },
  B08B({ record, projectMemory }) {
    const first = record('equivalent-a', 'Apply the same calibration at every site.');
    const second = record('equivalent-b', 'Use identical calibration across all sites.');
    return [first.decision, second.decision, projectMemory().entries.length];
  },
  B08C({ record, projectMemory }) {
    const first = record('value-a', 'Observed change was 1.261 mV.');
    const second = record('value-b', 'Observed change was 1.262 mV.');
    return [first.decision, second.decision, projectMemory().entries.length];
  },
  B09B({ record, projectMemory }) {
    const args = { type: 'experiment', evidenceIds: [source.id] };
    const first = record('condition-a', 'Recall rose in site A.', args);
    const second = record('condition-b', 'Recall fell in site B.', args);
    return [first.decision, second.decision, projectMemory().entries.length];
  },
  B15C({ record, get, projectMemory }) {
    const first = record('baseline', title);
    const second = correction(record, first, 1);
    const third = correction(record, second, 2);
    return [get(first)?.nextId === second.entryId, get(second)?.nextId === third.entryId,
      get(third)?.previousId === second.entryId, projectMemory().entries.length];
  },
  B16B({ record, get, retire, projectMemory }) {
    const dataset = { id: 'cohort-dataset', version: 'v1', text: 'Cohort release one.' };
    const old = record('dataset-one', 'Release one contains 35 data records.', {}, [dataset]);
    retire('dataset-retire', dataset.id, 'v1');
    const current = record('dataset-two', 'Release two contains 48 data records.', {}, [{ ...dataset, version: 'v2' }]);
    return [get(old)?.state, get(current)?.state, projectMemory().entries.length];
  },
  B17C({ record, retire, projectMemory }) {
    record('from-withdrawn-study', 'Withdrawn citation describes a calibration drift.');
    const receipt = retire('withdraw-study', source.id);
    const rejected = record('late-version', 'Late record from withdrawn source.', {}, [{ ...source, version: 'v2' }]);
    return [receipt.affectedIds.length, projectMemory().entries.length, rejected.reason];
  },
  B18B(context) {
    return updateReport(context, text => text.replaceAll('\n', '\r\n'));
  },
  B18C(context) {
    return updateReport(context, text => text.replace('Internal memo draft.', 'Index updated independently.'));
  },
  B19A({ record, verify, get }) {
    const claim = hypothesis(record);
    const check = verify(claim, 'supported');
    return [check.decision, get(claim)?.verification];
  },
  B19B({ record, verify, get, projectMemory }) {
    const claim = hypothesis(record);
    const check = verify(claim, 'refuted');
    return [check.decision, get(claim)?.verification, projectMemory().entries.length];
  },
  B19C({ record, get, retire, projectMemory }) {
    const claim = hypothesis(record);
    retire('recheck', source.id, source.version);
    return [get(claim)?.verification, projectMemory().entries.length];
  },
  B20A({ record, retire, projectMemory }) {
    record('finding-a', 'Calibration changed after warming.');
    record('finding-b', 'The reference setting changed between runs.');
    record('independent', 'The recorded reference voltage is independent.', {}, [secondary]);
    const affected = retire('retire-shared', source.id, source.version);
    return [affected.affectedIds.length, projectMemory().entries.length];
  },
  B20B({ record, retire, projectMemory }) {
    record('multi-source', 'Two reports confirm the calibration boundary.', {}, [source, secondary]);
    const affected = retire('retire-other', secondary.id, secondary.version);
    return [affected.affectedIds.length, projectMemory().entries.length];
  },
  B21A({ record, change, get, projectMemory }) {
    const entry = record('enabled', title);
    const receipt = change('disabled', entry, 'disabled');
    return [receipt.decision, get(entry)?.state, projectMemory().entries.length];
  },
  B21B({ record, change, get, projectMemory }) {
    const entry = record('live', title);
    const receipt = change('deleted', entry, 'deleted');
    return [receipt.decision, get(entry)?.state, projectMemory().entries.length];
  },
  B21C({ record, change, search, projectMemory, store }) {
    const entry = record('before-delete', title);
    const receipt = change('delete-indexed', entry, 'deleted');
    return [search('Calibration').length, projectMemory().entries.length, store.receipt(scope, receipt.operation)?.reason];
  },
  B22A({ record, search }) {
    record('matched', 'Calibration uncertainty remains below threshold.');
    record('unmatched', 'Site locations were anonymized.');
    return [search('Calibration').length, search('vermilion').length];
  },
  B22B({ record, search }) {
    record('one', 'A cold archive stores raw files for independent analysis.');
    return [search('backup repository').length];
  },
  B22C({ record, search }) {
    record('prior-work', 'Resampling uses matched control cases.', {}, [{ ...source, task: 'prior-task' }]);
    const retrieved = search('Resampling');
    return [retrieved[0]?.sources[0]?.task, retrieved.length];
  },
  B23B({ record, search, projectMemory }) {
    return withFixedClock(set => {
      set(0);
      const low = record('low-access', 'alpha reference observation');
      const high = record('high-access', 'beta reference observation');
      search('beta');
      search('beta');
      const entries = projectMemory().entries;
      return [entries[0].id === high.entryId, entries[1].id === low.entryId];
    });
  },
  B23C({ record, projectMemory }) {
    return withFixedClock(set => {
      set(0);
      for (const confidence of ['inferred', 'experimental', 'fact']) record(confidence, 'Calibration finding ' + confidence, { confidence });
      return projectMemory().entries.map(entry => entry.confidence);
    });
  },
  B24A({ record, projectMemory }) {
    for (let index = 0; index < 25; index++) record('related-' + index, 'calibration band ' + index);
    const observed = projectMemory({ query: 'calibration', budget: 4_000 });
    return [observed.entries.length, observed.omitted.filter(item => item.reason === 'category-limit').length, observed.estimatedTokens <= 4_000];
  },
  B24B({ record, projectMemory }) {
    const unrelated = record('unrelated', 'This bibliography records conference locations.');
    const related = record('related', 'calibration threshold 17');
    const observed = projectMemory({ query: 'calibration', budget: 45 });
    return [observed.entries[0]?.id === related.entryId, observed.omitted.some(item => item.id === unrelated.entryId)];
  },
  B26A({ record, projectMemory }) {
    hypothesis(record);
    const { text } = projectMemory();
    return [text.includes('hypothesis; unverified'), text.includes('might improve recall under matched conditions')];
  },
  B26B({ record, projectMemory, verify }) {
    const receipt = record('rechecked', title, { evidenceIds: [source.id] });
    const check = verify(receipt, 'conflicted');
    const observed = projectMemory();
    return [check.decision === 'transitioned', observed.text.includes(title), observed.omitted[0]?.reason];
  },
  B26C({ record, projectMemory }) {
    record('condition', 'At the 80 mV reference voltage, allow one minute for stabilization.');
    const { text } = projectMemory();
    return [text.includes('80 mV'), text.includes('(sources: report@v1)')];
  },
  B27C({ projectMemory }) {
    const observed = projectMemory();
    return [observed.text, observed.entries.length, observed.degraded.length];
  },
  B29A({ record, store }) {
    const receipt = record('audited', title);
    const audit = store.audit(scope);
    return [audit.length, audit[0]?.reason, audit[0]?.operation === receipt.operation];
  },
  B29C({ record, get, store }) {
    const first = record('original', title);
    const next = correction(record, first, 1);
    const audit = store.audit(scope);
    return [get(first)?.nextId === next.entryId, get(next)?.previousId === first.entryId,
      audit[0]?.operation === first.operation, audit[1]?.reason === 'correction'];
  },
  async B31C({ record, directory, projectMemory, store }) {
    const receipt = record('lost-body', title);
    const [storage] = await readdir(directory);
    await unlink(join(directory, storage, 'entries', receipt.entryId + '.md'));
    const recovery = store.reconcile(scope);
    return [projectMemory().entries.length, recovery.degraded.includes(receipt.entryId + ':document'),
      store.receipt(scope, receipt.operation)?.decision === 'committed'];
  },
  async B32B({ root, project, options }) {
    const legacyDirectory = join(root, 'legacy');
    const trialDirectory = join(root, 'trial');
    const legacy = await openWorkspaceMemory({ workspace: project, principal: options.principal, directory: legacyDirectory });
    const before = await legacy.change({ kind: 'assumption', key: 'assumption-key', text: 'A wider sample might reduce bias.',
      source: 'synthetic working notes', expectedVersion: 0, operation: 'write-old' });
    const migrated = await trialMigrateSystemB({ legacyDirectory, trialDirectory, project, principal: options.principal, legacyFrozen: true });
    const target = await openSystemB({ ...options, directory: migrated.directory });
    try {
      const entries = target.project(selected).entries;
      return [entries.some(entry => entry.type === 'finding' || entry.verification === 'supported'),
        entries.some(entry => entry.type === 'hypothesis') && (await legacy.read()).version === before.version];
    } finally { target.close(); }
  },
};

export async function observeLifecycleProbe(id) {
  const observation = lifecycleProbes[id];
  if (!observation) throw new RangeError('缺少治理刺激执行器。');
  return fixture(observation);
}
