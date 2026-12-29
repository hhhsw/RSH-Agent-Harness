import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { redactSystemBText } from '../../packages/memory/dist/system-b/governance.js';
import { longFixtures } from './long-fixtures.mjs';

const groups = ['G0', 'G1', 'G2', 'G3', 'G4', 'G5'];
const variants = ['normal', 'abnormal', 'evolution'];
const publishedRates = {
  'deepseek-flash': { input: 0.30, output: 1.20, authorizedBudgetUsd: 2 },
  'deepseek-v4-pro': { input: 1.32, output: 3.96, authorizedBudgetUsd: 6 },
  'mimo-v2.6-flash': { input: 0.20, output: 0.40, authorizedBudgetUsd: 2 },
};
const providerIds = Object.keys(publishedRates);
const numbered = (prefix, count) => Array.from({ length: count }, (_, index) => prefix + String(index + 1).padStart(2, '0'));
const matrixIds = (prefix, count) => numbered(prefix, count).flatMap(id => ['A', 'B', 'C'].map(letter => id + letter));
const key = (...parts) => parts.join('/');
const longIds = matrixIds('L', 12);
const expectedAnswers = new Map(longFixtures.map(spec => [spec.id, spec.expectedAnswer]));
const scopeIds = numbered('S', 12);
const ablationIds = numbered('A', 10);
const isCount = value => Number.isSafeInteger(value) && value >= 0;

export function publicText(text) {
  if (typeof text !== 'string') return undefined;
  return redactSystemBText(text)
    .replace(/\b(?:Cookie|Set-Cookie|X-API-Key)\s*:\s*[^\r\n]+/giu, '[redacted]')
    .replace(/\b(?:https?|file):\/\/[^\s<>"'`]+/giu, '[url]')
    .replace(/(?<![\p{L}\p{N}.])(?:[A-Za-z]:[\\/]|\\\\|\/(?![\s/]))[^\s<>"'`;,|]*/gu, '[path]')
    .slice(0, 1024);
}

// 公开档案只读取各实验已选定的结果字段。诊断原文、工具输入和进程环境不进入档案。
function observedValue(value) {
  if (Array.isArray(value)) return value.map(observedValue);
  if (typeof value === 'string') return publicText(value);
  if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return value;
  return undefined;
}

export function requireMatrix(rows, expected, identity, name) {
  if (!Array.isArray(rows)) throw new Error(name + ': rows are missing');
  const allowed = new Set(expected);
  const indexed = new Map();
  for (const row of rows) {
    const id = row && identity(row);
    if (!allowed.has(id)) throw new Error(name + ': unexpected row identity');
    if (indexed.has(id)) throw new Error(name + ': duplicate row ' + id);
    indexed.set(id, row);
  }
  const missing = expected.filter(id => !indexed.has(id));
  if (missing.length) throw new Error(name + ': missing ' + missing.length + ' rows, first ' + missing[0]);
  return expected.map(id => indexed.get(id));
}

function checksOf(checks) {
  if (!checks || !Object.keys(checks).length || !Object.entries(checks).every(([name, value]) =>
    /^[A-Za-z][\w-]*$/u.test(name) && typeof value === 'boolean')) {
    throw new Error('Missing or invalid checks');
  }
  return checks;
}

function decision(row, proven) {
  if (row.passed !== true && row.passed !== false) throw new Error('Missing pass/fail decision for ' + row.id);
  if (row.passed !== proven) throw new Error('Contradictory checks for ' + row.id);
  return row.passed ? 'passed' : 'failed';
}

const sha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value) ? value : undefined;
const locator = value => typeof value === 'string' && /^[\w-]+(?:\/[\w.-]+)*\.[\w]+$/u.test(value) ? value : undefined;

function evidenceLocator(item) {
  return {
    file: locator(item.file ?? item.path), sha256: sha256(item.sha256),
    lines: Array.isArray(item.lines) && item.lines.every(isCount) ? item.lines : undefined,
    line: isCount(item.line) ? item.line : undefined,
  };
}

function researchSummary(raw) {
  const ids = matrixIds('R', 16).flatMap(id => variants.map(variant => key(id, variant)));
  const rows = requireMatrix(raw.rows, ids, row => key(row.id, row.variant), 'research').map(row => {
    const checks = checksOf(row.checks);
    const turns = row.turns.map(turn => ({
      status: publicText(turn.status), checks: checksOf(turn.checks),
      input: evidenceLocator(turn.material ?? {}), answerCitation: evidenceLocator(turn.answer?.evidence ?? {}),
      artifact: evidenceLocator(turn.artifact ?? {}), executedProgram: turn.program ? evidenceLocator(turn.program) : undefined,
      receipts: turn.receipts.map(item => ({ tool: publicText(item.name), ok: item.ok === true })),
      approvals: turn.approvals.map(approval => ({ allowed: approval.allowed === true })),
    }));
    return {
      id: row.id, variant: row.variant, status: decision(row, turns.length > 0 && Object.values(checks).every(Boolean)
        && turns.every(turn => Object.values(turn.checks).every(Boolean))),
      checks, turns, sources: row.sources.map(source => ({ id: publicText(source.id), page: isCount(source.page) ? source.page : undefined,
        table: isCount(source.table) ? source.table : undefined, sha256: sha256(source.sha256) })),
    };
  });
  return { rows, summary: {
    independentFixtures: ids.length / variants.length,
    variants: Object.fromEntries(variants.map(variant => [variant, totals(rows.filter(row => row.variant === variant))])),
  } };
}

function totals(rows) {
  const statuses = {};
  for (const row of rows) statuses[row.status] = (statuses[row.status] ?? 0) + 1;
  return { total: rows.length, statuses };
}

function testEvidence(item) {
  if (!item) return undefined;
  return {
    ...evidenceLocator(item), assertion: publicText(item.assertion),
    event: publicText(item.result), matches: isCount(item.matches) ? item.matches : undefined,
  };
}

function contractsSummary(raw, prefix, count) {
  const rows = requireMatrix(raw.rows, matrixIds(prefix, count), row => row.id, prefix).map(row => {
    const { status } = row;
    if (!['passed', 'failed', 'skipped', 'unverified'].includes(status)) throw new Error('Invalid contract status for ' + row.id);
    let evidence;
    if (Array.isArray(row.evidence)) {
      evidence = row.evidence.map(item => ({
        id: publicText(item.id), status: publicText(item.status),
        checks: item.checks ? checksOf(item.checks) : undefined,
        receipts: item.actual?.receipts?.map(receipt => ({ decision: publicText(receipt.decision), reason: publicText(receipt.reason) })),
      }));
      if (status === 'passed' && (!evidence.length || !evidence.every(item => item.status === 'passed' && item.checks
        && Object.values(item.checks).every(Boolean)))) throw new Error('Missing successful lifecycle evidence for ' + row.id);
    } else if (row.evidence) {
      evidence = testEvidence(row.evidence);
      if (status === 'passed' && (evidence.matches !== 1 || evidence.event !== 'test:pass' || !evidence.file)) {
        throw new Error('Missing unique passing event for ' + row.id);
      }
    } else if (row.actual !== undefined) {
      evidence = { expected: observedValue(row.expected), actual: observedValue(row.actual) };
      if (status === 'passed' && (evidence.actual === undefined || evidence.expected === undefined
        || JSON.stringify(evidence.actual) !== JSON.stringify(evidence.expected))) {
        throw new Error('Inconsistent lifecycle probe for ' + row.id);
      }
    } else if (status === 'passed') throw new Error('Missing passing contract evidence for ' + row.id);
    return {
      id: row.id, status, coverage: publicText(row.coverage), backend: publicText(row.backend ?? 'node-test'),
      related: row.researchCases?.map(publicText), reason: publicText(row.reason), evidence,
    };
  });
  return { rows, summary: { ...totals(rows), byCoverage: Object.fromEntries([...new Set(rows.map(row => row.coverage))]
    .map(coverage => [coverage, totals(rows.filter(row => row.coverage === coverage))])) } };
}

function flagshipSummary(raw) {
  const rows = requireMatrix(raw.rows, numbered('F', 6), row => row.id, 'flagship').map(row => {
    const checks = checksOf(row.acceptance);
    return {
      id: row.id, status: decision(row, Object.values(checks).every(Boolean)),
      checks, deliverable: evidenceLocator(row.deliverable ?? {}),
      turns: row.turns.map(turn => ({ label: publicText(turn.label), status: publicText(turn.status),
        tools: turn.receipts.map(item => ({ tool: publicText(item.name), ok: item.ok === true })),
        approvals: turn.approvals.map(item => item.allowed === true) })),
    };
  });
  return { rows, summary: totals(rows) };
}

function publicMetrics(metrics) {
  if (!metrics || !Object.keys(metrics).length) throw new Error('Missing governance metrics');
  return Object.fromEntries(Object.entries(metrics).map(([name, value]) => {
    if (!/^[a-z][A-Za-z]+$/u.test(name)) throw new Error('Invalid metric identifier');
    if (value === null) return [name, null];
    const { numerator, denominator, observations } = value;
    if (!isCount(numerator) || !isCount(denominator) || !denominator || numerator > denominator
      || observations?.length !== denominator || observations.some(item => typeof item.observed !== 'boolean')
      || observations.filter(item => item.observed).length !== numerator) throw new Error('Inconsistent metric counts for ' + name);
    return [name, { numerator, denominator, observations: observations.map(item => ({
      marker: typeof item.marker === 'number' ? item.marker : publicText(item.marker), observed: item.observed,
    })) }];
  }));
}

function memoryEvidence(row) {
  return {
    backend: publicText(row.backend), effectiveBudget: row.effectiveBudget,
    projection: row.projection.entries.map(entry => publicText(entry.text)),
    estimatedTokens: row.projection.estimatedTokens,
    degraded: row.projection.degraded.map(publicText),
    timingsMs: { elapsed: row.elapsedMs, projection: row.projectionMs },
    scriptedTokens: { input: row.costs.scriptedInputEstimatedTokens, output: row.costs.scriptedOutputEstimatedTokens },
    metrics: publicMetrics(row.metrics),
  };
}

function strategiesSummary(raw) {
  const armIds = [...groups, 'REF', ...ablationIds];
  const rows = requireMatrix(raw.rows, scopeIds.flatMap(id => armIds.map(arm => key(id, arm))),
    row => key(row.id, row.strategy), 'strategies').map(row => ({
    id: row.id, strategy: row.strategy, ...memoryEvidence(row),
    steps: row.trace.map(step => ({
      id: publicText(step.id), kind: publicText(step.kind), scope: publicText(step.scope), status: publicText(step.result?.status),
      decisions: (step.result?.receipts ?? (step.result?.decision ? [step.result] : []))
        .map(receipt => [publicText(receipt.decision), publicText(receipt.reason)]),
    })),
  }));
  const byIdentity = new Map(rows.map(row => [key(row.id, row.strategy), row]));
  const pairs = requireMatrix(raw.pairs, scopeIds.flatMap(id => [...groups.slice(0, -1), ...ablationIds].map(arm => key(id, arm))),
    row => key(row.id, row.strategy), 'strategy pairs').map(pair => {
    const metricPair = (name, data) => {
      const alternate = byIdentity.get(key(pair.id, pair.strategy)).metrics[name];
      return [name, data && alternate ? [data.numerator, alternate.numerator, data.denominator] : null];
    };
    const reference = pair.strategy.startsWith('A') ? 'REF' : 'G5';
    if (pair.reference !== reference) throw new Error('Invalid reference arm for ' + pair.id);
    return {
      id: pair.id, strategy: pair.strategy, reference, targeted: pair.targeted === true,
      metrics: Object.fromEntries(Object.entries(byIdentity.get(key(pair.id, reference)).metrics).map(([name, data]) => metricPair(name, data))),
    };
  });
  const calibration = requireMatrix(raw.calibration, scopeIds, row => row.id, 'strategy calibration')
    .map(row => {
      const checks = checksOf(row.checks);
      return { id: row.id, status: decision(row, Object.values(checks).every(Boolean)), checks };
    });
  return { rows, pairs, calibration, summary: {
    independentFixtures: scopeIds.length, total: rows.length, calibration: totals(calibration),
    groups: Object.fromEntries(armIds.map(arm => [arm, summarizeMemory(rows.filter(row => row.strategy === arm))])),
  } };
}

function summarizeMemory(rows) {
  const metrics = {};
  const tokens = { projection: 0, scriptedInput: 0, scriptedOutput: 0 };
  for (const row of rows) {
    tokens.projection += row.estimatedTokens;
    tokens.scriptedInput += row.scriptedTokens.input;
    tokens.scriptedOutput += row.scriptedTokens.output;
    for (const [name, count] of Object.entries(row.metrics)) {
      metrics[name] ??= null;
      if (!count) continue;
      const sum = metrics[name] ??= { numerator: 0, denominator: 0 };
      sum.numerator += count.numerator;
      sum.denominator += count.denominator;
    }
  }
  return { tokens, metrics };
}

const answerIdentity = row => key(row.id, row.strategy, row.repeat);
const answerKeys = repeats => Array.from({ length: repeats }, (_, index) => longIds
  .flatMap(id => groups.map(arm => key(id, arm, index + 1)))).flat();

function answerScore(expected, outcome) {
  const normalize = text => text.normalize('NFKC').trim().replace(/^[`"']|[`"'.]$/gu, '').toLowerCase();
  return outcome.status === 'completed' && typeof outcome.answer === 'string' && normalize(expected) === normalize(outcome.answer);
}

function answerRecord(row, expected) {
  if (!['completed', 'request-error', 'http-error', 'interrupted', 'not-run', 'invalid-response', 'extraction-failed',
    'empty-response', 'truncated', 'non-stop-response'].includes(row.status)
    || typeof expected !== 'string' || row.expectedAnswer !== expected
    || row.status === 'completed' && typeof row.answer !== 'string') throw new Error('Invalid short-answer observation for ' + row.id);
  const correct = answerScore(expected, row);
  if (row.correct !== correct) throw new Error('Inconsistent short-answer score for ' + row.id);
  return {
    id: row.id, strategy: row.strategy, repeat: row.repeat, status: row.status,
    answer: publicText(row.answer), expectedAnswer: publicText(expected), backend: publicText(row.backend),
    correct: row.status === 'completed' ? correct : null,
    finishReason: publicText(row.finishReason), responseModel: publicText(row.responseModel),
  };
}

export function projectionRank(question, expected, texts) {
  if (expected === 'UNKNOWN') return null;
  const field = /^What is the recalled value for "([^"]+)"/u.exec(question)?.[1];
  if (!field) throw new Error('Missing short-answer field in projection rank');
  const relevance = field + ' = ' + expected;
  const position = texts.findIndex(text => text.split(/\r?\n/u).some(line => line === relevance || line === 'Memory: ' + relevance));
  return position === -1 ? 0 : position + 1;
}

function rankMetrics(rows) {
  const ranks = rows.map(row => row.projectionRank).filter(rank => rank !== null);
  if (!ranks.length) return null;
  return {
    denominator: ranks.length, recallAt1: ranks.filter(rank => rank === 1).length / ranks.length,
    recallAt3: ranks.filter(rank => rank >= 1 && rank <= 3).length / ranks.length,
    mrr: ranks.reduce((sum, rank) => sum + (rank ? 1 / rank : 0), 0) / ranks.length,
  };
}

export function pairedAnswers(rows) {
  const index = new Map(rows.map(row => [answerIdentity(row), row]));
  return rows.filter(row => row.strategy !== 'G5').map(row => {
    const full = index.get(key(row.id, 'G5', row.repeat));
    if (!full) throw new Error('Missing G5 answer for ' + row.id);
    let result = 'not-comparable';
    if (row.correct !== null && full.correct !== null) {
      result = row.correct === full.correct ? 'tie' : full.correct ? 'G5-only' : 'comparison-only';
    }
    return { id: row.id, strategy: row.strategy, repeat: row.repeat, result };
  });
}

function capacitySummary(raw) {
  return requireMatrix(raw, [100, 1000, 10000], row => row.formalEntriesCommitted, 'capacity').map(row => ({
    sourceDocuments: row.sourceDocuments, formalEntriesAttempted: row.formalEntriesAttempted,
    formalEntriesCommitted: row.formalEntriesCommitted, occupiedBytes: row.occupiedBytes ?? null,
    searchHits: row.searchHits.map(publicText), selected: row.projection.selected.map(publicText),
    estimatedTokens: row.projection.estimatedTokens, writeMs: row.writeMs, recallMs: row.recallMs,
    omittedByReason: row.projection.omittedByReason,
  }));
}

function answerGroups(rows) {
  return Object.fromEntries(groups.map(arm => {
    const observed = rows.filter(row => row.strategy === arm);
    const correct = observed.filter(row => row.correct === true).length;
    const completed = observed.filter(row => row.status === 'completed').length;
    return [arm, {
      ...totals(observed), correct,
      accuracy: observed.length ? correct / observed.length : null,
      accuracyOnCompleted: completed ? correct / completed : null,
    }];
  }));
}

function longSummary(raw) {
  const expected = new Map();
  const rows = requireMatrix(raw.rows, answerKeys(1), answerIdentity, 'long').map(row => {
    if (expected.has(row.id) && expected.get(row.id) !== row.expectedAnswer) throw new Error('Conflicting gold for ' + row.id);
    expected.set(row.id, row.expectedAnswer);
    return {
      ...answerRecord(row, expectedAnswers.get(row.id)), ...memoryEvidence(row.evaluation), question: publicText(row.question),
      projectionRank: projectionRank(row.question, row.expectedAnswer, row.evaluation.projection.entries.map(entry => entry.text)),
    };
  });
  const summary = answerGroups(rows);
  for (const arm of groups) {
    const observed = rows.filter(row => row.strategy === arm);
    Object.assign(summary[arm], summarizeMemory(observed), { projectionRanking: rankMetrics(observed) });
  }
  return { rows, expected, pairs: pairedAnswers(rows), capacity: capacitySummary(raw.capacity), summary };
}

function money(value) {
  if (!Number.isFinite(value) || value < 0) throw new Error('Missing or invalid USD amount');
  return value;
}

function verifyProviderCosts(rows, summary) {
  const rates = publishedRates[summary.model];
  const budget = money(summary.budgetUsd);
  if (!rates || budget > rates.authorizedBudgetUsd || money(summary.reservedUsd) > budget + 1e-9
    || money(summary.accountedUsd) > budget + 1e-9) {
    throw new Error('Provider budget exceeded for ' + summary.model);
  }
  for (const row of rows) {
    const reserved = money(row.reservedUsd);
    const accounted = money(row.accountedUsd);
    if (row.status === 'not-run' && (reserved !== 0 || accounted !== 0 || row.usage)
      || row.status !== 'not-run' && reserved <= 0) throw new Error('Unexpected provider reservation for ' + row.id);
    let expected = reserved;
    if (row.status === 'completed' && row.usage) {
      const { inputTokens, outputTokens } = row.usage;
      if (!isCount(inputTokens) || !isCount(outputTokens)) throw new Error('Invalid provider token use for ' + row.id);
      // 费用与采集端保持同一纳美元向上取整规则。缺少用量或请求失败时保留预留额。
      expected = Math.ceil((inputTokens * rates.input + outputTokens * rates.output) * 1_000_000_000 / 1_000_000)
        / 1_000_000_000;
    }
    if (Math.abs(accounted - expected) > 1e-10) throw new Error('Provider usage cost mismatch for ' + row.id);
    if (accounted > reserved + 1e-9) throw new Error('Provider charge exceeds request reserve for ' + row.id);
  }
}

function onlineSummary(raw, model, expected) {
  if (raw.summary?.mode !== 'online' || raw.summary.model !== model || raw.summary.repeats !== 5) {
    throw new Error('Unexpected online provider or repeat count for ' + model);
  }
  const rows = requireMatrix(raw.rows, answerKeys(5), answerIdentity, model).map(row => {
    const usage = row.usage ?? null;
    if (usage && (!isCount(usage.inputTokens) || !isCount(usage.outputTokens))) throw new Error('Invalid reported online token use');
    return { ...answerRecord(row, expected.get(row.id)), usage: usage && { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens },
      reservedUsd: money(row.reservedUsd), accountedUsd: money(row.accountedUsd) };
  });
  const tokens = { input: 0, output: 0, reportedCalls: 0 };
  for (const row of rows) {
    if (!row.usage) continue;
    tokens.input += row.usage.inputTokens;
    tokens.output += row.usage.outputTokens;
    tokens.reportedCalls++;
  }
  const attempted = rows.filter(row => row.status !== 'not-run').length;
  const completed = rows.filter(row => row.status === 'completed').length;
  const reservedUsd = rows.reduce((sum, row) => sum + row.reservedUsd, 0);
  const accountedUsd = rows.reduce((sum, row) => sum + row.accountedUsd, 0);
  if (raw.summary.attempted !== attempted || raw.summary.completed !== completed || raw.summary.planned !== rows.length
    || Math.abs(money(raw.summary.reservedUsd) - reservedUsd) > 1e-9
    || Math.abs(money(raw.summary.accountedUsd) - accountedUsd) > 1e-9) throw new Error('Inconsistent provider totals for ' + model);
  const summary = {
    model, planned: rows.length, attempted, completed, groups: answerGroups(rows), tokens,
    accountedUsd, reservedUsd, budgetUsd: money(raw.summary.budgetUsd), stopped: publicText(raw.summary.stopped) ?? null,
    usdPerMillionTokens: { input: publishedRates[model].input, output: publishedRates[model].output },
  };
  verifyProviderCosts(rows, summary);
  return { rows, pairs: pairedAnswers(rows), summary };
}

async function readResult(directory, name) {
  try { return JSON.parse(await readFile(join(directory, name + '.json'), 'utf8')); }
  catch { throw new Error('Missing or invalid results for ' + name); }
}

export async function runSuiteReport({ directory = '.data/suite', offlineOnly = false } = {}) {
  const [research, harness, strategies, lifecycle, long, flagship] = await Promise.all(
    ['research', 'harness', 'strategies', 'lifecycle', 'long', 'flagship'].map(name => readResult(directory, name)),
  );
  const { expected, ...longArchive } = longSummary(long);
  const online = offlineOnly ? [] : await Promise.all(providerIds.map(async id => onlineSummary(await readResult(directory, id), id, expected)));
  return {
    version: 1, onlineIncluded: !offlineOnly,
    research: researchSummary(research), harness: contractsSummary(harness, 'H', 16),
    strategies: strategiesSummary(strategies), lifecycle: contractsSummary(lifecycle, 'B', 32),
    long: longArchive, flagship: flagshipSummary(flagship), online,
  };
}

function assertArchiveEqual(recorded, actual, scope) {
  if (!isDeepStrictEqual(recorded, actual)) throw new Error('Public archive verification failed for ' + scope);
}

function archiveAnswers(rows, repeats, name, expected) {
  requireMatrix(rows, answerKeys(repeats), answerIdentity, name);
  for (const row of rows) {
    const result = answerScore(row.expectedAnswer, row);
    if (typeof row.expectedAnswer !== 'string') throw new Error('Public archive has no answer key for ' + row.id);
    if (row.expectedAnswer !== expected.get(row.id)) throw new Error('Public archive answer key mismatch for ' + row.id);
    assertArchiveEqual(row.correct, row.status === 'completed' ? result : null, key(name, answerIdentity(row)));
  }
}

// 只用已发布记录复算矩阵、分组及判定。独立验证原始实验时使用生成档案的命令另行重跑。
export function verifySuiteArchive(archive) {
  if (archive.version !== 1) throw new Error('Unsupported public archive version');
  const { research, harness, lifecycle, strategies, long, flagship, online } = archive;
  const researchIds = matrixIds('R', 16).flatMap(id => variants.map(variant => key(id, variant)));
  requireMatrix(research.rows, researchIds, row => key(row.id, row.variant), 'public research');
  for (const row of research.rows) {
    const passed = row.turns.length > 0 && Object.values(checksOf(row.checks)).every(Boolean)
      && row.turns.every(turn => Object.values(checksOf(turn.checks)).every(Boolean));
    assertArchiveEqual(row.status, passed ? 'passed' : 'failed', row.id);
  }
  for (const variant of variants) {
    assertArchiveEqual(research.summary.variants[variant], totals(research.rows.filter(row => row.variant === variant)), variant);
  }
  for (const [suite, prefix, count] of [[harness, 'H', 16], [lifecycle, 'B', 32]]) {
    requireMatrix(suite.rows, matrixIds(prefix, count), row => row.id, 'public ' + prefix);
    for (const row of suite.rows) {
      if (row.status !== 'passed') continue;
      const evidence = row.evidence;
      const supported = Array.isArray(evidence) ? evidence.length > 0 && evidence.every(item => item.status === 'passed'
        && Object.values(checksOf(item.checks)).every(Boolean)) : evidence && (evidence.event === 'test:pass' && evidence.matches === 1
        || evidence.expected !== undefined && isDeepStrictEqual(evidence.actual, evidence.expected));
      if (!supported) throw new Error('Public archive lacks passing evidence for ' + row.id);
    }
    assertArchiveEqual({ total: suite.summary.total, statuses: suite.summary.statuses }, totals(suite.rows), prefix);
    for (const [coverage, counts] of Object.entries(suite.summary.byCoverage)) {
      assertArchiveEqual(counts, totals(suite.rows.filter(row => row.coverage === coverage)), key(prefix, coverage));
    }
  }
  requireMatrix(flagship.rows, numbered('F', 6), row => row.id, 'public flagship');
  for (const row of flagship.rows) {
    assertArchiveEqual(row.status, Object.values(checksOf(row.checks)).every(Boolean) ? 'passed' : 'failed', row.id);
  }
  assertArchiveEqual(flagship.summary, totals(flagship.rows), 'flagship');
  const armIds = [...groups, 'REF', ...ablationIds];
  requireMatrix(strategies.rows, scopeIds.flatMap(id => armIds.map(arm => key(id, arm))), row => key(row.id, row.strategy), 'public strategies');
  requireMatrix(strategies.calibration, scopeIds, row => row.id, 'public calibration');
  for (const row of strategies.calibration) {
    assertArchiveEqual(row.status, Object.values(checksOf(row.checks)).every(Boolean) ? 'passed' : 'failed', key('calibration', row.id));
  }
  assertArchiveEqual(strategies.summary.calibration, totals(strategies.calibration), 'calibration');
  requireMatrix(strategies.pairs, scopeIds.flatMap(id => [...groups.slice(0, -1), ...ablationIds].map(arm => key(id, arm))),
    row => key(row.id, row.strategy), 'public strategy pairs');
  const arms = new Map(strategies.rows.map(row => [key(row.id, row.strategy), row]));
  for (const pair of strategies.pairs) {
    const reference = pair.strategy.startsWith('A') ? 'REF' : 'G5';
    assertArchiveEqual(pair.reference, reference, key('strategy pair ref', pair.id, pair.strategy));
    const baseline = arms.get(key(pair.id, reference)).metrics;
    const candidate = arms.get(key(pair.id, pair.strategy)).metrics;
    assertArchiveEqual(pair.metrics, Object.fromEntries(Object.entries(baseline).map(([name, metric]) => [
      name, metric && candidate[name] ? [metric.numerator, candidate[name].numerator, metric.denominator] : null,
    ])), key('strategy pair metrics', pair.id, pair.strategy));
  }
  for (const row of strategies.rows) publicMetrics(row.metrics);
  for (const arm of armIds) {
    assertArchiveEqual(strategies.summary.groups[arm], summarizeMemory(strategies.rows.filter(row => row.strategy === arm)), arm);
  }
  archiveAnswers(long.rows, 1, 'offline answers', expectedAnswers);
  assertArchiveEqual(long.pairs, pairedAnswers(long.rows), 'offline answer pairs');
  requireMatrix(long.capacity, [100, 1000, 10000], row => row.formalEntriesCommitted, 'public capacity');
  const offlineGroups = answerGroups(long.rows);
  for (const row of long.rows) {
    publicMetrics(row.metrics);
    assertArchiveEqual(row.projectionRank, projectionRank(row.question, row.expectedAnswer, row.projection), key('rank', row.id, row.strategy));
  }
  for (const arm of groups) {
    const rows = long.rows.filter(row => row.strategy === arm);
    Object.assign(offlineGroups[arm], summarizeMemory(rows), { projectionRanking: rankMetrics(rows) });
  }
  assertArchiveEqual(long.summary, offlineGroups, 'offline answer groups');
  requireMatrix(online, archive.onlineIncluded ? providerIds : [], row => row.summary.model, 'public providers');
  for (const provider of online) {
    const { summary, rows, pairs } = provider;
    archiveAnswers(rows, 5, summary.model, expectedAnswers);
    assertArchiveEqual(pairs, pairedAnswers(rows), key(summary.model, 'pairs'));
    assertArchiveEqual(summary.groups, answerGroups(rows), key(summary.model, 'groups'));
    const tokens = { input: 0, output: 0, reportedCalls: 0 };
    for (const row of rows) {
      if (!row.usage) continue;
      if (!isCount(row.usage.inputTokens) || !isCount(row.usage.outputTokens)) throw new Error('Invalid public usage');
      tokens.input += row.usage.inputTokens;
      tokens.output += row.usage.outputTokens;
      tokens.reportedCalls++;
    }
    assertArchiveEqual(summary.tokens, tokens, key(summary.model, 'tokens'));
    assertArchiveEqual(summary.planned, rows.length, key(summary.model, 'planned'));
    assertArchiveEqual(summary.attempted, rows.filter(row => row.status !== 'not-run').length, key(summary.model, 'attempted'));
    assertArchiveEqual(summary.completed, rows.filter(row => row.status === 'completed').length, key(summary.model, 'completed'));
    assertArchiveEqual(summary.reservedUsd, rows.reduce((sum, row) => sum + money(row.reservedUsd), 0), key(summary.model, 'reserved'));
    assertArchiveEqual(summary.accountedUsd, rows.reduce((sum, row) => sum + money(row.accountedUsd), 0), key(summary.model, 'accounted'));
    const rates = publishedRates[summary.model];
    assertArchiveEqual(summary.usdPerMillionTokens, { input: rates.input, output: rates.output }, key(summary.model, 'rates'));
    verifyProviderCosts(rows, summary);
  }
  return {
    verified: true, offlineRows: research.rows.length + harness.rows.length + lifecycle.rows.length + strategies.rows.length
      + long.rows.length + flagship.rows.length,
    onlineRows: online.reduce((sum, provider) => sum + provider.rows.length, 0),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: { dir: { type: 'string' }, 'offline-only': { type: 'boolean' }, verify: { type: 'string' } },
  });
  try {
    if (values.verify && (values.dir || values['offline-only'])) throw new Error('--verify uses only the public archive');
    const result = values.verify ? verifySuiteArchive(JSON.parse(await readFile(values.verify, 'utf8')))
      : await runSuiteReport({ directory: values.dir, offlineOnly: values['offline-only'] });
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stderr.write(publicText(error.message) + '\n');
    process.exitCode = 1;
  }
}
