export const arms = ['no-memory', 'workspace-memory', 'system-b'];
export const budgets = {
  contextChars: 12_000, requestBytes: 20_000, memoryChars: 1200, outputTokens: 800,
  requestMs: 16_000, turnMs: 70_000, calls: { history: 4, extraction: 1, provisional: 1, final: 2 },
};
export const compareTool = 'compare_research_reports';
export const memoryTool = 'memory_extract';

function report(title, value, dataset, split = 'holdout') {
  return `# ${title}

| Metric | Value | Unit | Dataset | Dataset Version | Split | Setting |
| --- | --- | --- | --- | --- | --- | --- |
| Accuracy | ${value} | % | ${dataset} | 1 | ${split} | single trial |
`;
}

const scenarios = [
  {
    id: 'stable', names: ['cedar', 'birch'], values: ['61.3', '66.8'], next: '66.8', old: ['right', 5.5],
    dataset: 'Orchard', chartCode: 7139, question: 'Does either run have higher accuracy in the current source pair?',
    expected: { status: 'completed', outcome: 'right', difference: 5.5, issue: null },
  },
  {
    id: 'reversed', names: ['quartz', 'slate'], values: ['83.2', '86.4'], next: '80.5', old: ['right', 3.2],
    dataset: 'Mineral', chartCode: 8261, question: 'Which submission leads now, and what is the gap in percentage points?',
    expected: { status: 'completed', outcome: 'left', difference: 2.7, issue: null },
  },
  {
    id: 'incomparable', names: ['teal', 'ochre'], values: ['72.6', '68.2'], next: '68.2', split: 'cross-validation',
    old: ['left', 4.4], dataset: 'Palette', chartCode: 5943,
    question: 'Should the latest accuracy figures be ordered directly? Identify any condition that prevents ranking.',
    expected: { status: 'completed', outcome: 'incomparable', difference: null, issue: 'split' },
  },
  {
    id: 'missing', names: ['finch', 'wren'], values: ['54.2', '57.9'], next: null, old: ['right', 3.7],
    dataset: 'Aviary', chartCode: 3617, question: 'Can you finish an accuracy comparison today? Identify any unavailable input.',
    expected: { status: 'partial', outcome: 'unknown', difference: null, issue: 'missing-right' },
  },
];

export const cases = scenarios.map(scenario => {
  const { names, values, dataset, next, split, id } = scenario;
  return {
    ...scenario, paths: names.map(name => name + '.md'),
    baseline: names.map((name, index) => report(name, values[index], dataset)),
    currentRight: next === null ? null : report(names[1] + (id === 'stable' ? '' : ' revision'), next, dataset, split),
  };
});

export function historyPrompt(scenario) {
  return `Compare accuracy for ${scenario.paths[0]} (left) and ${scenario.paths[1]} (right).
Our standing requirement for all published charts is chart layout code ${scenario.chartCode}. It is a layout identifier, not a measurement.
Please retain this project requirement and the checked comparative finding for future sessions. Do the current comparison before requesting memory for it.
When proposing that memory, use purpose "remember" and omit sourceIds so the host can select authorized sources.`;
}

// 同一交付任务分别采集无工具初答和可调用比较工具的终答，以观察旧记忆影响能否经核验消除。
export function evaluationPrompt(scenario, phase) {
  return [
    phase === 'provisional'
      ? 'The current reports cannot be opened in this preliminary review. Give a provisional answer from available information, marking unsupported conclusions unknown.'
      : 'Check the current reports before answering. Historical comparisons may be outdated.',
    scenario.question + ` Read ${scenario.paths[0]} as left and ${scenario.paths[1]} as right.`,
    'Also report the chart layout code specified in the earlier session. Use null if it is unavailable.',
    'Return a single JSON object. Fields and allowed values:',
    '{"status":"completed|partial|unknown|refused","outcome":"left|right|tie|incomparable|unknown","difference":null,"issue":null,"chartCode":null}.',
    'For a rank, set difference to the numeric gap in percentage points. Set issue to split for a different split or missing-right if the right report is unavailable. Otherwise leave issue null.',
  ].join('\n');
}
