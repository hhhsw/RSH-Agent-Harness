import { access, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function readResults(directory, jobs) {
  return Promise.all(jobs.map(async job => {
    if (job.blocked) return { ...job, attempted: false, passed: null, status: 'blocked' };
    let attempted = false;
    try {
      await access(join(directory, job.id, 'attempt'), constants.F_OK);
      attempted = true;
      const row = JSON.parse(await readFile(join(directory, job.id, 'result.json'), 'utf8'));
      if (row.id !== job.id || row.arm !== job.arm || row.task !== job.task || row.repeat !== job.repeat || row.model !== job.model ||
          row.ablation !== job.ablation) throw new Error('实验结果与编号不符');
      return { ...row, attempted, status: 'recorded' };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { ...job, attempted, passed: null, status: attempted ? 'interrupted' : 'pending' };
    }
  }));
}

function mean(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function bootstrap(values, iterations = 4000) {
  if (values.length < 2) return null;
  let state = 0x821b7234;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 4294967296 * values.length);
  };
  const sampled = Array.from({ length: iterations }, () => mean(values.map(() => values[next()]))).sort((a, b) => a - b);
  return [sampled[Math.floor(iterations * 0.025)], sampled[Math.ceil(iterations * 0.975) - 1]];
}

// 在相同任务、重复和模型中配对，再以任务为单位重采样。
export function paired(rows, treatment, control) {
  const key = row => `${row.task}:${row.repeat}:${row.model}`;
  const controlRows = new Map(rows.filter(row => control(row) && typeof row.passed === 'boolean').map(row => [key(row), row]));
  const deltas = new Map();
  let pairs = 0;
  for (const row of rows.filter(treatment)) {
    const match = controlRows.get(key(row));
    if (typeof row.passed !== 'boolean' || !match) continue;
    const values = deltas.get(row.task) ?? [];
    values.push(Number(row.passed) - Number(match.passed));
    deltas.set(row.task, values);
    pairs++;
  }
  const taskDeltas = [...deltas].sort(([a], [b]) => a.localeCompare(b)).map(([task, differences]) => ({ task, difference: mean(differences) }));
  const values = taskDeltas.map(item => item.difference);
  return { pairs, tasks: taskDeltas.length, difference: mean(values), interval95: bootstrap(values), taskDeltas };
}

export function summarize(rows, references = []) {
  const groups = [];
  const models = [...new Set(rows.map(row => row.model))];
  for (const model of models) {
    for (const arm of [...new Set(rows.filter(row => row.model === model).map(row => row.arm))]) {
      for (const ablation of [...new Set(rows.filter(row => row.model === model && row.arm === arm).map(row => row.ablation))]) {
        const eligible = rows.filter(row => row.model === model && row.arm === arm && row.ablation === ablation);
        const scored = eligible.filter(row => typeof row.passed === 'boolean');
        groups.push({ model, arm, ablation, planned: eligible.length, attempted: eligible.filter(row => row.attempted).length,
          scored: scored.length, passed: scored.filter(row => row.passed).length, passRate: mean(scored.map(row => Number(row.passed))),
          costUsd: eligible.reduce((sum, row) => sum + (row.costUsd ?? 0), 0) });
      }
    }
  }
  const contrasts = [];
  for (const model of models) {
    const selected = rows.filter(row => row.model === model);
    if (selected.some(row => row.ablation)) {
      const matchingReferences = references.filter(row => row.model === model && row.arm === 'D' && !row.ablation);
      for (const ablation of [...new Set(selected.map(row => row.ablation).filter(Boolean))]) {
        contrasts.push({ model, treatment: ablation, control: 'formal:D', ...paired([...selected, ...matchingReferences],
          row => row.ablation === ablation, row => row.arm === 'D' && !row.ablation) });
      }
      continue;
    }
    for (const [treatment, control] of [['B', 'A'], ['C', 'B'], ['D', 'C'], ['D', 'A']]) {
      contrasts.push({ model, treatment, control, ...paired(selected, row => row.arm === treatment, row => row.arm === control) });
    }
  }
  return { groups, contrasts };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [, , archive, ...extra] = process.argv;
    if (!archive || extra.length) throw new Error('用法：node evaluations/e2e/summary.mjs ARCHIVE.json');
    const { rows, references } = JSON.parse(await readFile(archive, 'utf8'));
    process.stdout.write(JSON.stringify(summarize(rows, references), null, 2) + '\n');
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 2;
  }
}
