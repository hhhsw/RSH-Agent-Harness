import { parseArgs } from 'node:util';
import { writeFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { governCases } from './govern-fixtures.mjs';
import { runGovernCase } from './govern-runner.mjs';
import { scoreGovernCase, summarizeGovernCases } from './govern-score.mjs';
import { boundaries, distributions, measureGovernance, roundMs } from './govern-timing.mjs';

const { values } = parseArgs({ options: {
  json: { type: 'string' },
  cases: { type: 'string' },
  strict: { type: 'boolean' },
} });

if (Boolean(values.json) !== Boolean(values.cases)) throw new Error('Supply both --json and --cases to write a measured archive.');
if (values.json && resolve(values.json) === resolve(values.cases)) throw new Error('Archive and case paths must differ.');
const command = 'corepack pnpm build && /usr/bin/time -p node evaluations/govern.mjs --json evaluations/govern-results.json --cases evaluations/govern-cases.md';
const environment = { node: process.version, platform: process.platform, arch: process.arch };
const sqlite = new DatabaseSync(':memory:');
try { environment.sqlite = sqlite.prepare('select sqlite_version() as version').get().version; }
finally { sqlite.close(); }

const startedAt = new Date().toISOString();
// 计时器会临时包装进程内的共享方法，逐场景串行运行并在评分或运行失败时恢复。
const observations = [];
for (const spec of governCases) {
  const clock = measureGovernance();
  try {
    let actual;
    try { actual = await runGovernCase(spec, clock); }
    catch (error) { actual = { error: error instanceof Error ? error.message : String(error) }; }
    const score = scoreGovernCase(spec, actual);
    const milliseconds = Object.fromEntries(Object.entries(clock.samples).map(([stage, values]) => [stage, values.map(roundMs)]));
    observations.push({ id: spec.id, layer: spec.group, scope: spec.scope, input: spec.input, actual, score, milliseconds });
  } finally { clock.restore(); }
}

// 分组依据包含实际拒绝和故障结果，因此一次源刷新可同时计入故障组。
const cohorts = {
  all: observations,
  normal: observations.filter(row => row.layer === 'isolation' || row.layer === 'extraction'
    && row.actual.status === 'completed' && row.actual.receipts?.every(item => ['committed', 'duplicate'].includes(item.decision))),
  rejection: observations.filter(row => row.actual.status === 'denied' || row.actual.status === 'invalid'
    || row.actual.receipts?.some(item => item.decision === 'rejected') || row.actual.review?.decision === 'rejected'),
  fault: observations.filter(row => row.actual.error || ['failed', 'cancelled', 'timed-out'].includes(row.actual.status)
    || row.actual.degraded?.includes('evidence-refresh-failed')),
  sourceRefresh: observations.filter(row => row.layer === 'invalidation'),
};
const latency = Object.fromEntries(Object.entries(cohorts).map(([name, rows]) => [name, {
  cases: rows.length, distribution: distributions(rows),
}]));
const summary = summarizeGovernCases(observations);
const metadata = {
  startedAt, finishedAt: new Date().toISOString(), environment, command,
  mode: 'Real local SDK and SQLite/filesystem, one sequential trajectory per combination, scripted main and child models, no network requests.',
  timing: 'Monotonic node:perf_hooks performance.now, milliseconds rounded to 0.001 for reporting. Nearest-rank P50/P95/P99 over recorded events. Repeated events within a trajectory are separate samples. No warm-up discarded. Missing stage properties mean zero calls. Stages overlap; do not add them. Trajectory is the single direct workflow wall time. Rejection/fault cohorts are selected from actual outcomes and may overlap source refresh. Cohorts need not partition all rows.',
  boundaries, latency, summary,
};
const archive = JSON.stringify(metadata, null, 2).replace(/\n}$/, ',\n  "cases": [\n'
  + observations.map(item => '    ' + JSON.stringify(item)).join(',\n') + '\n  ]\n}\n');

const displayCell = text => text.replaceAll('|', '\\|').replaceAll('\n', ' ');
function describe(view) {
  if (view.error) return '运行错误 ' + view.error;
  const decisions = view.receipts?.map(item => item.decision + '/' + item.reason).join('、') || '无';
  const projection = view.projection?.map(item => item.text + ' [' + item.verification + ']').sort().join('、') || '无';
  return [
    '状态 ' + (view.status ?? '未提取') + '，审批/子模型 ' + (view.approvals ?? '缺失') + '/' + (view.children ?? '缺失')
      + '，候选 ' + decisions,
    '召回 ' + projection,
    '审计 ' + (view.audit ?? '缺失'),
    view.retired && '退休来源 ' + (view.retired.join('、') || '无'),
    view.observerReceipt !== undefined && '观察方凭据 ' + (view.observerReceipt === 'denied'
      ? '明确拒绝' : view.observerReceipt ? '可读' : '不可读'),
    view.sourceBindings?.length > 0 && '绑定来源 ' + view.sourceBindings.map(ids => ids.join('+')).join('、'),
    view.previousState && '前条 ' + view.previousState,
    view.review && '审核 ' + view.review.decision + '/' + view.review.reason,
    view.degraded?.length && '降级 ' + view.degraded.join('、'),
  ].filter(Boolean).join('；');
}
const quality = item => item.matched + '/' + item.total;
const lines = [
  '# System B 治理场景实测',
  '',
  '运行时使用真实 SDK 会话、本地 SQLite、Markdown、审计日志与工作区文件。主模型、子模型与人工批准使用固定脚本。场景按三个实际存储范围和五类行为组合，保留相同模板的参数化结果。',
  '',
  '执行命令 `' + command + '`。环境 ' + Object.values(environment).join(' · ') + '。逐行原始观察、判定与全部阶段样本见 [JSON 归档](<'
    + (values.json ? relative(dirname(resolve(values.cases)), resolve(values.json)) : 'govern-results.json') + '>)。',
  '',
  '判定通过 ' + quality(summary.overall) + '。应失效拦截 ' + quality(summary.staleBlocked) + '，有效内容保留 ' + quality(summary.validRetained)
    + '。记录越权写入 ' + summary.unauthorizedWrites.length + '，范围泄漏 ' + summary.isolationLeaks.length + '，未预期执行异常 ' + summary.errors.length + '。',
  '',
  '附录文字变化后，候选的科学含义仍有效。当前刷新使用文件摘要做精确版本授权，仍退休该版本。这三条范围组合按地面真值记为有效保留失败。',
  '',
  '测试复用本仓库 MIT 许可的 SDK 和 System B 实现。观测通过运行器临时包装已编译方法，未修改产品源码。文件与事务边界依据本库的 Markdown 发布、审计日志同步及 SQLite 提交顺序。本机 Node 和 SQLite 版本见上，设计参考 [Node v24.12.0 perf_hooks](https://nodejs.org/download/release/v24.12.0/docs/api/perf_hooks.html)、[Node v24.12.0 SQLite](https://nodejs.org/download/release/v24.12.0/docs/api/sqlite.html) 和 [SQLite 事务](https://sqlite.org/lang_transaction.html)。',
  '',
  '时钟使用 `performance.now()`，毫秒值保留三位小数，采用最近秩分位数。整条流程直接测量，含建工作区和材料、临时库初始化、两个 SDK 生命周期、固定模型与实际磁盘 I/O，排除临时目录分配、清理、评分、远端模型和人工等待。首条未单独预热。阶段可能嵌套，单阶段按调用次数采样，未触发阶段在单条记录中无值。分组时延完整表及边界见 JSON，以下汇报全流程分组概览。',
  '',
  '| 轨迹 | 样本 | 平均 (ms) | P50 (ms) | P95 (ms) | P99 (ms) |',
  '|---|---:|---:|---:|---:|---:|',
  ...Object.entries(latency).map(([cohort, { distribution }]) => {
    const { samples, mean, P50, P95, P99 } = distribution.trajectory;
    return '| ' + cohort + ' | ' + [samples, mean, P50, P95, P99].join(' | ') + ' |';
  }),
  '',
  '| 阶段 | 样本 | 平均 (ms) | P50 (ms) | P95 (ms) | P99 (ms) | 边界 |',
  '|---|---:|---:|---:|---:|---:|---|',
  ...Object.entries(latency.all.distribution).map(([stage, item]) => {
    const { samples, mean, P50, P95, P99 } = item;
    return '| ' + [stage, samples, mean, P50, P95, P99, boundaries[stage]].map(value => value ?? '—').join(' | ') + ' |';
  }),
  '',
  '| ID | 输入 | 预期 | 实际 | 判定 |',
  '|---|---|---|---|---|',
  ...observations.map(({ id, input, actual, score }) => '| ' + [id, input, describe(score.expected), describe(actual),
    score.passed ? '通过' : '失败（' + Object.keys(score.checks).filter(key => !score.checks[key]).join('、') + '）',
  ].map(displayCell).join(' | ') + ' |'),
  '',
];
if (values.json) {
  await writeFile(values.json, archive);
  await writeFile(values.cases, lines.join('\n'));
}
process.stdout.write(JSON.stringify({ summary, latency: Object.fromEntries(
  Object.entries(latency).map(([name, item]) => [name, item.distribution.trajectory]),
) }, null, 2) + '\n');
if (summary.unexpectedFailures.length
  || values.strict && summary.overall.matched !== summary.overall.total) process.exitCode = 1;
