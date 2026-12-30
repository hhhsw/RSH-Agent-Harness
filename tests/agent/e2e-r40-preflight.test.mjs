import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { digest, runMatrix } from '../../evaluations/e2e/driver.mjs';
import { gradeV5 } from '../../evaluations/e2e/grader.mjs';
import { usd } from '../../evaluations/e2e/provider.mjs';
import { preflightR40 } from '../../evaluations/e2e/r40-preflight.mjs';
import { effectiveResearchOptions } from '../../evaluations/e2e/research-options.mjs';
import { reviewArchive } from '../../evaluations/e2e/review.mjs';
import { readResults, summarize } from '../../evaluations/e2e/summary.mjs';
import { loadTasks } from '../../evaluations/e2e/tasks.mjs';
import { main, parseArguments } from '../../evaluations/e2e/run.mjs';

test('protocol 5 CLI exposes one typed factor and publishes its complete effective configuration in the plan', async () => {
  const option = value => ['--research-option', value];
  assert.throws(() => parseArguments(option('correction=false')), { code: 'INVALID_RESEARCH_OPTIONS' });
  assert.throws(() => parseArguments(['--protocol', '5', ...option('unknown=false')]), { code: 'INVALID_RESEARCH_OPTIONS' });
  assert.throws(() => parseArguments(['--protocol', '5', ...option('correction=0')]), { code: 'INVALID_RESEARCH_OPTIONS' });
  assert.throws(() => parseArguments(['--protocol', '5', ...option('correction=false'), ...option('adaptiveExecution=true')]),
    { code: 'INVALID_ARGUMENTS' });
  assert.throws(() => parseArguments(['--protocol', '5', '--matrix', 'ablation', ...option('correction=false')]),
    { code: 'COUPLED_RESEARCH_OPTIONS' });
  assert.equal((await main(parseArguments([]))).researchOptions, undefined);
  await assert.rejects(main({ ...parseArguments([]), mode: 'offline' }), { code: 'INVALID_RUN_MODE' });
  await assert.rejects(main({ ...parseArguments([]), mode: 'live', cap: null }), { code: 'EXPLICIT_BUDGET_REQUIRED' });
  const protocol5 = ['--plan', '--protocol', '5', '--matrix', 'formal'];
  const control = await main(parseArguments(protocol5));
  const variant = await main(parseArguments([...protocol5, ...option('memoryValue=on-demand')]));
  const withoutCitationCorrection = await main(parseArguments([...protocol5, ...option('citationCorrection=false')]));
  assert.deepEqual(control.researchOptions, effectiveResearchOptions(5));
  assert.equal(JSON.stringify(control.researchOptions), '{"unifiedContract":true,"correction":true,"versionComparison":true,' +
    '"checkpointRecovery":true,"contextProjection":false,"adaptiveExecution":false,"memoryValue":false}');
  assert.deepEqual((await main(parseArguments([...protocol5, ...option('citationCorrection=true')]))).researchOptions,
    control.researchOptions);
  assert.deepEqual(withoutCitationCorrection.researchOptions, { ...control.researchOptions, citationCorrection: false });
  assert.deepEqual(withoutCitationCorrection.jobs, control.jobs);
  assert.deepEqual(withoutCitationCorrection.limits, control.limits);
  assert.deepEqual((await main(parseArguments([...protocol5, ...option('earlyProgramHint=false')]))).researchOptions,
    control.researchOptions);
  assert.deepEqual((await main(parseArguments([...protocol5, ...option('earlyProgramHint=true')]))).researchOptions,
    { ...control.researchOptions, earlyProgramHint: true });
  assert.deepEqual((await main(parseArguments([...protocol5, ...option('repairDeliveryPlan=false')]))).researchOptions,
    control.researchOptions);
  assert.deepEqual((await main(parseArguments([...protocol5, ...option('repairDeliveryPlan=true')]))).researchOptions,
    { ...control.researchOptions, repairDeliveryPlan: true });
  assert.throws(() => parseArguments([...protocol5, ...option('citationCorrection=0')]), { code: 'INVALID_RESEARCH_OPTIONS' });
  assert.throws(() => parseArguments(option('citationCorrection=false')), { code: 'INVALID_RESEARCH_OPTIONS' });
  assert.deepEqual(variant.researchOptions, { ...control.researchOptions, memoryValue: 'on-demand' });
  assert.deepEqual(variant.jobs, control.jobs);
  assert.deepEqual(variant.limits, control.limits);
  assert.deepEqual(variant.rates, control.rates);
});

test('protocol 5 resume rejects changed effective settings before accessing the ledger or transport', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'rsh-r40-lock-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let reads = 0;
  const input = { directory, manifest: { version: 5 }, jobs: [], tasks: [], readResults: async () => (reads++, []), cap: 100 };
  await runMatrix(input);
  assert.equal(reads, 2);
  const path = join(directory, 'manifest.json');
  const first = await readFile(path, 'utf8');
  assert.deepEqual(JSON.parse(first).researchOptions, effectiveResearchOptions(5));
  await runMatrix({ ...input, researchOptions: { memoryValue: false } });
  await runMatrix({ ...input, researchOptions: { correction: true, unifiedContract: true } });
  await runMatrix({ ...input, researchOptions: { citationCorrection: true } });
  assert.equal(reads, 8);
  await assert.rejects(runMatrix({ ...input, researchOptions: { correction: false } }), { code: 'RUN_MANIFEST_CHANGED' });
  await assert.rejects(runMatrix({ ...input, researchOptions: { citationCorrection: false } }), { code: 'RUN_MANIFEST_CHANGED' });
  await assert.rejects(runMatrix({ ...input, researchOptions: { citationCorrection: false, correction: false } }),
    { code: 'COUPLED_RESEARCH_OPTIONS' });
  await assert.rejects(runMatrix({ ...input, researchOptions: { citationCorrection: false, earlyProgramHint: true } }),
    { code: 'COUPLED_RESEARCH_OPTIONS' });
  await assert.rejects(runMatrix({ ...input, researchOptions: { earlyProgramHint: true, repairDeliveryPlan: true } }),
    { code: 'COUPLED_RESEARCH_OPTIONS' });
  await assert.rejects(runMatrix({ ...input, researchOptions: { correction: false, unifiedContract: false } }),
    { code: 'COUPLED_RESEARCH_OPTIONS' });
  await assert.rejects(runMatrix({ ...input, researchOptions: { correction: false },
    manifest: { ...input.manifest, researchOptions: { correction: true } } }), { code: 'RUN_MANIFEST_CHANGED' });
  await assert.rejects(runMatrix({ ...input, researchOptions: { correction: false },
    manifest: { ...input.manifest, protocol: { researchOptions: { correction: true } } } }), { code: 'RUN_MANIFEST_CHANGED' });
  await assert.rejects(runMatrix({ ...input, researchOptions: { correction: false }, jobs: [{ ablation: 'no-evidence' }] }),
    { code: 'COUPLED_RESEARCH_OPTIONS' });
  await assert.rejects(runMatrix({ ...input, researchOptions: { citationCorrection: false }, jobs: [{ ablation: 'no-evidence' }] }),
    { code: 'COUPLED_RESEARCH_OPTIONS' });
  assert.equal(reads, 8);
  assert.equal(await readFile(path, 'utf8'), first);
});

test('archive review validates normalized protocol 5 options against each trial independently of the trace digest', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'rsh-r40-review-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tasks = (await loadTasks({ protocol: 5 })).filter(task => task.id === 'T02');
  const model = 'deepseek-flash';
  const jobs = [{ id: 'case', task: 'T02', arm: 'B', repeat: 1, model }];
  const researchOptions = effectiveResearchOptions(5, { citationCorrection: false });
  const basis = { researchOptions, tasksSha256: digest(JSON.stringify(tasks)) };
  const rates = { [model]: { input: 1, output: 1, context: 65_536 } };
  const manifest = { version: 5, matrix: 'test', rates, researchOptions,
    protocol: { ...basis, protocolSha256: digest(JSON.stringify(basis)) } };
  const { rows, budget } = await runMatrix({ directory, jobs, tasks, rates, manifest, readResults, grade: gradeV5, cap: 1_000_000,
    transports: { [model]: async () => ({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'No report.' } }],
      usage: { prompt_tokens: 250, completion_tokens: 10 },
    }) } });
  const archive = { ...manifest, rows, summary: summarize(rows), budget: {
    capUsd: usd(budget.cap), spentUsd: usd(budget.spent), unsettledReservationsUsd: usd(budget.reserved),
    unsettledRequests: budget.pending,
  } };
  const save = data => writeFile(join(directory, 'public.json'), JSON.stringify(data));
  await save(archive);
  const intact = await reviewArchive(directory, { tasks });
  assert.deepEqual(intact.differences, []);
  const changed = effectiveResearchOptions(5);
  await save({ ...archive, researchOptions: changed });
  await assert.rejects(reviewArchive(directory, { tasks }), { message: 'ARCHIVE_RESEARCH_OPTIONS_MISMATCH' });
  const manifestPath = join(directory, 'manifest.json');
  const savedManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await writeFile(manifestPath, JSON.stringify({ ...savedManifest, researchOptions: changed }));
  await save({ ...archive, researchOptions: changed });
  await assert.rejects(reviewArchive(directory, { tasks }), { message: 'ARCHIVE_RESEARCH_OPTIONS_MISMATCH' });
  const tamperedProtocol = { ...manifest.protocol, protocolSha256: digest('different protocol') };
  await writeFile(manifestPath, JSON.stringify({ ...savedManifest, protocol: tamperedProtocol }));
  await save({ ...archive, protocol: tamperedProtocol });
  await assert.rejects(reviewArchive(directory, { tasks }), { message: 'ARCHIVE_PROTOCOL_DIGEST_MISMATCH' });
  await writeFile(manifestPath, JSON.stringify(savedManifest));

  const tracePath = join(directory, 'case', 'trace.jsonl');
  const [first, ...lines] = (await readFile(tracePath, 'utf8')).split('\n');
  const start = JSON.parse(first);
  assert.deepEqual(start.researchOptions, researchOptions);
  const altered = [JSON.stringify({ ...start, researchOptions: changed }), ...lines].join('\n');
  await writeFile(tracePath, altered);
  await save({ ...archive, rows: [{ ...archive.rows[0], traceSha256: digest(altered) }] });
  await assert.rejects(reviewArchive(directory, { tasks }), { message: 'TRIAL_RESEARCH_OPTIONS_MISMATCH' });
});

test('R40 standalone preflight triggers each protocol 5 path with real workers and scripted dispatch', {
  skip: process.env.RSH_E2E_DOCKER_TEST !== '1',
}, async () => {
  const evidence = await preflightR40();
  assert.equal(evidence.providerRequests, 0);
  assert.equal(evidence.scorerInvoked, false);
  assert.deepEqual(evidence.probes.map(probe => probe.factor), [
    'unifiedContract', 'correction', 'versionComparison', 'checkpointRecovery', 'contextProjection', 'adaptiveExecution',
  ]);
  assert.equal(evidence.governance.length, 6);
});
