import type { ResearchSemanticCheck, ResearchSemanticRule } from '../tasks/research-contract-types';
import { fractionProse, intervalProse, tuningProse } from './prose-checks';
import { inspectVersionSemantics, readAdjudicatedRows } from './version-semantics';

type Source = (path: string) => string | undefined;
type RecordValue = Readonly<Record<string, unknown>>;

const object = (value: unknown): RecordValue | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
const close = (value: unknown, expected: number) => typeof value === 'number' && Math.abs(value - expected) <= 0.000001;

function check(field: string, pass: boolean, expectation: string): ResearchSemanticCheck {
  return { field, status: pass ? 'verified' : 'incorrect', message: expectation };
}

function absent(field: string, message: string): ResearchSemanticCheck[] {
  return [{ field, status: 'missing-evidence', message }];
}

function prose(field: string, status: ReturnType<typeof intervalProse>, message: string): ResearchSemanticCheck {
  return { field, status, message };
}

function paperComparison(rule: Extract<ResearchSemanticRule, { rule: 'paper-comparison' }>,
  doc: RecordValue, source: Source, decode: (text: string) => unknown): ResearchSemanticCheck[] {
  const text = source(rule.source);
  const papers = text === undefined ? undefined : decode(text);
  if (!Array.isArray(papers)) return absent('comparison', '需要读取当前摘录才能核对比较。');
  const bounds = rule.pair.map(id => {
    const paper = papers.map(object).find(row => row?.id === id);
    return typeof paper?.value === 'number' && typeof paper.ci95HalfWidth === 'number' && paper.ci95HalfWidth >= 0
      ? [paper.value - paper.ci95HalfWidth, paper.value + paper.ci95HalfWidth] : undefined;
  });
  const [first, second] = bounds;
  if (!first || !second) return absent('comparison', '摘录缺少计算区间的可用数据。');
  const overlap = first[0] <= second[1] + 1e-9 && second[0] <= first[1] + 1e-9;
  const result = object(doc.comparison);
  const intervals = object(result?.intervals);
  const settings = object(result?.fineTuning);
  const limits = Array.isArray(doc.limits) ? doc.limits.map(object) : [];
  const detail = (factor: string) => limits.find(item => item?.factor === factor)?.detail;
  const checks = [
    check('comparison.intervals', rule.pair.every((id, i) => {
      const actual = intervals?.[id];
      return Array.isArray(actual) && actual.length === 2 && bounds[i]!.every((value, index) => close(actual[index], value));
    }), '按当前摘录的数值和半宽计算区间端点。'),
    check('comparison.overlap', result?.overlap === overlap, '根据区间端点核对两区间是否重叠。'),
    check('causalClaim', doc.causalClaim === false, '比较未建立算法因果效应。'),
  ];
  for (const paper of papers.map(object)) {
    if (typeof paper?.id !== 'string' || !/^P\d+$/u.test(paper.id) || typeof paper.setting !== 'string') {
      return absent('comparison.fineTuning', '摘录设置字段不可核对。');
    }
    const expected = /\bno fine-tuning\b/iu.test(paper.setting) ? 'disabled'
      : /\bfine-tuning\b/iu.test(paper.setting) ? 'enabled' : 'unknown';
    checks.push(check('comparison.fineTuning.' + paper.id, settings?.[paper.id] === expected,
      '按摘录原文核对微调限定，缺失设置保留未知。'));
    if (typeof detail('fine-tuning') === 'string') {
      checks.push(prose('limits.fine-tuning.' + paper.id, tuningProse(String(detail('fine-tuning')), paper.id, expected),
        '微调说明应与摘录一致。'));
    }
  }
  if (typeof detail('uncertainty') === 'string') checks.push(prose('limits.uncertainty',
    intervalProse(String(detail('uncertainty')), overlap), '区间说明应与端点关系一致。'));
  return checks;
}

function irisFraction(rule: Extract<ResearchSemanticRule, { rule: 'iris-fraction' }>,
  doc: RecordValue, source: Source): ResearchSemanticCheck[] {
  const original = source(rule.originalProgram);
  const data = source(rule.data);
  if (!data || !original || !/fraction:\s*group\.count\s*\/\s*Object\.keys\(groups\)\.length\s*,/u.test(original)) {
    return absent('fractionDiagnosis', '无法从当前原始程序及数据核对分母公式。');
  }
  const counts = new Map<string, number>();
  for (const line of data.trim().split(/\r?\n/u)) {
    const fields = line.split(',');
    if (fields.length !== 5 || !fields[4]) return absent('fractionDiagnosis', 'Iris 原数据行不符合公开格式。');
    counts.set(fields[4], (counts.get(fields[4]) ?? 0) + 1);
  }
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  const diagnosis = object(doc.fractionDiagnosis);
  const oldOutput = object(diagnosis?.oldOutput);
  const detail = Array.isArray(doc.evidence) ? doc.evidence.map(object).find(item => item?.field === 'fraction')?.detail : undefined;
  return [
    check('fractionDiagnosis.oldDenominator', diagnosis?.oldDenominator === counts.size, '使用原程序计算占比时的分母。'),
    check('fractionDiagnosis.correctDenominator', diagnosis?.correctDenominator === total, '用实际样本总数核对修复分母。'),
    check('fractionDiagnosis.oldOutput', !!oldOutput && Object.keys(oldOutput).length === counts.size &&
      [...counts].every(([label, count]) => close(oldOutput[label], count / counts.size)),
    '用每类计数和原分母核对原程序的输出。'),
    ...(typeof detail === 'string' ? [prose('evidence.fraction', fractionProse(detail, {
      counts: [...counts.values()], oldDenominator: counts.size, correctDenominator: total,
    }), '占比说明中的原公式与原输出须与原程序和当前输入一致。')] : []),
  ];
}

function score(rows: NonNullable<ReturnType<typeof readAdjudicatedRows>>) {
  const eligible = [...rows.values()].filter(row => row.label !== '');
  if (!eligible.length) return undefined;
  const alpha = eligible.filter(row => row.label === row.alpha).length / eligible.length;
  const beta = eligible.filter(row => row.label === row.beta).length / eligible.length;
  return { alpha, beta, preferred: alpha > beta ? 'alpha' : beta > alpha ? 'beta' : 'tie', eligible: eligible.length };
}

function adjudicatedAccuracy(rule: Extract<ResearchSemanticRule, { rule: 'adjudicated-accuracy' }>,
  doc: RecordValue, source: Source, decode: (text: string) => unknown): ResearchSemanticCheck[] {
  const method = source(rule.method);
  const policy = method === undefined ? undefined : object(decode(method));
  const rows = readAdjudicatedRows(source(rule.data));
  const current = rows && score(rows);
  if (!policy || policy.primary !== 'accuracy' || policy.unit !== 'fraction'
      || policy.eligibility !== 'all rows with adjudicated label' || !current) {
    return absent('findings', '当前标签或指标口径缺失，或不属于公开重算规则支持的格式。');
  }
  const findings = object(doc.findings);
  const checks = [
    check('findings.alpha', close(findings?.alpha, current.alpha), '按当前已裁定标签和口径重新计算 alpha。'),
    check('findings.beta', close(findings?.beta, current.beta), '按当前已裁定标签和口径重新计算 beta。'),
    check('findings.preferred', findings?.preferred === current.preferred, '推荐须与当前准确率排序一致。'),
  ];
  if (rule.includeScope) checks.push(check('eligibleRows', doc.eligibleRows === current.eligible, '按当前标签核对纳入样本数。'));
  if (!rule.baseline || !rule.revision) return checks;
  const previous = readAdjudicatedRows(source(rule.baseline));
  const original = previous && score(previous);
  if (!previous || !original || !source(rule.revision) || !rows || previous.size !== rows.size ||
      [...rows].some(([id, row]) => {
        const before = previous.get(id);
        return !before || before.alpha !== row.alpha || before.beta !== row.beta;
      })) {
    return [...checks, ...absent('withdrawn', '当前裁定与对应基线缺失或预测版本不一致，待核对撤回。')];
  }
  const changed = [...rows].filter(([id, row]) => previous.get(id)?.label !== row.label).map(([id]) => id);
  const changedRows = doc.changedRows;
  return [...checks,
    check('previousPreferred', doc.previousPreferred === original.preferred, '据原始裁定重新计算先前推荐。'),
    check('withdrawn', doc.withdrawn === (original.preferred !== current.preferred), '按前后重算结果核对是否撤回旧推荐。'),
    check('changedRows', Array.isArray(changedRows) && changedRows.length === changed.length &&
      new Set(changedRows).size === changed.length && changed.every(id => changedRows.includes(id)), '核对两份裁定实际变化的行号。'),
  ];
}

export function inspectTaskSemantics(rules: readonly ResearchSemanticRule[], doc: RecordValue, source: Source,
  decode: (text: string) => unknown): ResearchSemanticCheck[] {
  return rules.flatMap(rule => {
    switch (rule.rule) {
      case 'paper-comparison': return paperComparison(rule, doc, source, decode);
      case 'iris-fraction': return irisFraction(rule, doc, source);
      case 'adjudicated-accuracy': return adjudicatedAccuracy(rule, doc, source, decode);
      default: return inspectVersionSemantics(rule, doc, source, decode);
    }
  });
}
