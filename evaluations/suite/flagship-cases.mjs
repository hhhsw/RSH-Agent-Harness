import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Schedule } from '../../packages/agent/dist/index.js';
import { SystemBStore } from '../../packages/memory/dist/index.js';
import { openResearch } from '../../packages/research-host/src/research.mjs';
import { readResearchCatalog } from './research.mjs';
import { researchOperations } from './research-operations.mjs';
import { calc, call, computeSource, decode, encode, flagshipTurn, read, sha256, stageInput, transient, value, write } from './flagship-runtime.mjs';

const comparison = 'compare_research_reports';
const skillRoot = fileURLToPath(new URL('../../skills/', import.meta.url));
const mcpFixture = fileURLToPath(new URL('../../tests/mcp/schedule-report-server.mjs', import.meta.url));
const fromPaper = p => ({ id: p.id, title: p.title, url: p.url, page: p.page, table: p.table,
  sha256: p.sha256, value: p.value, unit: p.unit, setting: p.setting });
const reportText = (label, score, setup = 'controlled protocol', dataset = 'Synthetic-1', split = 'holdout') => [
  '# ' + label, '',
  '| Metric | Value | Unit | Dataset | Dataset Version | Split | Setting |',
  '| --- | --- | --- | --- | --- | --- | --- |',
  '| Accuracy | ' + score + ' | % | ' + dataset + ' | 1 | ' + split + ' | ' + setup + ' |', '',
].join('\n');

const methods = (...names) => Object.fromEntries(names.map(name =>
  [name.replaceAll('-', '_'), researchOperations[name]]));
const store = (state, directory = join(state.directory, 'project-memory'), session) =>
  new SystemBStore({ directory, project: state.workspace, principal: 'local', ...(session && { session }) });
const project = memory => memory.project({ scopes: ['project'], budget: 1_000 }).entries
  .map(({ id, text, state, previousId, verification }) => ({ id, text, state, previousId, verification }));
const data = receipt => value(receipt).data;
const count = (turn, name, ok = true) => turn.receipts.filter(r => r.name === name && r.ok === ok).length;

async function literature(state) {
  const { papers, digest } = await readResearchCatalog();
  state.inputs = { catalogSha256: digest, papers: papers.map(fromPaper), boundary: 'PDF 定位来自本地目录。SDK 复核由目录生成的表格，保留原论文设置。' };
  await stageInput(state.workspace, 'catalog.json', { records: papers.map(fromPaper) });
  for (const [index, paper] of [[0, papers[1]], [1, papers[2]]]) {
    await writeFile(join(state.workspace, 'report-' + 'ab'[index] + '.md'),
      reportText(paper.title, paper.value, paper.setting, paper.dataset, 'unreported in catalog'));
  }
  const host = await openResearch(state.directory, state.workspace);
  try {
    const turn = await flagshipTurn(state, {
      label: 'review', prompt: state.goal, tools: ['read', 'write', 'load_skill', comparison], outputs: ['review.json'],
      skills: { skillRoots: [{ id: 'suite', path: skillRoot, trusted: true }], skillSelection: ['research-comparison'] },
      source: policy => [host.toolSource(policy)],
      *flow() {
        const catalog = decode(yield read('catalog.json'));
        value(yield call('load_skill', { id: 'research-comparison' }));
        const evaluated = value(yield call(comparison));
        const review = { readings: catalog.data.records, source: catalog.source,
          synthesis: {
            development: 'Matching Nets 使用带上下文的样本匹配。后续 ProtoNet 用类均值嵌入表示原型。',
            replication: 'P3 在其标准化设置中重实现 ProtoNet。实验设置不一致，只并列报告 P2 和 P3 的读数。',
            evidence: catalog.data.records.map(record => ({ id: record.id, page: record.page, table: record.table })),
          },
          verdict: evaluated.summary, checks: evaluated.taskStatus, claimIds: evaluated.claimIds,
          direction: null, boundary: 'P3 只采用 Ours 重实现读数。实验设置差异阻止效果排名。' };
        value(yield write('review.json', review));
        return review;
      },
    });
    const { comparisons, task, versions } = host.view();
    state.evidence.push({ task: task.result, versions, comparisons });
    state.memory = { actions: [], policy: '本场景只审阅证据。' };
    state.deliverable = turn.files['review.json'];
    const observed = state.deliverable.content;
    return {
      threeReadings: observed.readings.map(p => p.value).join(',') === '46.6,49.42,47.74',
      usedSkill: turn.events.some(event => event.type === 'skill_loaded'),
      checked: task.status === 'completed' && comparisons[0].comparison.outcome.kind === 'incomparable' && observed.direction === null,
      grounded: observed.claimIds.every(id => task.result.checks.some(check => check.refs.includes(id))) &&
        turn.approvals.length === 2 && observationsHaveSources(turn, observed.source),
    };
  } finally { host.close(); }
}

const observationsHaveSources = (turn, ...sources) => sources.every(source =>
  turn.receipts.some(r => r.name === 'read' && r.ok && r.value.path === source.path && r.value.sha256 === source.sha256));

async function experimentalDesign(state) {
  const design = { arms: [{ id: 'placebo', role: 'control', seed: 11, split: 'holdout' },
    { id: 'treatment', role: 'treatment', seed: 11, split: 'holdout' },
    { id: 'unpaired', role: 'treatment', seed: 12, split: 'holdout' }], outcome: 'latency' };
  const samples = { placebo: [12, 14, 16], treatment: [8, 10, 12], unpaired: [1, 2, 3] };
  state.inputs = { design, samples, boundary: '合成试验。组间差按协议限定到同种子、同划分的指标。' };
  await stageInput(state.workspace, 'design.json', design);
  await stageInput(state.workspace, 'observations.json', samples);
  const source = () => [computeSource(methods('pair-controls', 'compare-groups'))];
  const planned = await flagshipTurn(state, { label: 'protocol', prompt: '预注册组别和主要终点。', source,
    tools: ['read', 'pair_controls', 'write'], outputs: ['protocol.json'],
    *flow() {
      const layout = decode(yield read('design.json'));
      const treatments = data(yield calc('pair_controls', layout.data));
      const protocol = { treatments, outcome: layout.data.outcome, control: 'placebo', source: layout.source };
      value(yield write('protocol.json', protocol));
      return protocol;
    },
  });
  const analyzed = await flagshipTurn(state, { label: 'analyze', prompt: state.goal, source,
    tools: ['read', 'compare_groups', 'write'], outputs: ['analysis.json'],
    *flow() {
      const protocol = decode(yield read('protocol.json'));
      const observations = decode(yield read('observations.json'));
      const [arm] = protocol.data.treatments;
      const contrast = data(yield calc('compare_groups', { treatment: observations.data[arm], control: observations.data[protocol.data.control] }));
      const report = { arm, outcome: protocol.data.outcome, ...contrast, sources: [protocol.source, observations.source] };
      value(yield write('analysis.json', report));
      return report;
    },
  });
  state.evidence.push(...analyzed.answer.sources);
  state.memory = { actions: [], policy: '实验沿用磁盘上的已批准协议。' };
  state.deliverable = analyzed.files['analysis.json'];
  return { paired: analyzed.answer.arm === 'treatment' && analyzed.answer.outcome === 'latency',
    difference: analyzed.answer.difference === -4 && analyzed.answer.sizes.join(',') === '3,3',
    provenance: analyzed.answer.sources[0].sha256 === planned.files['protocol.json'].sha256 &&
      observationsHaveSources(analyzed, ...analyzed.answer.sources) };
}

async function ablation(state) {
  const batch = { version: 2, models: [{ id: 'A', full: 91, minus: 86 }, { id: 'B', full: 82, minus: 80 }] };
  state.inputs = { batch, boundary: '合成批次。首次处理 B 注入一次真实工具失败，恢复使用已写检查点。' };
  await stageInput(state.workspace, 'runs.json', batch);
  const source = () => [computeSource({
    recompute_ablation: ({ model, interrupted }) => {
      if (interrupted) transient();
      return { id: model.id, drop: model.full - model.minus };
    },
    recover_checkpoint: researchOperations['recover-checkpoint'],
  })];
  const shared = { session: 'ablation', tools: ['read', 'write', 'recompute_ablation', 'recover_checkpoint'], source };
  const first = await flagshipTurn(state, { ...shared, label: 'batch-one', prompt: '逐条复算并保存检查点。', outputs: ['checkpoint.json'],
    *flow() {
      const runs = decode(yield read('runs.json'));
      const a = value(yield calc('recompute_ablation', { model: runs.data.models[0], interrupted: false }));
      const fail = yield calc('recompute_ablation', { model: runs.data.models[1], interrupted: true });
      if (fail.ok) throw new Error('Expected interrupted work unit');
      const checkpoint = { version: runs.data.version, done: [a.id], values: [a], source: runs.source, error: fail.error.code };
      value(yield write('checkpoint.json', checkpoint));
      return checkpoint;
    },
  });
  const resumed = await flagshipTurn(state, { ...shared, label: 'batch-two', reopened: true, prompt: state.goal, outputs: ['ablation.json'],
    *flow() {
      const runs = decode(yield read('runs.json'));
      const checkpoint = decode(yield read('checkpoint.json'));
      if (checkpoint.data.source.sha256 !== runs.source.sha256) throw new Error('Input changed after checkpoint');
      const continuation = data(yield calc('recover_checkpoint', { planned: runs.data.models.map(m => m.id),
        checkpoint: checkpoint.data, version: runs.data.version }));
      const computed = [...checkpoint.data.values];
      for (const id of continuation.run) {
        computed.push(value(yield calc('recompute_ablation', { model: runs.data.models.find(m => m.id === id), interrupted: false })));
      }
      const report = { continuation, computed, sources: [runs.source, checkpoint.source] };
      value(yield write('ablation.json', report));
      return report;
    },
  });
  state.evidence.push(...resumed.answer.sources);
  state.memory = { actions: [], checkpoint: first.files['checkpoint.json'], resumed: resumed.reopened };
  state.deliverable = resumed.files['ablation.json'];
  return { interruption: count(first, 'recompute_ablation', false) === 1 && first.answer.error === 'FLAGSHIP_INTERRUPTION',
    selectiveRecovery: resumed.reopened && count(resumed, 'recompute_ablation') === 1 &&
      resumed.answer.continuation.skip.join(',') === 'A' && resumed.answer.continuation.run.join(',') === 'B',
    verifiedValues: resumed.answer.computed.map(row => row.id + ':' + row.drop).join(',') === 'A:5,B:2',
    lineage: resumed.answer.sources[1].sha256 === first.files['checkpoint.json'].sha256 &&
      observationsHaveSources(resumed, ...resumed.answer.sources) };
}

async function continuity(state) {
  const restrictions = { endpoint: 'macro recall', maxSamples: 24, owner: 'team-alpha' };
  state.inputs = { restrictions, proposedSamples: 28, boundary: '合成项目。用户批准跨会话保留项目限制。' };
  await stageInput(state.workspace, 'restrictions.json', restrictions);
  await stageInput(state.workspace, 'proposal.json', { samples: state.inputs.proposedSamples });
  const first = await flagshipTurn(state, { session: 'study-start', label: 'start', prompt: '登记项目约束并授权跨会话保存。',
    tools: ['read', 'write'], outputs: ['registration.json'],
    *flow() {
      const constraints = decode(yield read('restrictions.json'));
      value(yield write('registration.json', { ...constraints.data, source: constraints.source }));
      return constraints.data;
    },
  });
  const initial = store(state, undefined, first.session);
  let retained;
  try {
    const file = first.files['registration.json'];
    const source = { id: 'registration', version: file.sha256, text: JSON.stringify(first.answer) };
    retained = initial.record({ operation: 'retain-protocol', requestId: 'approve-project-retention', actor: 'suite-host',
      scope: 'project', candidate: { type: 'method', confidence: 'fact', sourceIds: [source.id], text: source.text }, sources: [source] });
  } finally { initial.close(); }
  const second = store(state, undefined, 'study-handoff');
  try {
    const source = () => [computeSource({ recall_project: () => project(second) })];
    const handoff = await flagshipTurn(state, { session: 'study-handoff', label: 'handoff', prompt: state.goal,
      tools: ['recall_project', 'read', 'write'], source, outputs: ['handoff.json'],
      *flow() {
        const [entry] = value(yield calc('recall_project', {}));
        const proposal = decode(yield read('proposal.json'));
        const saved = JSON.parse(entry.text);
        const report = { owner: saved.owner, endpoint: saved.endpoint, maxSamples: saved.maxSamples,
          proposed: proposal.data.samples, approvedByProtocol: proposal.data.samples <= saved.maxSamples,
          memoryId: entry.id, proposal: proposal.source };
        value(yield write('handoff.json', report));
        return report;
      },
    });
    state.evidence.push(handoff.answer.proposal, first.files['registration.json']);
    state.memory = { retained, visibility: project(second), beforeSession: first.session, afterSession: handoff.session };
    state.deliverable = handoff.files['handoff.json'];
    return { distinctSessions: first.session !== handoff.session, retained: retained.decision === 'committed',
      sameEntry: handoff.answer.memoryId === retained.entryId && count(handoff, 'recall_project') === 1,
      protocolGuard: handoff.answer.approvedByProtocol === false && handoff.answer.endpoint === 'macro recall' &&
        handoff.answer.maxSamples === 24 };
  } finally { second.close(); }
}

async function comparePhase(state, host, label, path, prior) {
  return flagshipTurn(state, { label, prompt: state.goal, tools: [comparison, 'write', 'read'],
    outputs: [path], source: policy => [host.toolSource(policy)],
    *flow() {
      const historic = prior ? decode(yield read(prior)) : null;
      const comparisonResult = value(yield call(comparison));
      const report = { ...comparisonResult, prior: historic?.source ?? null };
      value(yield write(path, report));
      return report;
    },
  });
}

function reviewFinding(memory, prefix, source, corrects) {
  const pending = memory.record({ operation: prefix + '-candidate', requestId: prefix + '-retain', scope: 'project', actor: 'suite-host',
    candidate: { type: 'finding', confidence: 'fact', text: source.text, sourceIds: [source.id], evidenceIds: [source.id], corrects },
    sources: [source] });
  const approved = memory.reviewPending({ operation: prefix + '-review', requestId: prefix + '-approve', scope: 'project',
    actor: 'suite-reviewer', pendingOperation: pending.operation, checkId: 'compare-conditions', decision: 'approve', evidence: [source] });
  return { pending, approved };
}

async function correction(state) {
  state.inputs = { control: 80.1, historical: 85.3, replacement: 77.4, boundary: '两期合成实验使用相同测量条件，换版使结论反转。' };
  await writeFile(join(state.workspace, 'report-a.md'), reportText('Control', 80.1));
  await writeFile(join(state.workspace, 'report-b.md'), reportText('Old treatment', 85.3));
  const host = await openResearch(state.directory, state.workspace);
  const memory = store(state, host.memoryDirectory);
  try {
    const before = await comparePhase(state, host, 'historical-study', 'historical.json');
    // 从仍有效的工作流证据中绑定来源，使用 System B 审核而非写入直通。
    const signal = new AbortController().signal;
    const beforeScope = await host.authorizeExtraction({ purpose: 'retain' }, signal);
    const old = reviewFinding(memory, 'initial', beforeScope.sources[0]);
    const starting = project(memory);
    await writeFile(join(state.workspace, 'report-b.md'), reportText('Replacement treatment', 77.4));
    await host.refresh(signal);
    const invalidated = memory.get('project', old.approved.entryId);
    const afterInvalidation = project(memory);
    const after = await comparePhase(state, host, 'revised-study', 'revised.json', 'historical.json');
    const afterScope = await host.authorizeExtraction({ purpose: 'retain' }, signal);
    const corrected = reviewFinding(memory, 'replacement', afterScope.sources[0], { id: invalidated.id, digest: invalidated.digest });
    const final = project(memory);
    const oldNow = memory.get('project', invalidated.id);
    const comparisonHistory = host.view().comparisons;
    state.evidence.push(...comparisonHistory);
    state.memory = { old, starting, invalidated, afterInvalidation, corrected, final, oldNow };
    state.deliverable = after.files['revised.json'];
    return { reversed: comparisonHistory.map(item => item.comparison.outcome.higher).join(',') === 'left,right',
      current: comparisonHistory[0].current && !comparisonHistory[1].current,
      retired: starting.some(entry => entry.id === old.approved.entryId) && invalidated.state === 'invalidated' && afterInvalidation.length === 0,
      corrected: corrected.pending.decision === 'pending' && corrected.approved.reason === 'correction' &&
        oldNow.state === 'superseded' && final.length === 1 && final[0].previousId === invalidated.id &&
        final[0].verification === 'supported',
      audit: after.answer.prior.sha256 === before.files['historical.json'].sha256 };
  } finally { memory.close(); host.close(); }
}

async function tracking(state) {
  const { papers } = await readResearchCatalog();
  const remote = join(state.directory, 'remote-catalog.json');
  const trace = join(state.directory, 'mcp.trace');
  const mcpName = 'mcp__tracker__report';
  const due = [1_800_000_000_000, 1_800_086_400_000];
  state.inputs = { releases: [papers.slice(0, 2).map(fromPaper), papers.map(fromPaper)], due,
    boundary: '本机 MCP 传输本地文献目录的两个期次，模拟追踪更新。' };
  const snapshots = [];
  for (const [index, release] of state.inputs.releases.entries()) {
    await writeFile(remote, encode(release));
    const before = index ? 'period-1.json' : null;
    const path = 'period-' + (index + 1) + '.json';
    let runs = 0;
    const schedule = new Schedule({ id: path, dueAt: due[index], async run({ signal }) {
      runs += 1;
      return flagshipTurn(state, { label: 'period-' + (index + 1), prompt: state.goal,
        tools: [mcpName, 'read', 'write'], outputs: [path], signal,
        mcp: { servers: [{ id: 'tracker', protocol: 'legacy', transport: 'stdio', command: process.execPath,
          args: [mcpFixture, remote, trace, 'available'], tools: ['report'], timeoutMs: 3_000 }] },
        *flow() {
          const older = before ? decode(yield read(before)) : null;
          const payload = value(yield call(mcpName, { report: 'experiment-b' }));
          const [block, extra] = payload.data.content;
          if (extra || block?.type !== 'text' || payload.provenance !== 'external MCP content') throw new Error('Unexpected MCP content');
          const records = JSON.parse(block.text);
          const known = new Set(older?.data.records.map(record => record.id));
          const additions = records.filter(record => !known.has(record.id));
          const snapshot = { records, added: additions.map(record => record.id),
            review: additions.map(record => ({ id: record.id, title: record.title,
              finding: record.value + ' ' + record.unit + '，' + record.setting, page: record.page, table: record.table })),
            remoteSha256: sha256(block.text), previous: older?.source ?? null };
          value(yield write(path, snapshot));
          return snapshot;
        },
      });
    } });
    const early = await schedule.tick(due[index] - 1);
    const earlyRuns = runs;
    const now = schedule.tick(due[index]);
    const concurrent = now === schedule.tick(due[index]);
    const completed = await now;
    if (completed.status !== 'completed') throw completed.cause ?? new Error(completed.status);
    snapshots.push({ early: early.status, earlyRuns, concurrent, final: completed.status, runs,
      replay: await schedule.tick(due[index] + 1) === completed, file: completed.value.files[path] });
  }
  const transport = (await readFile(trace, 'utf8')).trim().split('\n');
  state.evidence.push({ snapshots, transport });
  state.memory = { actions: [], retainedSnapshots: snapshots.map(item => item.file.path) };
  const [first, second] = snapshots;
  state.deliverable = second.file;
  return { scheduled: snapshots.every(item => item.early === 'pending' && item.earlyRuns === 0 && item.runs === 1 &&
    item.concurrent && item.replay), mcp: transport.filter(line => line === 'report:experiment-b').length === 2 &&
      state.turns.every(turn => count(turn, mcpName) === 1 && turn.protocol === '2025-11-25'),
    delta: second.file.content.added.join(',') === 'P3' && first.file.content.records.length === 2 &&
      second.file.content.records.length === 3,
    lineage: second.file.content.previous.sha256 === first.file.sha256 && snapshots.every((snapshot, index) =>
      snapshot.file.content.remoteSha256 === sha256(encode(state.inputs.releases[index]))) };
}

export const flagshipCases = [
  { id: 'F01', goal: '核对少样本分类论文原结果与后续重实现，形成有出处的综述。', run: literature,
    plan: ['整理真实论文目录', '加载比较技能并审批证据复核', '保留实验设置差异和复核回执'] },
  { id: 'F02', goal: '根据实验设计登记对照组，在观察数据中复算处理效应。', run: experimentalDesign,
    plan: ['批准对照与主要终点', '用协议约束统计数据', '保存效果和来源'] },
  { id: 'F03', goal: '复算两个模型的消融结果并在批处理中断后继续。', run: ablation,
    plan: ['逐模型复算', '保存已完成项和失败回执', '重新打开会话及检查点后只补算缺项'] },
  { id: 'F04', goal: '另开会话接手科研项目，应用之前登记的样本量和终点约束。', run: continuity,
    plan: ['登记项目约束', '保留已授权约束', '在新会话检索并核对新增计划'] },
  { id: 'F05', goal: '新实验反转旧实验结论后，修正已审核项目记忆。', run: correction,
    plan: ['核查并审核初始结论', '更新报告并失效旧证据', '核对新结论并进行记忆更正'] },
  { id: 'F06', goal: '按两期计划通过本机 MCP 追踪目录，交付带新增条目的综述。', run: tracking,
    plan: ['注册两期宿主调度', '审批并读取各期目录', '比较版本并保存更新'] },
];
