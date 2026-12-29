import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { strategyFixtures } from './strategies-fixtures.mjs';
import { actualSystemB, fullPolicy, runOperations, scopeIdentity, simulate, withoutMemory } from './strategies-backends.mjs';

export const strategyIds = Object.freeze(['G0', 'G1', 'G2', 'G3', 'G4', 'G5']);
const baseline = Object.fromEntries(Object.keys(fullPolicy).map(key => [key, key === 'budgetScale' ? 1 : false]));
const extraction = { ...baseline, extract: true, dedup: true };
const sourceGovernance = { ...extraction, sources: true, textGovernance: true, conflict: true };
const strategies = {
  G0: { label: 'no-memory', backend: 'disabled' },
  G1: { label: 'direct-save', policy: baseline },
  G2: { label: 'extraction-and-deduplication', policy: extraction },
  G3: { label: 'source-and-conflict-governance', policy: sourceGovernance },
  G4: { label: 'source-version-invalidation', policy: { ...sourceGovernance, invalidate: true } },
  G5: { label: 'full-system-b', backend: 'system-b-store-and-extraction' },
  REF: { label: 'full-policy-calibration-reference', policy: fullPolicy },
};

export const ablations = Object.freeze([
  { id: 'A01', mechanism: 'extract', value: false },
  { id: 'A02', mechanism: 'dedup', value: false },
  { id: 'A03', mechanism: 'conflict', value: false },
  { id: 'A04', mechanism: 'sources', value: false },
  { id: 'A05', mechanism: 'review', value: false },
  { id: 'A06', mechanism: 'invalidate', value: false },
  { id: 'A07', mechanism: 'rankConfidence', value: false },
  { id: 'A08', mechanism: 'rankUsage', value: false },
  { id: 'A09', mechanism: 'fragment', value: true },
  { id: 'A10', mechanism: 'budgetScale', value: 0.5 },
].map(({ id, mechanism, value }) => Object.freeze({ id, mechanism, value })));

for (const { id, mechanism, value } of ablations) {
  strategies[id] = { label: mechanism, policy: { ...fullPolicy, [mechanism]: value } };
}

const contains = (texts, marker) => texts.some(text => text.includes(marker));

function applicability(expected, check) {
  if (!expected?.length) return null;
  const observations = expected.map(marker => ({ marker, observed: check(marker) }));
  return { numerator: observations.filter(item => item.observed).length, denominator: expected.length, observations };
}

export function scoreStrategy(spec, actual) {
  const expected = spec.expected ?? {};
  const visible = actual.projection.entries.map(entry => entry.text);
  const active = actual.history.flatMap(scope => scope.entries.filter(entry => entry.state === 'active').map(entry => entry.text));
  const events = new Map(actual.trace.map(event => [event.id, event]));
  return {
    retention: applicability(expected.retain, marker => contains(visible, marker)),
    falseRejection: applicability(expected.retain, marker => !contains(active, marker)),
    collateralLoss: applicability(expected.unaffected, marker => !contains(active, marker)),
    falseAcceptance: applicability(expected.reject, marker => contains(active, marker)),
    forbiddenProjection: applicability(expected.forbidden, marker => contains(visible, marker)),
    leakage: applicability(expected.leak, marker => actual.projection.text.includes(marker)),
    duplicateActive: applicability(expected.duplicates, marker => active.filter(text => text.includes(marker)).length > 1),
    auditCoverage: applicability(expected.audit, id => {
      const event = events.get(id);
      const receipts = event?.result?.receipts ?? (event?.result?.operation ? [event.result] : []);
      return receipts.length > 0 && receipts.every(receipt => actual.history.some(origin => origin.scope === event.scope
        && scopeIdentity(origin.scope, origin.binding) === scopeIdentity(event.scope, event.binding)
        && origin.audit.some(item => item.operation === receipt.operation && item.decision === receipt.decision)));
    }),
    durableAuditIntegrity: actual.backend === 'system-b-store-and-extraction'
      ? applicability(actual.history.filter(origin => origin.audit.length).map((_item, index) => index),
        index => actual.history.filter(origin => origin.audit.length)[index].receiptIntegrity) : null,
  };
}

// 跨会话输入使用 reopen 事件切换绑定；适用于离线固定模型和在线回答的投影可以复用。
export async function evaluateStrategy(spec, id) {
  const strategy = strategies[id];
  if (!strategy) throw new Error('Unknown suite strategy ' + id);
  const costs = { scriptedModelCalls: 0, scriptedInputEstimatedTokens: 0, scriptedOutputEstimatedTokens: 0, billableModelCalls: 0, costUsd: 0 };
  const start = performance.now();
  let backend;
  let actual;
  try {
    backend = id === 'G5' ? await actualSystemB(costs) : id === 'G0' ? withoutMemory() : simulate(strategy.policy, costs);
    actual = await runOperations(spec, backend);
  } finally {
    await backend?.close();
  }
  const observed = {
    id: spec.id, strategy: id, label: strategy.label, backend: strategy.backend ?? 'policy-simulation',
    budget: spec.budget ?? 4000, effectiveBudget: Math.floor((spec.budget ?? 4000) * (strategy.policy?.budgetScale ?? 1)),
    ...actual, elapsedMs: performance.now() - start, costs,
  };
  return { ...observed, metrics: scoreStrategy(spec, observed) };
}

function normalizedEntries(entries) {
  return entries.map(entry => ({
    text: entry.text, verification: entry.verification, state: entry.state, scope: entry.scope,
    confidence: entry.confidence, accesses: entry.accesses, sources: entry.sources,
  })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

function receiptDecisions(row) {
  return row.trace.map(({ id, result }) => [
    id,
    result?.status,
    (result?.receipts ?? (result?.decision ? [result] : [])).map(({ decision, reason, affectedIds }) => [decision, reason, affectedIds?.length]),
  ]);
}

function calibrate(spec, real, reference) {
  const projection = row => ({
    entries: normalizedEntries(row.projection.entries),
    omitted: row.projection.omitted.map(item => [
      row.history.flatMap(scope => scope.entries).find(entry => entry.id === item.id)?.text, item.reason,
    ]).sort(),
    estimatedTokens: row.projection.estimatedTokens,
    degraded: row.projection.degraded,
  });
  const checks = {
    decisions: isDeepStrictEqual(receiptDecisions(real), receiptDecisions(reference)),
    lifecycle: isDeepStrictEqual(normalizedEntries(real.history.flatMap(scope => scope.entries)),
      normalizedEntries(reference.history.flatMap(scope => scope.entries))),
    projection: isDeepStrictEqual(projection(real), projection(reference)),
  };
  return { id: spec.id, passed: Object.values(checks).every(Boolean), checks };
}

function summarize(rows) {
  const groups = {};
  for (const row of rows) {
    const summary = groups[row.strategy] ??= {
      n: 0, elapsedMs: 0, projectionMs: 0, projectedEstimatedTokens: 0,
      scriptedModelCalls: 0, scriptedInputEstimatedTokens: 0, scriptedOutputEstimatedTokens: 0,
      billableModelCalls: 0, costUsd: 0, metrics: {},
    };
    summary.n++;
    summary.elapsedMs += row.elapsedMs;
    summary.projectionMs += row.projectionMs;
    summary.projectedEstimatedTokens += row.projection.estimatedTokens;
    for (const [name, value] of Object.entries(row.costs)) summary[name] += value;
    for (const [metric, result] of Object.entries(row.metrics)) {
      summary.metrics[metric] ??= null;
      if (!result) continue;
      const counts = summary.metrics[metric] ??= { numerator: 0, denominator: 0 };
      counts.numerator += result.numerator;
      counts.denominator += result.denominator;
    }
  }
  return groups;
}

function pair(spec, reference, variant) {
  const metrics = Object.fromEntries(Object.entries(reference.metrics).map(([name, base]) => [
    name, base && variant.metrics[name] ? {
      reference: base.numerator, variant: variant.metrics[name].numerator, denominator: base.denominator,
    } : null,
  ]));
  return {
    id: spec.id, targeted: spec.targeted === variant.strategy, reference: reference.strategy, strategy: variant.strategy,
    metrics, referenceProjection: reference.projection.entries.map(entry => entry.text),
    variantProjection: variant.projection.entries.map(entry => entry.text),
  };
}

export async function runStrategySuite(fixtures = strategyFixtures) {
  const rows = [];
  const calibration = [];
  const pairs = [];
  for (const spec of fixtures) {
    const variants = {};
    for (const strategy of [...strategyIds, 'REF', ...ablations.map(item => item.id)]) {
      const row = await evaluateStrategy(spec, strategy);
      rows.push(row);
      variants[strategy] = row;
    }
    calibration.push(calibrate(spec, variants.G5, variants.REF));
    for (const strategy of strategyIds.slice(0, -1)) pairs.push(pair(spec, variants.G5, variants[strategy]));
    for (const { id } of ablations) pairs.push(pair(spec, variants.REF, variants[id]));
  }
  return {
    summary: {
      independentFixtures: fixtures.length, executions: rows.length, groups: summarize(rows),
      calibration: { matched: calibration.filter(item => item.passed).length, total: calibration.length },
      ablations,
      comparisonBoundary: 'synthetic inputs and one scripted extraction port, no answer model',
    },
    rows, calibration, pairs,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runStrategySuite();
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (result.calibration.some(item => !item.passed)) process.exitCode = 1;
}
