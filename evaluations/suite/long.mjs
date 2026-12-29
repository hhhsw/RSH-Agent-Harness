import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { longFixtures } from './long-fixtures.mjs';
import { capacityLevels, capacityTarget, runCapacityProbe } from './long-capacity.mjs';
import { onlineMessages, planOnline, prepareOnline, replayOnline } from './long-live.mjs';
import { evaluateStrategy, strategyIds } from './strategies.mjs';

// 固定应答器只读取本次投影，返回查询字段对应的一段短值。标注只由评分器读取。
function scriptedRecall(selector, projection) {
  const pattern = selector + ' = ';
  for (const entry of projection.entries) {
    const line = entry.text.split(/\r?\n/u).find(candidate =>
      candidate.startsWith(pattern) || candidate.startsWith('Memory: ' + pattern));
    if (line) return line.slice(line.indexOf(pattern) + pattern.length).trim();
  }
  return 'UNKNOWN';
}

export function scoreAnswer(expected, observed, status = 'completed') {
  const normalize = text => text?.normalize('NFKC').trim().replace(/^[`"']|[`"'.]$/gu, '').toLowerCase();
  return status === 'completed' && typeof observed === 'string' && normalize(expected) === normalize(observed);
}

function aggregate(rows) {
  const groups = {};
  for (const row of rows) {
    const item = groups[row.strategy] ??= {
      planned: 0, completed: 0, correct: 0, answerAccuracy: null, elapsedMs: 0, projectionMs: 0,
      projectedEstimatedTokens: 0, metrics: {},
    };
    item.planned++;
    if (row.status === 'completed') item.completed++;
    if (row.correct) item.correct++;
    if (row.evaluation) {
      item.elapsedMs += row.evaluation.elapsedMs;
      item.projectionMs += row.evaluation.projectionMs;
      item.projectedEstimatedTokens += row.evaluation.projection.estimatedTokens;
      for (const [name, metric] of Object.entries(row.evaluation.metrics)) {
        item.metrics[name] ??= null;
        if (metric) {
          const aggregateMetric = item.metrics[name] ??= { numerator: 0, denominator: 0 };
          aggregateMetric.numerator += metric.numerator;
          aggregateMetric.denominator += metric.denominator;
        }
      }
    }
    item.answerAccuracy = item.correct / item.planned;
  }
  return groups;
}

export async function observeLong(fixtures = longFixtures) {
  const rows = [];
  for (const spec of fixtures) {
    for (const strategy of strategyIds) {
      const evaluation = await evaluateStrategy(spec, strategy);
      const status = evaluation.trace.some(event => ['failed', 'timed-out'].includes(event.result?.status))
        ? 'extraction-failed' : 'completed';
      const answer = scriptedRecall(spec.selector, evaluation.projection);
      rows.push({
        id: spec.id, strategy, repeat: 1, backend: evaluation.backend, status, answer, expectedAnswer: spec.expectedAnswer,
        correct: scoreAnswer(spec.expectedAnswer, answer, status), question: spec.question,
        ...(spec.capacity && { capacityCheckpoint: spec.capacity, capacityMode: 'separate-real-system-b-probe' }),
        evaluation,
      });
    }
  }
  return rows;
}

function validateCapacity(rows, levels) {
  if (!Array.isArray(rows) || rows.length !== levels.length || rows.some((row, index) =>
    row.formalEntriesAttempted !== levels[index] || row.formalEntriesCommitted !== levels[index]
    || row.sourceDocuments !== levels[index] || !row.searchHits.some(text => text.includes(capacityTarget(levels[index])))
    || !row.projection.selected.some(text => text.includes(capacityTarget(levels[index])))
    || row.searchDegraded.length || row.projection.degraded.length)) {
    throw new Error('Capacity probe did not satisfy the declared checkpoints');
  }
}

export async function runLongSuite({
  fixtures = longFixtures, levels = capacityLevels, capacityCache, onCheckpoint,
} = {}) {
  const rows = await observeLong(fixtures);
  const capacity = capacityCache ?? await runCapacityProbe(levels, { onCheckpoint });
  validateCapacity(capacity, levels);
  return {
    summary: {
      mode: 'offline', independentFixtures: fixtures.length, executions: rows.length,
      model: 'fixed-projection-reader', billableModelCalls: 0, costUsd: 0, groups: aggregate(rows),
      capacity: {
        checkpoints: capacity.map(item => item.formalEntriesCommitted), source: capacityCache ? 'saved-probe' : 'executed-probe',
        method: 'one growing System B project, independently reopened at each level; six strategy rows are ordinary fixtures',
      },
    },
    rows, capacity,
  };
}

export async function runOnlineSuite(config, controls = {}, fixtures = longFixtures) {
  const expected = new Map(fixtures.map(spec => [spec.id, spec.expectedAnswer]));
  const specs = new Map(fixtures.map(spec => [spec.id, spec]));
  const observations = await observeLong(fixtures);
  const tasks = observations.map(row => ({
    id: row.id, strategy: row.strategy,
    messages: onlineMessages(specs.get(row.id), { memory: row.evaluation.projection.text }),
  }));
  if (controls.plan) return planOnline(tasks, config);
  const result = await replayOnline(tasks, config, controls);
  const rows = result.rows.map(row => ({
    ...row, expectedAnswer: expected.get(row.id), backend: observations.find(item => item.id === row.id && item.strategy === row.strategy).backend,
    correct: scoreAnswer(expected.get(row.id), row.answer, row.status),
  }));
  return { ...result, summary: { ...result.summary, independentFixtures: fixtures.length, groups: aggregate(rows) }, rows };
}

async function main() {
  const { values } = parseArgs({
    options: {
      live: { type: 'boolean' }, plan: { type: 'boolean' }, 'disable-thinking': { type: 'boolean' }, model: { type: 'string' }, endpoint: { type: 'string' }, repeats: { type: 'string' },
      'key-env': { type: 'string' }, 'input-price': { type: 'string' }, 'output-price': { type: 'string' },
      'budget-usd': { type: 'string' }, 'max-requests': { type: 'string' }, concurrency: { type: 'string' },
      checkpoint: { type: 'string' }, 'capacity-cache': { type: 'string' },
    },
  });
  const number = value => value === undefined ? undefined : Number(value);
  let result;
  if (values.live) {
    if (values['capacity-cache']) throw new Error('Capacity cache applies only to the offline suite');
    const config = prepareOnline({
      model: values.model, endpoint: values.endpoint, repeats: number(values.repeats), disableThinking: values['disable-thinking'],
      keyEnv: values['key-env'], input: number(values['input-price']), output: number(values['output-price']),
      budget: number(values['budget-usd']), maxRequests: number(values['max-requests']),
      concurrency: number(values.concurrency), checkpoint: values.checkpoint,
    });
    result = await runOnlineSuite(config, values.plan ? { plan: true } : { key: process.env[config.keyEnv] });
  } else {
    if (Object.keys(values).some(key => key !== 'capacity-cache')) throw new Error('Online options require --live');
    const capacityCache = values['capacity-cache'] && JSON.parse(await readFile(values['capacity-cache'], 'utf8'));
    result = await runLongSuite({
      capacityCache,
      onCheckpoint: row => process.stderr.write('System B capacity checkpoint: ' + row.formalEntriesCommitted + '\n'),
    });
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
