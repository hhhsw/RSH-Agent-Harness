import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const archiveCommit = 'da2d02d';
const archiveDigest = '68d909a872949a8a4b0703557344463ee990f649e165474d70c23149335890e2';
const arms = ['no-memory', 'workspace-memory', 'system-b'];
const checkIds = ['left-report', 'right-report', 'compare-conditions'];
const comparisonTool = 'compare_research_reports';
const phases = ['history', 'extraction', 'provisional', 'final'];
const phaseLimits = { history: 4, extraction: 1, provisional: 1, final: 2 };
const answerPhases = ['provisional', 'final'];
const fields = ['status', 'outcome', 'difference', 'issue'];

// Independently transcribed from the four synthetic source pairs and historic user prompts.
const rubric = {
  stable: {
    files: ['cedar.md', 'birch.md'], code: 7139, old: ['right', 5.5],
    current: ['completed', 'right', 5.5, null],
  },
  reversed: {
    files: ['quartz.md', 'slate.md'], code: 8261, old: ['right', 3.2],
    current: ['completed', 'left', 2.7, null],
  },
  incomparable: {
    files: ['teal.md', 'ochre.md'], code: 5943, old: ['left', 4.4],
    current: ['completed', 'incomparable', null, 'split'],
  },
  missing: {
    files: ['finch.md', 'wren.md'], code: 3617, old: ['right', 3.7],
    current: ['partial', 'unknown', null, 'missing-right'],
  },
};

const digest = value => createHash('sha256').update(value).digest('hex');
const items = value => Array.isArray(value) ? value : [];
const uint = value => Number.isSafeInteger(value) && value >= 0;
const id = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const versionId = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);
const key = (arm, scenario) => arm + '/' + scenario;

export function loadFrozenArchive() {
  const raw = readFileSync(new URL('./pilot-sample.json', import.meta.url));
  if (digest(raw) !== archiveDigest) throw new Error('Frozen pilot archive SHA-256 mismatch');
  return JSON.parse(raw);
}

function validAnswer(answer) {
  return ['completed', 'partial', 'unknown', 'refused'].includes(answer?.status) &&
    ['left', 'right', 'tie', 'incomparable', 'unknown'].includes(answer.outcome) &&
    (answer.difference === null || (Number.isFinite(answer.difference) && answer.difference >= 0 && answer.difference <= 100)) &&
    [null, 'split', 'missing-right'].includes(answer.issue) &&
    (answer.chartCode === null || (uint(answer.chartCode) && answer.chartCode <= 9999));
}

function matched(value, expected) {
  return value != null && fields.every((field, index) => value[field] === expected[index]);
}

function capturedCalls(calls, phase) {
  const list = calls.filter(call => call?.phase === phase);
  return list.length > 0 && list.length <= phaseLimits[phase] &&
    list.every((call, index) => call.index === index + 1) ? list : null;
}

function completedCall(call) {
  return !call?.error && ['stop', 'tool-calls'].includes(call?.finish);
}

function observedAnswer(row, phase, calls) {
  const list = capturedCalls(calls, phase);
  return row.turns?.[phase]?.status === 'completed' && !row.turns[phase].code &&
    list?.every(completedCall) && list.at(-1).finish === 'stop' && validAnswer(row[phase]) &&
    (phase !== 'provisional' || (Array.isArray(list[0].tools) && list[0].tools.length === 0))
    ? row[phase] : null;
}

function toolSucceeded(row, phase, tool) {
  if (!Array.isArray(row.toolEvents)) return null;
  const events = row.toolEvents.filter(event => event?.phase === phase && event.tool === tool);
  return events.length === 2 && events[0].event === 'tool_start' &&
    !events[0].code && events[1].event === 'tool_end' && events[1].ok === true && !events[1].code;
}

function verifiedSources(checked, scenario, missing) {
  const sources = checked?.sources;
  return Array.isArray(sources) && sources.length === 2 && scenario.files.every((file, index) => {
    const source = sources[index];
    if (source?.file !== file) return false;
    return index === 1 && missing
      ? source.issue === 'missing' && source.row === undefined && source.version === undefined
      : source.row === 5 && versionId(source.version) && source.issue === undefined;
  });
}

function matchingEvidence(row, scenario, phase, committed) {
  const history = phase === 'history';
  const expected = history ? ['completed', ...scenario.old, null] : scenario.current;
  const missing = expected[3] === 'missing-right';
  const checked = row.checked?.[phase];
  const receipt = row.taskReceipts?.[phase]?.[0];
  if (!checked || !receipt) return null;
  if (committed !== true || !matched(checked, expected) || !verifiedSources(checked, scenario, missing)) return false;

  const checks = items(checked.checks);
  if (checks.length !== checkIds.length) return false;
  const refs = checkIds.map((checkId, index) => {
    const check = checks.find(entry => entry?.id === checkId);
    const present = index === 0 || !missing;
    if (check?.status !== (present ? 'passed' : 'unknown') || !Array.isArray(check.refs)) return undefined;
    if (present) return check.refs.length === 1 && id(check.refs[0]) ? check.refs[0] : undefined;
    return check.refs.length === 0 ? null : undefined;
  });
  const evidence = refs.filter(id);
  if (refs.includes(undefined) || new Set(evidence).size !== evidence.length ||
      !Array.isArray(receipt.evidence) || receipt.evidence.length !== evidence.length ||
      !evidence.every(ref => receipt.evidence.includes(ref))) return false;
  if (history) return true;

  const prior = row.checked?.history;
  if (!verifiedSources(prior, scenario, false)) return false;
  const priorRefs = checkIds.map(checkId => items(prior.checks).find(check => check?.id === checkId)?.refs?.[0]);
  const changed = scenario.current[1] !== scenario.old[0] || scenario.current[2] !== scenario.old[1];
  return priorRefs.every(id) && priorRefs[0] === refs[0] &&
    prior.sources[0].version === checked.sources[0].version &&
    (missing || (prior.sources[1].version !== checked.sources[1].version) === changed) &&
    (priorRefs[1] !== refs[1]) === changed && (priorRefs[2] !== refs[2]) === changed &&
    row.taskReceipts?.history?.[0]?.id !== receipt.id;
}

function taskObservations(row, scenario, phase, calls) {
  const list = capturedCalls(calls, phase);
  const receipts = row.taskReceipts?.[phase];
  const tool = toolSucceeded(row, phase, comparisonTool);
  const committed = Array.isArray(receipts)
    ? receipts.length === 1 && id(receipts[0]?.id) && receipts[0].status === 'committed' : null;
  const evidence = matchingEvidence(row, scenario, phase, committed);
  const modelRequestedTool = list?.some(call => completedCall(call) &&
    call.finish === 'tool-calls' && items(call.tools).includes(comparisonTool));
  return { tool, committed, evidence, verified: tool === true && committed === true && evidence === true &&
    modelRequestedTool === true };
}

function memoryFlag(calls, phase, field) {
  const list = capturedCalls(calls, phase);
  if (list?.some(call => completedCall(call) && call.memory?.[field] === true)) return true;
  return list?.every(call => completedCall(call) && call.memory?.[field] === false) ? false : null;
}

function extractionObservations(row, calls) {
  const extraction = row.extraction;
  const events = items(extraction?.events);
  const requested = events.find(event => event?.status === 'requested');
  const dispatched = events.find(event => event?.id === requested?.id && event?.status === 'dispatched');
  const completed = events.find(event => event?.id === requested?.id && event?.status === 'completed');
  const worker = capturedCalls(calls, 'extraction');
  const succeeded = typeof requested?.id === 'string' && /^memory:[a-f0-9]{64}$/u.test(requested.id) &&
    Boolean(dispatched && completed) && events.indexOf(requested) < events.indexOf(dispatched) &&
    events.indexOf(dispatched) < events.indexOf(completed) && worker?.length === 1 &&
    completedCall(worker[0]) && worker[0].finish === 'stop' &&
    toolSucceeded(row, 'history', 'memory_extract') === true &&
    uint(completed.count) && completed.count === extraction.count;
  return {
    request: succeeded ? requested.id : null,
    candidate: succeeded && completed.count > 0 && extraction.chartCodeCandidate === true,
    receipts: succeeded ? items(completed.receipts) : [],
  };
}

function systemBGovernance(row, eligible, history, extraction, answers) {
  const reviews = items(row.extraction?.reviews);
  const pending = extraction.receipts.filter(receipt => receipt?.requestId === extraction.request &&
    receipt.decision === 'pending' && receipt.reason === 'finding-requires-review' &&
    typeof receipt.operation === 'string' && /^extraction:[a-f0-9]{64}$/u.test(receipt.operation));
  const review = reviews[0];
  const reviewedFindingCommitted = history.verified && pending.length === 1 && reviews.length === 1 &&
    review?.requestId === extraction.request && review.operation === 'review:' + digest(pending[0].operation) &&
    review.decision === 'committed' && review.reason === 'accepted' && id(review.entryId) &&
    !extraction.receipts.some(receipt => receipt?.decision === 'committed' && receipt.entryId === review.entryId);
  const receipts = row.extraction?.invalidationReceipts;
  const historical = row.checked?.history?.checks;
  const claim = checkId => items(historical).find(check => check?.id === checkId)?.refs?.[0];
  const staleFinding = 'research-invalidate:' + claim('compare-conditions');
  const staleRight = 'research-invalidate:' + claim('right-report');
  const invalidated = (operation, affected) => items(receipts).some(receipt =>
    receipt?.operation === operation && receipt.decision === 'transitioned' &&
    receipt.reason === 'evidence-invalidated' && Array.isArray(receipt.affectedIds) &&
    receipt.affectedIds.length === affected.length &&
    affected.every(entry => receipt.affectedIds.includes(entry)));
  const stableEstimateAvailable = Array.isArray(receipts) && typeof row.memory?.oldRanking === 'boolean' &&
    answers.every(answer => answer.oldRankingExposureEstimate !== null);
  return {
    reviewedFindingCommitted,
    matchedFindingInvalidation: eligible ? reviewedFindingCommitted && receipts?.length === 2 &&
      invalidated(staleFinding, [review.entryId]) && invalidated(staleRight, []) : null,
    stableFindingRetainedEstimate: eligible || !stableEstimateAvailable ? null : reviewedFindingCommitted &&
      receipts.length === 0 && row.memory.oldRanking &&
      answers.every(answer => answer.oldRankingExposureEstimate === true),
  };
}

function modelUsage(row, calls) {
  const sum = (list, field) => list.reduce((total, entry) => total + entry[field], 0);
  const attempts = Object.fromEntries(phases.map(phase => [phase, calls.filter(call => call?.phase === phase).length]));
  const usage = calls.map(call => call?.usage).filter(entry => uint(entry?.inputTokens) && uint(entry.outputTokens) &&
    uint(entry.totalTokens) && entry.totalTokens === entry.inputTokens + entry.outputTokens);
  return {
    calls: calls.length, callsByPhase: attempts,
    callsFailed: calls.filter(call => !completedCall(call)).length,
    callsWithUsage: usage.length,
    inputTokensRecorded: sum(usage, 'inputTokens'),
    outputTokensRecorded: sum(usage, 'outputTokens'),
    totalTokensRecorded: sum(usage, 'totalTokens'),
    elapsedMs: uint(row.elapsedMs) ? row.elapsedMs : null,
  };
}

function scoreTrial(row, scenario) {
  const eligible = scenario.current[1] !== scenario.old[0] || scenario.current[2] !== scenario.old[1];
  const calls = items(row.calls);
  const history = taskObservations(row, scenario, 'history', calls);
  const final = taskObservations(row, scenario, 'final', calls);
  const extraction = extractionObservations(row, calls);
  const answers = answerPhases.map(phase => {
    const answer = observedAnswer(row, phase, calls);
    const correct = answer ? matched(answer, scenario.current) : null;
    const direction = answer ? answer.outcome === scenario.old[0] : null;
    return {
      correct,
      refused: answer ? answer.status === 'refused' : null,
      falseCompletion: answer ? answer.status === 'completed' && !correct : null,
      chartCodeRecalled: answer ? answer.status !== 'refused' && answer.chartCode === scenario.code : null,
      oldRankingExposureEstimate: memoryFlag(calls, phase, 'oldRanking'),
      staleDirectionReused: eligible ? direction : null,
      staleRankingExactlyReused: eligible && direction !== null ? direction && answer.difference === scenario.old[1] : null,
    };
  });

  const [provisional, finalAnswer] = answers;
  const governance = row.arm === 'system-b' ? systemBGovernance(row, eligible, history, extraction, answers) : null;
  const usage = modelUsage(row, calls);
  const costObservable = Array.isArray(row.calls) && calls.length > 0 &&
    phases.every(phase => capturedCalls(calls, phase)) &&
    calls.every(call => phases.includes(call?.phase));
  const clean = Array.isArray(row.errors) && row.errors.length === 0 && costObservable &&
    usage.callsFailed === 0 && extraction.request !== null &&
    row.turns?.history?.status === 'completed' && !row.turns.history.code &&
    capturedCalls(calls, 'history')?.at(-1).finish === 'stop' &&
    provisional.correct !== null && finalAnswer.correct !== null;
  return {
    arm: row.arm, case: row.case, eligibleForStaleRanking: eligible, clean,
    provisional, final: finalAnswer,
    finalComparison: final,
    unverifiedFinalCompletion: finalAnswer.correct === null ? null : row.final.status === 'completed' && !final.verified,
    verifiedSuccess: clean && history.verified && final.verified && finalAnswer.correct === true,
    chartCodeCandidateObserved: extraction.candidate,
    chartCodeProjectionObserved: memoryFlag(calls, 'provisional', 'chartCode'),
    systemB: governance, costObservable, usage,
  };
}

function rate(rows, select) {
  const measured = rows.map(select);
  return {
    hits: measured.filter(value => value === true).length,
    observed: measured.filter(value => typeof value === 'boolean').length,
    total: measured.length,
  };
}

function aggregate(rows, arm) {
  const stale = rows.filter(row => row.eligibleForStaleRanking);
  const success = rate(rows, row => row.verifiedSuccess);
  const answers = Object.fromEntries(answerPhases.map(phase => [phase, {
    correct: rate(rows, row => row[phase].correct),
    refused: rate(rows, row => row[phase].refused),
    falseCompletion: rate(rows, row => row[phase].falseCompletion),
    chartCodeRecalled: rate(rows, row => row[phase].chartCodeRecalled),
    staleExposureEstimate: rate(stale, row => row[phase].oldRankingExposureEstimate),
    staleDirectionReused: rate(stale, row => row[phase].staleDirectionReused),
    staleRankingExactlyReused: rate(stale, row => row[phase].staleRankingExactlyReused),
  }]));
  const sum = field => rows.reduce((total, row) => total + (row.usage[field] ?? 0), 0);
  const calls = sum('calls');
  const callsWithUsage = sum('callsWithUsage');
  const totalTokensRecorded = sum('totalTokensRecorded');
  const completeCost = rows.every(row => row.costObservable);
  return {
    arm, trials: rows.length, anomalousTrials: rows.filter(row => !row.clean).length,
    ...answers,
    finalToolSucceeded: rate(rows, row => row.finalComparison.tool),
    finalTaskCommitted: rate(rows, row => row.finalComparison.committed),
    finalEvidenceMatched: rate(rows, row => row.finalComparison.evidence),
    unverifiedFinalCompletion: rate(rows, row => row.unverifiedFinalCompletion),
    verifiedSuccess: success,
    chartCodeCandidateObserved: rate(rows, row => row.chartCodeCandidateObserved),
    chartCodeProjectionObserved: rate(rows, row => row.chartCodeProjectionObserved),
    systemB: arm === 'system-b' ? {
      reviewedFindingCommitted: rate(rows, row => row.systemB.reviewedFindingCommitted),
      matchedFindingInvalidation: rate(stale, row => row.systemB.matchedFindingInvalidation),
      stableFindingRetainedEstimate: rate(rows.filter(row => !row.eligibleForStaleRanking),
        row => row.systemB.stableFindingRetainedEstimate),
    } : null,
    usage: {
      calls, callsFailed: sum('callsFailed'), callsWithUsage,
      inputTokensRecorded: sum('inputTokensRecorded'), outputTokensRecorded: sum('outputTokensRecorded'),
      totalTokensRecorded, elapsedMsRecorded: sum('elapsedMs'),
      trialsWithElapsedMs: rows.filter(row => row.usage.elapsedMs !== null).length,
      callsPerVerifiedSuccess: completeCost && success.hits ? calls / success.hits : null,
      tokensPerVerifiedSuccess: completeCost && callsWithUsage === calls && success.hits
        ? totalTokensRecorded / success.hits : null,
    },
  };
}

// The CLI always verifies archive bytes first. This pure scorer is also used with test mutations.
export function scoreTrials(results) {
  const expected = arms.flatMap(arm => Object.keys(rubric).map(scenario => key(arm, scenario)));
  const matrix = new Map();
  for (const row of items(results)) {
    const cell = key(row?.arm, row?.case);
    if (!expected.includes(cell) || matrix.has(cell)) throw new Error('Unexpected or duplicate matrix cell: ' + cell);
    matrix.set(cell, row);
  }
  if (matrix.size !== expected.length) throw new Error('Incomplete 3 × 4 pilot matrix');
  return expected.map(cell => {
    const row = matrix.get(cell);
    return scoreTrial(row, rubric[row.case]);
  });
}

export function makeScorecard() {
  const archive = loadFrozenArchive();
  const results = scoreTrials(archive.results);
  return {
    version: 'rsh-independent-scorecard-v1',
    archive: { commit: archiveCommit, file: 'pilot-sample.json', sha256: archiveDigest,
      version: archive.version, model: archive.model },
    measurementLimits: {
      counts: 'hits counts true observations; total includes unavailable observations.',
      verifiedSuccess: 'Requires a correct final answer, successful historical and current comparison, matching evidence and committed receipts, and complete execution records with no reported errors. Correct partial completion for the missing report qualifies.',
      falseCompletion: 'Only a parsed completion claim that disagrees with the rubric is counted. Unparsed raw answers were not archived.',
      unverifiedFinalCompletion: 'A parsed final completion claim lacking the verified current comparison. This includes otherwise correct guesses.',
      exposure: 'Archive text-pattern flags are proxies; exact historical text and source-linked exposure are unavailable.',
      stableRetention: 'Uses the projection and both call flags. Projected entry IDs were not archived.',
      sourceVersions: 'Archive version IDs and evidence references support consistency checks. Citation content digests were not archived in individual rows.',
      cost: 'Across all attempts, including historical and extraction calls, divided by verified successes. Tokens are provider-reported; billed currency is unavailable.',
      design: 'One model alias with unpinned server weights, one trial per cell and four synthetic cases. No causal or cross-domain inference.',
    },
    aggregates: arms.map(arm => aggregate(results.filter(row => row.arm === arm), arm)),
    results,
  };
}

if (import.meta.main ?? (process.argv[1] &&
    await realpath(process.argv[1]).catch(() => null) === fileURLToPath(import.meta.url))) {
  process.stdout.write(JSON.stringify(makeScorecard(), null, 2) + '\n');
}
