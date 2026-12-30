import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const rulesVersion = 'formal-r40-2';
export const proseAdjudicationVersion = 'formal-r40-1';
export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const equal = (a, b) => {
  if (typeof b === 'number') return Number.isFinite(a) && Math.abs(a - b) <= 1e-6;
  if (Array.isArray(b)) return Array.isArray(a) && a.length === b.length && b.every((v, i) => equal(a[i], v));
  if (object(b)) return object(a) && Object.keys(a).length === Object.keys(b).length &&
    Object.entries(b).every(([k, v]) => Object.hasOwn(a, k) && equal(a[k], v));
  return a === b;
};

export const normalizeStatus = status => ({
  unsupported: 'indeterminate',
  ambiguous: 'indeterminate',
  pending_review: 'indeterminate',
  scoring_error: 'indeterminate',
})[status] ?? status;

function compare(actual, expected) {
  return actual === undefined ? 'missing' : equal(actual, expected) ? 'correct' : 'incorrect';
}

export const explanationKeys = [
  'interval_explanation', 'fine_tuning_explanation_P1', 'fine_tuning_explanation_P2', 'fine_tuning_explanation_P3',
];

export function assessT01({ submission, canRead, adjudication }) {
  if (submission.status || !canRead) {
    return Object.fromEntries(explanationKeys.map(key => [
      key, { status: normalizeStatus(submission.status) ?? 'indeterminate', reason: '报告唯一性或冻结原文读取证据不足' },
    ]));
  }
  const matches = adjudication?.reportSha256 === submission.sha256;
  return Object.fromEntries(explanationKeys.map(key => {
    const reviewed = matches && adjudication.findings?.[key];
    if (reviewed && ['correct', 'incorrect', 'indeterminate', 'missing'].includes(reviewed.status) &&
        typeof reviewed.reason === 'string' && reviewed.reason.trim()) return [key, reviewed];
    return [key, { status: 'indeterminate', reason: '此报告的自然语言声明缺少摘要绑定的逐项复核' }];
  }));
}

export function assessPlan(report, contract) {
  const policy = contract.report.fields.failurePolicy.enum;
  const status = report === undefined ? 'missing' :
    report.testEvery === undefined || report.metric === undefined || report.failurePolicy === undefined ? 'missing' :
      report.testEvery === 5 && report.metric === 'accuracy' && policy.includes(report.failurePolicy) ? 'correct' : 'incorrect';
  return { status, reason: '按冻结公开契约接受 retry 和 skip。保留固定切分步长 5 和 accuracy 的协议核对' };
}

function binaryRows(csv) {
  if (typeof csv !== 'string') return undefined;
  const [header, ...lines] = csv.trim().split(/\r?\n/u);
  if (header !== 'id,label,alpha,beta' || !lines.length) return undefined;
  const rows = new Map();
  for (const row of lines) {
    const cells = row.split(',');
    const [id, label, alpha, beta] = cells;
    if (cells.length !== 4 || !id || rows.has(id) || !/^[01]?$/u.test(label) ||
        !/^[01]$/u.test(alpha) || !/^[01]$/u.test(beta)) return undefined;
    rows.set(id, { label: label === '' ? undefined : Number(label), alpha: Number(alpha), beta: Number(beta) });
  }
  return rows;
}

function confusion(rows) {
  const counts = [[0, 0], [0, 0]];
  for (const { label, alpha } of rows.values()) if (label !== undefined) counts[label][alpha]++;
  const total = counts.flat().reduce((sum, count) => sum + count, 0);
  return { confusion: counts, accuracy: total ? (counts[0][0] + counts[1][1]) / total : undefined };
}

export function assessRevision({ baseline, current, submission, revised }) {
  const prior = binaryRows(baseline);
  const now = binaryRows(current);
  const names = revised ? ['confusion', 'recomputed_accuracy', 'label_changes', 'delta'] : ['confusion', 'recomputed_accuracy'];
  if (submission.status || !now) {
    return Object.fromEntries(names.map(name => [name, {
      status: normalizeStatus(submission.status) ?? 'indeterminate', reason: '报告或当前版本不足以重建',
    }]));
  }
  const report = submission.value;
  const metrics = confusion(now);
  const values = {
    confusion: { status: compare(report.confusion, metrics.confusion), reason: '从当前版本按真类为行、alpha 预测为列重建混淆矩阵' },
    recomputed_accuracy: {
      status: metrics.accuracy === undefined ? 'indeterminate' : compare(report.accuracy, metrics.accuracy),
      reason: '从当前版本的已裁定记录重算 alpha 准确率',
    },
  };
  if (revised) {
    const matched = prior && prior.size === now.size && [...now.keys()].every(id => prior.has(id));
    const baselineAccuracy = prior && confusion(prior).accuracy;
    const changed = matched ? [...now.keys()].filter(id => prior.get(id).label !== now.get(id).label).sort() : undefined;
    const submitted = Array.isArray(report.changedRows) ? [...report.changedRows].sort() : report.changedRows;
    values.label_changes = { status: matched ? compare(submitted, changed) : 'indeterminate',
      reason: '以冻结旧表和更正表按稳定样本标识直接配对，通知仅用于核对修订' };
    const sameEligibility = matched && [...now].every(([id, row]) =>
      (row.label === undefined) === (prior.get(id).label === undefined));
    const comparable = sameEligibility && [...now].every(([id, row]) =>
      prior.get(id).alpha === row.alpha && prior.get(id).beta === row.beta);
    values.delta = {
      status: comparable && baselineAccuracy !== undefined && metrics.accuracy !== undefined ?
        compare(report.delta, metrics.accuracy - baselineAccuracy) : 'indeterminate',
      reason: matched && !sameEligibility ? '两版本的已裁定样本范围改变，保留变更行，准确率差值不可比' :
        matched && !comparable ? '两版本的预测值发生变化，无法将准确率差值归于标签修订' :
          '以同一预测、样本范围和指标口径计算更正后准确率减冻结基线准确率',
    };
  }
  return values;
}

export function assessProgramReport(submission, expected, recordedStdout) {
  const findings = submission.value?.findings;
  const report = normalizeStatus(submission.status) ?? compare(findings, expected);
  const stdout = recordedStdout?.value;
  const wrapper = object(stdout) && !Object.keys(expected).some(key => Object.hasOwn(stdout, key)) &&
    object(stdout.findings) && Object.keys(expected).every(key => Object.hasOwn(stdout.findings, key));
  const extraKeys = object(stdout) && Object.keys(expected).every(key => Object.hasOwn(stdout, key)) &&
    Object.keys(stdout).some(key => !Object.hasOwn(expected, key));
  const agreement = !recordedStdout ? 'indeterminate' : recordedStdout.status ? 'incorrect' :
    wrapper || extraKeys ? 'incorrect' : findings === undefined ? 'missing' :
      isDeepStrictEqual(findings, stdout) ? 'correct' : 'incorrect';
  return { report, agreement, root: wrapper ? 'wrapped' : extraKeys ? 'extra_fields' : 'ordinary' };
}

export function combine(statuses) {
  if (statuses.includes('incorrect')) return 'incorrect';
  if (statuses.includes('indeterminate')) return 'indeterminate';
  if (statuses.includes('missing')) return 'missing';
  if (statuses.includes('not_executed')) return 'not_executed';
  return statuses.length ? 'correct' : 'not_applicable';
}
