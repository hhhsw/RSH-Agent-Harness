import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { harnessCases } from './harness-cases.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const reporter = new URL('./harness-reporter.mjs', import.meta.url);
const execute = promisify(execFile);
const regexMetacharacters = /[.*+?^${}()|[\]\\]/gu;

export function scoreHarnessCase({ test, ...item }, events, runnerStatus) {
  const matches = events.filter(event => event.file === test.file && event.name === test.name &&
    event.kind === 'test' && event.nesting === 0 && Number.isInteger(event.line));
  const [match] = matches;
  const evidence = { ...test, matches: matches.length };
  if (matches.length !== 1) {
    return { ...item, status: 'unverified', evidence, reason: matches.length ? 'duplicate-test-events' : 'missing-test-event' };
  }
  Object.assign(evidence, { line: match.line, durationMs: match.durationMs, result: match.type });
  if (match.skip || match.todo) {
    return { ...item, status: 'skipped', evidence, reason: match.skip ? 'test-skipped' : 'test-todo' };
  }
  // 文件加载或运行器异常不能被先前已发出的通过事件掩盖。
  if (match.type === 'test:fail') {
    return { ...item, status: 'failed', evidence, reason: match.failureType ?? match.errorCode ?? 'test-failed' };
  }
  if (runnerStatus !== 'completed' || match.type !== 'test:pass') {
    return { ...item, status: 'unverified', evidence, reason: runnerStatus === 'completed' ? 'unknown-test-event' : runnerStatus };
  }
  return { ...item, status: 'passed', evidence };
}

// 官方 node:test 结构化 reporter；复用 MIT 仓库中的现有断言，无外部测试依赖。
// 选择器用于节省执行时间；结果仍须核对文件、测试名、层级和精确匹配数。
export async function runContractTests(selected) {
  if (!selected.length) return { rows: [], runnerStatus: 'completed' };
  const names = [...new Set(selected.map(item => item.test.name))].map(name => name.replace(regexMetacharacters, '\\$&'));
  const files = [...new Set(selected.map(item => item.test.file))];
  const env = Object.fromEntries(['PATH', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot']
    .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  const args = ['--test', '--test-concurrency=2', '--test-reporter=' + reporter.href,
    '--test-name-pattern=^(?:' + names.join('|') + ')$', ...files];
  let result;
  let runnerStatus = 'completed';
  try {
    result = await execute(process.execPath, args, { cwd: root, env, timeout: 90_000, maxBuffer: 2 * 1024 * 1024 });
  } catch (error) {
    result = error;
    // Node 测试断言失败使用退出码 1，单项失败根据结构化事件判定。
    if (error.code !== 1) runnerStatus = error.killed ? 'runner-timeout' : 'runner-error';
  }

  let events = [];
  try { events = String(result.stdout ?? '').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); }
  catch { runnerStatus = 'invalid-reporter-output'; }
  if (result.code === 1 && !events.some(event => event.type === 'test:fail')) runnerStatus = 'runner-error';
  if (events.some(event => event.type === 'test:fail' && event.kind !== 'test')) runnerStatus = 'runner-error';
  const rows = selected.map(item => scoreHarnessCase(item, events, runnerStatus));
  return { rows, runnerStatus };
}

export async function runHarnessCases({ caseId } = {}) {
  const selected = caseId === undefined ? harnessCases : harnessCases.filter(item => item.id === caseId);
  if (!selected.length) throw new RangeError('未知框架契约编号。');
  const { rows, runnerStatus } = await runContractTests(selected);
  const count = (status, coverage) => rows.filter(row => row.status === status && (!coverage || row.coverage === coverage)).length;
  return {
    summary: {
      total: rows.length, passed: count('passed'), failed: count('failed'), skipped: count('skipped'),
      unverified: count('unverified'), directPassed: count('passed', 'direct'), partialPassed: count('passed', 'partial'),
      runnerStatus, runtime: process.version,
    },
    rows,
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [, , option, caseId, ...extra] = process.argv;
  try {
    if (extra.length || (option !== undefined && (option !== '--case' || !caseId))) {
      throw new Error('用法：node evaluations/suite/harness.mjs [--case H01A]');
    }
    const result = await runHarnessCases({ caseId });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    if (result.summary.passed !== result.summary.total) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 2;
  }
}
