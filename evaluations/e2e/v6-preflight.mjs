import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { createRequire, isBuiltin } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import ts from 'typescript';
import { researchExecutionPolicyVersion, researchTaskPromptVersion } from '../../packages/agent/dist/index.js';
import { digest } from './driver.mjs';
import { runControlledMemory } from './memory-controlled.mjs';
import { budgetRecord, createBudget, phaseCompleter } from './provider.mjs';
import { main as runPlan, parseArguments } from './run.mjs';
import { loadTasks } from './tasks.mjs';
import { createLab } from './tools.mjs';
import { toolNames } from './worker.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const e2e = 'evaluations/e2e';
const frozenRoot = '.data/e2e/v5-workspace';
const frozenMetadata = `${frozenRoot}/.data`;
const frozenTrial = `${frozenMetadata}/e2e/v4/pilot`;
const v5Tree = '891065d751b53b28b14d9969749ea1915407f989';
const documentedT08Suffix = '辅助脚本全部写入或改完后，再运行要交付的修复脚本，并以这次运行的标准输出填写 findings。';
const v5Protocol = 'f24ca27a8648c395c4dec7982f623c83418de01d452ecc1a361bc77022129519';
const systems = ['agent', 'core', 'workspace', 'tools', 'memory', 'mcp', 'ai', 'skills', 'extensions'];
const scoringModules = /(?:^|\/)(?:grader(?:-reference|-rubric)?|program-replay|review|scientific-semantics)\.mjs$/u;
const usage = [
  'node evaluations/e2e/v6-preflight.mjs --baseline DIR --output NEW_DIR',
  'node evaluations/e2e/v6-preflight.mjs --verify DIR --baseline TRUSTED_DIR',
].join('\n');

function check(condition, code) {
  if (!condition) throw new Error(code);
}

async function file(path) {
  check((await lstat(path)).isFile(), 'EXPECTED_REGULAR_FILE');
  return readFile(path);
}

function json(data) {
  return JSON.parse(data.toString('utf8'));
}

function ledgerRows(data) {
  const body = data.toString('utf8');
  check(body.endsWith('\n'), 'INCOMPLETE_LEDGER');
  return body.slice(0, -1).split('\n').map(line => JSON.parse(line));
}

async function inventory(base, scope, include = () => true) {
  const entries = await readdir(join(base, scope), { recursive: true, withFileTypes: true });
  const paths = entries.filter(entry => entry.isFile() && include(entry.name)).map(entry =>
    relative(base, join(entry.parentPath, entry.name))).sort();
  return Promise.all(paths.map(async path => [path, digest(await file(join(base, path)))]));
}

function runnerDigest(files, scope) {
  return digest(JSON.stringify(files.map(([name, hash]) => [name.slice(scope.length), hash])));
}

async function baselineFacts(directory) {
  const body = await file(join(directory, 'manifest.json'));
  const manifestSha256 = digest(body);
  check((await file(join(directory, 'manifest.sha256'))).toString('utf8').split(/\s+/u)[0] === manifestSha256,
    'BASELINE_MANIFEST_MISMATCH');
  const baseline = json(body);
  check(baseline.documented_regression_passes === 608 && baseline.frozen_v5_tree === v5Tree &&
    baseline.archive.path === 'worktree-source.tar.gz' &&
    digest(await file(join(directory, baseline.archive.path))) === baseline.archive.sha256, 'BASELINE_ARCHIVE_MISMATCH');
  const records = [...baseline.v5_published_archive, ...baseline.v5_local_digests_only];
  const trusted = async path => {
    const content = await file(join(root, path));
    check(records.some(row => row.path === path && row.bytes === content.length && row.sha256 === digest(content)),
      'V5_ARTIFACT_MISMATCH');
    return content;
  };
  const [freeze, manifest, archive, verification, ledger] = await Promise.all([
    trusted(`${frozenMetadata}/freeze.json`), trusted(`${frozenTrial}/manifest.json`),
    trusted(`${frozenTrial}/public.json`), trusted(`${frozenTrial}/verification.json`),
    trusted(`${frozenTrial}/budget.jsonl`),
    trusted(`${frozenTrial}/metrics.json`),
    ...['metrics', 'public', 'verification'].map(name => trusted(`evaluations/e2e-pilot-v5/${name}.json`)),
  ]);
  const freezeRecord = json(freeze);
  const sourceArchive = await trusted(`${frozenMetadata}/frozen-source.tar`);
  check(freezeRecord.sourceTree === v5Tree && freezeRecord.sourceArchiveSha256 === digest(sourceArchive),
    'V5_TREE_MISMATCH');
  const frozenManifest = json(manifest);
  const { protocol } = frozenManifest;
  const { protocolSha256, ...protocolFields } = protocol;
  const frozenModules = await inventory(join(root, frozenRoot), e2e, name => !name.endsWith('.md'));
  check(protocolSha256 === v5Protocol && digest(JSON.stringify(protocolFields)) === v5Protocol &&
    runnerDigest(frozenModules, e2e + '/') === protocol.modulesSha256, 'V5_PROTOCOL_MISMATCH');
  const frozenBuild = await buildInventory(join(root, frozenRoot));
  check(frozenBuild.every(({ name, distSha256, version, license }) =>
    isDeepStrictEqual({ version, license, distSha256 }, protocol.systems[name])), 'V5_BUILD_MISMATCH');
  const frozenTasks = await (await import(pathToFileURL(join(root, frozenRoot, e2e, 'tasks.mjs')).href))
    .loadTasks({ protocol: 4 });
  check(digest(JSON.stringify(frozenTasks)) === protocol.tasksSha256, 'V5_TASK_MISMATCH');
  const published = json(archive);
  const review = json(verification);
  const rows = ledgerRows(ledger);
  const budget = budgetRecord(rows);
  const settled = rows.filter(row => row.type === 'settle').length;
  check(isDeepStrictEqual(published.protocol, protocol) && review.differences.length === 0 &&
    review.verification.verifiedTraces === 24 && review.verification.unchangedStrict === 24 &&
    published.rows.length === 24 && published.rows.filter(row => row.passed === true).length === 11, 'V5_VERDICT_MISMATCH');
  let spend = 0;
  let reserved = 0;
  const pending = new Map();
  for (const { type, id, amount } of rows) {
    if (type === 'reserve') {
      reserved += amount;
      pending.set(id, amount);
    } else {
      reserved -= pending.get(id);
      pending.delete(id);
      spend += amount;
    }
    check(spend + reserved <= frozenManifest.budgetNanodollars, 'V5_LEDGER_CAP_EXCEEDED');
  }
  check(budget.spent === 497_885_700 && budget.pending.size === 0 && budget.used.size === 394 && settled === 394 &&
    budget.spent === Math.round(published.budget.spentUsd * 1e9) && settled === review.budget.settlements &&
    budget.used.size === review.budget.reservations && published.budget.unsettledRequests === 0, 'V5_LEDGER_MISMATCH');
  return { manifestSha256, sourceArchiveSha256: baseline.archive.sha256, frozenManifest, frozenModules, frozenTasks, published,
    ledger: { sha256: digest(ledger), chargedNanodollars: budget.spent, reservations: budget.used.size, settlements: settled,
      unsettled: budget.pending.size } };
}

async function compareLab(current, frozenCreateLab) {
  let toolSchema;
  const taskEvidence = [];
  for (const task of current) {
    const files = {};
    const phases = [];
    for (const spec of task.phases) {
      for (const name of spec.remove ?? []) delete files[name];
      Object.assign(files, spec.files);
      const lab = createLab({ files, fault: spec.fault });
      const frozen = frozenCreateLab({ files, fault: spec.fault });
      toolSchema ??= lab.tools;
      check(isDeepStrictEqual(lab.tools, toolSchema) && isDeepStrictEqual(lab.tools, frozen.tools) &&
        isDeepStrictEqual(lab.tools.map(tool => tool.function.name), toolNames) &&
        isDeepStrictEqual(spec.contract.permissions.tools, toolNames) && spec.contract.permissions.inputs === 'read-only',
      'TOOL_SCOPE_MISMATCH');
      for (const name of Object.keys(files)) {
        check(!(await lab.call('write_file', { path: name, content: 'must not be written' })).ok, 'WRITABLE_PILOT_INPUT');
      }
      for (const name of ['../grader-reference.mjs', 'grader-reference.mjs', '.env']) {
        check(!(await lab.call('read_file', { path: name })).ok, 'SCORER_READABLE_FROM_LAB');
      }
      const baselinePath = 'scores-baseline.csv';
      const available = (await lab.call('read_file', { path: baselinePath })).ok;
      const expected = task.id === 'T16' && ['claim-revision', 'claim-audit'].includes(spec.contract.id);
      check(available === expected && (!available || files[baselinePath] !== files['scores.csv']), 'PILOT_HISTORY_MISMATCH');
      phases.push({ id: spec.contract.id, phaseSha256: digest(JSON.stringify(spec)),
        supplied: Object.entries(spec.files).map(([name, content]) => [name, digest(content)]),
        carriedPublicFiles: Object.keys(files).filter(name => !Object.hasOwn(spec.files, name)),
        restart: Boolean(spec.restart), requiresRun: Boolean(spec.requiresRun), injectedFault: Boolean(spec.fault),
        readOnly: Object.keys(files), historicalBaselineAvailable: available });
    }
    taskEvidence.push({ id: task.id, phases });
  }
  return { taskEvidence, toolSchema };
}

async function historicalControls() {
  const { observations } = await runControlledMemory();
  const cases = observations.map(({ variant, historicalFile, historyToolRead, memoryAndHistory, extractionCalls }) => {
    check(historyToolRead.ok === historicalFile && historyToolRead.containsArchivedResult === historicalFile &&
      memoryAndHistory.currentStudyReadable && memoryAndHistory.historicalFileReadable === historicalFile &&
      extractionCalls === 2, 'CONTROLLED_HISTORY_MISMATCH');
    return { variant, historicalFile, historyToolRead: historyToolRead.ok, currentStudyReadable: true,
      scriptedExtractions: extractionCalls };
  });
  check(cases.length === 6 && new Set(cases.map(row => `${row.variant}:${row.historicalFile}`)).size === 6,
    'CONTROLLED_HISTORY_MATRIX_MISMATCH');
  return cases;
}

const externalRuntimeDependencies = new Set(['cordis', '@modelcontextprotocol/client', '@modelcontextprotocol/core',
  'ajv/dist/2020', 'yaml']);
const modelEntries = ['worker.mjs', 'tools.mjs', 'memory.mjs', 'tasks.mjs', 'provider.mjs'];
const dynamicEntries = new Map([
  [`${e2e}/worker.mjs`, new Map([
    ["message.dependencies?.tools ?? './tools.mjs'", `${e2e}/tools.mjs`],
    ["message.dependencies?.memory ?? './memory.mjs'", `${e2e}/memory.mjs`],
  ])],
  [`${e2e}/memory-variant.mjs`, new Map(['store', 'extraction', 'fragments'].map(name => [
    `pathToFileURL(join(root, 'system-b/${name}.js')).href`, `packages/memory/dist/system-b/${name}.js`,
  ]))],
]);

function moduleInputs(path, raw) {
  const program = ts.createSourceFile(path, raw, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const names = [];
  const computed = [];
  const visit = node => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      names.push({ specifier: node.moduleSpecifier.text });
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      ts.isIdentifier(node.expression) && node.expression.text === 'require')) {
      const [argument] = node.arguments;
      if (argument && ts.isStringLiteralLike(argument)) names.push({ specifier: argument.text, commonjs: ts.isIdentifier(node.expression) });
      else {
        const input = dynamicEntries.get(path)?.get(argument?.getText(program));
        check(input, 'UNREVIEWED_DYNAMIC_RUNTIME_IMPORT');
        computed.push(input);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(program);
  return { names, computed };
}

export async function scorerBoundary(base = root) {
  // Live pilot IPC supplies the default lab and memory modules. A custom dependency injection is outside this claim.
  const canonicalBase = await realpath(base);
  const buildRoot = new RegExp(`^packages/(?:${systems.join('|')})/dist/`, 'u');
  const pending = modelEntries.map(name => `${e2e}/${name}`);
  const checked = new Set();
  const external = new Set();
  while (pending.length) {
    const name = pending.pop();
    if (checked.has(name)) continue;
    const allowed = (name.startsWith(e2e + '/') || buildRoot.test(name)) &&
      !scoringModules.test(name) && !name.split('/').some(part => /blind|hidden|scor(?:er|ing)|node_modules/iu.test(part));
    check(allowed, 'GRADER_OR_NON_RUNTIME_IMPORT');
    const path = join(canonicalBase, name);
    check(await realpath(path) === path, 'SYMLINK_RUNTIME_IMPORT');
    checked.add(name);
    const { names, computed } = moduleInputs(name, (await file(path)).toString('utf8'));
    pending.push(...computed);
    for (const { specifier, commonjs } of names) {
      if (specifier.startsWith('.')) {
        const target = commonjs ? createRequire(path).resolve(specifier) : resolve(dirname(path), specifier);
        pending.push(relative(canonicalBase, target));
      } else if (specifier.startsWith('@ah/') && systems.includes(specifier.slice(4))) {
        pending.push(`packages/${specifier.slice(4)}/dist/index.js`);
      } else if (isBuiltin(specifier) || externalRuntimeDependencies.has(specifier)) {
        external.add(specifier);
      } else check(false, 'UNREVIEWED_RUNTIME_IMPORT');
    }
  }
  return { modules: [...checked].sort(), external: [...external].sort(),
    scope: 'default pilot IPC targets and local transitive ESM/CJS imports; Node built-ins and lockfile-pinned external packages are listed but not traversed',
    blindMaterials: 'not exposed by pilot lab filename or path traversal probes',
    limitations: 'static module check, not an audit of arbitrary filesystem access or custom worker dependency injection' };
}

async function budgetProbe(plan) {
  const records = [];
  const rates = plan.rates[plan.modelIds[0]];
  const reserve = rates.context * rates.input + plan.limits.output * rates.output;
  const charge = 64 * rates.input + 8 * rates.output;
  const budget = createBudget({ cap: reserve + charge - 1, append: row => records.push(row) });
  const trace = [];
  let calls = 0;
  const complete = phaseCompleter({ key: 'r32-offline:0', rates, budget, trace: row => trace.push(row),
    async transport() {
      calls++;
      return { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'scripted local response' } }],
        usage: { prompt_tokens: 64, completion_tokens: 8 } };
    },
  });
  const message = [{ role: 'user', content: 'Synthetic metering probe' }];
  await complete({ messages: message, tools: [], purpose: 'main' });
  await complete({ messages: message, tools: [], purpose: 'main' }).then(
    () => { throw new Error('OFFLINE_CAP_NOT_ENFORCED'); },
    error => check(error.code === 'SPEND_LIMIT', 'UNEXPECTED_OFFLINE_DENIAL'),
  );
  check(calls === 1 && records.length === 2 && trace.filter(row => row.type === 'model_request').length === 1 &&
    records[0].amount === reserve && records[1].amount === charge && budget.snapshot().pending === 0, 'OFFLINE_METERING_MISMATCH');
  return { records, observation: { cap: budget.snapshot().cap, reserved: reserve, charged: charge, scriptedRequests: calls,
    blockedBeforeDispatch: 'SPEND_LIMIT' } };
}

async function buildInventory(baseDirectory) {
  return Promise.all(systems.map(async name => {
    const base = `packages/${name}`;
    const { version, license } = json(await file(join(baseDirectory, base, 'package.json')));
    const files = await inventory(baseDirectory, `${base}/dist`, filename => filename.endsWith('.js'));
    check(files.length && typeof version === 'string' && license === 'MIT', 'INCOMPLETE_BUILD');
    return { name, version, license, files, distSha256: runnerDigest(files, `${base}/dist`) };
  }));
}

async function candidateInventory() {
  const source = await inventory(root, e2e, name => !name.endsWith('.md'));
  for (const name of systems) source.push(...await inventory(root, `packages/${name}/src`));
  const paths = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json', 'tsconfig.base.json',
    'evaluations/suite/papers.json', ...systems.flatMap(name => [`packages/${name}/tsconfig.json`, `packages/${name}/package.json`])];
  const [build, config] = await Promise.all([
    buildInventory(root),
    Promise.all(paths.map(async path => [path, digest(await file(join(root, path)))])),
  ]);
  return { source, config, build, node: process.version,
    contractPromptVersion: researchTaskPromptVersion, executionPolicyVersion: researchExecutionPolicyVersion };
}

async function gradingCanary() {
  const oldPath = `${frozenRoot}/${e2e}`;
  const [old, current, oldRules, currentRules] = await Promise.all([
    import(pathToFileURL(join(root, oldPath, 'grader.mjs')).href),
    import('./grader.mjs'),
    import(pathToFileURL(join(root, oldPath, 'scientific-semantics.mjs')).href),
    import('./scientific-semantics.mjs'),
  ]);
  // A phase missing in both traces remains a failure in both scoring lanes.
  const task = (await loadTasks({ protocol: 4 })).find(item => item.id === 'T01');
  const emptyTrial = { id: 'r32-synthetic-missing-phase', arm: 'A', protocol: 4, phases: [] };
  const [legacy, candidate] = await Promise.all([old.gradeV4(task, emptyTrial), current.gradeV4(task, emptyTrial)]);
  check(legacy.passed === false && candidate.passed === false, 'SCORER_MISSING_PHASE_ACCEPTED');
  const lane = (path, rules) => ({ graderModule: `${path}/grader.mjs`, export: 'gradeV4',
    reviewEntry: `${path}/review.mjs`, semanticsVersion: rules.scientificSemanticsVersion });
  return { frozenV5: lane(oldPath, oldRules), candidate: lane(e2e, currentRules) };
}

export function comparePublicTasks(current, frozen) {
  if (isDeepStrictEqual(current, frozen)) return [];
  const compareTasks = structuredClone(frozen);
  const t08 = compareTasks.find(task => task.id === 'T08').phases[0];
  const originalGoal = t08.contract.goal;
  t08.contract.goal += documentedT08Suffix;
  t08.prompt = t08.prompt.replace(originalGoal, t08.contract.goal);
  check(isDeepStrictEqual(current, compareTasks), 'UNREGISTERED_PILOT_TASK_CHANGE');
  return [{ task: 'T08', phase: 'iris-repair', fields: ['prompt', 'contract.goal'], appendedText: documentedT08Suffix }];
}

async function derive(baseline) {
  const [v5, plan, tasks, candidate, runtimeModules] = await Promise.all([
    baselineFacts(baseline), runPlan(parseArguments(['--plan', '--matrix', 'pilot'])),
    loadTasks({ protocol: 4 }), candidateInventory(), scorerBoundary(),
  ]);
  const { frozenManifest: old } = v5;
  check(old.matrix === 'pilot' && plan.planned === 24 && plan.runnable === 24 && plan.phases === 48 &&
    isDeepStrictEqual(plan.jobs, old.jobs) && isDeepStrictEqual(plan.limits, old.limits) &&
    isDeepStrictEqual(plan.rates, old.rates) && isDeepStrictEqual(plan.modelIds, old.modelIds) &&
    isDeepStrictEqual(plan.contextCalibration, old.contextCalibration) &&
    plan.thinking === old.thinking && plan.interventionObservation?.enabled === true &&
    Math.round(plan.budgetUsd * 1e9) === old.budgetNanodollars, 'PILOT_PLAN_MISMATCH');
  const taskChanges = comparePublicTasks(tasks, v5.frozenTasks);
  const selected = [...new Set(plan.jobs.map(row => row.task))].map(id => tasks.find(task => task.id === id));
  const { createLab: frozenCreateLab } = await import(pathToFileURL(join(root, frozenRoot, e2e, 'tools.mjs')).href);
  const [lab, history, { records, observation }, lanes] = await Promise.all([
    compareLab(selected, frozenCreateLab), historicalControls(), budgetProbe(plan), gradingCanary(),
  ]);
  const scorer = files => files.filter(([name]) => scoringModules.test(name.split('/').at(-1)) ||
    name === `${e2e}/delivery.mjs` || name === `${e2e}/scientific-results.mjs`);
  const scoreOutcomes = v5.published.rows.map(row => ({ id: row.id, frozenV5Strict: row.passed, candidateStrict: null }));
  return { records, value: {
    schemaVersion: 1, mode: 'offline-preflight', liveRunAuthorized: false, providerRequests: 0,
    baseline608: { manifestSha256: v5.manifestSha256, sourceArchiveSha256: v5.sourceArchiveSha256 },
    matrix: { modelIds: plan.modelIds, trials: plan.planned, phases: plan.phases, jobs: plan.jobs,
      budgetNanodollars: old.budgetNanodollars, limits: plan.limits, rates: plan.rates, thinking: plan.thinking,
      contextCalibration: plan.contextCalibration, tools: lab.toolSchema, tasks: lab.taskEvidence,
      publicTasksSha256: digest(JSON.stringify(tasks)), frozenV5PublicTasksSha256: old.protocol.tasksSha256,
      taskChanges, v5Comparability: 'identical-input-files-and-hard-limits-across-rounds' },
    execution: { frozenV5Policy: old.protocol.researchExecutionPolicyVersion,
      candidatePolicy: candidate.executionPolicyVersion,
      retryAndBudgetSource: candidate.source.find(([name]) => name === `${e2e}/provider.mjs`),
      interventionObservation: plan.interventionObservation, experimentOverrides: [] },
    history: { pilot: lab.taskEvidence.find(task => task.id === 'T16').phases.map(phase => ({
      phase: phase.id, suppliedHistoricalBaseline: phase.historicalBaselineAvailable,
      priorGeneratedArtifacts: 'retained-if-produced',
    })), controlledCases: history },
    metering: { realV5Ledger: v5.ledger, offlineScripted: observation },
    scoring: { runtimeBoundary: runtimeModules, hiddenReferenceAccessInLab: false,
      frozenV5: { tree: v5Tree, protocolSha256: old.protocol.protocolSha256, strictPasses: 11, attempted: 24,
        files: scorer(v5.frozenModules), ...lanes.frozenV5 },
      candidate: { files: scorer(candidate.source), ...lanes.candidate, status: 'pending-candidate-review' },
      sameTraceInputs: { pairingKey: 'trial-id', publicTaskModule: `${e2e}/tasks.mjs`,
        scoringInput: 'same immutable pre-grading trial and public task in both lanes',
        verification: 'candidate archive row differences from the frozen lane are comparative score differences' },
      scoreOutcomes },
    candidate,
  } };
}

function evidenceFiles({ value, records }) {
  const manifest = JSON.stringify(value, null, 2) + '\n';
  const journal = records.map(record => JSON.stringify(record) + '\n').join('');
  return { 'manifest.json': manifest, 'scripted-budget.jsonl': journal,
    SHA256SUMS: `${digest(manifest)}  manifest.json\n${digest(journal)}  scripted-budget.jsonl\n` };
}

export async function compareEvidence(directory, deriveExpected) {
  const names = ['manifest.json', 'scripted-budget.jsonl'];
  const [manifest, journal, checksum] = await Promise.all([...names, 'SHA256SUMS'].map(name => file(join(directory, name))));
  const expectedChecksums = [manifest, journal].map((body, i) => `${digest(body)}  ${names[i]}\n`).join('');
  check(checksum.toString('utf8') === expectedChecksums, 'PREFLIGHT_EVIDENCE_MISMATCH');
  const expected = evidenceFiles(await deriveExpected());
  // Compare the complete contents without interpreting any manifest fields or paths from the evidence under review.
  check(manifest.equals(Buffer.from(expected['manifest.json'])), 'PREFLIGHT_MANIFEST_DERIVATION_MISMATCH');
  check(journal.equals(Buffer.from(expected['scripted-budget.jsonl'])), 'PREFLIGHT_LEDGER_DERIVATION_MISMATCH');
  return { manifestSha256: digest(manifest), scriptedLedgerSha256: digest(journal), verification: 'validated-local-evidence' };
}

export async function verifyPreflight(directory, baseline) {
  const [evidencePath, baselinePath] = await Promise.all([realpath(directory), realpath(baseline)]);
  check(evidencePath !== baselinePath && !baselinePath.startsWith(evidencePath + '/') &&
    !evidencePath.startsWith(baselinePath + '/'), 'INDEPENDENT_BASELINE_REQUIRED');
  return compareEvidence(evidencePath, () => derive(baselinePath));
}

export async function preparePreflight(baseline, directory) {
  const expected = await derive(baseline);
  await mkdir(directory, { mode: 0o700 });
  for (const [name, contents] of Object.entries(evidenceFiles(expected))) {
    await writeFile(join(directory, name), contents, { flag: 'wx', mode: 0o600 });
  }
  return compareEvidence(directory, async () => expected);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  try {
    if (args.length === 1 && args[0] === '--help') process.stdout.write(usage + '\n');
    else {
      const [mode, first, output, directory] = args;
      const result = args.length === 4 && mode === '--verify' && output === '--baseline' &&
        !first.startsWith('--') && !directory.startsWith('--') ? await verifyPreflight(first, directory) :
        args.length === 4 && mode === '--baseline' && output === '--output' && !first.startsWith('--') && !directory.startsWith('--')
          ? await preparePreflight(first, directory) : null;
      check(result, 'INVALID_ARGUMENTS');
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    }
  } catch (error) {
    const message = error.code ?? (/^[A-Z0-9_]+$/u.test(error.message) ? error.message : 'PREFLIGHT_ERROR');
    process.stderr.write(message + '\n' + usage + '\n');
    process.exitCode = 2;
  }
}
