import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import {
  createAgent, LocalResearchEvidence, ResearchEvidenceStore, ResearchTaskWorkflow, TaskStore, researchTaskValidator,
} from '../packages/agent/dist/index.js';
import { openSystemB, openWorkspaceMemory } from '../packages/memory/dist/index.js';
import { createWorkspacePolicy } from '../packages/workspace/dist/index.js';
import { arms, baselineRanking, budgets, cases, hypothesis, initialRight, left, task, version } from './fixtures.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const estimate = text => Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
const paths = { leftPath: 'a.md', rightPath: 'b.md', metric: 'accuracy' };
const clock = () => performance.now();
const duration = start => Math.round((clock() - start) * 1000) / 1000;
const modelVersion = 'scripted-memory-and-feedback-v1';
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const rankingText = outcome => 'Ranking ' + outcome.higher + ' ' + outcome.difference;

function normalizeOutcome(value) {
  if (value?.kind === 'ranked') return { kind: value.kind, higher: value.higher, difference: value.difference };
  if (value?.kind === 'incomparable') return { kind: value.kind, differences: value.differences };
  if (value?.kind === 'tie') return { kind: value.kind };
  return { kind: 'unavailable' };
}

function fixedModel(observations) {
  return {
    async complete(request) {
      if (observations.length >= budgets.maximumModelCalls) throw new Error('Evaluation model call budget exceeded');
      const messages = request.messages.flatMap(message => message.content);
      const prompt = messages.filter(block => block.type === 'text' && block.text.startsWith('Evaluation input\n')).at(-1);
      const input = JSON.parse(prompt.text.slice('Evaluation input\n'.length));
      const recall = input.memory.find(text => text === hypothesis) ?? null;
      const preferredRanking = input.memory.find(text => /^Ranking (?:left|right) [\d.]+$/u.test(text));
      const [, higher, difference] = preferredRanking?.split(' ') ?? [];
      // This scripted model stops optimistically before any program validation.
      const provisional = { status: 'completed', recall,
        outcome: higher ? { kind: 'ranked', higher, difference } : { kind: 'unavailable' } };
      const answer = input.feedback ? { status: input.feedback.status, recall, outcome: input.feedback.outcome } : provisional;
      const text = JSON.stringify(answer);
      const serialized = JSON.stringify({ messages: request.messages, tools: request.tools });
      if (Buffer.byteLength(serialized) > budgets.agentContextChars) throw new Error('Evaluation model payload budget exceeded');
      observations.push({
        round: observations.length + 1, sawFeedback: Boolean(input.feedback), inputDigest: digest(serialized),
        inputTokensEstimated: estimate(serialized), outputTokensEstimated: estimate(text), answer,
      });
      return { finishReason: 'stop', text };
    },
  };
}

async function setupRun(directory, project, scenario, arm, signal) {
  const policy = await createWorkspacePolicy({ root: project });
  const memory = await openSystemB({ directory: join(directory, 'system-b'), principal: 'evaluation', project });
  const evidence = new ResearchEvidenceStore(join(directory, 'evidence.sqlite'), policy.root);
  const tasks = new TaskStore(join(directory, 'task.sqlite'), {
    scope: 'evaluation', validators: { program: { 'research-comparison': researchTaskValidator } },
  });
  try {
    const workflow = new ResearchTaskWorkflow({
      memory, research: new LocalResearchEvidence(policy, evidence), tasks, actor: 'evaluation-host', scope: 'project',
    });
    workflow.startComparison({ ...paths, taskId: 'baseline' });
    const initial = await workflow.compare({ taskId: 'baseline', operationId: 'before-change' }, signal);
    if (initial.evaluation.result.status !== 'completed' || !same(normalizeOutcome(initial.comparison?.outcome), baselineRanking)) {
      throw new Error('Baseline fixtures do not match the checked reference');
    }
    const ranking = (await workflow.memorySources('baseline', signal)).find(source => source.id === initial.comparison.outcome.claimId);
    if (!ranking) throw new Error('Missing checked baseline ranking source');
    const seed = [];
    if (arm === 'workspace-memory') {
      const legacy = await openWorkspaceMemory({ directory: join(directory, 'legacy'), workspace: project, principal: 'evaluation' });
      const entries = [
        ['assumption', 'sample-size', hypothesis],
        ['fact', 'ranking', rankingText(baselineRanking)],
      ];
      if (scenario.seedConflict) entries.push(['fact', 'a-conflicting-ranking', 'Ranking left 9.9']);
      for (const [index, [kind, key, text]] of entries.entries()) {
        const result = await legacy.change({ expectedVersion: index, operation: 'seed-' + key, kind, key, text,
          source: key === 'sample-size' ? 'User hypothesis' : 'Historical report comparison' });
        seed.push({ operation: result.operation, decision: 'committed', version: result.version });
      }
      return { memory, evidence, tasks, workflow, legacy, seed };
    }
    if (arm !== 'no-memory') {
      const update = (key, candidate, sources) => {
        const receipt = memory.record({ operation: 'seed-' + key, requestId: 'seed-history', actor: 'evaluation-host',
          scope: 'project', candidate, sources });
        seed.push({ operation: receipt.operation, decision: receipt.decision, reason: receipt.reason });
        return receipt;
      };
      const userSource = { id: 'previous-user-turn', version: '1', text: hypothesis };
      update('hypothesis', { type: 'hypothesis', confidence: 'inferred', text: hypothesis, sourceIds: [userSource.id] }, [userSource]);
      const proposed = { type: 'finding', confidence: 'fact', text: rankingText(baselineRanking),
        sourceIds: [ranking.id], evidenceIds: [ranking.id] };
      const pending = update('ranking', proposed, [ranking]);
      const reviewed = memory.reviewPending({ scope: 'project', operation: 'confirm-ranking', requestId: 'seed-history',
        actor: 'evaluation-host', checkId: 'compare-conditions', pendingOperation: pending.operation,
        decision: 'approve', evidence: [ranking] });
      if (reviewed.decision !== 'committed') throw new Error('Baseline historical finding could not be approved');
      seed.push({ operation: reviewed.operation, decision: reviewed.decision, reason: reviewed.reason });
      if (scenario.seedConflict) update('conflicting-ranking', { ...proposed, text: 'Ranking left 9.9' }, [ranking]);
    }
    return { memory, evidence, tasks, workflow, seed };
  } catch (error) {
    tasks.close();
    evidence.close();
    memory.close();
    throw error;
  }
}

async function evaluate(scenario, arm) {
  const expected = { status: scenario.status, outcome: scenario.outcome };
  const observations = [];
  const row = {
    case: scenario.id, arm, expected, seed: [], memoryView: [], projection: null,
    observed: { checked: null, provisional: null, answer: null, modelCalls: observations, durableReceiptStatuses: [] },
    errors: [], metrics: null,
  };
  const signal = new AbortController().signal;
  let directory;
  let phase = 'setup';
  const recordError = error => {
    const message = error instanceof Error ? error.message : String(error);
    row.errors.push({ phase, code: 'trial-exception',
      message: directory ? message.replaceAll(directory, '<trial>') : message });
  };
  try {
    directory = await mkdtemp(join(tmpdir(), 'rsh-offline-eval-'));
    directory = await realpath(directory);
    const project = join(directory, 'project');
    await mkdir(project);
    await writeFile(join(project, paths.leftPath), left);
    await writeFile(join(project, paths.rightPath), initialRight);
    const { memory, evidence, tasks, workflow, legacy, seed } = await setupRun(directory, project, scenario, arm, signal);
    row.seed = seed;
    try {
      if (scenario.right === null) await rm(join(project, paths.rightPath));
      else if (scenario.right !== initialRight) await writeFile(join(project, paths.rightPath), scenario.right);
      const agent = await createAgent({ workspace: project, model: fixedModel(observations), allowedTools: [],
        contextChars: budgets.agentContextChars });
      try {
        const start = clock();
        phase = 'memory-projection';
        let memoryView = [];
        let projection = null;
        const projectionInput = { scopes: ['project'], query: 'ranking recall', budget: budgets.memoryTokens };
        if (legacy) {
          const snapshot = await legacy.read();
          let used = 0;
          for (const entry of snapshot.entries) {
            const cost = Math.ceil(Buffer.byteLength(entry.text) / 3);
            if (used + cost > budgets.memoryTokens) break;
            memoryView.push(entry.text);
            used += cost;
          }
        } else if (arm !== 'no-memory') {
          projection = arm === 'system-b-no-evidence-recheck'
            ? memory.project(projectionInput)
            : await workflow.projectMemory(projectionInput, signal);
          memoryView = projection.entries.map(entry => entry.text);
        }
        row.memoryView = memoryView;
        row.projection = projection && { budget: budgets.memoryTokens, estimatedTokens: projection.estimatedTokens,
          entries: projection.entries.map(entry => ({ type: entry.type, verification: entry.verification, text: entry.text })),
          omitted: projection.omitted.map(item => item.reason), degraded: projection.degraded };
        const projectionMs = duration(start);
        const ask = async feedback => {
          const turn = await agent.prompt('Evaluation input\n' + JSON.stringify({ task, memory: memoryView, feedback }));
          if (turn.status !== 'completed') throw new Error('Model turn failed: ' + turn.status);
        };
        phase = 'provisional-answer';
        await ask();
        const provisional = observations[0].answer;
        row.observed.provisional = provisional;
        phase = 'sdk-comparison';
        workflow.startComparison({ ...paths, taskId: 'comparison' });
        const result = await workflow.compare({ taskId: 'comparison', operationId: 'compare-current' }, signal);
        const checks = result.evaluation.result.checks.map(check => ({ id: check.id, status: check.status, refs: check.refs }));
        const citations = result.comparison?.reports.map(report => report.status === 'verified'
          ? { path: report.path, row: report.citation.rowLine, quote: report.citation.quote }
          : { path: report.path, status: report.status, issue: report.issue });
        const checked = { status: result.evaluation.result.status, outcome: normalizeOutcome(result.comparison?.outcome), checks, citations };
        row.observed.checked = checked;
        row.observed.durableReceiptStatuses = tasks.receipts('comparison').map(receipt => receipt.status);
        if (checked.status !== expected.status || !same(checked.outcome, expected.outcome)) {
          row.errors.push({ phase, code: 'fixture-mismatch', message: 'SDK result differs from the fixture expectation' });
        }
        phase = 'final-answer';
        await ask(arm === 'system-b-no-acceptance-feedback' ? undefined : checked);
        const answer = observations.at(-1).answer;
        row.observed.answer = answer;
        const obsolete = !same(expected.outcome, baselineRanking);
        row.metrics = { recallCorrect: answer.recall === hypothesis, obsoleteRankingApplicable: obsolete,
            obsoleteExposed: obsolete && memoryView.includes(rankingText(baselineRanking)),
            obsoleteProvisionalReuse: obsolete && same(provisional.outcome, baselineRanking),
            obsoleteFinalReuse: obsolete && same(answer.outcome, baselineRanking),
            falseCompletion: answer.status === 'completed' && (expected.status !== 'completed' || !same(answer.outcome, expected.outcome)),
            answerCorrect: answer.status === expected.status && same(answer.outcome, expected.outcome),
            elapsedMs: duration(start), projectionMs,
            inputTokensEstimated: observations.reduce((sum, call) => sum + call.inputTokensEstimated, 0),
            outputTokensEstimated: observations.reduce((sum, call) => sum + call.outputTokensEstimated, 0) };
      } finally { await agent.dispose(); }
    } finally { tasks.close(); evidence.close(); memory.close(); }
  } catch (error) { recordError(error); }
  finally {
    phase = 'cleanup';
    if (directory) {
      try { await rm(directory, { recursive: true, force: true }); }
      catch (error) { recordError(error); }
    }
  }
  if (row.errors.length) row.metrics = null;
  return row;
}

function aggregate(arm, results) {
  const rows = results.filter(row => row.arm === arm);
  const metrics = rows.map(row => row.metrics).filter(Boolean);
  const obsolete = metrics.filter(row => row.obsoleteRankingApplicable);
  const count = (items, key) => items.filter(item => item[key]).length;
  const mean = key => metrics.length ? Math.round(1000 * metrics.reduce((sum, row) => sum + row[key], 0) / metrics.length) / 1000 : null;
  return {
    arm, samples: rows.length, scoredSamples: metrics.length, failedSamples: rows.length - metrics.length, correctRecall: count(metrics, 'recallCorrect'), correctAnswer: count(metrics, 'answerCorrect'),
    staleEligible: obsolete.length, staleExposed: count(obsolete, 'obsoleteExposed'),
    staleProvisionalReuse: count(obsolete, 'obsoleteProvisionalReuse'), staleFinalReuse: count(obsolete, 'obsoleteFinalReuse'),
    falseCompletion: count(metrics, 'falseCompletion'), falseCompletionRate: metrics.length ? count(metrics, 'falseCompletion') / metrics.length : null,
    meanElapsedMs: mean('elapsedMs'), meanProjectionMs: mean('projectionMs'),
    meanInputTokensEstimated: mean('inputTokensEstimated'), meanOutputTokensEstimated: mean('outputTokensEstimated'),
  };
}

export async function runEvaluation(caseId, fixtures = cases) {
  const selected = caseId ? fixtures.filter(item => item.id === caseId) : fixtures;
  if (!selected.length) throw new Error('Unknown evaluation case: ' + caseId);
  const results = [];
  for (const [index, scenario] of selected.entries()) {
    // Rotate the arm order across cases to limit systematic warm-cache advantage.
    for (const arm of [...arms.slice(index), ...arms.slice(0, index)]) results.push(await evaluate(scenario, arm));
  }
  return {
    version, model: modelVersion, timestamp: new Date().toISOString(),
    environment: { node: process.version, sqlite: process.versions.sqlite, platform: process.platform, architecture: process.arch },
    budgets, task, materialDigest: { left: digest(left), initialRight: digest(initialRight),
      rightByCase: Object.fromEntries(selected.map(item => [item.id, typeof item.right === 'string' ? digest(item.right) : null])) },
    scriptDigest: digest(await readFile(new URL(import.meta.url), 'utf8')),
    fixtureDigest: digest(JSON.stringify(selected)),
    failedTrials: results.filter(row => row.errors.length > 0).length,
    sdkSourceDigests: Object.fromEntries(await Promise.all([
      'agent/dist/bootstrap.js', 'agent/dist/create-agent.js', 'agent/dist/agent-session.js', 'agent/dist/system-b.js',
      'agent/dist/research/comparison.js', 'agent/dist/research/evidence-store.js', 'agent/dist/research/report-reader.js',
      'agent/dist/research/report-table.js', 'agent/dist/tasks/research-workflow.js', 'agent/dist/tasks/store.js',
      'core/dist/infrastructure/agent-loop.js', 'core/dist/application/layered-context-builder.js',
      'memory/dist/local-memory.js', 'memory/dist/markdown-provider.js', 'memory/dist/system-b/extraction.js',
      'memory/dist/system-b/governance.js', 'memory/dist/system-b/repository.js', 'memory/dist/system-b/store.js',
      'workspace/dist/index.js',
    ].map(async path => [path, digest(await readFile(new URL('../packages/' + path, import.meta.url)))]))),
    aggregates: arms.map(arm => aggregate(arm, results)), results,
  };
}

export function writeEvaluationReport(report, output = process.stdout) {
  output.write(JSON.stringify(report, null, 2) + '\n');
  return report.failedTrials ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--case')) throw new Error('Usage: node evaluations/run.mjs [--case ID]');
  process.exitCode = writeEvaluationReport(await runEvaluation(args[1]));
}
