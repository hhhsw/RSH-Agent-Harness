import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { preflightAblations } from '../../evaluations/e2e/ablation-preflight.mjs';
import { runMatrix } from '../../evaluations/e2e/driver.mjs';
import { gradeV4 } from '../../evaluations/e2e/grader.mjs';
import { memoryPhase, protocolMetrics } from '../../evaluations/e2e/protocol4-metrics.mjs';
import { limits, usd } from '../../evaluations/e2e/provider.mjs';
import { jobsFor } from '../../evaluations/e2e/run.mjs';
import { readResults } from '../../evaluations/e2e/summary.mjs';
import { loadTasks } from '../../evaluations/e2e/tasks.mjs';

test('protocol-four metrics reconcile a real worker and distinguish incomplete observations from zero-opportunity rates', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'rsh-e2e-metrics-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tasks = await loadTasks({ protocol: 4 });
  const jobs = jobsFor('pilot', tasks);
  const rates = { 'deepseek-flash': { context: 65_536, input: 1, output: 2 } };
  const manifest = { version: 4, matrix: 'pilot', protocol: { contractPromptVersion: 'offline-test' }, rates };
  const { rows, budget } = await runMatrix({ jobs, tasks, directory, rates,
    transports: { 'deepseek-flash': async () => ({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'private-answer-marker' } }],
      usage: { prompt_tokens: 300, completion_tokens: 3 },
    }) }, cap: 1_000_000, limit: 1, grade: gradeV4, manifest, readResults });
  await writeFile(join(directory, 'public.json'), JSON.stringify({ ...manifest, limits, rows,
    budget: { capUsd: usd(budget.cap), spentUsd: usd(budget.spent), unsettledReservationsUsd: 0, unsettledRequests: 0 },
  }));
  const result = await protocolMetrics(directory);
  assert.equal(result.mode, 'protocol-four-archive');
  assert.equal(result.verification.recordedTraceDigests, 1);
  assert.equal(result.overall.execution.unexecuted, 23);
  assert.deepEqual(result.overall.execution.strict, { numerator: 0, denominator: 1, rate: 0 });
  assert.deepEqual(result.overall.memory.extractionSent, { numerator: 0, denominator: 0, rate: null });
  assert.deepEqual(result.overall.correction.passedSamePublicAcceptance, { numerator: 0, denominator: 0, rate: null });
  assert.equal(result.overall.evidence.scientificClaims.statuses.not_executed, 210);
  assert.equal(result.overall.evidence.semanticClaims.statuses.not_executed, 164);
  assert.equal(result.overall.cost.settledUsd, usd(306));
  assert.equal(result.overall.cost.unitSuccessUsd, null);
  assert.equal(result.overall.interventions.observedPhases, 1);
  assert.equal(result.overall.interventions.details.attempts, 1);
  const [decision] = result.trials.find(row => row.status === 'recorded').phases[0].interventions.decisions;
  assert.equal(decision.accounting, 'settled');
  assert.equal(decision.response.amount, 306);
  assert.equal(decision.stage, null);
  assert.doesNotMatch(JSON.stringify(result), /private-answer-marker|iris\.data/u);
  await assert.rejects(protocolMetrics(directory, { historical: true }), /ARCHIVE_PROTOCOL_MISMATCH/u);
  const trace = join(directory, jobs[0].id, 'trace.jsonl');
  const original = await readFile(trace, 'utf8');
  await appendFile(trace, '\n');
  await assert.rejects(protocolMetrics(directory), /ARCHIVE_TRACE_OR_RESULT_MISMATCH/u);
  await writeFile(trace, original);
  await writeFile(join(directory, 'budget.jsonl'), '');
  await assert.rejects(protocolMetrics(directory), /UNACCOUNTED_MODEL_REQUEST/u);
});

test('ablation preflight classifies all switches and observes both single-factor offline branches', async () => {
  const result = await preflightAblations();
  assert.equal(result.conditions.length, 12);
  assert.equal(result.planned, 108);
  assert.equal(result.runnerRunnable, 90);
  assert.equal(result.conditions.filter(condition => condition.memoryPathLoaded).length, 6);
  assert.deepEqual(result.conditions.filter(condition => condition.runnerBlocked).map(condition => condition.factor),
    ['no-planning', 'no-recovery']);
  assert.equal(result.conditions.find(condition => condition.factor === 'no-context-control').attributionStatus, 'coupled-switches');
  assert.ok(result.conditions.every(condition => condition.causalEffect === null && condition.actualPilotPairs === 0));
  assert.deepEqual(result.probes.map(probe => probe.factor), ['no-completion', 'no-extraction']);
});

test('memory metrics count repeated sends by exact projected reference and separate historical reports from baseline inputs', () => {
  const heading = 'Review request\n\nProject memory leads. Verify against current materials before relying on them.\n';
  const alpha = '- [experiment] alpha report (memory reference: alpha@digest1)';
  const beta = '- [method] beta policy (memory reference: beta@digest2)';
  const prompt = heading + alpha + '\n' + beta;
  const send = (content, role = 'user') => ({ type: 'model_request', purpose: 'main', messages: [{ role, content }] });
  const trace = [{ type: 'phase_prompt', prompt }, send(prompt), send(prompt), send(heading + alpha),
    send(heading + alpha.replace('digest1', 'other')), send(prompt, 'tool'),
    { ...send(prompt), purpose: 'memory-extraction' }];
  const start = { files: { 'previous.json': 'old report', 'scores-baseline.csv': 'archived scores' },
    readOnly: ['scores-baseline.csv'] };
  const prior = [{ path: 'previous.json', text: 'old report', phase: 1 }];
  const read = (path, value) => ({ name: 'read_file', ok: true, args: { path }, value });
  const governed = memoryPhase({ events: [read('previous.json', 'old report'), read('scores-baseline.csv', 'changed')],
    memory: [{ name: 'memory.recall', projected: 2, stale: 1,
      entries: [{ id: 'alpha', digest: 'digest1' }, { id: 'beta', digest: 'digest2' }] },
    { name: 'memory.opportunity', hasNextPhase: true, decision: 'proposed' }],
  }, trace, 'D', 2, 4, prior, start);
  assert.equal(governed.projected, 2);
  assert.equal(governed.injected, 5);
  assert.equal(governed.injectedEntriesOnce, 2);
  assert.equal(governed.requestsWithProjection, 3);
  assert.equal(governed.staleInjected, 2);
  assert.equal(governed.unknownStalenessEntries, 1);
  assert.equal(governed.earlyReportReads, 1);
  assert.equal(governed.baselineMaterialOpportunity, true);
  assert.equal(governed.baselineMaterialReads, 0);
  assert.equal(governed.authorized, true);
  assert.equal(governed.futureOpportunity, 'observed');

  const directPrompt = heading + '- An earlier method.';
  const direct = memoryPhase({ events: [read('scores-baseline.csv', 'archived scores')],
    memory: [{ name: 'memory.recall', projected: 1, stale: 1, entries: 2 },
      { name: 'memory.opportunity', hasNextPhase: true, decision: 'declined' }],
  }, [{ type: 'phase_prompt', prompt: directPrompt }, send(directPrompt), send(directPrompt), send(heading + '- other')],
  'C', 2, 4, prior, start);
  assert.equal(direct.injected, 2);
  assert.equal(direct.injectedEntriesOnce, 1);
  assert.equal(direct.staleInjected, 2);
  assert.equal(direct.unresolvedProjectionRequests, 1);
  assert.equal(direct.earlyReportReads, 0);
  assert.equal(direct.baselineMaterialReads, 1);
  assert.equal(direct.authorized, false);
  assert.equal(direct.futureOpportunity, 'observed');
});
