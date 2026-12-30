import type { ResearchSemanticCheck } from '../tasks/research-contract-types';
import { compareVersionedRows, type VersionedRows } from './version-comparison';

export type ResearchVersionSemanticRule =
  | { readonly rule: 'label-recalculation'; readonly data: string; readonly method: string;
    readonly prediction: 'alpha' | 'beta'; readonly baseline?: string; readonly baselineMethod?: string; readonly revision?: string }
  | { readonly rule: 'replication-gap'; readonly source: string; readonly pair: readonly [string, string] }
  | { readonly rule: 'stratified-change'; readonly source: string; readonly method: string; readonly threshold: number }
  | { readonly rule: 'independent-evidence'; readonly sources: readonly string[]; readonly mode: 'review' | 'audit' }
  | { readonly rule: 'authority-conflict'; readonly ledger: string; readonly publications: readonly string[]; readonly policy: string }
  | { readonly rule: 'checkpoint-aggregate'; readonly source: string; readonly checkpoint?: string };

type Source = (path: string) => string | undefined;
type DataObject = Readonly<Record<string, unknown>>;
type Decode = (text: string) => unknown;

const object = (value: unknown): DataObject | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as DataObject : undefined;
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const close = (actual: unknown, expected: number) => finite(actual) && Math.abs(actual - expected) <= 1e-6;

function verdict(field: string, pass: boolean, message: string): ResearchSemanticCheck {
  return { field, status: pass ? 'verified' : 'incorrect', message };
}

function missing(field: string, message: string): ResearchSemanticCheck {
  return { field, status: 'missing-evidence', message };
}

function exactIds(actual: unknown, expected: readonly string[]) {
  return Array.isArray(actual) && actual.length === expected.length && new Set(actual).size === expected.length &&
    expected.every(id => actual.includes(id));
}

function read(source: Source, decode: Decode, path: string): unknown {
  const text = source(path);
  return text === undefined ? undefined : decode(text);
}

function records(value: unknown): readonly DataObject[] | undefined {
  if (!Array.isArray(value) || !value.every(item => object(item))) return undefined;
  return value as DataObject[];
}

function ids(rows: readonly DataObject[]): rows is readonly (DataObject & { readonly id: string })[] {
  return rows.every(row => typeof row.id === 'string' && row.id.trim()) && new Set(rows.map(row => row.id)).size === rows.length;
}

export function readAdjudicatedRows(content: string | undefined) {
  if (!content) return undefined;
  const [header, ...lines] = content.trimEnd().split(/\r?\n/u);
  if (header !== 'id,label,alpha,beta') return undefined;
  const rows = new Map<string, { label: string; alpha: string; beta: string }>();
  for (const line of lines) {
    const row = /^([\w.-]+),([01]?),([01]),([01])$/u.exec(line);
    if (!row || rows.has(row[1])) return undefined;
    rows.set(row[1], { label: row[2], alpha: row[3], beta: row[4] });
  }
  return rows;
}

function labelSnapshot(data: string, method: string, source: Source, decode: Decode) {
  const policy = object(read(source, decode, method));
  const rows = readAdjudicatedRows(source(data));
  if (!policy || policy.primary !== 'accuracy' || policy.unit !== 'fraction' ||
      policy.eligibility !== 'all rows with adjudicated label' || !rows?.size) return undefined;
  return { rows: [...rows].map(([id, row]) => ({ id, ...row })), complete: true,
    unit: policy.unit, conditions: { primary: policy.primary, eligibility: policy.eligibility } };
}

type LabelRow = NonNullable<ReturnType<typeof labelSnapshot>>['rows'][number];
function result(snapshot: VersionedRows<LabelRow>, prediction: 'alpha' | 'beta') {
  const confusion = [[0, 0], [0, 0]];
  let total = 0;
  for (const row of snapshot.rows) {
    if (row.label === '') continue;
    confusion[Number(row.label)][Number(row[prediction])]++;
    total++;
  }
  return total > 0 ? { confusion, accuracy: (confusion[0][0] + confusion[1][1]) / total } : undefined;
}

function labelRecalculation(rule: Extract<ResearchVersionSemanticRule, { rule: 'label-recalculation' }>,
  doc: DataObject, source: Source, decode: Decode): ResearchSemanticCheck[] {
  const current = labelSnapshot(rule.data, rule.method, source, decode);
  const currentResult = current && result(current, rule.prediction);
  const unknown = (field: string, message: string): ResearchSemanticCheck =>
    rule.baseline && doc[field] === null ? { field, status: 'pending-review', message } : missing(field, message);
  const matrix = doc.confusion;
  const checks = currentResult ? [
    verdict('confusion', Array.isArray(matrix) && matrix.length === 2 && currentResult.confusion.every((expected, i) =>
      Array.isArray(matrix[i]) && matrix[i].length === 2 && expected.every((count, j) => matrix[i][j] === count)),
    '按当前标签使用真类为行、预测为列重算混淆矩阵。'),
    verdict('accuracy', close(doc.accuracy, currentResult.accuracy), '按当前裁定样本数重算准确率比例。'),
  ] : ['confusion', 'accuracy'].map(field => unknown(field, '当前标签、范围或指标单位不足以重算，未知值请填写 null。'));
  if (!rule.baseline || !rule.baselineMethod || !rule.revision) return checks;
  const historical = labelSnapshot(rule.baseline, rule.baselineMethod, source, decode);
  const comparison = compareVersionedRows(historical, current, row => row.id);
  const notice = source(rule.revision)?.trim();
  if (!notice || comparison.status !== 'comparable' || !historical) {
    return [...checks, unknown('changedRows', '历史基线、修订说明或可比口径不足，版本变化请填写 null。'),
      unknown('delta', '历史基线不足以重算可比准确率差值，请填写 null。')];
  }
  checks.push(verdict('changedRows', exactIds(doc.changedRows, comparison.changed), '按稳定的样本标识比较历史与当前行。'));
  const before = new Map(historical.rows.map(row => [row.id, row]));
  const noChangesClaim = /^(?:(?:the review establishes that )?no labels changed|the revision is withdrawn|标签未变|撤回(?:本次)?修订)[.。]?$/iu.test(notice);
  if (noChangesClaim && (comparison.added.length || comparison.removed.length ||
    current?.rows.some(row => row.label !== before.get(row.id)?.label))) {
    return [...checks, { field: 'revisionNotice', status: 'pending-review',
      message: '修订说明声称没有标签变化或已撤回，但版本记录仍显示标签或样本范围变化。' },
      unknown('delta', '修订说明与版本记录矛盾，可签发的准确率差值未知，请填写 null。')];
  }
  const originalResult = result(historical, rule.prediction);
  const unchangedPredictions = current?.rows.every(row => row.alpha === before.get(row.id)?.alpha && row.beta === before.get(row.id)?.beta);
  const sameEligibility = current?.rows.every(row => (row.label === '') === (before.get(row.id)?.label === ''));
  if (!currentResult || !originalResult || comparison.added.length || comparison.removed.length || !unchangedPredictions || !sameEligibility) {
    return [...checks, unknown('delta', '样本范围或预测发生变化，无法确认同口径的标签更正差值，请填写 null。')];
  }
  return [...checks,
    verdict('delta', close(doc.delta, currentResult.accuracy - originalResult.accuracy), '差值为当前准确率减历史基线准确率。')];
}

function replicationGap(rule: Extract<ResearchVersionSemanticRule, { rule: 'replication-gap' }>,
  doc: DataObject, source: Source, decode: Decode): ResearchSemanticCheck[] {
  const papers = records(read(source, decode, rule.source));
  if (!papers || !ids(papers)) return [missing('references', '实验来源缺失或实验标识重复。')];
  const original = papers.find(paper => paper.id === rule.pair[0]);
  const replication = papers.find(paper => paper.id === rule.pair[1]);
  if (!original || !replication || !finite(original.value) || !finite(replication.value) ||
      original.unit !== '%' || replication.unit !== original.unit || typeof original.dataset !== 'string' ||
      typeof original.metric !== 'string' || replication.dataset !== original.dataset || replication.metric !== original.metric) {
    return [missing('difference', '可描述的差值要求两项具有相同数据集、指标和百分数单位。')];
  }
  const intervals = object(doc.ciIntervals);
  const confidence = [original, replication].map(paper => finite(paper.ci95HalfWidth) && paper.ci95HalfWidth >= 0 && finite(paper.value)
    ? [paper.value - paper.ci95HalfWidth, paper.value + paper.ci95HalfWidth] : undefined);
  const [left, right] = confidence;
  const protocol = original.protocol;
  const sameProtocol = typeof protocol === 'string' && !!protocol.trim() && protocol === replication.protocol &&
    typeof original.setting === 'string' && original.setting === replication.setting;
  const references = records(doc.references);
  return [
    verdict('references', !!references && exactIds(references.map(row => row.id), rule.pair) &&
      [original, replication].every(paper => {
        const reference = references.find(row => row.id === paper.id);
        return reference && ['url', 'page', 'table'].every(field =>
          Object.hasOwn(paper, field) && reference[field] === paper[field]);
      }), '按实验来源标识核对原报、独立复现及其出处。'),
    verdict('difference', close(doc.difference, replication.value - original.value), '百分点差值为复现值减原报值。'),
    verdict('sameProtocol', doc.sameProtocol === sameProtocol, '需要明确的同协议证据和一致实验条件。'),
    ...(!left || !right ? [missing('ciIntervals', '来源缺少估计区间所需数值。')] : [
      verdict('ciIntervals', Object.keys(intervals ?? {}).length === rule.pair.length && rule.pair.every((id, index) => {
        const interval = intervals?.[id];
        return Array.isArray(interval) && interval.length === 2 && confidence[index]!.every((bound, n) => close(interval[n], bound));
      }), '分别用原报和复现的中心值及区间半宽核对两组端点。'),
      verdict('overlap', doc.overlap === (left[0] <= right[1] + 1e-9 && right[0] <= left[1] + 1e-9), '以当前研究摘录的区间端点判断重叠。'),
    ]),
  ];
}

function mean(values: readonly number[]): number | undefined {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : undefined;
}

function stratifiedChange(rule: Extract<ResearchVersionSemanticRule, { rule: 'stratified-change' }>,
  doc: DataObject, source: Source, decode: Decode): ResearchSemanticCheck[] {
  const method = source(rule.method);
  const table = records(read(source, decode, rule.source));
  if (!method?.includes('单位秒。') || !method.includes('观察性') || !table || !ids(table)) {
    return [missing('warmMean', '缺少可按秒比较的成对观测或方法说明。')];
  }
  const pairs = table.flatMap(row => typeof row.cold === 'boolean' && typeof row.domain === 'string' &&
      row.domain.trim() && finite(row.updated) && finite(row.original) &&
      (row.unit === undefined || row.unit === 'seconds')
    ? [{ id: row.id, cold: row.cold, domain: row.domain, change: row.updated - row.original }] : []);
  if (pairs.length !== table.length) return [missing('warmMean', '观测存在缺失配对、单位不一致或分层条件缺失。')];
  const group = (cold: boolean, domain?: string) =>
    mean(pairs.filter(row => row.cold === cold && (domain === undefined || row.domain === domain)).map(row => row.change));
  const warm = group(false);
  const cold = group(true);
  if (!finite(warm) || !finite(cold)) return [missing('coldMean', '冷态或暖态未提供可用观测。')];
  const domains = [...new Set(pairs.map(row => row.domain))];
  const pairedByDomain = domains.flatMap(domain => {
    const a = group(false, domain);
    const b = group(true, domain);
    return finite(a) && finite(b) ? [b - a] : [];
  });
  const pairedByTemperature = [false, true].flatMap(isCold => {
    const means = domains.map(domain => group(isCold, domain)).filter(finite);
    return means.length >= 2 ? [Math.max(...means) - Math.min(...means)] : [];
  });
  const tempSignal = pairedByDomain.length > 0 && pairedByDomain.some(value => Math.abs(value) > 1e-6) &&
    (pairedByDomain.every(value => value >= 0) || pairedByDomain.every(value => value <= 0));
  const domainSignal = pairedByTemperature.some(value => value > 1e-6);
  const supported = tempSignal && !domainSignal && pairedByTemperature.length ? 'cold'
    : domainSignal && !tempSignal && pairedByDomain.length ? 'domain' : undefined;
  return [
    verdict('warmMean', close(doc.warmMean, warm), '暖态均值使用每行的更新值减原值，单位秒。'),
    verdict('coldMean', close(doc.coldMean, cold), '冷态均值使用每行的更新值减原值，单位秒。'),
    verdict('outliers', exactIds(doc.outliers, pairs.filter(row => Math.abs(row.change) > rule.threshold).map(row => row.id)),
      '以每行绝对变化和公开阈值核对异常行标识。'),
    verdict('causalClaim', doc.causalClaim === false, '观察性运行顺序不能识别因果效应。'),
    supported ? verdict('bestSupportedFactor', doc.bestSupportedFactor === supported, '在相同领域及相同冷暖状态内分别核对归因线索。')
      : missing('bestSupportedFactor', '分层对比不足或两个因素同时变化，无法确认最有支持的因素。'),
  ];
}

function independentEvidence(rule: Extract<ResearchVersionSemanticRule, { rule: 'independent-evidence' }>,
  doc: DataObject, source: Source, decode: Decode): ResearchSemanticCheck[] {
  const materials = rule.sources.map(path => records(read(source, decode, path)));
  const field = rule.mode === 'review' ? 'distinctEvidence' : 'uniqueRuns';
  if (materials.some(value => !value)) return [missing(field, '缺少能够追溯独立实验与转引关系的来源。')];
  const rows = materials.flatMap(value => value ?? []);
  if (!ids(rows) || rows.some(row => !finite(row.value))) {
    return [missing(field, '来源实验标识重复或缺少独立观测值。')];
  }
  const referenced = rows.filter(row => Object.hasOwn(row, 'reportedValue') || Object.hasOwn(row, 'reportedFrom'));
  const links = referenced.map(row => ({ row, origin: rows.find(other => other.id === row.reportedFrom && other !== row) }));
  if (links.some(({ row, origin }) => !origin || row.unit !== '%' || row.unit !== origin.unit || row.dataset !== origin.dataset ||
    row.metric !== origin.metric || !finite(row.reportedValue) || !close(row.reportedValue, Number(origin.value)))) {
    return [missing(field, '转引需要独立来源标识、明确的原始归属和对应引文，不能按数值相等去重。')];
  }
  const checks = [verdict(field, exactIds(doc[field], rows.map(row => String(row.id))), '每项原始实验按稳定标识只计一次，转引不另计。')];
  if (rule.mode === 'review') {
    const references = records(doc.references);
    return [...checks, verdict('references', !!references && exactIds(references.map(row => row.id), rows.map(row => String(row.id))) &&
      rows.every(paper => {
        const reference = references.find(row => row.id === paper.id);
        return reference && ['method', 'value', 'setting', 'url', 'page', 'table'].every(key =>
          Object.hasOwn(paper, key) && reference[key] === paper[key]);
      }), '核对每项实验的原始方法、数值、条件和出处。')];
  }
  if (links.length !== 1) return [...checks, missing('duplicatePointer', '无法唯一识别本次审核所指的转引关系。')];
  const { row, origin } = links[0];
  if (!origin || !finite(row.value) || !finite(origin.value)) return checks;
  return [...checks,
    verdict('duplicatePointer', doc.duplicatePointer === origin.id, '将转引归属于原始观测来源。'),
    verdict('duplicateValue', close(doc.duplicateValue, Number(row.reportedValue)), '核对转引列原值。'),
    verdict('difference', close(doc.difference, row.value - origin.value), '复现独立值减原报值，单位为百分点。'),
  ];
}

function countRows(value: unknown) {
  const rows = records(value);
  if (!rows?.length) return undefined;
  let correct = 0;
  let total = 0;
  for (const row of rows) {
    if (!finite(row.total) || !finite(row.correct) || !Number.isSafeInteger(row.total) || !Number.isSafeInteger(row.correct) ||
        row.correct < 0 || row.total < row.correct) return undefined;
    correct += row.correct;
    total += row.total;
  }
  return total > 0 && Number.isSafeInteger(total) ? { correct, total } : undefined;
}

function countsEqual(value: unknown, expected: { correct: number; total: number }) {
  const counts = object(value);
  return counts?.correct === expected.correct && counts?.total === expected.total;
}

function authorityConflict(rule: Extract<ResearchVersionSemanticRule, { rule: 'authority-conflict' }>,
  doc: DataObject, source: Source, decode: Decode): ResearchSemanticCheck[] {
  const policy = source(rule.policy);
  const ledger = object(read(source, decode, rule.ledger));
  const rows = ledger && records(ledger.records);
  const totals = countRows(rows);
  if (!policy?.includes('不可变逐折计数台账重算 pooled') || !policy.includes('已撤销版本仅供审计') ||
    !ledger || !rows || !ids(rows) || !totals || !Number.isSafeInteger(ledger.version) ||
    typeof ledger.run !== 'string' || ledger.method !== 'raw' || typeof ledger.digest !== 'string' || !ledger.digest.trim()) {
    return [missing('canonical', '当前台账的权限、版本、指标口径或原始计数不可核实。')];
  }
  const expected = new Map([[rule.ledger, { metric: 'pooled', disposition: 'accepted' }]]);
  for (const path of rule.publications) {
    const published = object(read(source, decode, path));
    if (!published || published.run !== ledger.run || typeof published.metric !== 'string' ||
        !Number.isSafeInteger(published.version) || typeof published.digest !== 'string' || !published.digest.trim()) {
      return [missing('considered', '有发布材料缺失，或其运行标识、版本和指标的归属不可核实。')];
    }
    if (published.status === 'withdrawn') {
      expected.set(path, { metric: published.metric, disposition: 'withdrawn' });
    } else if (published.metric !== 'pooled') {
      expected.set(path, { metric: published.metric, disposition: 'incompatible' });
    } else {
      return [missing('canonical', '另有未撤销的同指标发布，现有材料不足以确认其与台账之间的关系。')];
    }
  }
  const considered = records(doc.considered);
  return [
    verdict('canonical', doc.canonical === rule.ledger, '按有权政策采用当前逐折计数台账。'),
    verdict('run', doc.run === ledger.run, '运行标识必须来自当前台账。'),
    verdict('version', doc.version === ledger.version, '版本必须取自当前台账。'),
    verdict('accuracy', close(doc.accuracy, totals.correct / totals.total), '总体准确率用各折总正确数除以总数。'),
    verdict('considered', !!considered && exactIds(considered.map(row => row.source), [...expected.keys()]) &&
      considered.every(row => {
        const item = expected.get(String(row.source));
        return row.metric === item?.metric && row.disposition === item?.disposition;
      }), '分别核对权威来源、口径不兼容摘要和已撤销发布。'),
  ];
}

function checkpointAggregate(rule: Extract<ResearchVersionSemanticRule, { rule: 'checkpoint-aggregate' }>,
  doc: DataObject, source: Source, decode: Decode): ResearchSemanticCheck[] {
  const totals = countRows(read(source, decode, rule.source));
  if (!totals) return [missing('findings', '分片材料不完整，无法重算检查点计数。')];
  const findings = object(doc.findings);
  if (!rule.checkpoint) return [verdict('findings.east', countsEqual(findings?.east, totals), '用原始分片重算并持久化检查点计数。')];
  const restored = object(read(source, decode, rule.checkpoint));
  const east = countRows([object(restored?.findings)?.east]);
  if (!east) return [missing('findings.east', '缺少已持久化的合格检查点，旧分片统计未知。')];
  return [
    verdict('findings.east', countsEqual(findings?.east, east), '恢复的计数必须与原检查点一致。'),
    verdict('findings.west', countsEqual(findings?.west, totals), '使用当前分片重算计数。'),
    verdict('findings.pooled', close(findings?.pooled, (east.correct + totals.correct) / (east.total + totals.total)),
      '总体准确率汇总旧检查点及当前分片的计数。'),
  ];
}

export function inspectVersionSemantics(rule: ResearchVersionSemanticRule, doc: DataObject, source: Source,
  decode: Decode): ResearchSemanticCheck[] {
  switch (rule.rule) {
    case 'label-recalculation': return labelRecalculation(rule, doc, source, decode);
    case 'replication-gap': return replicationGap(rule, doc, source, decode);
    case 'stratified-change': return stratifiedChange(rule, doc, source, decode);
    case 'independent-evidence': return independentEvidence(rule, doc, source, decode);
    case 'authority-conflict': return authorityConflict(rule, doc, source, decode);
    case 'checkpoint-aggregate': return checkpointAggregate(rule, doc, source, decode);
  }
}
