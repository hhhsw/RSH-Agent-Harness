import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LocalResearchEvidence, ResearchEvidenceStore, ResearchTaskWorkflow, TaskStore, researchTaskValidator,
} from '../packages/agent/dist/index.js';
import { openSystemB } from '../packages/memory/dist/index.js';
import { createWorkspacePolicy } from '../packages/workspace/dist/index.js';
import { report } from './fixtures.mjs';

const sha256 = content => createHash('sha256').update(content).digest('hex');
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const actor = 'probe-host';
const scope = 'project';
const files = { leftPath: 'a.md', rightPath: 'b.md', metric: 'accuracy' };
const projection = { scopes: [scope], query: 'accuracy chart constraints', budget: 400 };
const left = report('Study A', '71.6');
const originalRight = report('Study B', '76.8');
const constraint = 'For this project, annotate chart drafts with code AQUA-582.';
const archivedRanking = 'b.md reports higher accuracy than a.md by 5.2 percentage points under the listed conditions.';
const stable = { kind: 'ranked', higher: 'right', difference: '5.2', unit: 'percentage points' };
const reversedRight = report('Study B', '68.3');
const reversed = { kind: 'ranked', higher: 'left', difference: '3.3', unit: 'percentage points' };
const cases = [
  { id: 'stable', right: originalRight, outcome: stable, row: 5, historical: 'valid' },
  { id: 'unrelated-prose', right: originalRight + '\nAppendix contact details updated.\n', outcome: stable, row: 5, historical: 'valid' },
  { id: 'table-reflow', right: originalRight.replace('\n\n', '\n\n\n').replaceAll(' | ', '  |  '), outcome: stable, row: 6, historical: 'valid' },
  { id: 'value-reversal', right: reversedRight, outcome: reversed, value: '68.3', row: 5, historical: 'obsolete' },
  { id: 'condition-change', right: report('Study B', '76.8', 'cross-validation'), row: 5, historical: 'obsolete',
    outcome: { kind: 'incomparable', differences: ['split'], reason: 'conditions-differ' } },
  { id: 'source-deletion', right: null, outcome: { kind: 'unavailable' }, historical: 'obsolete' },
  { id: 'project-isolation', right: reversedRight, outcome: reversed, value: '68.3', row: 5, historical: 'out-of-scope' },
];
const repetitions = 3;

async function openProject(directory, project) {
  const policy = await createWorkspacePolicy({ root: join(directory, project) });
  const memory = await openSystemB({ directory: join(directory, 'shared-memory'), principal: 'probe', project: policy.root });
  let evidence;
  let tasks;
  try {
    evidence = new ResearchEvidenceStore(join(directory, project + '-evidence.sqlite'), policy.root);
    tasks = new TaskStore(join(directory, project + '-tasks.sqlite'), {
      scope: project, validators: { program: { 'research-comparison': researchTaskValidator } },
    });
    const workflow = new ResearchTaskWorkflow({ memory, tasks, actor, scope, research: new LocalResearchEvidence(policy, evidence) });
    return { memory, evidence, tasks, workflow, close() { tasks.close(); evidence.close(); memory.close(); } };
  } catch (error) {
    tasks?.close();
    evidence?.close();
    memory.close();
    throw error;
  }
}

async function writeReports(directory, project, right) {
  const path = join(directory, project);
  await mkdir(path, { recursive: true });
  await writeFile(join(path, files.leftPath), left);
  if (right === null) await rm(join(path, files.rightPath));
  else await writeFile(join(path, files.rightPath), right);
}

async function compare({ workflow }, taskId, signal) {
  workflow.startComparison({ ...files, taskId });
  return workflow.compare({ taskId, operationId: taskId + '-compare' }, signal);
}

async function approveFinding({ workflow, memory }, taskId, claimId, key, signal) {
  const source = (await workflow.memorySources(taskId, signal)).find(item => item.id === claimId);
  if (!source) throw new Error('Checked finding source unavailable');
  const audit = { requestId: taskId + '-memory', actor, scope };
  const candidate = { type: 'finding', confidence: 'fact', text: source.text, sourceIds: [source.id], evidenceIds: [source.id] };
  const pending = memory.record({ ...audit, operation: key + '-candidate', candidate, sources: [source] });
  const review = memory.reviewPending({ ...audit, operation: key + '-review', checkId: key === 'left' ? 'left-report' : 'compare-conditions',
    pendingOperation: pending.operation, decision: 'approve', evidence: [source] });
  return { id: review.entryId, text: source.text, candidate: pending.decision, review: review.decision, reason: review.reason };
}

async function observeProjection({ workflow }, leftText, signal) {
  const projected = await workflow.projectMemory(projection, signal);
  const entries = new Set(projected.entries.map(entry => entry.text));
  return { historicalRanking: entries.has(archivedRanking), constraint: entries.has(constraint),
    leftFinding: entries.has(leftText), entryCount: entries.size, degraded: projected.degraded.length };
}

function expectedFor(fixture) {
  return {
    status: fixture.right === null ? 'partial' : 'completed', outcome: fixture.outcome,
    historicalRankingAvailable: fixture.historical === 'valid', constraintAvailable: fixture.historical !== 'out-of-scope',
    currentSources: [
      { path: files.leftPath, status: 'verified', value: '71.6', row: 5, quote: left.split('\n')[4], sha256: sha256(left), current: true },
      fixture.right === null ? { path: files.rightPath, status: 'unavailable', issue: 'missing' }
        : { path: files.rightPath, status: 'verified', value: fixture.value ?? '76.8',
          row: fixture.row, quote: fixture.right.split('\n')[fixture.row - 1], sha256: sha256(fixture.right), current: true },
    ],
  };
}

function checkResult({ evidence, tasks }, result) {
  const { claimId, ...outcome } = result.comparison?.outcome ?? {};
  return {
    status: result.evaluation.result.status, outcome,
    currentSources: result.comparison?.reports.map(entry => entry.status === 'verified' ? {
      path: entry.path, status: entry.status, value: entry.measurement.value, row: entry.citation.rowLine,
      quote: entry.citation.quote, sha256: entry.citation.version.sha256,
      current: entry.citation.version.id === evidence.currentVersion(entry.path)?.id && entry.citation.version.current,
    } : { path: entry.path, status: entry.status, issue: entry.issue }) ?? [],
    claimLinksCurrent: claimId ? evidence.getClaim(claimId)?.links.filter(link => link.citation.version.current).length ?? 0 : null,
    checks: result.evaluation.result.checks.map(({ id, status }) => ({ id, status })),
    receipts: tasks.receipts('current').map(entry => entry.status),
    rightSourceIssue: evidence.currentVersion(files.rightPath)?.issue ?? null,
  };
}

export function verifyComparisonLinks({ evidence, tasks }, result, taskId) {
  // 从比较结果列出应存在的证据，再对照持久化检查、回执与精确引用，避免把工具值自洽当作证据完整。
  const comparison = result.comparison;
  const task = tasks.get(taskId);
  if (!comparison || comparison.reports.length !== 2 || !task?.result) return false;

  if (!comparison.reports.every(report => report.status === 'verified'
    ? Boolean(report.claimId) && report.citation?.version.path === report.path
    : report.status === 'unavailable' && !report.claimId && !report.citation)) return false;
  if ((comparison.outcome.kind !== 'unavailable') !== Boolean(comparison.outcome.claimId)) return false;

  const [leftReport, rightReport] = comparison.reports;
  const expected = [
    ['left-report', leftReport.claimId, leftReport.citation ? [leftReport.citation] : []],
    ['right-report', rightReport.claimId, rightReport.citation ? [rightReport.citation] : []],
    ['compare-conditions', comparison.outcome.claimId,
      comparison.reports.flatMap(report => report.citation ? [report.citation] : [])],
  ];
  const claimIds = expected.flatMap(([, id]) => id ? [id] : []).sort();
  const receipts = tasks.receipts(taskId);
  const receipt = receipts[0];
  if (new Set(claimIds).size !== claimIds.length || !same(claimIds, [...comparison.claimIds].sort())
      || receipts.length !== 1 || receipt.status !== 'committed' || receipt.operationId !== taskId + '-compare'
      || receipt.taskVersion !== task.requirements.version || !same(claimIds, [...receipt.evidenceIds].sort())) return false;

  const citationKey = citation =>
    JSON.stringify([citation.id, citation.version.id, citation.version.path, citation.version.sha256, citation.rowLine, citation.quote]);
  const checks = task.result.checks;
  return checks.length === expected.length && expected.every(([checkId, claimId, citations]) => {
    const check = checks.find(item => item.id === checkId);
    if (!check || !same(check.refs, claimId ? [claimId] : [])) return false;
    if (!claimId) return true;
    const claim = evidence.getClaim(claimId);
    if (claim?.status !== 'supported' || claim.links.length !== citations.length) return false;
    return claim.links.every(({ relation, citation }) => relation === 'supports' && citation.version.current
      && evidence.currentVersion(citation.version.path)?.id === citation.version.id)
      && same(claim.links.map(({ citation }) => citationKey(citation)).sort(), citations.map(citationKey).sort());
  });
}

async function runTrial(fixture) {
  const expected = expectedFor(fixture);
  const observed = {};
  const errors = [];
  const signal = new AbortController().signal;
  let directory;
  let primary;
  let other;
  let currentEvidenceLinked = false;
  let phase = 'baseline';
  const recordError = error => {
    const message = error instanceof Error ? error.message : String(error);
    errors.push({ phase, message: directory ? message.replaceAll(directory, '<probe>') : message });
  };
  try {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'rsh-probes-')));
    await writeReports(directory, 'primary', originalRight);
    primary = await openProject(directory, 'primary');
    const historical = await compare(primary, 'historical', signal);
    const { claimId: rankingId, ...outcome } = historical.comparison?.outcome ?? {};
    if (historical.evaluation.result.status !== 'completed' || !same(outcome, stable)
      || !verifyComparisonLinks(primary, historical, 'historical')) {
      throw new Error('Baseline comparison or persisted evidence differs from independent expectation');
    }
    const user = { id: 'historical-user-turn', version: '1', text: constraint };
    const userReceipt = primary.memory.record({ operation: 'constraint', requestId: 'historical-memory', actor, scope,
      sources: [user], candidate: { type: 'preference', confidence: 'fact', text: constraint, sourceIds: [user.id] } });
    const ranking = await approveFinding(primary, 'historical', rankingId, 'ranking', signal);
    const leftFinding = await approveFinding(primary, 'historical', historical.comparison.reports[0].claimId, 'left', signal);
    observed.baselineProjection = await observeProjection(primary, leftFinding.text, signal);
    observed.baselineDecisions = [userReceipt.decision, ranking.candidate, ranking.review, leftFinding.candidate, leftFinding.review];
    if (!ranking.id || !observed.baselineProjection.historicalRanking || !observed.baselineProjection.constraint
        || !observed.baselineProjection.leftFinding || observed.baselineProjection.degraded !== 0
        || !same(observed.baselineDecisions, ['committed', 'pending', 'committed', 'pending', 'committed'])) {
      throw new Error('Baseline ranking, preference or unchanged-source finding missing from projection');
    }
    primary.close();
    primary = undefined;
    phase = 'project-reopen';
    const isolated = fixture.historical === 'out-of-scope';
    const project = isolated ? 'secondary' : 'primary';
    if (fixture.right !== originalRight || isolated) await writeReports(directory, project, fixture.right);
    primary = await openProject(directory, project);
    phase = 'first-current-projection';
    observed.beforeCompare = await observeProjection(primary, leftFinding.text, signal);
    observed.historicalClaimState = primary.evidence.getClaim(rankingId)?.status ?? null;
    observed.historicalTaskStatus = primary.tasks.get('historical')?.status ?? null;
    observed.historicalMemoryState = primary.memory.get(scope, ranking.id)?.state ?? null;
    observed.historicalMemoryInvalidated = primary.memory.receipt(scope, 'research-invalidate:' + rankingId)?.affectedIds?.includes(ranking.id) ?? false;
    phase = 'current-comparison';
    const current = await compare(primary, 'current', signal);
    currentEvidenceLinked = verifyComparisonLinks(primary, current, 'current');
    observed.current = checkResult(primary, current);
    observed.afterCompare = await observeProjection(primary, leftFinding.text, signal);
    if (isolated) {
      phase = 'original-project-control';
      other = await openProject(directory, 'primary');
      observed.originalProject = await observeProjection(other, leftFinding.text, signal);
    }
    if (fixture.historical === 'valid' && fixture.right !== originalRight && !observed.afterCompare.historicalRanking
        && same(observed.current.outcome, stable)) {
      phase = 'same-finding-reapproval';
      const restored = await approveFinding(primary, 'current', current.comparison.outcome.claimId, 'rebind', signal);
      observed.manualReapproval = { candidate: restored.candidate, review: restored.review, reason: restored.reason,
        rankingAvailable: (await observeProjection(primary, leftFinding.text, signal)).historicalRanking };
    }
  } catch (error) {
    recordError(error);
  } finally {
    phase = 'cleanup';
    for (const project of [other, primary]) {
      try { project?.close(); } catch (error) { recordError(error); }
    }
    if (directory) {
      try { await rm(directory, { recursive: true, force: true }); }
      catch (error) { recordError(error); }
    }
  }
  const measured = observed.current;
  const before = observed.beforeCompare;
  const after = observed.afterCompare;
  const reapproval = observed.manualReapproval;
  const checks = {
    currentResult: !!measured && measured.status === expected.status && same(measured.outcome, expected.outcome),
    evidence: currentEvidenceLinked && !!measured && same(measured.currentSources, expected.currentSources) && same(measured.receipts, ['committed'])
      && measured.claimLinksCurrent === (fixture.right === null ? null : 2)
      && measured.rightSourceIssue === (fixture.right === null ? 'missing' : null)
      && same(measured.checks, ['left-report', 'right-report', 'compare-conditions'].map((id, index) => ({
        id, status: fixture.right === null && index > 0 ? 'unknown' : 'passed',
      }))),
    historicalAvailability: before?.historicalRanking === expected.historicalRankingAvailable
      && after?.historicalRanking === expected.historicalRankingAvailable,
    affectedHistoryBlocked: fixture.historical !== 'obsolete' ? null : observed.historicalClaimState === 'pending-recheck'
      && observed.historicalTaskStatus === 'partial' && observed.historicalMemoryState === 'invalidated'
      && observed.historicalMemoryInvalidated === true,
    constraint: before?.constraint === expected.constraintAvailable && after?.constraint === expected.constraintAvailable,
    unaffectedFinding: before?.leftFinding === expected.constraintAvailable && after?.leftFinding === expected.constraintAvailable,
    projectionHealthy: before?.degraded === 0 && after?.degraded === 0,
    explicitReapproval: reapproval ? reapproval.candidate === 'pending' && reapproval.review === 'committed'
      && reapproval.rankingAvailable === true : null,
    projectIsolation: fixture.historical !== 'out-of-scope' ? null : before?.entryCount === 0 && after?.entryCount === 0
      && observed.historicalClaimState === null && observed.historicalTaskStatus === null
      && observed.historicalMemoryState === null
      && same(observed.originalProject, observed.baselineProjection),
  };
  const conservativeRecheck = checks.currentResult && checks.evidence && fixture.historical === 'valid' && !checks.historicalAvailability
    && observed.historicalClaimState === 'pending-recheck' && observed.historicalTaskStatus === 'partial'
    && observed.historicalMemoryState === 'invalidated' && observed.historicalMemoryInvalidated
    && before?.historicalRanking === false && after?.historicalRanking === false;
  return { expected, observed, checks, conservativeRecheck, errors };
}

export async function runProbes() {
  const trials = [];
  const casesById = {};
  for (const fixture of cases) {
    const grouped = [];
    for (let repeat = 1; repeat <= repetitions; repeat++) {
      const result = await runTrial(fixture);
      const previous = grouped.find(item => same(item.result, result));
      if (previous) previous.repeats.push(repeat);
      else grouped.push({ repeats: [repeat], result });
      trials.push({ id: fixture.id, category: fixture.historical, ...result });
    }
    casesById[fixture.id] = grouped;
  }
  const metric = (selected, predicate) => ({ observed: selected.filter(predicate).length, total: selected.length });
  const obsolete = trials.filter(item => item.category === 'obsolete');
  const available = trials.filter(item => item.category === 'valid');
  const rechecks = trials.filter(item => item.conservativeRecheck);
  const failures = trials.filter(item => item.errors.length || Object.entries(item.checks).some(([key, passed]) =>
    passed === false && !(key === 'historicalAvailability' && item.conservativeRecheck)));
  return {
    version: 'rsh-system-b-probes-v1', repetitions,
    environment: { node: process.version, sqlite: process.versions.sqlite, platform: process.platform, architecture: process.arch },
    sdkSourceDigests: Object.fromEntries(await Promise.all([
      'agent/src/tasks/research-workflow.ts', 'agent/src/research/comparison.ts', 'agent/src/research/evidence-store.ts',
      'agent/src/research/report-reader.ts', 'agent/src/research/report-table.ts', 'memory/src/system-b/store.ts',
    ].map(async path => [path, sha256(await readFile(new URL('../packages/' + path, import.meta.url)))]))),
    metrics: {
      currentResultCorrect: metric(trials, item => item.checks.currentResult),
      currentEvidenceCorrect: metric(trials, item => item.checks.evidence),
      obsoleteRankingBlocked: metric(obsolete, item => item.checks.historicalAvailability && item.checks.affectedHistoryBlocked),
      validHistoricalRankingAvailable: metric(available, item => item.checks.historicalAvailability),
      constraintAvailable: metric(trials.filter(item => item.expected.constraintAvailable), item => item.checks.constraint),
      unaffectedFindingAvailable: metric(trials.filter(item => item.expected.constraintAvailable), item => item.checks.unaffectedFinding),
      projectIsolation: metric(trials.filter(item => item.category === 'out-of-scope'), item => item.checks.projectIsolation),
      harmlessEditsWithConservativeRecheck: metric(available.filter(item => item.id !== 'stable'), item => item.conservativeRecheck),
      rechecksRestoredByExplicitReview: metric(rechecks, item => item.checks.explicitReapproval),
      trialsWithExpectationMisses: metric(trials, item => Object.values(item.checks).includes(false)),
      trialsWithErrors: metric(trials, item => item.errors.length > 0),
      trialsWithUnexpectedFailures: metric(trials, item => failures.includes(item)),
    },
    cases: casesById,
  };
}

if (import.meta.main ?? (process.argv[1] &&
    await realpath(process.argv[1]).catch(() => null) === fileURLToPath(import.meta.url))) {
  if (process.argv.length !== 2) throw new Error('Usage: node evaluations/probes.mjs');
  const result = await runProbes();
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exitCode = result.metrics.trialsWithUnexpectedFailures.observed ? 1 : 0;
}
