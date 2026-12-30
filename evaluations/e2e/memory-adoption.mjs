import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SYSTEM_B_TYPES } from '../../packages/memory/dist/index.js';
import { digest } from './driver.mjs';
import { memoryCarriers, readVerifiedPilot } from './protocol4-metrics.mjs';
import { decodeResult } from './scientific-results.mjs';

const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const refKey = (id, digest) => hex(id) && hex(digest) ? id + '@' + digest : undefined;
const ratio = (numerator, denominator) => ({ numerator, denominator, rate: denominator ? numerator / denominator : null });
const count = (rows, predicate) => rows.filter(predicate).length;
const sum = (rows, select) => rows.reduce((total, row) => total + select(row), 0);
const outcomes = ['current', 'stale', 'unverified', 'unknown'];
const batchStatuses = ['completed', 'invalid', 'failed', 'cancelled', 'timed-out', 'empty'];
const choices = ['declined', 'invalid-proposal', 'not-authorized', 'not-proposed', 'no-opportunity', 'proposed'];

function reportEvidence(result) {
  const review = result?.contractReview;
  const artifact = review?.artifact?.file;
  if (!hex(artifact?.sha256) || review.issues?.length !== 0 || result.status !== 'completed') return null;
  const text = result.files?.[artifact.path];
  if (typeof text !== 'string' || digest(text) !== artifact.sha256) return null;
  const written = result.events?.some(event => event.name === 'write_file' && event.ok === true &&
    event.args?.path === artifact.path && event.args.content === text && event.value?.path === artifact.path &&
    event.value.bytes === Buffer.byteLength(text));
  if (!written) return null;
  const report = decodeResult(text);
  return report.status ? null : { sha256: artifact.sha256, references: report.value?.memoryReferences };
}

function phaseEvidence(phase, trace, committed, science) {
  const index = phase.phase - 1;
  const result = trace.find(event => event.type === 'phase_end')?.result;
  const records = result?.memory ?? trace.flatMap(event =>
    ['memory_recall', 'memory_feedback', 'memory_retain'].includes(event.type) ? event.records ?? [] : []);
  const read = name => records.filter(record => record.name === 'memory.' + name && record.phase === index);
  const metrics = phase.memory;
  const opportunities = read('opportunity').map(item => ({
    followUp: item.hasNextPhase === true, decision: choices.includes(item.decision) ? item.decision : 'unknown',
  }));
  const batches = read('retain');
  const attempts = trace.filter(event => event.type === 'model_request' && event.purpose === 'memory-extraction')
    .map(event => event.id);
  const commits = new Map();
  for (const item of batches.flatMap(batch => batch.receipts ?? [])) {
    const reference = refKey(item.entryId, item.digest);
    if (!reference || item.decision !== 'committed') continue;
    commits.set(reference, { reference, candidate: hex(item.candidateId) ? item.candidateId : null });
  }
  const projected = new Map();
  for (const item of read('recall').flatMap(record => Array.isArray(record.entries) ? record.entries : [])) {
    const reference = refKey(item.id, item.digest);
    if (!reference) continue;
    projected.set(reference, { reference, committedInPhase: committed.get(reference) ?? null,
      type: SYSTEM_B_TYPES.includes(item.type) ? item.type : 'unknown' });
  }
  // Retention occurs at phase close. A same-phase commit cannot explain an earlier projection.
  for (const reference of commits.keys()) if (!committed.has(reference)) committed.set(reference, phase.phase);
  const projectedEntries = [...projected.values()];
  const projectionCount = Math.max(metrics.projected, projectedEntries.length);
  const requests = memoryCarriers(trace, projectedEntries.map(item => item.reference), projectionCount);
  const injected = new Set(requests.flatMap(request => request.references));
  const accepted = reportEvidence(result);
  const feedbackRecords = read('feedback');
  const feedbackObserved = Boolean(accepted) && feedbackRecords.length > 0;
  const feedback = feedbackRecords.flatMap(item => item.entries ?? []);
  const references = new Set(Array.isArray(accepted?.references) ? accepted.references.slice(0, 128)
    .map(ref => refKey(ref?.id, ref?.digest)).filter(Boolean) : []);
  const citations = [...references].map(reference => {
    const matching = feedback.find(item => item.activity === 'cited' && refKey(item.id, item.digest) === reference);
    const outcome = outcomes.includes(matching?.outcome) ? matching.outcome : 'unobserved';
    return { reference, outcome, projected: projected.has(reference), carried: injected.has(reference) };
  });
  const rechecked = [...new Set(feedback.filter(item => item.activity === 'rechecked' && item.outcome === 'current')
    .map(item => refKey(item.id, item.digest)).filter(reference => accepted && projected.has(reference)))];
  const invalidated = read('invalidate').flatMap(item => item.receipt?.evidenceActions ?? [])
    .filter(item => hex(item.id) && ['retain', 'recheck', 'recompute', 'suspend'].includes(item.action))
    .map(({ id, action }) => ({ id, action }));
  const scienceVerdicts = Object.values(science ?? {});
  return {
    phase: phase.phase, started: phase.started, ended: phase.ended, normal: phase.normal,
    opportunities, followUpOpportunity: metrics.backend ? metrics.futureOpportunity : 'not_applicable',
    extraction: { attempts, blocked: metrics.extractionBlocked,
      statuses: batches.flatMap(batch => batch.status === undefined ? [] :
        [batchStatuses.includes(batch.status) ? batch.status : 'unknown']) },
    committed: [...commits.values()], anonymousCommits: Math.max(0, metrics.retained - commits.size),
    recall: { reasons: metrics.recallReasons, projected: projectedEntries, anonymousProjected: projectionCount - projected.size,
      invalidated },
    requests, citations, rechecked, feedbackObserved,
    citationObservation: !accepted ? 'no_accepted_report' : !feedbackObserved ? 'feedback_unobserved'
      : references.size ? 'references_present' : 'zero_references',
    conclusion: { checkedArtifactSha256: accepted?.sha256 ?? null, reportVerdict: phase.reportVerdict,
      scientificClaims: ratio(scienceVerdicts.filter(value => value === 'correct').length, scienceVerdicts.length) },
    historicalReads: {
      priorReportAvailable: metrics.historicalReadOpportunity, priorReportReads: metrics.historicalReads,
      earlyReportAvailable: metrics.earlyReportReadOpportunity, earlyReportReads: metrics.earlyReportReads,
      baselineAvailable: metrics.baselineMaterialOpportunity, baselineReads: metrics.baselineMaterialReads,
    },
  };
}

export function adoptionTrial(trial, raw, trace) {
  const committed = new Map();
  const phases = trial.phases.map(phase => {
    const prefix = 'phase' + phase.phase + '.';
    const science = Object.fromEntries(Object.entries(raw?.benchmark?.science ?? {}).filter(([key]) => key.startsWith(prefix)));
    return phaseEvidence(phase, trace.filter(event => (event.phase ?? event.result?.phase) === phase.phase - 1), committed, science);
  });
  return { id: trial.id, task: trial.task, arm: trial.arm, repeat: trial.repeat, status: trial.status, phases };
}

export function aggregateMemoryAdoption(trials) {
  const phases = trials.flatMap(trial => trial.phases).filter(phase => phase.started);
  const opportunities = phases.filter(phase => phase.followUpOpportunity === 'observed');
  const eligible = trials.flatMap(trial => {
    const first = trial.phases.findIndex(phase => phase.followUpOpportunity === 'observed');
    return first < 0 ? [] : [{ task: trial.task, downstream: trial.phases.slice(first + 1) }];
  });
  const projected = phase => phase.recall.projected.length + phase.recall.anonymousProjected;
  const carried = request => request.references.length + request.anonymousEntries;
  const injected = phase => phase.requests.some(request => carried(request) > 0);
  const authorCited = phase => phase.citations.length > 0;
  const cited = phase => phase.citations.some(item => item.projected && item.outcome !== 'unobserved');
  const verified = phase => phase.citations.some(item => item.projected && item.outcome === 'current');
  const rechecked = phase => phase.rechecked.length > 0;
  const feedbackEligible = eligible.map(trial => ({ ...trial, downstream: trial.downstream.filter(phase => phase.feedbackObserved) }))
    .filter(trial => trial.downstream.length > 0);
  const taskRate = (predicate, cohort = eligible) => ratio(count(cohort, trial => trial.downstream.some(predicate)), cohort.length);
  const independentTaskRate = (predicate, cohort = eligible) => ratio(new Set(cohort.filter(trial => trial.downstream.some(predicate))
    .map(trial => trial.task)).size, new Set(cohort.map(trial => trial.task)).size);
  const requests = phases.flatMap(phase => phase.requests);
  const citations = phases.flatMap(phase => phase.citations);
  const observedCitations = citations.filter(item => item.outcome !== 'unobserved');
  const entries = phases.flatMap(phase => phase.recall.projected);
  const anonymousProjected = sum(phases, phase => phase.recall.anonymousProjected);
  const historical = (available, reads) => ({
    phasesRead: ratio(count(phases, phase => phase.historicalReads[available] && phase.historicalReads[reads] > 0),
      count(phases, phase => phase.historicalReads[available])),
    readReceipts: sum(phases, phase => phase.historicalReads[reads]),
  });
  return {
    taskRuns: { runs: trials.length, distinctTasks: new Set(trials.map(trial => trial.task)).size,
      withInjection: taskRate(injected), withAuthorCitation: taskRate(authorCited), withCitation: taskRate(cited),
      withVerifiedCitation: taskRate(verified), withSourceRecheck: taskRate(rechecked),
      feedbackCoverage: ratio(feedbackEligible.length, eligible.length),
      amongFeedbackObserved: { withCitation: taskRate(cited, feedbackEligible),
        withVerifiedCitation: taskRate(verified, feedbackEligible), withSourceRecheck: taskRate(rechecked, feedbackEligible) } },
    independentTasks: { withInjection: independentTaskRate(injected), withAuthorCitation: independentTaskRate(authorCited),
      withCitation: independentTaskRate(cited), withVerifiedCitation: independentTaskRate(verified),
      withSourceRecheck: independentTaskRate(rechecked) },
    phases: {
      started: phases.length, followUpOpportunities: opportunities.length,
      unobservedFollowUp: count(phases, phase => phase.followUpOpportunity === 'unobserved'),
      authorizedProposals: ratio(count(opportunities, phase => phase.opportunities.some(item =>
        item.followUp && item.decision === 'proposed')), opportunities.length),
      withInjection: ratio(count(phases, injected), count(phases, phase => projected(phase) > 0)),
    },
    extractionRequests: sum(phases, phase => phase.extraction.attempts.length),
    entries: {
      commits: sum(phases, phase => phase.committed.length + phase.anonymousCommits),
      projectedByPhase: entries.length + anonymousProjected, anonymousProjected,
      linkedToEarlierCommit: ratio(count(entries, item => item.committedInPhase !== null), entries.length),
      authorCitations: citations.length, authorCitationsMatchingProjection: count(citations, item => item.projected),
      entryFeedbackCoverage: ratio(observedCitations.length, citations.length),
      verifiedCitations: ratio(count(observedCitations, item => item.projected && item.outcome === 'current'), observedCitations.length),
      verifiedCitationsCarriedAndLinked: sum(phases, phase => count(phase.citations, item =>
        item.outcome === 'current' && item.carried && phase.recall.projected.some(entry =>
          entry.reference === item.reference && entry.committedInPhase !== null))),
      recheckedByPhase: sum(phases, phase => phase.rechecked.length),
    },
    requests: { main: requests.length, withProjection: ratio(count(requests, request => carried(request) > 0), requests.length),
      carriedEntries: sum(requests, carried), anonymousCarriedEntries: sum(requests, request => request.anonymousEntries),
      unresolved: count(requests, request => request.unresolved) },
    historicalReads: {
      priorReport: historical('priorReportAvailable', 'priorReportReads'),
      earlyReport: historical('earlyReportAvailable', 'earlyReportReads'),
      baseline: historical('baselineAvailable', 'baselineReads'),
    },
  };
}

export async function memoryAdoption(directory, { historical = false } = {}) {
  const { protocol, rows, indexed, traces } = await readVerifiedPilot(directory, { historical });
  const trials = rows.map(trial => adoptionTrial(trial, indexed.get(trial.id), traces.get(trial.id) ?? []));
  return { adoptionVersion: 1, sourceProtocol: protocol, overall: aggregateMemoryAdoption(trials),
    byArm: Object.fromEntries(['A', 'B', 'C', 'D'].map(arm => [arm, aggregateMemoryAdoption(trials.filter(trial => trial.arm === arm))])),
    byTask: Object.fromEntries([...new Set(trials.map(trial => trial.task))].map(task =>
      [task, aggregateMemoryAdoption(trials.filter(trial => trial.task === task))])),
    trials };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [, , directory, flag, ...extra] = process.argv;
  if (!directory || directory.startsWith('--') || flag && flag !== '--historical-v3' || extra.length) {
    process.stderr.write('USAGE: node evaluations/e2e/memory-adoption.mjs ARCHIVE_DIRECTORY [--historical-v3]\n');
    process.exitCode = 2;
  } else {
    try { process.stdout.write(JSON.stringify(await memoryAdoption(directory, { historical: Boolean(flag) }), null, 2) + '\n'); }
    catch {
      process.stderr.write('UNREADABLE_ARCHIVE\n');
      process.exitCode = 2;
    }
  }
}
