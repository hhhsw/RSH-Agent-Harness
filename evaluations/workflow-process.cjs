const { readFileSync, writeFileSync } = require('node:fs');

function main(mode) {
  if (mode === 'reproduce') {
    const replicates = JSON.parse(readFileSync('replicates.json', 'utf8'));
    if (!Array.isArray(replicates) || !replicates.length || !replicates.every(Number.isFinite)) {
      return { error: 'INVALID_REPLICATES', code: 4 };
    }
    const score = replicates.reduce((sum, value) => sum + value, 0) / replicates.length;
    writeFileSync('reproduced.json', JSON.stringify({ score }) + '\n', { flag: 'wx' });
    // 标准输出只报告执行样本数。评分还要检查新建产物中保存的结果。
    return { output: { replicateCount: replicates.length } };
  }

  const [header, ...lines] = readFileSync('observations.csv', 'utf8').trimEnd().split('\n');
  if (header !== 'sample,value') return { error: 'INVALID_HEADER', code: 3 };
  const observed = [];
  let missing = 0;
  for (const line of lines) {
    const cells = line.split(',');
    if (cells.length !== 2 || !cells[0]) return { error: 'INVALID_ROW', code: 3 };
    if (cells[1] === 'NA' || cells[1] === '') {
      missing += 1;
      if (mode === 'summary-strict') return { error: 'MISSING_OBSERVATION', code: 2 };
      continue;
    }
    const value = Number(cells[1]);
    if (cells[1].trim() === '' || !Number.isFinite(value)) return { error: 'INVALID_VALUE', code: 3 };
    observed.push(value);
  }
  if (!observed.length) return { error: 'NO_OBSERVATIONS', code: 5 };
  const mean = observed.reduce((sum, value) => sum + value, 0) / observed.length;
  // 统计任务采用样本方差，只有一条有效观测时方差记为 null。
  const variance = observed.length < 2 ? null :
    observed.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (observed.length - 1);
  return { output: { rows: lines.length, observed: observed.length, missing, mean, sampleVariance: variance } };
}

let result;
try {
  result = main(process.argv[2]);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  result = { error: 'INPUT_MISSING', code: 6 };
}
if (result.error) {
  process.stderr.write(result.error + '\n');
  process.exitCode = result.code;
} else {
  process.stdout.write(JSON.stringify(result.output) + '\n');
}
