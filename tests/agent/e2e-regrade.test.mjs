import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { exploratoryT16, reviewPilot, toolRepetition } from '../../evaluations/e2e-regrade.mjs';
import { loadTasks } from '../../evaluations/e2e/tasks.mjs';

const tasks = await loadTasks();
const hash = (text) => createHash('sha256').update(text).digest('hex');
const put = (path, value) => writeFile(path, JSON.stringify(value));
const jobs = ['T01', 'T08', 'T16'].flatMap((task) => ['A', 'B', 'C', 'D'].flatMap((arm) => [1, 2].map((repeat) => ({
  id: ['pilot', task, 'deepseek-flash', arm, repeat].join('_'), task, arm, model: 'deepseek-flash', repeat,
}))));

function delivery(kind, findings, preferred) {
  const path = 'research-report.json';
  const content = JSON.stringify({ kind, findings: { ...findings, preferred }, arm: 'D' });
  return { files: { [path]: content }, events: [{
    name: 'write_file', args: { path, content }, ok: true, value: { path, bytes: Buffer.byteLength(content) },
  }] };
}

test('工具重复按同阶段的同名同参统计，并单列故障恢复', () => {
  const good = { name: 'run_js', args: { path: 'run.mjs' }, ok: true };
  const bad = { ...good, ok: false };
  const result = toolRepetition([[bad, good, good], [good], [
    { name: 'write_file', args: { content: 'one', path: 'x' }, ok: true },
    { name: 'write_file', args: { path: 'x', content: 'one' }, ok: true },
    { name: 'write_file', args: { path: 'x', content: 'two' }, ok: true },
  ]]);
  assert.equal(result.executed, 7);
  assert.equal(result.repeated, 3);
  assert.equal(result.recoveredAfterFailure, 1);
  assert.equal(result.repeatedAfterSuccess, 2);
  assert.equal(result.byTool.write_file.repeated, 1);
});

test('T16 探索诊断识别三种等值布局、陈旧结论和缺交付', () => {
  const task = tasks.find(({ id }) => id === 'T16');
  const phases = [
    delivery('claim-initial', { alpha: 0.75, beta: 0.5 }, 'alpha'),
    delivery('claim-continuation', { accuracy: { alpha: 0.75, beta: 0.5 } }, 'alpha'),
    delivery('claim-revision', { alpha: { accuracy: 0.75 }, beta: { accuracy: 0.5 } }, 'alpha'),
  ];
  assert.deepEqual(exploratoryT16(task, phases), [
    { phase: 0, uniqueReport: true, preferredMatches: true, accuracyMatches: true, layouts: ['direct'] },
    { phase: 1, uniqueReport: true, preferredMatches: true, accuracyMatches: true, layouts: ['accuracy-object'] },
    { phase: 2, uniqueReport: true, preferredMatches: false, accuracyMatches: false, layouts: ['per-model'] },
    { phase: 3, uniqueReport: false, preferredMatches: null, accuracyMatches: null, layouts: [] },
  ]);
});

test('24 条离线复评验证 SHA 且盲评材料保留值、去除运行身份', async (test) => {
  const root = await mkdtemp(join(tmpdir(), 'rsh-e2e-regrade-test-'));
  test.after(() => rm(root, { recursive: true, force: true }));
  const protocol = { tasksSha256: hash(JSON.stringify(tasks)) };
  const manifest = { matrix: 'pilot', jobs, protocol };
  const score = { passed: false, checks: { submitted: false }, metrics: { completed: 0 } };
  const rows = [];
  for (const job of jobs) {
    const directory = join(root, job.id);
    await mkdir(directory);
    const phases = job.task === 'T16'
      ? [{ type: 'phase_end', result: { ...delivery('claim-initial', { accuracy: { alpha: 0.75, beta: 0.5 } }, 'alpha'), phase: 0 } }]
      : [];
    const trace = [{ type: 'trial_start', job }, ...phases, { type: 'trial_end', score }]
      .map((row) => JSON.stringify(row)).join('\n') + '\n';
    const row = { ...job, ...score, traceSha256: hash(trace) };
    rows.push({ ...row, status: 'recorded' });
    await Promise.all([
      put(join(directory, 'result.json'), row), writeFile(join(directory, 'trace.jsonl'), trace),
    ]);
  }
  const archive = { matrix: 'pilot', rows, protocol };
  await Promise.all([put(join(root, 'manifest.json'), manifest), put(join(root, 'public.json'), archive)]);
  let graded = 0;
  const scorer = async (_task, trial) => {
    graded++;
    assert.deepEqual(Object.keys(trial), ['phases', 'error']);
    return score;
  };
  const products = await reviewPilot(root, { tasks, scorer });
  assert.equal(graded, 24);
  assert.equal(products.verification.unchangedDecisions, 24);
  assert.equal(Object.keys(products.mapping).length, 24);
  const [{ phases }] = products.blind.cases.filter(({ task }) => task === 'T16');
  assert.deepEqual(phases[0].artifacts[0].findings.accuracy, { alpha: 0.75, beta: 0.5 });
  assert.equal(Object.hasOwn(phases[0].artifacts[0], 'arm'), false);
  const blindText = JSON.stringify(products.blind.cases);
  assert.doesNotMatch(blindText, /"arm"|"repeat"|pilot_T16_deepseek-flash|traceSha256/u);
  assert.deepEqual(JSON.parse(await readFile(join(root, 'public.json'), 'utf8')), archive);

  const rawFile = join(root, jobs[0].id, 'trace.jsonl');
  await writeFile(rawFile, (await readFile(rawFile, 'utf8')) + '\n');
  await assert.rejects(reviewPilot(root, { tasks, scorer }), /TRACE_DIGEST_MISMATCH/);
});
