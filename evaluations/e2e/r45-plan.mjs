import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { digest } from './driver.mjs';
import { r45Check } from './r45-ledger.mjs';

const model = 'deepseek-flash';
const version4 = 'formal-p4-baseline';
const version5 = 'candidate-p5-to-freeze';
const selected = ['T01', 'T04', 'T12', 'T13', 'T15', 'T17'];
const systems = ['agent', 'core', 'workspace', 'tools', 'memory', 'mcp', 'ai', 'skills', 'extensions'];
const image = 'node@sha256:929c026d5a4e4a59685b3c1dbc1a8c3eb090aa95373d3a4fd668daa2493c8331';
const MAX_SYNTHETIC_COST_NANODOLLARS = 1_500_000_000;
const exec = promisify(execFile);
const json = value => digest(JSON.stringify(value));
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));

async function tree(root, include) {
  const entries = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile() && include(entry.name))
    .map(({ parentPath, name }) => join(parentPath, name)).sort();
  return Promise.all(entries.map(async path => [path.slice(root.length), digest(await readFile(path))]));
}

function moduleAt(root, name) {
  return import(pathToFileURL(join(root, 'evaluations/e2e', name + '.mjs')));
}

export async function verifyR45Matrix(matrixPath, csvPath) {
  const [matrixBytes, csvBytes] = await Promise.all([readFile(matrixPath), readFile(csvPath)]);
  const plan = JSON.parse(matrixBytes);
  const columns = ['order', 'task', 'repeat', 'pair', 'version', 'arm', 'model'];
  r45Check(plan.version === 1 && plan.offlinePlanOnly === true && plan.authorized === false &&
    plan.campaignBudgetUsd === null && plan.fixedArm === 'B' && plan.trials === 36 &&
    plan.phaseAttemptsPlanned === 84 && plan.jobs.length === 36 &&
    csvBytes.toString('utf8').trimEnd().split(/\r?\n/u).join('\n') ===
      [columns.join(','), ...plan.jobs.map(row => columns.map(key => row[key]).join(','))].join('\n'),
  'INVALID_R45_MATRIX');
  for (const [index, job] of plan.jobs.entries()) {
    const pairIndex = Math.floor(index / 2);
    const task = selected[Math.floor(pairIndex / 3)];
    const repeat = pairIndex % 3 + 1;
    const version = (pairIndex + index) % 2 === 0 ? version4 : version5;
    r45Check(isDeepStrictEqual(job, { order: index + 1, task, repeat, pair: `${task}-B-${repeat}`, version, arm: 'B', model }),
      'INVALID_R45_PAIR_ORDER');
  }
  return { plan, sources: { matrixSha256: digest(matrixBytes), csvSha256: digest(csvBytes) } };
}

async function side(root, protocol) {
  const treePath = join(root, 'evaluations/e2e');
  const [taskModule, context, provider, tools, grader, driver, worker, agent] = await Promise.all([
    ...['tasks', 'context', 'provider', 'tools', 'grader', 'driver', 'worker'].map(name => moduleAt(root, name)),
    import(pathToFileURL(join(root, 'packages/agent/dist/index.js'))),
  ]);
  const behavior = {
    modulesSha256: json(await tree(treePath + '/', name => !name.endsWith('.md'))),
    tasksSha256: null,
    systems: Object.fromEntries(await Promise.all(systems.map(async name => {
      const location = join(root, 'packages', name);
      const { version, license } = await readJson(join(location, 'package.json'));
      return [name, { version, license, distSha256: json(await tree(join(location, 'dist'), file => file.endsWith('.js'))) }];
    }))),
    node: process.version,
    contractPromptVersion: protocol === 5 ? agent.researchBoundTaskPromptVersion : agent.researchTaskPromptVersion,
    researchExecutionPolicyVersion: agent.researchExecutionPolicyVersion,
  };
  const allTasks = await taskModule.loadTasks({ protocol });
  behavior.tasksSha256 = json(allTasks);
  if (protocol === 5) behavior.researchOptions = (await moduleAt(root, 'research-options')).effectiveResearchOptions(5);
  const lab = tools.createLab({ files: {} });
  return {
    tasks: allTasks.filter(task => selected.includes(task.id)),
    runTrial: driver.runTrial, grade: grader['gradeV' + protocol],
    protocol: { ...behavior, protocolSha256: json(behavior) },
    tools: { schema: lab.tools, names: worker.toolNames },
    limits: provider.limits, rates: { [model]: provider.deepseekModels[model] }, contextCalibration: context.contextCalibration,
    runIsolated: tools.runIsolated,
  };
}

function matchedTasks(tasks) {
  return tasks.map(task => ({ task: task.id, phases: task.phases.map(spec => ({
    kind: spec.contract.report.kind, files: spec.files, readOnly: Object.keys(spec.files),
    restart: Boolean(spec.restart), fault: Boolean(spec.fault), remove: spec.remove ?? [],
    requiresRun: Boolean(spec.requiresRun),
  })) }));
}

function phaseDifferences(left, right) {
  return left.flatMap((task, ti) => task.phases.flatMap((phase, pi) => {
    const other = right[ti].phases[pi];
    const differingFields = [...new Set([...Object.keys(phase), ...Object.keys(other)])]
      .filter(key => !isDeepStrictEqual(phase[key], other[key]));
    return differingFields.length ? [{ task: task.id, phase: pi, kind: phase.contract.report.kind, differingFields,
      contractFields: [...new Set([...Object.keys(phase.contract), ...Object.keys(other.contract)])]
        .filter(key => !isDeepStrictEqual(phase.contract[key], other.contract[key])),
      oldSpecSha256: json(phase), newSpecSha256: json(other) }] : [];
  }));
}

async function imageIdentity() {
  const config = await mkdtemp(join(await realpath(tmpdir()), 'r45-docker-config-'));
  try {
    for (const socket of ['/var/run/docker.sock', join(homedir(), '.docker/run/docker.sock'), join(homedir(), '.docker/desktop/docker.sock')]) {
      const info = await stat(socket).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!info?.isSocket()) continue;
      const docker = (args) => exec('docker', ['--config', config, '--host', 'unix://' + socket, ...args], {
        timeout: 5_000, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      });
      const { stdout } = await docker(['image', 'inspect', '--format', '{{json .}}', image]);
      const { Id, Os, Architecture, Config } = JSON.parse(stdout);
      const { stdout: version } = await docker(['version', '--format', '{{.Server.Version}}']);
      r45Check(Os === 'linux' && /^sha256:[a-f0-9]{64}$/u.test(Id) && Config.Env.includes('NODE_VERSION=24.12.0'),
        'R45_IMAGE_DRIFT');
      return { reference: image, id: Id, os: Os, architecture: Architecture, server: version.trim() };
    }
    throw new Error('R45_DOCKER_SOCKET_MISSING');
  } finally { await rm(config, { recursive: true, force: true }); }
}

async function candidateSources(root) {
  const paths = await readJson(join(root, 'r45-source-paths.json'));
  r45Check(Array.isArray(paths) && paths.every((path, index) =>
    typeof path === 'string' && /^(?!\.?\.?\/)(?!.*(?:^|\/)\.env(?:$|[./]))(?!.*(?:^|\/)\.\.(?:\/|$))[\w./@-]+$/u.test(path) &&
    !path.startsWith('paper/') && !path.startsWith('.data/') && (index === 0 || paths[index - 1] < path)),
  'INVALID_R45_SOURCE_INVENTORY');
  const entries = await Promise.all(paths.map(async path => {
    const location = join(root, path);
    r45Check((await realpath(location)).startsWith(root + '/') && (await stat(location)).isFile(), 'INVALID_R45_FROZEN_PATH');
    return [path, digest(await readFile(location))];
  }));
  return { count: entries.length, sha256: json(entries) };
}

export async function resolveR45Plan({ matrixPath, csvPath, oldRoot, newRoot }) {
  const { plan, sources } = await verifyR45Matrix(matrixPath, csvPath);
  r45Check(oldRoot !== newRoot && await realpath(oldRoot) === oldRoot && await realpath(newRoot) === newRoot, 'INVALID_R45_WORKSPACES');
  const formalManifest = await readFile(join(oldRoot, '.data/e2e/v4/formal/manifest.json'));
  const formalFrozen = await readJson(join(dirname(oldRoot), 'formal-freeze.json'));
  const sourceSha256 = digest(await readFile(join(dirname(oldRoot), 'formal-source.tar')));
  r45Check(sourceSha256 === '304f1ef83da4c362af39e3530580edc5320b5c78cb4f2e44b5ad63a00accae30' &&
    sourceSha256 === formalFrozen.sourceArchiveSha256 && digest(formalManifest) === plan.old.formalManifestSha256,
  'R45_FORMAL_BASELINE_DRIFT');
  const [old, candidate, installed, frozenCandidate] = await Promise.all([
    side(oldRoot, 4), side(newRoot, 5), imageIdentity(), candidateSources(newRoot),
  ]);
  r45Check(isDeepStrictEqual(old.protocol, JSON.parse(formalManifest).protocol) && old.protocol.protocolSha256 === plan.old.frozenProtocolSha256 &&
    json(old.tasks) === plan.old.publicSelectedTasksSha256 && json(candidate.tasks) === plan.candidate.publicSelectedTasksSha256,
  'R45_TASK_OR_PROTOCOL_DRIFT');
  const common = matchedTasks(old.tasks);
  const differences = phaseDifferences(old.tasks, candidate.tasks);
  r45Check(isDeepStrictEqual(common, matchedTasks(candidate.tasks)) &&
    differences.every(({ task, differingFields, contractFields }) =>
      differingFields.every(field => field === 'contract' ||
        (['T13', 'T15', 'T17'].includes(task) && ['prompt', 'researchContinuity'].includes(field))) &&
      contractFields.every(field => ['version', 'program'].includes(field) ||
        (['T13', 'T15', 'T17'].includes(task) && ['goal', 'report', 'priorReport', 'requiredSources', 'semantics'].includes(field)))),
  'R45_UNMATCHED_PHASE');
  const expectedRates = plan.matched.rates;
  for (const item of [old, candidate]) {
    r45Check(isDeepStrictEqual(item.limits, plan.matched.limits) &&
      isDeepStrictEqual(item.contextCalibration, plan.matched.contextCalibration) &&
      JSON.stringify(item.tools.names) === JSON.stringify(['list_files', 'read_file', 'write_file', 'run_js']) &&
      json(item.tools.schema) === plan.matched.toolsSha256 &&
      Object.entries(item.rates[model]).every(([key, value]) => expectedRates[model][key] === value),
    'R45_TOOL_OR_LIMIT_DRIFT');
  }
  r45Check(plan.matched.thinking === 'disabled' &&
    isDeepStrictEqual(candidate.protocol.researchOptions, plan.candidate.effectiveResearchOptions), 'R45_OPTION_DRIFT');
  const jobs = plan.jobs.map(job => {
    const protocol = job.version === version4 ? 4 : 5;
    return { id: `r45_${job.task}_B_${job.repeat}_p${protocol}`, ...job, protocol,
      phases: old.tasks.find(task => task.id === job.task).phases.length };
  });
  r45Check(jobs.reduce((sum, job) => sum + job.phases, 0) === 84, 'R45_PHASE_TOTAL_DRIFT');
  const fixtureSha256 = digest(await readFile(join(newRoot, 'evaluations/e2e/r45-fixtures.mjs')));
  const adapter = Object.fromEntries(await Promise.all(['r45-batch.mjs', 'r45-ledger.mjs', 'r45-offline-process.mjs', 'r45-paired.mjs', 'r45-plan.mjs']
    .map(async name => {
      const source = await readFile(fileURLToPath(new URL(name, import.meta.url)));
      r45Check(source.equals(await readFile(join(newRoot, 'evaluations/e2e', name))), 'R45_ADAPTER_DRIFT');
      return [name, digest(source)];
    })));
  return {
    manifest: { version: 1, mode: 'offline-scripted', concurrency: 1, jobs,
      capNanodollars: MAX_SYNTHETIC_COST_NANODOLLARS, rates: expectedRates,
      accounting: 'Synthetic usage derived from UTF-8 wire input/output lengths. Rates and cap are simulation parameters.',
      memory: 'B arm, no cross-task memory', thinking: plan.matched.thinking,
      limits: old.limits, contextCalibration: old.contextCalibration, image: installed, sources, fixtureSha256, adapter,
      cohortControls: { filesToolsFaultsRestartsSha256: json(common),
        sourcePlanControlsSha256: plan.matched.filesFaultRestartsPermissionsBudgetsSha256,
        toolsSha256: plan.matched.toolsSha256, allowedTaskDifferences: differences },
      versions: {
        4: { ...old.protocol, sourceSha256, formalManifestSha256: digest(formalManifest) },
        5: { ...candidate.protocol, source: frozenCandidate },
      } },
    sideFor: ({ protocol }) => protocol === 4 ? old : candidate,
    loadScript: async () => (await moduleAt(newRoot, 'r45-fixtures')).scriptedStep,
  };
}
