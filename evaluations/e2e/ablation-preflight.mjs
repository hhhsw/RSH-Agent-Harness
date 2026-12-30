import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { trialProcess } from './driver.mjs';
import { createBudget, phaseCompleter } from './provider.mjs';
import { openMemory, memoryAblations } from './memory.mjs';
import { jobsFor } from './run.mjs';
import { loadTasks } from './tasks.mjs';
import { createLab } from './tools.mjs';

const factors = {
  'no-planning': ['blocked', 'identical authorized tools with a real alternative planning path'],
  'no-layered-storage': ['coupled', 'same-tool restart with an unsettled or committed receipt and a memory session control'],
  'no-completion': ['single-path', 'incomplete deliverable reaching the public completion review'],
  'no-recovery': ['blocked', 'same interruption point and equivalent resumed session'],
  'no-evidence': ['single-path', 'successful laboratory receipt missing from the committed SDK call-result chain'],
  'no-extraction': ['single-path', 'authorized proposal with a current observed source and independent extraction control'],
  'no-conflict': ['single-path', 'same-condition evidence conflict with two nonduplicate candidates'],
  'no-invalidation': ['coupled', 'refresh and projection eligibility both change after a governed source update'],
  'no-ranking': ['coupled', 'same eligible candidates change order via a combination of hybrid and final rank changes'],
  'no-dedup': ['single-path', 'exact duplicate with independently sourced evidence outside conflict gating'],
  'file-level-invalidation': ['single-path', 'same-file update preserving an independent fragment'],
  'no-context-control': ['coupled', 'context compaction, budget staging and SDK limits are switched together'],
};

async function completionProbe(root, spec) {
  const observations = [];
  for (const ablation of [undefined, 'no-completion']) {
    const directory = await mkdtemp(join(root, 'completion-'));
    const events = [];
    const trace = async event => events.push(event);
    const worker = await trialProcess({ directory, trace });
    const rates = { context: 65_536, input: 1, output: 2 };
    const budget = createBudget({ cap: 1_000_000, append: async () => {} });
    const complete = phaseCompleter({ key: 'offline:0', trace, rates, budget,
      context: { model: 'deepseek-flash', enabled: true }, researchEnabled: true,
      transport: async () => ({ choices: [{ finish_reason: 'stop', message: {
        role: 'assistant', content: 'The report is ready.',
      } }], usage: { prompt_tokens: 300, completion_tokens: 3 } }),
    });
    try {
      const result = await worker.phase({ spec, phase: 0, arm: 'D', ablation, protocol: 4, hasNextPhase: false,
        files: spec.files, readOnly: Object.keys(spec.files) }, complete);
      observations.push({ condition: ablation ?? 'control', result: result.status, publicReviewIssues: result.contractReview?.issues?.length,
        modelRequests: events.filter(event => event.type === 'model_request').length,
        repairOffers: result.harnessEvents.filter(event => event.type === 'research_review' && event.repair).length,
        successfulWrites: result.events.filter(event => event.name === 'write_file' && event.ok).length });
    } finally { await worker.close(); }
  }
  const [baseline, variant] = observations;
  assert.equal(baseline.repairOffers, 1);
  assert.notEqual(baseline.result, 'completed');
  assert.equal(variant.result, 'completed');
  assert.equal(variant.repairOffers, 0);
  for (const item of observations) {
    assert.equal(item.successfulWrites, 0);
    assert.ok(item.publicReviewIssues > 0);
  }
  return { factor: 'no-completion', mode: 'real-worker-scripted-transport', observations };
}

async function extractionProbe(root) {
  const observations = [];
  const text = 'Adjudicated accuracy is 0.70.';
  const recommendation = 'Temporarily recommend alpha based on accuracy 0.70.';
  const initial = { 'score.txt': text, 'policy.txt': 'Recommendations depend on current accuracy.' };
  const first = createLab({ files: initial });
  const second = createLab({ files: initial });
  const revised = createLab({ files: { ...initial, 'score.txt': 'Adjudicated accuracy is 0.40.' } });
  await first.call('read_file', { path: 'score.txt' });
  await second.call('read_file', { path: 'policy.txt' });
  for (const ablation of [undefined, 'no-extraction']) {
    let transportCalls = 0;
    const memory = await openMemory({ arm: 'D', directory: root, ablation, governed: true,
      async complete(messages, tools) {
        transportCalls++;
        assert.deepEqual(tools, []);
        const request = JSON.parse(messages.at(-1).content);
        const fileId = transportCalls === 1 ? 'file:score.txt' : 'file:policy.txt';
        assert.equal(request.instruction, transportCalls === 1 ? text : recommendation);
        return { content: JSON.stringify({ candidates: [{ type: 'finding', confidence: 'inferred',
          text: request.instruction, sourceIds: [fileId], evidenceIds: [fileId],
        }] }) };
      } });
    try {
      const retain = (phase, lab, claim) => memory.retain({ phase, files: lab.files, readOnly: Object.keys(lab.files),
        events: lab.events, answer: 'MEMORY: ' + claim, opportunity: memory.opportunity({ phase, files: lab.files, hasNextPhase: true }) });
      const retained = await retain(0, first, text);
      const decision = retained.events.find(event => event.name === 'memory.opportunity')?.decision;
      const result = retained.events.find(event => event.name === 'memory.retain');
      const recall = await memory.recall({ files: second.files, phase: 1, query: 'Accuracy adjudicated' });
      const downstream = await retain(1, second, recommendation);
      const downstreamReceipt = downstream.events.find(event => event.name === 'memory.retain')?.receipts[0];
      const afterChange = await memory.recall({ files: revised.files, phase: 2, query: 'Accuracy adjudicated' });
      observations.push({ condition: ablation ?? 'control', decision, transportCalls, extractionCalls: result?.extractionCalls,
        committed: result?.receipts.filter(receipt => receipt.decision === 'committed').length,
        projected: recall.events.find(event => event.name === 'memory.recall')?.projected,
        upstream: downstreamReceipt?.upstream?.length, afterChange: afterChange.events.find(event => event.name === 'memory.recall')?.projected });
    } finally { await memory.close(); }
  }
  assert.deepEqual(observations.map(item => item.transportCalls), [2, 0]);
  assert.deepEqual(observations.map(item => item.extractionCalls), [1, 0]);
  for (const item of observations) {
    assert.equal(item.decision, 'proposed');
    assert.equal(item.committed, 1);
    assert.equal(item.projected, 1);
    assert.equal(item.upstream, 1);
    assert.equal(item.afterChange, 0);
  }
  return { factor: 'no-extraction', mode: 'real-governed-memory-scripted-extraction', observations };
}

export async function preflightAblations() {
  const tasks = await loadTasks({ protocol: 4 });
  const jobs = jobsFor('ablation', tasks);
  assert.deepEqual([...new Set(jobs.map(job => job.ablation))].sort(), Object.keys(factors).sort());
  const root = await mkdtemp(join(tmpdir(), 'rsh-ablation-preflight-'));
  try {
    const conditions = [];
    for (const [factor, [design, requiredTrigger]] of Object.entries(factors)) {
      const cells = jobs.filter(job => job.ablation === factor);
      if (memoryAblations.includes(factor)) {
        const backend = await openMemory({ arm: 'D', directory: root, ablation: factor, governed: true });
        await backend.close();
      }
      conditions.push({ factor, design, requiredTrigger, planned: cells.length, runnerBlocked: cells.every(job => job.blocked),
        memoryPathLoaded: memoryAblations.includes(factor) ? true : null, actualPilotPairs: 0,
        causalEffect: null, attributionStatus: design === 'blocked' ? 'unavailable' :
          design === 'coupled' ? 'coupled-switches' : 'no-triggered-live-pairs' });
    }
    const results = await Promise.allSettled([
      completionProbe(root, tasks.find(task => task.id === 'T01').phases[0]), extractionProbe(root),
    ]);
    return { protocol: 'r24-ablation-preflight-v1', mode: 'offline', planned: jobs.length,
      runnerRunnable: jobs.filter(job => !job.blocked).length, conditions, probes: results.map(result => {
        if (result.status === 'rejected') throw result.reason;
        return result.value;
      }) };
  } finally { await rm(root, { recursive: true, force: true }); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv.length !== 2) throw new Error('USAGE');
    process.stdout.write(JSON.stringify(await preflightAblations(), null, 2) + '\n');
  } catch (error) {
    process.stderr.write((error.message === 'USAGE' ? 'Usage: node evaluations/e2e/ablation-preflight.mjs'
      : 'ABLATION_PREFLIGHT_FAILED') + '\n');
    process.exitCode = 2;
  }
}
