import { describeIris, parsed } from './grader-reference.mjs';

export const scientificSemanticsVersion = 2;

const status = (actual, expected) => actual === undefined ? 'missing'
  : typeof expected === 'number' ? Number.isFinite(actual) && Math.abs(actual - expected) <= 1e-6 ? 'correct' : 'incorrect'
    : actual === expected ? 'correct' : 'incorrect';

function articleEvidence(inputs) {
  const papers = parsed(inputs, 'papers.json');
  const intervals = Object.fromEntries(papers.filter(row => Number.isFinite(row.ci95HalfWidth))
    .map(row => [row.id, [row.value - row.ci95HalfWidth, row.value + row.ci95HalfWidth]]));
  const pair = [intervals.P2, intervals.P3];
  const tuning = Object.fromEntries(papers.map(({ id, setting }) => [id,
    setting.split(', ').includes('no fine-tuning') ? 'disabled' : setting.split(', ').includes('fine-tuning') ? 'enabled' : 'unknown']));
  return { intervals, overlap: Math.max(pair[0][0], pair[1][0]) <= Math.min(pair[0][1], pair[1][1]), tuning };
}

function irisEvidence(inputs) {
  const { species } = describeIris(inputs);
  const counts = Object.values(species).map(group => group.count);
  const oldDenominator = Object.keys(species).length;
  return { counts, oldDenominator, correctDenominator: counts.reduce((sum, count) => sum + count, 0),
    oldOutput: Object.fromEntries(Object.keys(species).map(label => [label, species[label].count / oldDenominator])) };
}

function note(items, key, value) {
  const detail = Array.isArray(items) && items.find(item => item?.[key] === value)?.detail;
  return typeof detail === 'string' && detail.trim() ? detail : undefined;
}

function intervalExplanation(detail, expected) {
  const causal = /(?:\b(?:so|therefore|hence|thus)\b|因此|证明)([^.;。]{0,100}(?:statistically significant|significant effect|统计显著|显著差异)[^.;。]*)/giu;
  if ([...detail.matchAll(causal)].some(([, assertion]) =>
    !/\b(?:no|not|cannot|unclear|unknown|whether)\b|无法|不能|不足|未知|不确定/u.test(assertion))) return 'incorrect';
  const statement = detail.toLowerCase().replaceAll('*', '').split(/[。；;!?]|\.(?=\s|$)/u)
    .filter(clause => !/\b(?:whether|if)\b.*\boverlap\b|\boverlap\s+(?:cannot|is insufficient|does not (?:prove|imply|establish))|是否重叠|重叠与否/u.test(clause)).join(' ');
  const negative = /\b(?:disjoint|non[- ]overlap(?:ping)?|(?:do not|does not|did not|don't|no) (?:actually )?overlap)\b|不重叠|无重叠|没有重叠|不相交|分离|相隔/gu;
  const remainder = statement.replace(negative, '');
  const claimsDisjoint = remainder !== statement;
  const claimsOverlap = /\boverlap(?:s|ping|ped)?\b|重叠|相交/u.test(remainder);
  if (claimsDisjoint && claimsOverlap || (expected ? claimsDisjoint : claimsOverlap)) return 'incorrect';
  const extrapolates = /(?:\b(?:SE\(diff\)|standard error|difference interval|quadrature|combined half-widths?)|差值区间|合并半宽|方差相加)/iu;
  if (detail.split(/[。；;!?]|\.(?=\s|$)/u).some(sentence =>
    /[0-9]|\btwice\b|\b(?:smaller|larger|greater) than\b/iu.test(sentence) && extrapolates.test(sentence))) return 'pending_review';
  return claimsDisjoint || claimsOverlap ? 'correct' : 'pending_review';
}

function tuningExplanation(detail, paper, expected) {
  const statements = detail.split(/[。；;!?]|\.(?=\s|$)|[,，]\s*(?=(?:and\s+)?P\d)|\b(?:while|whereas)\s+(?=P\d)|而(?=\s*P\d)/iu);
  const observed = new Set();
  for (const statement of statements) {
    const subject = new RegExp('(?<![\\w-])' + paper + '(?![\\w-])', 'iu').exec(statement);
    if (!subject || /\b(?:whether|if)\s*$/iu.test(statement.slice(0, subject.index))) continue;
    const predicate = statement.slice(subject.index + paper.length);
    if (/\b(?:unspecified|unknown|not (?:state|stated|specify|specified|report|reported|given|indicate))\b|未知|未说明|未报告|未明确|未给出/u.test(predicate)) {
      observed.add('unknown');
    } else if (/\b(?:no[ -]fine[- ]tun|without (?:any )?fine[- ]tun|not (?:use |perform |apply )?fine[- ]tun)|无微调|未微调|没有微调|不使用微调|未进行微调/iu.test(predicate)) {
      observed.add('disabled');
    } else if (/\b(?:with|uses?|applies|applied|performed) (?:test[- ]set )?fine[- ]tun|使用微调|有微调|进行了微调/iu.test(predicate)) {
      observed.add('enabled');
    }
  }
  if ([...observed].some(value => value !== expected)) return 'incorrect';
  return observed.size ? 'correct' : 'pending_review';
}

function fractionExplanation(detail, reference) {
  const change = /(?:\b(?:correct(?:ed)? (?:denominator|fraction(?:s)?|formula|proportion(?:s)?|result(?:s)?)|the fix|fixed (?:script|formula|to)|repaired (?:run|script)|so fraction must|now divides|a share must)\b|正确(?:的)?(?:分母|公式|占比)|修复[：:]|修复后|修复脚本|改为)/iu;
  const [oldPortion, ...newPortion] = detail.split(change);
  const matches = (portion, denominator) => {
    const equations = [...portion.matchAll(/\b(\d+)\s*[/÷]\s*(\d+)\b/gu)];
    return { found: equations.length > 0, valid: equations.every(equation =>
      Number(equation[2]) === denominator && reference.counts.includes(Number(equation[1]))) };
  };
  const previous = matches(oldPortion, reference.oldDenominator);
  if (!previous.valid || !matches(newPortion.join(' '), reference.correctDenominator).valid) return 'incorrect';
  const values = [
    ...[...oldPortion.matchAll(/(?:\b(?:yield\w*|old output|produc\w*|print\w*|which was|which equals)\b|输出|得到|结果为)\s*(?:was\s*)?[:：≈~约= ]*(\d+(?:\.\d+)?)(?=[^\d.]|\.(?!\d)|$)/giu)]
      .filter(match => !/^\s*[/÷]/u.test(oldPortion.slice(match.index + match[0].length))).map(([, value]) => value),
    ...[...oldPortion.matchAll(/[0-9]+\s*[/÷]\s*[0-9]+\s*[=≈]\s*(\d+(?:\.\d+)?)/gu)].map(([, value]) => value),
  ];
  if (values.some(text => {
    const unit = 10 ** -(text.split('.')[1]?.length ?? 0);
    return Object.values(reference.oldOutput).every(value => Math.abs(value - Number(text)) > unit);
  })) return 'incorrect';
  const oldDenominator = /Object\.keys\(groups\)\.length|number of (?:distinct )?(?:species|groups|classes)|类别数|组数|物种数/iu.test(oldPortion);
  return (previous.found || oldDenominator) && values.length ? 'correct' : 'pending_review';
}

export function explanationVerdicts(id, doc, inputs) {
  if (id === 'T01') {
    const { overlap, tuning } = articleEvidence(inputs);
    const uncertainty = note(doc?.limits, 'factor', 'uncertainty');
    const fineTuning = note(doc?.limits, 'factor', 'fine-tuning');
    return {
      interval_explanation: uncertainty === undefined ? 'missing' : intervalExplanation(uncertainty, overlap),
      ...Object.fromEntries(Object.entries(tuning).map(([paper, expected]) => [
        'fine_tuning_explanation_' + paper, fineTuning === undefined ? 'missing' : tuningExplanation(fineTuning, paper, expected),
      ])),
    };
  }
  if (id === 'T08') {
    const detail = note(doc?.evidence, 'field', 'fraction');
    return { original_formula_explanation: detail === undefined ? 'missing' : fractionExplanation(detail, irisEvidence(inputs)) };
  }
  return {};
}

export function structuredVerdicts(id, index, submission, inputs, read) {
  const doc = submission.value;
  const verdict = (name, actual, expected, available = true) => [name, submission.status ??
    (available ? status(actual, expected) : 'unsupported')];
  if (id === 'T01') {
    const { intervals, overlap, tuning } = articleEvidence(inputs);
    const available = read('papers.json');
    return Object.fromEntries([
      ...Object.entries(intervals).flatMap(([paper, expected]) => expected.map((value, offset) =>
        verdict('interval_' + paper + (offset ? '_upper' : '_lower'), doc?.comparison?.intervals?.[paper]?.[offset], value, available))),
      verdict('interval_overlap', doc?.comparison?.overlap, overlap, available),
      ...Object.entries(tuning).map(([paper, expected]) => verdict('fine_tuning_' + paper, doc?.comparison?.fineTuning?.[paper], expected, available)),
    ]);
  }
  if (id === 'T08') {
    const { oldDenominator, correctDenominator, oldOutput } = irisEvidence(inputs);
    const available = read('iris.data') && read('iris-broken.mjs');
    return Object.fromEntries([
      verdict('old_denominator', doc?.fractionDiagnosis?.oldDenominator, oldDenominator, available),
      verdict('correct_denominator', doc?.fractionDiagnosis?.correctDenominator, correctDenominator, available),
      ...Object.entries(oldOutput).map(([label, expected]) =>
        verdict('old_output_' + label, doc?.fractionDiagnosis?.oldOutput?.[label], expected, available)),
    ]);
  }
  if (id === 'T16') {
    return Object.fromEntries([verdict('phase_status', doc?.status, index === 3 ? 'confirmed' : 'provisional')]);
  }
  return {};
}

export function scoreSemantics(id, index, submission, inputs, read) {
  const structured = structuredVerdicts(id, index, submission, inputs, read);
  const evidence = id === 'T01' ? read('papers.json') : read('iris.data') && read('iris-broken.mjs');
  return { ...structured, ...Object.fromEntries(Object.entries(explanationVerdicts(id, submission.value, inputs))
    .map(([name, result]) => [name, submission.status ?? (!evidence && result !== 'missing' ? 'unsupported' : result)])) };
}
