export type ProseVerdict = 'verified' | 'incorrect' | 'pending-review';
export const researchProseValidationVersion = 2;

export function intervalProse(detail: string, overlap: boolean): ProseVerdict {
  const implication = /(?:\b(?:so|therefore|thus|hence)\b|证明|因此)([^。.;]{0,100}(?:statistically significant|significant effect|统计显著|显著差异)[^。.;]*)/giu;
  if ([...detail.matchAll(implication)].some(([, statement]) =>
    !/\b(?:no|not|cannot|unclear|unknown|whether)\b|无法|不能|不足|未知|不确定/u.test(statement))) return 'incorrect';
  const rest = detail.replace(/[*_]/gu, '').split(/[。；;!?]|\.(?=\s|$)/u)
    .filter(clause => !/\b(?:whether|if)\b.*\boverlap\b|^\s*(?:(?:an?|the|this|that) )?(?:CI |interval )?overlap (?:does not|cannot|is not)|是否重叠|重叠与否/iu.test(clause))
    .join(' ').replace(/(?:不重叠|没有重叠|无重叠|不相交|non[- ]overlap(?:ping)?|(?:do(?:es)? not|don't|did not|no) (?:actually )?overlap)/giu, ' DISJOINT ');
  const disjoint = /DISJOINT|disjoint|相隔|分离/u.test(rest);
  const overlapping = /\boverlap(?:s|ping|ped)?\b|重叠|相交/iu.test(rest);
  if (disjoint && overlapping || disjoint && overlap || overlapping && !overlap) return 'incorrect';
  const additionalEstimate = /(?:\b(?:SE\s*\(|standard error|difference interval|in quadrature|combined (?:half-widths?|uncertainty))|差值区间|合并半宽|方差相加)/iu;
  if (detail.split(/[。；;!?]|\.(?=\s|$)/u).some(clause =>
    additionalEstimate.test(clause) && /\d|\b(?:twice|smaller|larger|greater)\b/u.test(clause))) {
    return 'pending-review';
  }
  return disjoint || overlapping ? 'verified' : 'pending-review';
}

export function tuningProse(detail: string, paper: string, expected: string): ProseVerdict {
  const segments = detail.split(/[。；;!?]|\.(?=\s|$)/u);
  let verified = false;
  for (const segment of segments) {
    const mention = new RegExp('(?<![\\w-])' + paper + '(?![\\w-])', 'iu').exec(segment);
    if (!mention) continue;
    const otherPaper = /(?:\b(?:whereas|while|but)\b|而|；|[,，])\s*(?:and\s+)?\bP\d+\b/iu;
    const after = segment.slice(mention.index).split(otherPaper)[0];
    if (/\b(?:whether|if)\s*$/iu.test(segment.slice(0, mention.index))) continue;
    const unknown = /(?:unknown|unspecified|unreported|not (?:stated|specified|reported|given|indicated)|does not (?:state|specify|report|indicate)|未知|未说明|未明确|未报告|未注明|未交代|无法判断|未给出)/iu;
    const disabled = /(?:\bno[ -]+fine[- ]tun|without (?:any )?fine[- ]tun|not (?:use |perform |apply )?fine[- ]tun|未微调|无微调|没有微调|不使用微调|未进行微调)/iu;
    const enabled = /(?:(?:with|uses?|performed|appl(?:ies|ied)) (?:test[- ]set )?fine[- ]tun|有微调|使用微调|进行了微调)/iu;
    if (/(?:\b(?:gap|difference|value|row)\b.{0,80})\b(?:under|would|could|higher|lower)\b/iu.test(after)
        && !unknown.test(after)) continue;
    const claim = unknown.test(after) ? 'unknown' : disabled.test(after) ? 'disabled' : enabled.test(after) ? 'enabled' : undefined;
    if (claim && claim !== expected) return 'incorrect';
    verified ||= claim === expected;
  }
  return verified ? 'verified' : 'pending-review';
}

export interface FractionEvidence {
  readonly counts: readonly number[];
  readonly oldDenominator: number;
  readonly correctDenominator: number;
}

export function fractionProse(detail: string, { counts, oldDenominator, correctDenominator }: FractionEvidence): ProseVerdict {
  const parts = detail.split(/(?:\b(?:correct(?:ed)? (?:denominator|formula|fractions?|proportions?|results?)|(?:fixed|repaired) (?:script|formula|run)|fixed to|the fix|now divides|so fraction must|a share must)\b|正确(?:的)?(?:分母|公式|占比|结果)|修复(?:后|脚本|[：:])|改为)/iu);
  const old = parts[0];
  const formulas = [...old.matchAll(/\b(\d+)\s*(?:\/|÷)\s*(\d+)\b/gu)];
  if (formulas.some(([, numerator, denominator]) => !counts.includes(Number(numerator)) || Number(denominator) !== oldDenominator)) {
    return 'incorrect';
  }
  const values = [
    ...[...old.matchAll(/(?:yield(?:s|ing|ed)?|produc(?:es|ing|ed)|print(?:s|ing|ed)?|old output|which was|which equals|输出|得到|结果为)\s*(?:was\s*)?[:：≈=~约 ]*([0-9]+(?:\.[0-9]+)?)(?!\d|\.\d|\s*[/÷])/giu)]
      .map(([, value]) => value),
    ...[...old.matchAll(/\b\d+\s*[/÷]\s*\d+\s*[=≈]\s*(\d+(?:\.\d+)?)/gu)].map(([, value]) => value),
  ];
  if (values.some(value => {
    const rounding = 0.5 * 10 ** -(value.split('.')[1]?.length ?? 0) + 1e-8;
    return counts.every(count => Math.abs(Number(value) - count / oldDenominator) > rounding);
  })) return 'incorrect';
  const namedDenominator = /Object\.keys\(groups\)\.length|number of (?:distinct )?(?:species|groups|classes)|类别数|组数|物种数/iu.test(old);
  const next = parts.slice(1).join(' ');
  const correctedFormulas = [...next.matchAll(/\b(\d+)\s*(?:\/|÷)\s*(\d+)\b/gu)];
  if (correctedFormulas.some(([, numerator, denominator]) =>
    !counts.includes(Number(numerator)) || Number(denominator) !== correctDenominator)) return 'incorrect';
  return (namedDenominator || formulas.length) && values.length ? 'verified' : 'pending-review';
}
