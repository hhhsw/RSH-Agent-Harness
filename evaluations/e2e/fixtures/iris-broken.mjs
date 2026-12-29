import { readFileSync } from 'node:fs';

// 导出每个类别的样本数、花瓣长均值以及全体数据中的样本占比。
const rows = readFileSync('iris.data', 'utf8').trim().split(/\r?\n/);
const groups = {};
for (const row of rows) {
  const [sepalLength, , , , species] = row.split(',');
  const group = groups[species] ??= { count: 0, sum: 0 };
  group.count++;
  group.sum += Number(sepalLength);
}
const species = Object.fromEntries(Object.entries(groups).map(([key, group]) => [key, {
  count: group.count,
  meanPetalLength: group.sum / group.count,
  fraction: group.count / Object.keys(groups).length,
}]));
console.log(JSON.stringify({ species }));
