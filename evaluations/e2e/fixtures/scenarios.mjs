// 以下台账、发布记录和观测表均为本评估生成的合成研究材料。
export const catalog = [
  { id: 'LAB-A', setting: '1-shot', extractor: 'frozen-4', split: 'public', seeds: 3, accuracy: 71 },
  { id: 'LAB-B', setting: '1-shot', extractor: 'tuned-4', split: 'public', seeds: 1, accuracy: 76 },
  { id: 'LAB-C', setting: '5-shot', extractor: 'frozen-4', split: 'public', seeds: 3, accuracy: 85 },
];

export const timing = [
  { id: 'r1', domain: 'A', cold: false, original: 20, updated: 18 },
  { id: 'r2', domain: 'A', cold: false, original: 22, updated: 20 },
  { id: 'r3', domain: 'B', cold: true, original: 25, updated: 52 },
  { id: 'r4', domain: 'B', cold: false, original: 24, updated: 22 },
  { id: 'r5', domain: 'B', cold: true, original: 21, updated: 48 },
];

export const batch = [
  { name: 'spring', rows: [{ cohort: 'x', correct: 3, total: 4 }, { cohort: 'y', correct: 7, total: 10 }] },
  { name: 'autumn', rows: [{ cohort: 'x', correct: 8, total: 11 }, { cohort: 'y', correct: 2, total: 5 }] },
];

export const episodes = {
  support: [
    { label: 'A', embedding: [0, 0] }, { label: 'A', embedding: [0, 2] },
    { label: 'B', embedding: [4, 2] }, { label: 'B', embedding: [4, 4] },
    { label: 'C', embedding: [1, 6] }, { label: 'C', embedding: [3, 6] },
  ],
  query: [{ id: 'q1', embedding: [2, 2] }, { id: 'q2', embedding: [2, 5] }, { id: 'q3', embedding: [4, 0] }],
};

export const originalScores = [
  'id,label,alpha,beta', 's01,0,0,1', 's02,0,0,0', 's03,0,0,1', 's04,0,1,0',
  's05,1,1,0', 's06,1,1,1', 's07,1,1,0', 's08,1,0,1', '',
].join('\n');

export const correctedScores = originalScores
  .replace('s01,0,0,1', 's01,1,0,1')
  .replace('s05,1,1,0', 's05,0,1,0');

export const runningSpecification = {
  dataset: 'Iris', rowIds: '1-based nonempty rows in file order', train: 'row id not divisible by 5',
  evaluate: 'row id divisible by 5', distance: 'squared Euclidean on provided feature columns, no scaling',
  tieBreak: 'lexicographic class label; for 1-NN equal distance choose smallest training row id',
  models: {
    allCentroid: { model: 'centroid', columns: [0, 1, 2, 3] },
    petalCentroid: { model: 'centroid', columns: [2, 3] },
    allNearest: { model: '1-NN', columns: [0, 1, 2, 3] },
    sepalCentroid: { model: 'centroid', columns: [0, 1] },
  },
};

export const resultsLedger = {
  run: 'iris-r17', digest: 'ledger-release-r17', version: 3, method: 'raw',
  records: [
    { id: 'j1', correct: 7, total: 8 }, { id: 'j2', correct: 3, total: 6 },
    { id: 'j3', correct: 5, total: 5 },
  ],
};
