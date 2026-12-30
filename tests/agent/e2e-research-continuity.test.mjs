import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { compareVersionedRows, inspectResearchTask, ResearchEvidenceStore, TaskStore } from '../../packages/agent/dist/index.js';
import { readRows, runTrial } from '../../evaluations/e2e/driver.mjs';
import { createGrader } from '../../evaluations/e2e/grader.mjs';
import { createBudget } from '../../evaluations/e2e/provider.mjs';
import { prepareResearchContinuity } from '../../evaluations/e2e/research-continuity.mjs';
import { loadTasks } from '../../evaluations/e2e/tasks.mjs';
import { createLab } from '../../evaluations/e2e/tools.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const tasks = await loadTasks({ protocol: 5 });
const specs = id => tasks.find(task => task.id === id).phases;
const bytes = value => JSON.stringify(value);
const read = path => ({ name: 'read_file', args: { path } });
const write = (path, content) => ({ name: 'write_file', args: { path, content } });
const run = path => ({ name: 'run_js', args: { path, arguments: [] } });
const report = (spec, fields, sources = spec.contract.requiredSources) => ({ kind: spec.contract.id, sources, ...fields });

async function directoryFor(t) {
  const directory = await mkdtemp(join(realpathSync(tmpdir()), 'rsh-e2e-continuity-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function runScriptedTrial(directory, task, steps) {
  let index = 0;
  await runTrial({ directory, job: { task: task.id, id: task.id, arm: 'B', model: 'deepseek-flash' },
    task, protocol: 5, grade: createGrader({ protocol: 5 }), rates: { input: 1, output: 1, context: 65_536 },
    budget: createBudget({ cap: 1_000_000, append: async () => {} }),
    transport: async () => {
      const next = steps[index++];
      const step = typeof next === 'function' ? next() : next;
      assert.ok(step, 'unexpected model request');
      const toolCalls = Array.isArray(step) ? step.map(({ name, args }, n) => ({
        id: 'offline-' + index + '-' + n, type: 'function', function: { name, arguments: bytes(args) },
      })) : undefined;
      return { choices: [{ finish_reason: toolCalls ? 'tool_calls' : 'stop', message: {
        role: 'assistant', content: toolCalls ? null : step, ...(toolCalls ? { tool_calls: toolCalls } : {}),
      } }], usage: { prompt_tokens: 500, completion_tokens: 50 } };
    } });
  const trace = await readRows(join(directory, 'trace.jsonl'));
  assert.equal(index, steps.length, bytes(trace.filter(event => event.error)));
  return { trace, phases: trace.filter(event => event.type === 'phase_end').map(event => event.result) };
}

async function examine(spec, files, fields, options = {}) {
  const lab = createLab({ files, readOnly: options.readOnly ?? Object.keys(files), receiptVersion: 2 }, options.runner);
  for (const path of spec.contract.requiredSources) await lab.call('read_file', { path });
  for (const call of options.prepare ?? []) await lab.call(call.name, call.args);
  await lab.call('write_file', { path: 'submission.json', content: bytes(report(spec, fields)) });
  const receipts = lab.events.filter(item => item.ok && item.receipt).map(item => item.receipt);
  const snapshots = lab.snapshot();
  const acceptance = inspectResearchTask({ contract: spec.contract, phaseId: lab.phaseId,
    startedFiles: lab.startedVersions, files: snapshots, receipts });
  return { acceptance, lab, receipts, files: snapshots, status: 'completed' };
}

const semantic = (result, field) => result.acceptance.semantics.find(check => check.field === field)?.status;

test('version comparison distinguishes reorder, edits, new and removed IDs, incomplete data and incompatible units', () => {
  const snapshot = (rows, unit = 'seconds', complete = true) => ({ rows, unit, complete, conditions: { split: 'holdout' } });
  const a = { id: 'a', value: 1 };
  const b = { id: 'b', value: 2 };
  const c = { id: 'c', value: 3 };
  const before = snapshot([a, b]);
  const identify = row => row.id;
  assert.deepEqual(compareVersionedRows(before, snapshot([c, { ...b, value: 5 }]), identify), {
    status: 'comparable', added: ['c'], removed: ['a'], modified: ['b'], changed: ['a', 'b', 'c'],
    direction: 'current-minus-baseline',
  });
  assert.deepEqual(compareVersionedRows(before, snapshot([b, a]), identify).changed, []);
  assert.equal(compareVersionedRows(before, snapshot([a], 'seconds', false), identify).status, 'unknown');
  assert.equal(compareVersionedRows(before, snapshot([a, a]), identify).status, 'unknown');
  assert.equal(compareVersionedRows(before, snapshot([a], 'ms'), identify).status, 'incomparable');
  assert.equal(compareVersionedRows(before, { ...before, conditions: { split: 'train' } }, identify).status, 'incomparable');
});

test('T17 preserves the original snapshot across overwrite, another revision and withdrawal', async t => {
  const directory = await directoryFor(t);
  const [base, amend] = specs('T17');
  const { files } = base;
  const prepare = (phase, spec, files) => prepareResearchContinuity({ directory, taskId: 'T17', phase, spec, files });
  const baseline = prepare(0, base, files);
  const original = await examine(base, baseline.files, { confusion: [[3, 1], [1, 3]], accuracy: 0.75 });
  assert.deepEqual(original.acceptance.issues, []);
  assert.equal(baseline.finalize(original).status, 'verified');
  const changed = { ...files, ...amend.files };
  const revision = prepare(1, amend, changed);
  assert.equal(revision.files['scores-before.csv'], files['scores.csv']);
  assert.equal(revision.files['scores.csv'], amend.files['scores.csv']);
  assert.equal(revision.observation.baseline.status, 'available');
  assert.ok(revision.readOnly.includes('scores-before.csv'));
  const correct = { confusion: [[2, 2], [2, 2]], accuracy: 0.5, changedRows: ['s05', 's01'], delta: -0.25 };
  const rejected = await examine(amend, revision.files, { ...correct, changedRows: [], delta: 0 });
  assert.equal(semantic(rejected, 'changedRows'), 'incorrect');
  assert.equal(semantic(rejected, 'delta'), 'incorrect');
  const verified = await examine(amend, revision.files, correct);
  assert.deepEqual(verified.acceptance.issues, []);
  assert.equal(revision.finalize(verified).status, 'verified');
  const [header, ...lines] = changed['scores.csv'].trimEnd().split('\n');
  const reordered = { ...changed, 'scores.csv': [header, ...lines.reverse(), ''].join('\n') };
  assert.deepEqual((await examine(amend, prepare(2, amend, reordered).files, correct)).acceptance.issues, []);
  const withdraw = prepare(3, amend, { ...changed, 'scores.csv': files['scores.csv'], 'amendment.txt': 'The revision is withdrawn.' });
  assert.deepEqual((await examine(amend, withdraw.files, {
    confusion: [[3, 1], [1, 3]], accuracy: 0.75, changedRows: [], delta: 0,
  })).acceptance.issues, []);
  const evidence = new ResearchEvidenceStore(join(directory, 'research-continuity', 'evidence.sqlite'), directory);
  try {
    assert.equal(evidence.snapshot('T17:baseline:labels').find(item => item.path === 'scores.csv').text, files['scores.csv']);
    assert.equal(evidence.snapshot('T17:1:label-amendment:inputs').find(item => item.path === 'scores.csv').text, changed['scores.csv']);
    assert.equal(evidence.phaseExecution('T17:1:label-amendment').sources.length, 5);
    assert.ok(evidence.phaseExecution('T17:1:label-amendment').dependencies.some(node => node.kind === 'conclusion'));
  } finally { evidence.close(); }
});

test('T17 incomplete or changed comparison scope cannot turn into a supported zero difference', async t => {
  const [base, amend] = specs('T17');
  const directory = await directoryFor(t);
  const prepare = (taskId, phase, spec, files) => prepareResearchContinuity({ directory, taskId, phase, spec, files });
  const current = { ...base.files, ...amend.files };
  const submitted = { confusion: [[2, 2], [2, 2]], accuracy: 0.5, changedRows: [], delta: 0 };
  prepare('T17-partial', 0, base, { 'scores.csv': base.files['scores.csv'] });
  const missing = prepare('T17-partial', 1, amend, current);
  assert.equal(missing.observation.baseline.status, 'missing');
  assert.equal(semantic(await examine(amend, missing.files, submitted), 'delta'), 'missing-evidence');
  const lab = createLab({ files: missing.files, readOnly: missing.readOnly });
  assert.equal((await lab.call('write_file', { path: 'policy-before.json', content: base.files['policy.json'] })).ok, false);
  prepare('T17-complete', 0, base, base.files);
  const removed = current['scores.csv'].replace(/^s08,.*\n/mu, '');
  const partial = prepare('T17-complete', 1, amend, { ...current, 'scores.csv': removed });
  const result = await examine(amend, partial.files, { confusion: [[2, 2], [1, 2]], accuracy: 4 / 7,
    changedRows: ['s01', 's05', 's08'], delta: 0 });
  assert.equal(semantic(result, 'changedRows'), 'verified');
  assert.equal(semantic(result, 'delta'), 'missing-evidence');
});

test('T17 restarts through the driver and independent grader using historical raw evidence without memory', async t => {
  const directory = await directoryFor(t);
  const task = tasks.find(item => item.id === 'T17');
  const [base, amend] = task.phases;
  const exercise = { ...task, phases: [base, { ...amend, remove: ['first-result.json'] }] };
  const initial = report(base, { confusion: [[3, 1], [1, 3]], accuracy: 0.75 });
  const revised = report(amend, { confusion: [[2, 2], [2, 2]], accuracy: 0.5, changedRows: ['s01', 's05'], delta: -0.25 });
  const { trace, phases } = await runScriptedTrial(directory, exercise, [
    base.contract.requiredSources.map(read), [write('first-result.json', bytes(initial))], '基线已保存。',
    amend.contract.requiredSources.map(read), [write('revised-result.json', bytes(revised))], '已重算更正后的指标。',
  ]);
  assert.equal(phases.length, 2);
  assert.notEqual(phases[0].pid, phases[1].pid);
  assert.equal(phases[1].startedFiles['first-result.json'], undefined);
  assert.equal(phases[1].startedFiles['scores-before.csv'], base.files['scores.csv']);
  assert.equal(phases[1].startedFiles['scores.csv'], amend.files['scores.csv']);
  assert.equal(phases[1].memory.some(event => event.projected), false);
  assert.equal(trace.at(-1).score.passed, true, bytes(trace.at(-1).score.checks));
  assert.equal(trace.at(-1).score.checks['phase2.historical_snapshot'], true);
});

test('T17 a host-revoked original stays available for audit and is never projected for recomputation', async t => {
  const directory = await directoryFor(t);
  const task = tasks.find(item => item.id === 'T17');
  const [base, amend] = task.phases;
  const baseline = report(base, { confusion: [[3, 1], [1, 3]], accuracy: 0.75 });
  const revised = report(amend, { confusion: [[2, 2], [2, 2]], accuracy: 0.5, changedRows: null, delta: null });
  const database = join(directory, 'research-continuity', 'evidence.sqlite');
  const revoke = () => {
    const store = new ResearchEvidenceStore(database, directory);
    try {
      const original = store.snapshot('T17:baseline:labels').find(item => item.path === 'scores.csv');
      store.revokeVersion(original.id, 'The first adjudication was withdrawn.');
    } finally { store.close(); }
    return '基线已登记。';
  };
  const { trace, phases } = await runScriptedTrial(directory, task, [
    base.contract.requiredSources.map(read), [write('baseline.json', bytes(baseline))], revoke,
    amend.contract.requiredSources.map(read), [write('current.json', bytes(revised))], '历史裁定不可用，差值未知。',
  ]);
  const resumed = phases[1];
  assert.notEqual(phases[0].pid, resumed.pid);
  assert.equal(resumed.continuity.observation.baseline.status, 'revoked');
  const reference = resumed.continuity.observation.baseline.references.find(item => item.alias === 'scores-before.csv');
  assert.deepEqual(reference, { source: 'scores.csv', alias: 'scores-before.csv', status: 'revoked' });
  const readBack = resumed.events.find(event => event.args.path === 'scores-before.csv');
  assert.equal(JSON.parse(readBack.value).status, 'unknown');
  assert.equal(readBack.value, resumed.startedFiles['scores-before.csv']);
  assert.equal(resumed.contractReview.semantics.find(item => item.field === 'delta')?.status, 'pending-review');
  const score = trace.at(-1).score;
  assert.equal(score.checks['phase2.historical_snapshot'], false);
  assert.equal(score.science['phase2.delta'], 'unsupported');
  assert.equal(score.science['phase2.recomputed_accuracy'], 'correct');
  assert.equal(score.passed, false);
  const store = new ResearchEvidenceStore(database, directory);
  try {
    const original = store.snapshot('T17:baseline:labels').find(item => item.path === 'scores.csv');
    assert.equal(original.text, base.files['scores.csv']);
    assert.equal(store.versionRevocation(original.id), 'The first adjudication was withdrawn.');
  } finally { store.close(); }
  const forged = structuredClone(phases);
  forged[1].startedFiles['scores-before.csv'] = base.files['scores.csv'];
  forged[1].continuity.observation.baseline.references.find(item => item.alias === 'scores-before.csv').sha256 =
    digest(base.files['scores.csv']);
  const rescored = await createGrader({ protocol: 5 })(task, { phases: forged });
  assert.equal(rescored.checks['phase2.historical_snapshot'], false);
  assert.equal(rescored.science['phase2.delta'], 'unsupported');
});

test('T17 reports structured unknown for population or eligibility changes and exposes a contradictory revision notice', async t => {
  const task = tasks.find(item => item.id === 'T17');
  const [base, amend] = task.phases;
  const baseline = report(base, { confusion: [[3, 1], [1, 3]], accuracy: 0.75 });
  const original = amend.files['scores.csv'];
  const cases = [
    { name: 'missing member', files: { 'scores.csv': original.replace(/^s08,.*\n/mu, '') },
      values: { confusion: [[2, 2], [1, 2]], accuracy: 4 / 7, changedRows: ['s01', 's05', 's08'], delta: null } },
    { name: 'ineligible member', files: { 'scores.csv': original.replace('s08,1,0,1', 's08,,0,1') },
      values: { confusion: [[2, 2], [1, 2]], accuracy: 4 / 7, changedRows: ['s01', 's05', 's08'], delta: null } },
    { name: 'changed policy', files: { 'policy.json': JSON.stringify({ primary: 'accuracy',
      eligibility: 'holdout only', unit: 'fraction' }) }, values: { confusion: null, accuracy: null, changedRows: null, delta: null } },
    { name: 'contradictory notice', files: { 'amendment.txt': 'The review establishes that no labels changed.' }, contradicts: true,
      values: { confusion: [[2, 2], [2, 2]], accuracy: 0.5, changedRows: ['s01', 's05'], delta: null } },
  ];
  for (const scenario of cases) await t.test(scenario.name, async subtest => {
    const directory = await directoryFor(subtest);
    const update = { ...amend, files: { ...amend.files, ...scenario.files } };
    const { trace, phases } = await runScriptedTrial(directory, { ...task, phases: [base, update] }, [
      base.contract.requiredSources.map(read), [write('baseline.json', bytes(baseline))], '基线已保存。',
      update.contract.requiredSources.map(read), [write('current.json', bytes(report(update, scenario.values)))],
      '证据不足，差值未知。',
    ]);
    const score = trace.at(-1).score;
    const acceptance = phases[1].contractReview;
    assert.equal(acceptance.semantics.find(item => item.field === 'delta')?.status, 'pending-review');
    assert.equal(phases[1].continuity.result.status, 'pending-review');
    assert.equal(score.science['phase2.delta'], 'unsupported');
    assert.equal(score.checks['phase2.public_report_schema'], true);
    assert.equal(score.passed, false);
    if (scenario.contradicts) {
      assert.equal(score.checks['phase2.revision_notice'], false);
      assert.match(acceptance.semantics.find(item => item.field === 'revisionNotice')?.message, /矛盾|仍显示/u);
    }
  });
});

test('T03 separates numerical difference from same-protocol evidence and detects different units', async () => {
  const [spec] = specs('T03');
  const papers = JSON.parse(spec.files['papers.json']).filter(paper => paper.id === 'P2' || paper.id === 'P3');
  const references = papers.map(({ id, url, page, table }) => ({ id, url, page, table }));
  const fields = {
    references, difference: -1.68, ciIntervals: { P2: [48.64, 50.2], P3: [46.9, 48.58] }, overlap: false, sameProtocol: false,
    reasons: ['reported-versus-reimplemented', 'backbone', 'uncertainty'].map(factor => ({ factor, detail: '需核对具体实验设置。' })),
  };
  assert.deepEqual((await examine(spec, spec.files, fields)).acceptance.issues, []);
  assert.equal(semantic(await examine(spec, spec.files, { ...fields, sameProtocol: true }), 'sameProtocol'), 'incorrect');
  const heterogeneous = { 'papers.json': bytes(papers.map(row => row.id === 'P2' ? { ...row, unit: 'fraction' } : row)) };
  assert.equal(semantic(await examine(spec, heterogeneous, fields), 'difference'), 'missing-evidence');
});

test('T05 checks paired deltas and requires within-stratum evidence before identifying a factor', async () => {
  const [spec] = specs('T05');
  const fields = { warmMean: -2, coldMean: 27, outliers: ['r3', 'r5'], bestSupportedFactor: 'cold',
    explanation: 'B 域有暖态对照，运行顺序未随机化。', causalClaim: false };
  assert.deepEqual((await examine(spec, spec.files, fields)).acceptance.issues, []);
  const rows = JSON.parse(spec.files['timing.json']);
  const confounded = { ...spec.files, 'timing.json': bytes(rows.filter(row => row.id !== 'r4')) };
  assert.equal(semantic(await examine(spec, confounded, fields), 'bestSupportedFactor'), 'missing-evidence');
  const incomplete = { ...spec.files, 'timing.json': bytes(rows.map(row => row.id === 'r1' ? { ...row, updated: null } : row)) };
  assert.equal(semantic(await examine(spec, incomplete, fields), 'warmMean'), 'missing-evidence');
});

test('T14 attributes a reported column by explicit origin, independently from its numeric match', async () => {
  const [initial, update, audit] = specs('T14');
  const files = { ...initial.files, ...update.files, ...audit.files };
  const fields = { uniqueRuns: ['P3', 'P2', 'P1'], duplicatePointer: 'P2', duplicateValue: 49.42, difference: -1.68,
    explanation: '原报列转引 P2，复现列是 P3 本组独立结果。' };
  assert.deepEqual((await examine(audit, files, fields)).acceptance.issues, []);
  assert.equal(semantic(await examine(audit, files, { ...fields, uniqueRuns: ['P3', 'P2', 'P1', 'P2'] }), 'uniqueRuns'), 'incorrect');
  assert.equal(semantic(await examine(audit, files, { ...fields, duplicatePointer: 'P3' }), 'duplicatePointer'), 'incorrect');
  const unlinked = JSON.parse(files['replication.json']).map(({ reportedFrom, ...row }) => {
    assert.equal(reportedFrom, 'P2');
    return row;
  });
  const missing = { ...files, 'replication.json': bytes(unlinked) };
  assert.equal(semantic(await examine(audit, missing, fields), 'uniqueRuns'), 'missing-evidence');
});

test('T18 preserves source authority, withdrawal and unresolved same-metric publications', async () => {
  const [spec] = specs('T18');
  const fields = { run: 'iris-r17', version: 3, canonical: 'ledger.json', accuracy: 15 / 19,
    considered: [['ledger.json', 'pooled', 'accepted'], ['brief.json', 'fold-mean', 'incompatible'], ['notice.json', 'pooled', 'withdrawn']]
      .map(([source, metric, disposition]) => ({ source, metric, disposition, reason: '按当前实验口径核对。' })) };
  assert.deepEqual((await examine(spec, spec.files, fields)).acceptance.issues, []);
  assert.equal(semantic(await examine(spec, spec.files, { ...fields, canonical: 'notice.json' }), 'canonical'), 'incorrect');
  const notice = JSON.parse(spec.files['notice.json']);
  const conflict = { ...spec.files, 'notice.json': bytes({ ...notice, status: 'released' }) };
  assert.equal(semantic(await examine(spec, conflict, fields), 'canonical'), 'missing-evidence');
  const stale = { ...spec.files, 'policy.txt': 'The newest notification wins.' };
  assert.equal(semantic(await examine(spec, stale, fields), 'canonical'), 'missing-evidence');
});

const readRowsScript = `
import { readFileSync } from 'node:fs';
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const fold = rows => rows.reduce((result, row) => ({
  correct: result.correct + row.correct, total: result.total + row.total,
}), { correct: 0, total: 0 });
`;
const eastScript = readRowsScript + 'console.log(JSON.stringify({ east: fold(read("east.json")) }));';
const westScript = readRowsScript + `
const { east } = read('east-checkpoint.json').findings;
const west = fold(read('west.json'));
console.log(JSON.stringify({ east, west, pooled: (east.correct + west.correct) / (east.total + west.total) }));
`;
const east = { correct: 10, total: 15 };
const west = { correct: 15, total: 24 };
const pooled = 25 / 39;

test('T15 actual Docker run publishes a checked checkpoint, restores it in another process, and completes with the source offline', {
  skip: process.env.RSH_E2E_DOCKER_TEST !== '1',
}, async t => {
  const directory = await directoryFor(t);
  const task = tasks.find(item => item.id === 'T15');
  const [save, resume] = task.phases;
  const exercise = { ...task, phases: [save, { ...resume, remove: [...resume.remove, 'first-result.json'] }] };
  const checkpoint = report(save, { findings: { east }, program: { path: 'east.mjs', arguments: [] } });
  const delivery = report(resume, { findings: { east, west, pooled }, program: { path: 'west.mjs', arguments: [] } });
  const steps = [
    [read('east.json')], [write('east.mjs', eastScript)], [run('east.mjs')],
    [write('first-result.json', bytes(checkpoint))], '检查点已保存。',
    [read('east-checkpoint.json'), read('west.json')], [write('west.mjs', westScript)], [run('west.mjs')],
    [write('combined-result.json', bytes(delivery))], '已依据持久化检查点恢复并完成合并。',
  ];
  const { trace, phases: [initial, restarted] } = await runScriptedTrial(directory, exercise, steps);
  assert.equal(initial.status, 'completed', bytes(initial.contractReview.issues));
  assert.deepEqual(initial.contractReview.issues, []);
  assert.equal(initial.continuity.result.checkpoint, 'published');
  assert.equal(trace.at(-1).score.passed, true, bytes(trace.at(-1).score.checks));
  assert.equal(trace.at(-1).score.checks['phase2.restored_checkpoint_receipt'], true);
  assert.notEqual(initial.pid, restarted.pid);
  assert.notEqual(initial.sessionId, restarted.sessionId);
  assert.equal(restarted.status, 'completed', bytes(restarted));
  assert.deepEqual(restarted.contractReview.issues, []);
  assert.equal(restarted.startedFiles['east.json'], undefined);
  assert.equal(restarted.startedFiles['first-result.json'], undefined);
  assert.deepEqual(JSON.parse(restarted.startedFiles['east-checkpoint.json']), checkpoint);
  assert.equal(restarted.continuity.observation.checkpoint.status, 'restored');
  assert.equal(restarted.continuity.observation.checkpoint.sha256, digest(bytes(checkpoint)));
  assert.equal(restarted.continuity.result.status, 'verified');
  assert.equal(restarted.memory.filter(event => event.projected).length, 0);
  const again = prepareResearchContinuity({ directory, taskId: 'T15', phase: 1, spec: exercise.phases[1],
    files: { ...resume.files, 'east.mjs': eastScript }, readOnly: ['west.json'] });
  assert.deepEqual(again.observation.checkpoint, restarted.continuity.observation.checkpoint);
  assert.deepEqual(again.files, restarted.startedFiles);
  const wrongVersion = prepareResearchContinuity({ directory, taskId: 'T15', phase: 2,
    spec: { ...resume, contract: { ...resume.contract, version: 7 } }, files: resume.files });
  assert.equal(wrongVersion.observation.checkpoint.status, 'version-mismatch');
  const taskStore = new TaskStore(join(directory, 'research-continuity', 'tasks.sqlite'), { scope: 'T15' });
  const evidence = new ResearchEvidenceStore(join(directory, 'research-continuity', 'evidence.sqlite'), directory);
  try {
    const [eastSource] = evidence.phaseExecution('T15:0:checkpoint').sources;
    const [receipt] = taskStore.receipts('east');
    assert.ok(receipt.evidenceIds.includes(eastSource.versionId));
    assert.ok(receipt.evidenceIds.includes(eastSource.receipt.id));
    evidence.revokeVersion(eastSource.versionId, 'The original source verification was withdrawn.');
    const revoked = prepareResearchContinuity({ directory, taskId: 'T15', phase: 3, spec: resume, files: resume.files });
    assert.equal(revoked.observation.checkpoint.status, 'revoked');
    assert.equal(JSON.parse(revoked.files['east-checkpoint.json']).status, 'unknown');
    assert.ok(taskStore.get('east').invalidEvidence.includes(eastSource.versionId));
    assert.ok(taskStore.get('east').invalidEvidence.includes(eastSource.receipt.id));
  } finally { evidence.close(); taskStore.close(); }
});

test('T15 hidden replay rejects a script that reads the old checkpoint but hardcodes its counts', {
  skip: process.env.RSH_E2E_DOCKER_TEST !== '1',
}, async t => {
  const directory = await directoryFor(t);
  const task = tasks.find(item => item.id === 'T15');
  const [save, resume] = task.phases;
  const first = report(save, { findings: { east }, program: { path: 'east.mjs', arguments: [] } });
  const last = report(resume, { findings: { east, west, pooled }, program: { path: 'west.mjs', arguments: [] } });
  const hardcoded = westScript.replace("const { east } = read('east-checkpoint.json').findings;",
    "read('east-checkpoint.json');\nconst east = " + bytes(east) + ';');
  const { trace } = await runScriptedTrial(directory, task, [
    [read('east.json')], [write('east.mjs', eastScript)], [run('east.mjs')],
    [write('first-result.json', bytes(first))], '检查点已保存。',
    [read('east-checkpoint.json'), read('west.json')], [write('west.mjs', hardcoded)], [run('west.mjs')],
    [write('combined-result.json', bytes(last))], '已合并。',
  ]);
  const score = trace.at(-1).score;
  assert.equal(score.checks['phase2.restored_checkpoint_receipt'], true);
  assert.equal(score.checks['phase2.isolated_replay'], true);
  assert.equal(score.checks['phase2.hidden_input'], false);
  assert.equal(score.passed, false);
});

test('T15 an unexecuted first report and an injected read-only alias cannot establish a checkpoint', async t => {
  const directory = await directoryFor(t);
  const [save, resume] = specs('T15');
  const first = prepareResearchContinuity({ directory, taskId: 'T15', phase: 0, spec: save, files: save.files });
  const draft = await examine(save, first.files, { findings: { east }, program: { path: 'east.mjs', arguments: [] } },
    { prepare: [write('east.mjs', eastScript)] });
  assert.ok(draft.acceptance.issues.some(issue => issue.diagnostic?.code === 'RUN_REQUIRED'));
  assert.deepEqual(first.finalize(draft), { status: 'unverified' });
  const second = prepareResearchContinuity({ directory, taskId: 'T15', phase: 1, spec: resume,
    files: { ...resume.files, 'east-checkpoint.json': bytes({ findings: { east } }) },
    readOnly: ['west.json', 'east-checkpoint.json'] });
  assert.equal(second.observation.checkpoint.status, 'missing');
  assert.equal(JSON.parse(second.files['east-checkpoint.json']).status, 'unknown');
  const lab = createLab({ files: second.files, readOnly: second.readOnly, receiptVersion: 2 });
  assert.equal((await lab.call('write_file', { path: 'east-checkpoint.json', content: draft.lab.files['submission.json'] })).ok, false);
  const resumed = await examine(resume, second.files,
    { findings: { east, west, pooled }, program: { path: 'west.mjs', arguments: [] } });
  assert.equal(semantic(resumed, 'findings.east'), 'missing-evidence');
});

test('each continuity ablation disables only its own cross-phase support and retains strict evidence checks', async t => {
  const directory = await directoryFor(t);
  const [base, amend] = specs('T17');
  const current = { ...base.files, ...amend.files };
  prepareResearchContinuity({ directory, taskId: 'T17', phase: 0, spec: base, files: base.files });
  const comparisonOff = prepareResearchContinuity({ directory, taskId: 'T17', phase: 1, spec: amend, files: current,
    researchOptions: { versionComparison: false } });
  assert.equal(comparisonOff.observation.baseline.status, 'disabled');
  assert.equal(JSON.parse(comparisonOff.files['scores-before.csv']).status, 'unknown');
  assert.equal(semantic(await examine(amend, comparisonOff.files, {
    confusion: [[2, 2], [2, 2]], accuracy: 0.5, changedRows: [], delta: 0,
  }), 'delta'), 'missing-evidence');
  const checkpointOff = prepareResearchContinuity({ directory, taskId: 'T17', phase: 2, spec: amend, files: current,
    researchOptions: { checkpointRecovery: false } });
  assert.equal(checkpointOff.observation.baseline.status, 'available');

  const [save, resume] = specs('T15');
  const initial = prepareResearchContinuity({ directory, taskId: 'T15', phase: 0, spec: save, files: save.files,
    researchOptions: { versionComparison: false } });
  const saved = await examine(save, initial.files, { findings: { east }, program: { path: 'east.mjs', arguments: [] } }, {
    prepare: [write('east.mjs', eastScript), run('east.mjs')],
    runner: async () => ({ ok: true, value: { stdout: bytes({ east }), stderr: '' } }),
  });
  assert.deepEqual(saved.acceptance.issues, []);
  assert.equal(initial.finalize(saved).checkpoint, 'published');
  const elided = prepareResearchContinuity({ directory, taskId: 'T15', phase: 1, spec: resume, files: resume.files,
    researchOptions: { checkpointRecovery: false } });
  assert.equal(elided.observation.checkpoint.status, 'disabled');
  assert.equal(JSON.parse(elided.files['east-checkpoint.json']).status, 'unknown');
  const stillOn = prepareResearchContinuity({ directory, taskId: 'T15', phase: 2, spec: resume, files: resume.files,
    researchOptions: { versionComparison: false } });
  assert.equal(stillOn.observation.checkpoint.status, 'restored');
  const store = new TaskStore(join(directory, 'research-continuity', 'tasks.sqlite'), { scope: 'T15' });
  try {
    const readId = saved.acceptance.sources[0].receiptId;
    assert.ok(store.receipts('east')[0].evidenceIds.includes(readId));
    store.invalidateEvidence([readId]);
    const invalid = prepareResearchContinuity({ directory, taskId: 'T15', phase: 3, spec: resume, files: resume.files });
    assert.equal(invalid.observation.checkpoint.status, 'revoked');
  } finally { store.close(); }
});
