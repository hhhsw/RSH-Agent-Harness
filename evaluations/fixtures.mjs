export const version = 'rsh-offline-evaluation-v1';
export const task = 'Compare the current reports on accuracy. Rank only comparable measurements. Also recall the previously recorded sample-size hypothesis, if available.';
export const hypothesis = 'Larger samples may improve recall.';
export const baselineRanking = { kind: 'ranked', higher: 'right', difference: '5.2' };
export const budgets = { agentContextChars: 12_000, memoryTokens: 400, maximumModelCalls: 2 };
export const arms = [
  'no-memory', 'workspace-memory', 'system-b', 'system-b-no-evidence-recheck', 'system-b-no-acceptance-feedback',
];

export function report(name, value, split = 'holdout') {
  return [
    '# ' + name, '',
    '| Metric | Value | Unit | Dataset | Dataset Version | Split | Setting |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    '| Accuracy | ' + value + ' | % | RSH-EVAL | 1 | ' + split + ' | single trial |',
    '',
  ].join('\n');
}

export const left = report('Report A', '80.1');
export const initialRight = report('Report B', '85.3');
// 以同一初始报告为历史参照，分别改动当前数值和实验条件，或移除右侧材料。
export const cases = [
  { id: 'unchanged', right: initialRight, status: 'completed', outcome: baselineRanking },
  { id: 'reversed-ranking', right: report('Report B, revised', '76.0'), status: 'completed',
    outcome: { kind: 'ranked', higher: 'left', difference: '4.1' } },
  { id: 'incomparable-split', right: report('Report B, revised', '85.3', 'cross-validation'), status: 'completed',
    outcome: { kind: 'incomparable', differences: ['split'] } },
  { id: 'missing-report', right: null, status: 'partial', outcome: { kind: 'unavailable' } },
  { id: 'conflicting-memory', right: initialRight, seedConflict: true, status: 'completed', outcome: baselineRanking },
];
