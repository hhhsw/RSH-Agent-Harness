import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { pairedAnswers, projectionRank, publicText, requireMatrix, verifySuiteArchive } from '../../evaluations/suite/report.mjs';

test('复核矩阵拒绝缺行、重复和意外编号', () => {
  const expected = ['A', 'B'];
  const identify = row => row.id;
  const A = { id: 'A' };
  const B = { id: 'B' };
  assert.deepEqual(requireMatrix([B, A], expected, identify, 'mock'), [A, B]);
  assert.throws(() => requireMatrix([A], expected, identify, 'mock'), /missing 1 rows/u);
  assert.throws(() => requireMatrix([A, A], expected, identify, 'mock'), /duplicate row A/u);
  assert.throws(() => requireMatrix([A, { id: '/tmp/private-file' }], expected, identify, 'mock'), /unexpected row identity/u);
});

test('公开文本移除路径和凭据，排序只比较查询字段的完整值', () => {
  const original = 'Files /Users/synth/private and C:\\Notes\\internal with password: amber-token; Bearer fictitiousAuth99';
  const safe = publicText(original);
  for (const text of ['Users', 'Notes', 'amber-token', 'fictitiousAuth99']) assert.ok(!safe.includes(text));
  const question = 'What is the recalled value for "temperature"?';
  assert.equal(projectionRank(question, 'ten', ['temperature = ten below zero', 'Memory: temperature = ten']), 2);
  assert.equal(projectionRank(question, 'seven', ['temperature = ten']), 0);
  assert.equal(projectionRank(question, 'UNKNOWN', ['temperature = ten']), null);
});

test('不可比较的在线任务不会被计作持平或通过', () => {
  const row = { id: 'L03A', repeat: 1 };
  const pairs = pairedAnswers([
    { ...row, strategy: 'G0', correct: false },
    { ...row, strategy: 'G1', correct: null },
    { ...row, strategy: 'G2', correct: true },
    { ...row, strategy: 'G5', correct: true },
  ]);
  assert.deepEqual(pairs.map(item => item.result), ['G5-only', 'not-comparable', 'tie']);
});

test('发布档案可离线复核，缺轨迹或篡改模型答案会失败', async () => {
  const file = new URL('../fixtures/evaluation-history/suite-results.json', import.meta.url);
  const raw = await readFile(file, 'utf8');
  const archive = JSON.parse(raw);
  const expected = verifySuiteArchive(archive);
  assert.deepEqual(expected, { verified: true, offlineRows: 714, onlineRows: 3240 });
  const execute = promisify(execFile);
  const { stdout } = await execute(process.execPath, ['evaluations/suite/report.mjs', '--verify', fileURLToPath(file)]);
  assert.deepEqual(JSON.parse(stdout), expected);
  const root = await mkdtemp(join(tmpdir(), 'rsh-suite-report-test-'));
  try {
    const path = join(root, 'mismatch.json');
    const missing = structuredClone(archive);
    missing.online[0].rows.pop();
    await writeFile(path, JSON.stringify(missing));
    await assert.rejects(execute(process.execPath, ['evaluations/suite/report.mjs', '--verify', path]), /missing 1 rows/u);
    const changed = structuredClone(archive);
    const correct = changed.online[0].rows.find(row => row.correct);
    correct.answer = 'tampered answer';
    assert.throws(() => verifySuiteArchive(changed), /Public archive verification failed/u);
    const counter = structuredClone(archive);
    counter.online[0].summary.groups.G5.correct++;
    assert.throws(() => verifySuiteArchive(counter), /groups/u);
    const underfunded = structuredClone(archive);
    underfunded.online[0].summary.budgetUsd = underfunded.online[0].summary.reservedUsd - 0.01;
    assert.throws(() => verifySuiteArchive(underfunded), /Provider budget exceeded/u);
    const cost = structuredClone(archive);
    cost.online[0].rows[0].accountedUsd += 0.00001;
    cost.online[0].summary.accountedUsd = cost.online[0].rows.reduce((sum, row) => sum + row.accountedUsd, 0);
    assert.throws(() => verifySuiteArchive(cost), /Provider usage cost mismatch/u);
    const unknown = structuredClone(archive);
    const model = unknown.online[0];
    const row = model.rows[0];
    model.summary.tokens.input -= row.usage.inputTokens;
    model.summary.tokens.output -= row.usage.outputTokens;
    model.summary.tokens.reportedCalls--;
    row.usage = null;
    assert.throws(() => verifySuiteArchive(unknown), /Provider usage cost mismatch/u);
    row.accountedUsd = row.reservedUsd;
    model.summary.accountedUsd = model.rows.reduce((sum, item) => sum + item.accountedUsd, 0);
    assert.equal(verifySuiteArchive(unknown).verified, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});
