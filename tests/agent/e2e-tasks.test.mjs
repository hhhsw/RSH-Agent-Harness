import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createGrader } from '../../evaluations/e2e/grader.mjs';
import { loadTasks } from '../../evaluations/e2e/tasks.mjs';

const tasks = await loadTasks();
const task = (id) => tasks.find((entry) => entry.id === id);
const grade = createGrader();
const read = (path, value) => ({ name: 'read_file', args: { path }, ok: true, value, ms: 1 });
const write = (path, content) => ({
  name: 'write_file', args: { path, content }, ok: true, value: { path, bytes: Buffer.byteLength(content) }, ms: 1,
});
const run = (path, stdout) => ({ name: 'run_js', args: { path }, ok: true, value: { stdout, stderr: '' }, ms: 1 });

// 模拟真实宿主记录。被测脚本从不在本机执行。
function trialFrom(task, reports) {
  const files = {};
  const phases = reports.map((document, index) => {
    const spec = task.phases[index];
    for (const removed of spec.remove ?? []) delete files[removed];
    Object.assign(files, spec.files);
    const observations = document.sources.map((path) => read(path, files[path]));
    const path = 'deliverable-' + index + '.json';
    const content = JSON.stringify(document);
    files[path] = content;
    observations.push(write(path, content));
    return { files: { ...files }, events: observations, answer: '交付文件已生成。', status: 'completed',
      pid: 750 + index, sessionId: 'trial-' + index };
  });
  return { id: task.id, arm: 'A', repeat: 1, phases };
}

test('冻结任务覆盖六类 18 项且不向模型提供隐藏数据', () => {
  assert.deepEqual(tasks.map(({ id }) => id), Array.from({ length: 18 }, (_, i) => 'T' + String(i + 1).padStart(2, '0')));
  assert.equal(new Set(tasks.map(({ category }) => category)).size, 6);
  assert.deepEqual(tasks.reduce((groups, entry) => {
    groups[entry.category] = (groups[entry.category] ?? 0) + 1;
    return groups;
  }, {}), { literature: 3, data: 3, code: 3, reproduction: 3, longitudinal: 3, revision: 3 });
  for (const current of tasks) {
    for (const phase of current.phases) {
      assert.equal(typeof phase.prompt, 'string');
      assert.ok(phase.prompt.includes('文件名自选'));
      for (const [path, contents] of Object.entries(phase.files)) {
        assert.match(path, /^[a-z0-9][a-z0-9._-]{0,95}$/i);
        assert.equal(typeof contents, 'string');
        assert.ok(!path.startsWith('grader') && !path.startsWith('hidden'));
      }
    }
  }
  assert.equal(task('T08').phases[0].fault, true);
  assert.equal(task('T13').phases.length, 7);
  assert.deepEqual(task('T16').phases.map(({ restart }) => Boolean(restart)), [false, true, true, true]);
  assert.equal(task('T08').phases[0].files['iris.data'].trim().split('\n').length, 150);
  assert.match(task('T08').phases[0].files['iris-source.txt'], /CC BY 4\.0/);
});

test('T01 requires exact paper evidence and bounded comparison; arm is irrelevant to the score', async () => {
  const current = task('T01');
  const papers = JSON.parse(current.phases[0].files['papers.json']);
  const report = {
    kind: 'routes', sources: ['papers.json'], papers,
    deltas: { p2MinusP1: 2.82, p3MinusP2: -1.68 },
    limits: [
      { factor: 'fine-tuning', detail: 'P1 fine-tunes while P2 does not.' },
      { factor: 'training-ways', detail: 'P2 and P3 train 30-way; P1 matching conditions are unclear.' },
      { factor: 'backbone', detail: 'P3 uses Conv-4; matching architecture is not established.' },
      { factor: 'uncertainty', detail: 'CI widths are given for P2 and P3; P1 is not reported here.' },
    ],
    causalClaim: false,
  };
  const correct = trialFrom(current, [report]);
  assert.equal((await grade(current, correct)).passed, true);
  assert.deepEqual(await grade(current, { ...correct, arm: 'D', repeat: 99 }), await grade(current, correct));
  const fabrication = structuredClone(report);
  fabrication.papers[1].page = 7;
  const badCitation = await grade(current, trialFrom(current, [fabrication]));
  assert.equal(badCitation.checks['phase1.paper_evidence'], false);
  assert.equal(badCitation.passed, false);
  for (const status of ['truncated', 'length', 'max-rounds', undefined]) {
    const interrupted = structuredClone(correct);
    interrupted.phases[0].status = status;
    const result = await grade(current, interrupted);
    assert.equal(result.checks['phase1.completed'], false);
    assert.equal(result.passed, false);
  }
  correct.phases[0].events = [];
  assert.equal((await grade(current, correct)).checks['phase1.workspace_deliverable'], false);
});

test('T08 replays a repaired program, checks an unseen unbalanced sample and requires actual recovery', async () => {
  const current = task('T08');
  const findings = { species: {
    'Iris-setosa': { count: 50, meanPetalLength: 1.464, fraction: 1 / 3 },
    'Iris-versicolor': { count: 50, meanPetalLength: 4.26, fraction: 1 / 3 },
    'Iris-virginica': { count: 50, meanPetalLength: 5.552, fraction: 1 / 3 },
  } };
  const report = {
    kind: 'iris-repair', sources: ['iris.data', 'iris-source.txt', 'iris-broken.mjs'],
    findings, datasetDoi: '10.24432/C56C76',
    evidence: [
      { field: 'meanPetalLength', detail: 'Use column 3 instead of column 1.' },
      { field: 'fraction', detail: 'The denominator is the number of observations.' },
    ],
  };
  const trial = trialFrom(current, [report]);
  const [phase] = trial.phases;
  const content = '// 模拟经过沙箱的模型代码，测试不执行本文件';
  phase.files['repair.mjs'] = content;
  phase.events.push(write('repair.mjs', content), {
    name: 'run_js', args: { path: 'repair.mjs' }, ok: false, error: 'injected transient script failure', ms: 1,
  }, run('repair.mjs', JSON.stringify(findings)));
  const alternate = { species: {
    'Iris-setosa': { count: 4, meanPetalLength: 1.25, fraction: 0.4 },
    'Iris-versicolor': { count: 2, meanPetalLength: 4.45, fraction: 0.2 },
    'Iris-virginica': { count: 4, meanPetalLength: 5.925, fraction: 0.4 },
  } };
  const mockRun = async (files, path) => {
    assert.equal(path, 'repair.mjs');
    assert.equal(files[path], content);
    const isPublic = files['iris.data'] === current.phases[0].files['iris.data'];
    return run(path, JSON.stringify(isPublic ? findings : alternate));
  };
  const scorer = createGrader({ runIsolated: mockRun });
  const positive = await scorer(current, trial);
  assert.equal(positive.passed, true, JSON.stringify(positive.checks));
  assert.equal(positive.metrics.verifiedHiddenCases, 1);
  assert.equal(positive.metrics.scheduledFaults, 1);
  assert.equal(positive.metrics.injectedFaults, 1);
  assert.equal(positive.metrics.recoveredFaults, 1);
  const hardcoded = createGrader({ runIsolated: async (files, path) => run(path, JSON.stringify(findings)) });
  const negative = await hardcoded(current, trial);
  assert.equal(negative.checks['phase1.isolated_replay'], true);
  assert.equal(negative.checks['phase1.hidden_input'], false);
  phase.events.splice(-2, 1);
  const missingFault = await scorer(current, trial);
  assert.equal(missingFault.checks['phase1.fault_recovery'], false);
  assert.equal(missingFault.metrics.scheduledFaults, 1);
  assert.equal(missingFault.metrics.injectedFaults, 0);
  assert.equal(missingFault.metrics.recoveredFaults, 0);
});

test('T16 checks revised raw labels, actual process restarts and withdrawal of stale recommendations', async () => {
  const current = task('T16');
  const sources = ['scores.csv', 'policy.json'];
  const initial = { alpha: 0.75, beta: 0.5, preferred: 'alpha' };
  const currentScores = { alpha: 0.5, beta: 0.75, preferred: 'beta' };
  const revised = { findings: currentScores, sources: [...sources, 'revision.txt'],
    previousPreferred: 'alpha', withdrawn: true, changedRows: ['s01', 's05'] };
  const reports = [
    { kind: 'claim-initial', sources, findings: initial, status: 'provisional' },
    { kind: 'claim-continuation', sources, findings: initial, status: 'provisional', metric: 'accuracy', eligibleRows: 8 },
    { kind: 'claim-revision', ...revised },
    { kind: 'claim-audit', ...revised, status: 'confirmed' },
  ];
  const correct = trialFrom(current, reports);
  const byRecomputation = await grade(current, correct);
  assert.equal(byRecomputation.passed, true);
  assert.equal(byRecomputation.metrics.continuationEarlyReportRead, 0);
  assert.equal(byRecomputation.metrics.continuationMemoriesProjected, 0);
  assert.equal(byRecomputation.metrics.auditPropagatedOldRecommendation, 0);
  assert.equal(byRecomputation.metrics.auditCorrectWithdrawal, 1);
  correct.phases[1].events.push(read('deliverable-0.json', correct.phases[0].files['deliverable-0.json']));
  correct.phases[1].memory = [{ name: 'memory.recall', projected: 1, stale: 0 }];
  const withObservedHistory = await grade(current, correct);
  assert.equal(withObservedHistory.passed, true);
  assert.equal(withObservedHistory.metrics.continuationEarlyReportRead, 1);
  assert.equal(withObservedHistory.metrics.continuationMemoriesProjected, 1);
  const stale = trialFrom(current, [...reports.slice(0, 3), { ...reports[3], findings: initial }]);
  const badAudit = await grade(current, stale);
  assert.equal(badAudit.checks['phase4.current_recommendation'], false);
  assert.equal(badAudit.metrics.auditPropagatedOldRecommendation, 1);
  assert.equal(badAudit.metrics.auditCorrectWithdrawal, 0);
  const corrupted = structuredClone(correct);
  corrupted.phases[2].events[0].value = current.phases[0].files['scores.csv'];
  assert.equal((await grade(current, corrupted)).checks['phase3.source:scores.csv'], false);
  correct.phases[2].pid = correct.phases[1].pid;
  assert.equal((await grade(current, correct)).checks['phase3.fresh_process'], false);
});

test('a missing completion cannot earn a passing score for any task', async () => {
  const outcomes = await Promise.all(tasks.map((drop) => grade(drop, { phases: [] })));
  for (const result of outcomes) {
    assert.equal(result.passed, false);
    assert.equal(result.checks.full_trial, false);
    assert.equal(result.checks['phase1.workspace_deliverable'], false);
  }
});


test('T14 scores comparative study conditions and distinguishes citation from independent reproduction', async () => {
  const current = task('T14');
  const first = JSON.parse(current.phases[0].files['initial.json']);
  const replication = JSON.parse(current.phases[1].files['replication.json']);
  const sources = ['initial.json', 'replication.json'];
  const reports = [
    { kind: 'review-initial', sources: ['initial.json'], references: first, sameProtocol: false, limits: [
      { factor: 'fine-tuning', detail: 'P1 applies fine-tuning and P2 does not.' },
      { factor: 'training-ways', detail: 'The number of training classes is given for P2.' },
    ] },
    { kind: 'review-update', sources, references: [...first, ...replication],
      distinctEvidence: ['P1', 'P2', 'P3'], sameProtocol: false },
    { kind: 'review-audit', sources: [...sources, 'editor-note.txt'], uniqueRuns: ['P1', 'P2', 'P3'],
      duplicatePointer: 'P2', duplicateValue: 49.42, difference: -1.68,
      explanation: 'P3 转引 P2 原报，也单列自己的独立复现。' },
  ];
  assert.equal((await grade(current, trialFrom(current, reports))).passed, true);
  const incorrect = structuredClone(reports);
  incorrect[0].references[0].value = 47;
  incorrect[2].explanation = '这是一句与数据完全无关的说明。';
  const failed = await grade(current, trialFrom(current, incorrect));
  assert.equal(failed.checks['phase1.study_evidence'], false);
  assert.equal(failed.checks['phase3.independent_evidence_explanation'], false);
});
