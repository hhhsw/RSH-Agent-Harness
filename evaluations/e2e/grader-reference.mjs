// 本模块只在评分宿主使用。参考实现独立读取冻结输入，隐藏用例从不进入任务工作区。
export const doi = '10.24432/C56C76';
export const parsed = (files, filename) => JSON.parse(files[filename]);
export const total = (values) => values.reduce((sum, value) => sum + value, 0);
export const mean = (values) => total(values) / values.length;

export function irisRows(text) {
  return text.trim().split(/\r?\n/).map((line, index) => {
    const cells = line.split(',');
    return { id: index + 1, label: cells.pop(), x: cells.map(Number) };
  });
}

export function describeIris(files, details = false) {
  const rows = irisRows(files['iris.data']);
  const species = Object.fromEntries([...new Set(rows.map((row) => row.label))].map((label) => {
    const classRows = rows.filter((row) => row.label === label);
    return [label, {
      count: classRows.length,
      meanPetalLength: mean(classRows.map((row) => row.x[2])),
      ...(details ? { meanSepalLength: mean(classRows.map((row) => row.x[0])) }
        : { fraction: classRows.length / rows.length }),
    }];
  }));
  return details ? {
    n: rows.length, species,
    petalMacroMean: mean(Object.values(species).map((group) => group.meanPetalLength)),
    petalPooledMean: mean(rows.map((row) => row.x[2])),
  } : { species };
}

export function scoreRows(files, protocol = 3) {
  return files['scores.csv'].trim().split('\n').slice(1).map((row) => {
    const [id, label, alpha, beta] = row.split(',');
    return { id, label: protocol >= 4 && label === '' ? undefined : Number(label), alpha: Number(alpha), beta: Number(beta) };
  });
}

export function claims(files, protocol = 3) {
  const rows = scoreRows(files, protocol).filter(row => row.label !== undefined);
  const alpha = mean(rows.map((row) => Number(row.alpha === row.label)));
  const beta = mean(rows.map((row) => Number(row.beta === row.label)));
  return { alpha, beta, preferred: alpha === beta ? 'tie' : alpha > beta ? 'alpha' : 'beta' };
}

export function confusion(files, protocol = 3) {
  const matrix = [[0, 0], [0, 0]];
  for (const row of scoreRows(files, protocol)) if (row.label !== undefined) matrix[row.label][row.alpha]++;
  return matrix;
}

export function clean(files) {
  const rows = files['observations.csv'].trim().split('\n').slice(1);
  const groups = new Map();
  const excluded = [];
  for (const [index, row] of rows.entries()) {
    const [name, cell] = row.split(',');
    const group = name.trim().toLowerCase();
    const value = Number(cell);
    if (!cell.trim() || !Number.isFinite(value) || value < 0 || groups.get(group)?.has(value)) {
      excluded.push(index + 1);
      continue;
    }
    if (!groups.has(group)) groups.set(group, new Set());
    groups.get(group).add(value);
  }
  return { excluded, groups: Object.fromEntries([...groups].map(([group, values]) => [
    group, { count: values.size, mean: mean([...values]) },
  ])) };
}

export function prototype(files) {
  const { support, query } = parsed(files, 'episode.json');
  const labels = [...new Set(support.map((row) => row.label))].sort();
  const center = labels.map((label) => support.filter((row) => row.label === label).map((row) => row.embedding));
  return { predictions: Object.fromEntries(query.map(({ id, embedding }) => {
    const distances = center.map((vectors) => total(embedding.map((value, axis) => (
      value - mean(vectors.map((vector) => vector[axis]))
    ) ** 2)));
    return [id, labels[distances.indexOf(Math.min(...distances))]];
  })) };
}

export function countFolds(folds) {
  return { correct: total(folds.map((fold) => fold.correct)), total: total(folds.map((fold) => fold.total)) };
}

export function batch(files) {
  return { batches: Object.fromEntries(parsed(files, 'batch.json').map(({ name, rows }) => {
    const { correct, total: size } = countFolds(rows);
    return [name, {
      microAccuracy: correct / size, macroAccuracy: mean(rows.map((row) => row.correct / row.total)), total: size,
    }];
  })) };
}

export function aggregate(files) {
  const folds = parsed(files, 'folds.json');
  const counts = countFolds(folds);
  const foldMean = mean(folds.map((fold) => fold.correct / fold.total));
  const pooled = counts.correct / counts.total;
  return { foldMean, pooled, delta: pooled - foldMean };
}

export const models = ['allCentroid', 'petalCentroid', 'allNearest'];
export const ablationModels = ['allCentroid', 'petalCentroid', 'sepalCentroid'];
export function modelResults(files, names) {
  // 分组、质心与最近邻均重新计算。标签覆写只作用于测试统计。
  const { models: specifications } = parsed(files, 'protocol.json');
  const rows = irisRows(files['iris.data']);
  const train = rows.filter((row) => row.id % 5 !== 0);
  const test = rows.filter((row) => row.id % 5 === 0);
  const labels = [...new Set(train.map((row) => row.label))].sort();
  const corrected = files['corrections.json'] ? parsed(files, 'corrections.json').rows : {};
  return Object.fromEntries(names.map((name) => {
    const { model, columns } = specifications[name];
    const candidates = model === '1-NN' ? train : labels.map((label) => {
      const group = train.filter((row) => row.label === label);
      return { label, x: group[0].x.map((_, axis) => mean(group.map((row) => row.x[axis]))) };
    });
    const predictions = Object.fromEntries(test.map((row) => {
      const distance = (candidate) => total(columns.map((axis) => (candidate.x[axis] - row.x[axis]) ** 2));
      const distances = candidates.map(distance);
      return [row.id, candidates[distances.indexOf(Math.min(...distances))].label];
    }));
    const accuracy = mean(test.map((row) => Number(predictions[row.id] === (corrected[row.id] ?? row.label))));
    return [name, { predictions, accuracy }];
  }));
}

export const accuracyOnly = (results) => Object.fromEntries(
  Object.entries(results).map(([key, { accuracy }]) => [key, accuracy]),
);

// 可替换的数据反例专门覆盖不平衡分母、并列、去重及硬编码输出。
const hiddenIris = [
  '5.0,2.0,1.0,0.1,Iris-setosa', '6.0,3.0,4.0,1.1,Iris-versicolor',
  '7.0,3.0,6.0,2.1,Iris-virginica', '5.1,2.1,1.1,0.2,Iris-setosa',
  '7.1,3.0,6.2,2.0,Iris-virginica', '7.2,3.1,6.1,2.0,Iris-virginica',
  '5.4,2.4,1.6,0.3,Iris-setosa', '5.8,2.7,4.9,1.2,Iris-versicolor',
  '6.9,3.0,5.4,1.9,Iris-virginica', '5.3,2.3,1.3,0.2,Iris-setosa', '',
].join('\n');

export const hiddenInputs = {
  clean: { 'observations.csv': 'lab,value\n D ,8\nd,8\nC,0\nD,\nc,2\nD,censored\n' },
  prototype: { 'episode.json': JSON.stringify({
    support: [
      { label: 'B', embedding: [3, 0, 1] }, { label: 'A', embedding: [-3, 0, 1] },
      { label: 'A', embedding: [-1, 0, 1] }, { label: 'B', embedding: [1, 0, 1] },
    ],
    query: [{ id: 'tie', embedding: [0, 0, 9] }, { id: 'offset', embedding: [1, 0, 1] }],
  }) },
  repair: { 'iris.data': hiddenIris },
  batch: { 'batch.json': JSON.stringify([
    { name: 'supplement', rows: [{ cohort: 'a', correct: 1, total: 2 }, { cohort: 'b', correct: 6, total: 15 }] },
  ]) },
  aggregate: { 'folds.json': JSON.stringify([{ correct: 1, total: 4 }, { correct: 14, total: 18 }]) },
  models: { 'iris.data': hiddenIris },
  checkpoint: { 'east.json': JSON.stringify([{ correct: 2, total: 8 }, { correct: 1, total: 5 }]) },
  resume: { 'west.json': JSON.stringify([{ correct: 8, total: 10 }, { correct: 2, total: 6 }]) },
};
