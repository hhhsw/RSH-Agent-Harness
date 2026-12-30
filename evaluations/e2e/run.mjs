import { lstat, mkdir, readFile, readdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { digest, runMatrix, withRunLock, writeJson } from './driver.mjs';
import { deepseekModels, limits, makeOpenAiTransport, pricingSource, usd, ExperimentError } from './provider.mjs';
import { readResults, summarize } from './summary.mjs';
import { contextCalibration } from './context.mjs';
import { interventionObservationVersion } from './interventions.mjs';
import { lockedResearchOptions, parseResearchOption } from './research-options.mjs';
import { isDeepStrictEqual } from 'node:util';
import {
  formal5DefaultOptions, formal5Endpoint, formal5RunId, formal5SandboxStop, sealFormal5, validateFormal5Config,
} from './formal5-safety.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const defaultProtocolVersion = 4;
const pilotTasks = ['T01', 'T08', 'T16'];
const crossTasks = ['T01', 'T04', 'T08', 'T10', 'T13', 'T16'];
const models = Object.freeze({
  ...Object.fromEntries(Object.entries(deepseekModels).map(([id, rates]) => [id, { ...rates, endpoint: formal5Endpoint,
    key: 'DEEPSEEK_API_KEY', source: pricingSource }])),
  'mimo-v2.6-flash': { input: 140, output: 280, context: 1_048_576, endpoint: 'https://api.xiaomimimo.com/v1', key: 'MIMO_API_KEY',
    source: 'https://mimo.mi.com/models/en-US/mimo-v2.6-flash' },
});

const ablations = {
  'no-planning': { tasks: ['T04', 'T08', 'T13'], blocked: 'SDK 计划依赖额外的 todo 工具，四工具先导协议下不可独立开关' },
  'no-layered-storage': { tasks: ['T13', 'T14', 'T16'], note: '切换 SDK 到内存会话，同时移除会话持久化及持久回执；两侧均使用保留完整证据的上下文入口' },
  'no-completion': { tasks: ['T04', 'T08', 'T13'], note: '通过 SDK completionCheck 关闭公开交付复核' },
  'no-recovery': { tasks: ['T08', 'T13', 'T15'], blocked: '工具返回失败与 SDK 未结算的进程中断具有不同语义，暂缺同一中断点的受控对照' },
  'no-evidence': { tasks: ['T08', 'T13', 'T15'], note: '验收仅使用实验工具事件，省去 SDK 已提交调用与结果节点的关联，独立评分规则不变' },
  'no-extraction': { tasks: ['T13', 'T14', 'T16'] },
  'no-conflict': { tasks: ['T13', 'T16', 'T17'] },
  'no-invalidation': { tasks: ['T13', 'T15', 'T16'] },
  'no-ranking': { tasks: ['T13', 'T16', 'T17'] },
  'no-dedup': { tasks: ['T13', 'T16', 'T17'] },
  'file-level-invalidation': { tasks: ['T13', 'T16', 'T17'], note: '使用相同来源与依赖，仅改为文件版本变化即失效；既有任务的差异触发仍待验证' },
  'no-context-control': { tasks: ['T01', 'T08', 'T16'], note: '同时关闭请求侧版本去重、预留收尾及 SDK 轮次和工具策略，计量与费用规则相同，属于耦合对照' },
};

export function jobsFor(matrix, tasks, selectedModel = 'deepseek-flash') {
  const configurations = matrix === 'ablation' ? Object.entries(ablations).map(([ablation, spec]) => ({ ...spec, ablation,
    arms: ['D'], models: [selectedModel], repeats: 3 })) : [{
    tasks: matrix === 'pilot' ? pilotTasks : matrix === 'cross' ? crossTasks : tasks.map(task => task.id),
    arms: ['A', 'B', 'C', 'D'], models: matrix === 'cross' ? ['deepseek-v4-pro', 'mimo-v2.6-flash'] : [selectedModel],
    repeats: matrix === 'pilot' ? 2 : 3,
  }];
  return configurations.flatMap(config => config.tasks.flatMap((task, taskIndex) => config.models.flatMap(model =>
    Array.from({ length: config.repeats }, (_, index) => config.arms.map((_, armIndex) => {
      const repeat = index + 1;
      const arm = config.arms[(armIndex + index + taskIndex) % config.arms.length];
      const id = [matrix, task, model, arm, repeat, config.ablation].filter(Boolean).join('_');
      return { id, task, model, arm, repeat, ...(config.ablation ? { ablation: config.ablation } : {}),
        ...(config.blocked ? { blocked: config.blocked } : {}), ...(config.note ? { note: config.note } : {}) };
    })).flat())));
}

const help = `用法：node evaluations/e2e/run.mjs [--plan|--live] [--matrix pilot|formal|cross|ablation]
  [--protocol 4|5] [--research-option NAME=VALUE] [--model MODEL] [--budget-usd USD] [--concurrency 1-4] [--limit N] [--run-id ID]
  [--no-intervention-observation] [--freeze-sha256 SHA256] [--resume-after-halt CODE]
默认展示 pilot 矩阵。可用 --live --limit 1 运行第一项，再以相同参数（可调整并发及本次项数）继续。
正式协议 5 使用 RUN_ID=${formal5RunId}。先生成指定预算的 --plan 封签，再传入封签摘要。
结果目录为 .data/e2e/v<协议>/RUN_ID。协议默认为 4，RUN_ID 默认为矩阵名称。`;

export function parseArguments(args) {
  const config = { matrix: 'pilot', mode: 'plan', concurrency: 1 };
  const seen = new Set();
  const keys = { '--matrix': 'matrix', '--model': 'model', '--budget-usd': 'budgetUsd', '--concurrency': 'concurrency',
    '--limit': 'limit', '--run-id': 'runId', '--protocol': 'protocolVersion', '--research-option': 'researchOptions',
    '--freeze-sha256': 'freezeSha256', '--resume-after-halt': 'resumeAfterHalt' };
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--help' && args.length === 1) return { help: true };
    const key = flag === '--plan' || flag === '--live' ? 'mode' : flag === '--no-intervention-observation' ? 'observeInterventions' :
      Object.hasOwn(keys, flag) ? keys[flag] : null;
    if (!key || seen.has(key)) throw new ExperimentError('INVALID_ARGUMENTS');
    seen.add(key);
    if (key === 'mode') config.mode = flag.slice(2);
    else if (key === 'observeInterventions') config.observeInterventions = false;
    else {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new ExperimentError('INVALID_ARGUMENTS');
      config[key] = key === 'researchOptions' ? parseResearchOption(value) : value;
    }
  }
  if (!['pilot', 'formal', 'cross', 'ablation'].includes(config.matrix)) throw new ExperimentError('INVALID_MATRIX');
  if (config.protocolVersion !== undefined && !['4', '5'].includes(config.protocolVersion)) throw new ExperimentError('INVALID_PROTOCOL');
  if (config.protocolVersion !== undefined) config.protocolVersion = Number(config.protocolVersion);
  lockedResearchOptions({ version: config.protocolVersion ?? defaultProtocolVersion }, config.researchOptions,
    config.matrix === 'ablation' ? [{ ablation: true }] : []);
  if (config.model !== undefined && (!Object.hasOwn(models, config.model) || config.matrix === 'cross' ||
      config.matrix === 'pilot' && config.model !== 'deepseek-flash')) throw new ExperimentError('INVALID_MODEL');
  if (config.runId !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/u.test(config.runId)) throw new ExperimentError('INVALID_RUN_ID');
  config.concurrency = Number(config.concurrency);
  if (config.limit !== undefined && !/^\d+$/u.test(config.limit)) throw new ExperimentError('INVALID_CONCURRENCY_OR_LIMIT');
  config.limit = config.limit === undefined ? Infinity : Number(config.limit);
  if (!Number.isInteger(config.concurrency) || config.concurrency < 1 || config.concurrency > 4 ||
      config.limit !== Infinity && (!Number.isSafeInteger(config.limit) || config.limit < 1)) throw new ExperimentError('INVALID_CONCURRENCY_OR_LIMIT');
  if (config.budgetUsd !== undefined && !/^\d+(?:\.\d{1,9})?$/u.test(config.budgetUsd)) throw new ExperimentError('INVALID_BUDGET');
  const budget = config.budgetUsd === undefined ? (config.matrix === 'pilot' ? 10 : null) : Number(config.budgetUsd);
  const cap = budget === null ? null : Math.round(budget * 1_000_000_000);
  if (cap !== null && (!Number.isSafeInteger(cap) || cap <= 0 || config.matrix === 'pilot' && budget > 10)) throw new ExperimentError('INVALID_BUDGET');
  if (config.mode === 'live' && cap === null) throw new ExperimentError('EXPLICIT_BUDGET_REQUIRED');
  return { ...config, cap, model: config.model ?? 'deepseek-flash' };
}

function providerTransports(rates) {
  return Object.fromEntries(Object.entries(rates).map(([model, settings]) => {
    const apiKey = process.env[settings.key]?.trim();
    if (!apiKey) throw new ExperimentError(`MISSING_${settings.key}`);
    return [model, makeOpenAiTransport({ endpoint: settings.endpoint, apiKey, model, thinkingDisabled: true })];
  }));
}

async function treeDigest(path, filter = () => true) {
  const files = (await readdir(path, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile() && filter(entry.name))
    .map(({ parentPath, name }) => join(parentPath, name)).sort();
  const digests = await Promise.all(files.map(async name => [name.slice(path.length), digest(await readFile(name))]));
  return digest(JSON.stringify(digests));
}

async function provenance(tasks, version, researchOptions, formalExecution) {
  const { researchTaskPromptVersion, researchBoundTaskPromptVersion,
    researchExecutionPolicyVersion } = await import('../../packages/agent/dist/index.js');
  const systemNames = ['agent', 'core', 'workspace', 'tools', 'memory', 'mcp', 'ai', 'skills', 'extensions'];
  const systems = await Promise.all(systemNames.map(async name => {
    const location = join(root, 'packages', name);
    const { version, license } = JSON.parse(await readFile(join(location, 'package.json'), 'utf8'));
    return [name, { version, license, distSha256: await treeDigest(join(location, 'dist'), filename => filename.endsWith('.js')),
      ...(formalExecution ? { sourceSha256: await treeDigest(join(location, 'src')) } : {}) }];
  }));
  const modulesSha256 = await treeDigest(fileURLToPath(new URL('.', import.meta.url)), name => !name.endsWith('.md'));
  const configurationSha256 = formalExecution ? digest(JSON.stringify(await Promise.all(
    ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.base.json', 'tsconfig.json'].map(async name =>
      [name, digest(await readFile(join(root, name)))])))) : undefined;
  const protocol = { modulesSha256, tasksSha256: digest(JSON.stringify(tasks)), systems: Object.fromEntries(systems), node: process.version,
    contractPromptVersion: version === 5 ? researchBoundTaskPromptVersion : researchTaskPromptVersion, researchExecutionPolicyVersion,
    ...(configurationSha256 ? { configurationSha256 } : {}),
    ...(version === 5 && researchOptions ? { researchOptions } : {}) };
  return { ...protocol, protocolSha256: digest(JSON.stringify(protocol)) };
}

async function formalReferences(data, version, tasks, model, protocolSha256) {
  const directory = join(data, 'formal');
  try {
    const previous = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
    if (previous.version !== version || previous.matrix !== 'formal' || previous.protocol?.protocolSha256 !== protocolSha256 ||
      !previous.modelIds.includes(model)) return [];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return (await readResults(directory, jobsFor('formal', tasks, model)))
    .filter(row => row.arm === 'D' && row.status === 'recorded');
}

async function privateFormalDirectory(relativeData, runId) {
  let directory = root;
  for (const component of [...relativeData.split('/'), runId]) {
    directory = join(directory, component);
    try { await mkdir(directory, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = await lstat(directory);
    if (!stat.isDirectory()) throw new ExperimentError('FORMAL5_UNSAFE_RUN_DIRECTORY');
  }
  if ((await lstat(directory)).mode & 0o077) throw new ExperimentError('FORMAL5_UNSAFE_RUN_DIRECTORY');
  return directory;
}

export function main(config) {
  return run(config);
}

export function runFormal5Offline(config, transport) {
  if (typeof transport !== 'function') throw new ExperimentError('FORMAL5_OFFLINE_TRANSPORT_REQUIRED');
  return run(config, transport);
}

async function run(config, offlineTransport) {
  if (config.help) return help;
  if (!['plan', 'live'].includes(config.mode)) throw new ExperimentError('INVALID_RUN_MODE');
  if (config.mode === 'live' && (!Number.isSafeInteger(config.cap) || config.cap <= 0)) {
    throw new ExperimentError('EXPLICIT_BUDGET_REQUIRED');
  }
  const protocolVersion = config.protocolVersion ?? defaultProtocolVersion;
  const relativeData = `.data/e2e/v${protocolVersion}`;
  const data = join(root, relativeData);
  const { loadTasks } = await import('./tasks.mjs');
  const tasks = await loadTasks({ protocol: protocolVersion });
  const jobs = jobsFor(config.matrix, tasks, config.model);
  const researchOptions = lockedResearchOptions({ version: protocolVersion }, config.researchOptions, jobs);
  const taskById = new Map(tasks.map(task => [task.id, task]));
  const allowedModels = [...new Set(jobs.map(job => job.model))];
  const rates = Object.fromEntries(allowedModels.map(id => [id, models[id]]));
  const observeInterventions = config.observeInterventions ?? true;
  const formal5 = config.matrix === 'formal' && protocolVersion === 5;
  const offline = Boolean(offlineTransport);
  const sealed = formal5 && (offline || config.mode === 'live' || config.runId === formal5RunId);
  if (config.freezeSha256 !== undefined && (!sealed || offline || config.mode !== 'live' ||
      !/^[a-f0-9]{64}$/u.test(config.freezeSha256))) throw new ExperimentError('INVALID_FREEZE_SHA256');
  if (config.resumeAfterHalt !== undefined && (!sealed || config.mode !== 'live' ||
      !/^[A-Z0-9_]{1,96}$/u.test(config.resumeAfterHalt))) throw new ExperimentError('INVALID_RESUME_HALT_CODE');
  if (offline && (!sealed || config.mode !== 'live')) throw new ExperimentError('FORMAL5_CONFIGURATION_MISMATCH');
  const interventionObservation = { version: interventionObservationVersion, enabled: observeInterventions };
  const manifest = { version: protocolVersion, runId: config.runId ?? config.matrix, matrix: config.matrix, modelIds: allowedModels,
    rates: Object.fromEntries(allowedModels.map(model => {
      const { input, output, context, source } = rates[model];
      return [model, { input, output, context, source }];
    })), thinking: 'disabled', contextCalibration, interventionObservation,
    ...(researchOptions ? { researchOptions } : {}) };
  const plan = { ...manifest, planned: jobs.length, runnable: jobs.filter(job => !job.blocked).length,
    limits, directory: `${relativeData}/${manifest.runId}`,
    budgetUsd: config.cap === null ? null : usd(config.cap),
    phases: jobs.reduce((sum, job) => sum + taskById.get(job.task).phases.length, 0), jobs };
  const formalExecution = sealed ? {
    version: 1, mode: offline ? 'simulated' : 'live', concurrency: config.concurrency,
    endpoint: `${formal5Endpoint}/chat/completions`,
    serviceModel: 'DeepSeek-V4.1-Flash-1214',
    researchDefaults: formal5DefaultOptions,
  } : undefined;
  let protocol;
  let freezeSha256;
  if (sealed) {
    validateFormal5Config(config, researchOptions, jobs, plan.phases, offline);
    protocol = await provenance(tasks, protocolVersion, researchOptions, formalExecution);
    freezeSha256 = sealFormal5({ ...manifest, protocol, formalExecution }, jobs, config.cap, plan.phases);
    if (!offline && config.mode === 'live' && config.freezeSha256 !== freezeSha256) {
      throw new ExperimentError('FORMAL5_FREEZE_MISMATCH');
    }
  }
  const sealedManifest = formalExecution ? { ...manifest, formalExecution, freezeSha256 } : manifest;
  if (config.mode === 'plan') return sealed ? { ...plan, protocol, formalExecution, freezeSha256 } : plan;
  const { createGrader, gradeV4, gradeV5 } = await import('./grader.mjs');
  const { runIsolated } = await import('./tools.mjs');
  return withRunLock(async () => {
    const directory = sealed ? await privateFormalDirectory(relativeData, manifest.runId) : join(data, manifest.runId);
    try {
      const previous = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
      if (previous.version !== manifest.version || previous.matrix !== config.matrix ||
          previous.interventionObservation?.version !== interventionObservation.version ||
          previous.interventionObservation.enabled !== interventionObservation.enabled ||
          !isDeepStrictEqual(previous.researchOptions, researchOptions)) throw new ExperimentError('RUN_MANIFEST_CHANGED');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const preflight = await runIsolated({ 'preflight.js': 'console.log("e2e-preflight")' }, 'preflight.js');
    if (!preflight.ok || preflight.value.stdout.trim() !== 'e2e-preflight') throw new ExperimentError('SANDBOX_PREFLIGHT_FAILED');
    const controller = new AbortController();
    const abort = () => controller.abort();
    process.once('SIGINT', abort);
    process.once('SIGTERM', abort);
    try {
      protocol ??= await provenance(tasks, protocolVersion, researchOptions);
      let liveTransports;
      const transports = offline ? { [config.model]: offlineTransport } : sealed ? {
        [config.model]: request => liveTransports[config.model](request),
      } : providerTransports(rates);
      const beforeTrial = sealed ? async () => {
        const actual = await provenance(tasks, protocolVersion, researchOptions, formalExecution);
        if (actual.protocolSha256 !== protocol.protocolSha256) throw new ExperimentError('FORMAL5_FREEZE_MISMATCH');
        if (!offline) liveTransports ??= providerTransports(rates);
      } : undefined;
      const gradeFormal5 = sealed ? (task, trial, report) => createGrader({ protocol: 5, runIsolated: async (...args) => {
        const result = await runIsolated(...args);
        report(formal5SandboxStop(result?.error));
        return result;
      } })(task, trial) : undefined;
      const { rows, budget, stopCode } = await runMatrix({ jobs, tasks, directory, transports, rates, cap: config.cap,
        grade: protocolVersion === 5 ? gradeV5 : gradeV4,
        concurrency: config.concurrency, limit: config.limit, signal: controller.signal, readResults,
        manifest: { ...sealedManifest, protocol }, observeInterventions, researchOptions, beforeTrial,
        resumeAfterHalt: config.resumeAfterHalt, gradeFormal5 });
      const references = config.matrix === 'ablation' ? await formalReferences(data, protocolVersion, tasks, config.model, protocol.protocolSha256) : [];
      const publicBudget = { capUsd: usd(budget.cap), spentUsd: usd(budget.spent), unsettledReservationsUsd: usd(budget.reserved),
        unsettledRequests: budget.pending, ...(budget.halted ? { halted: true } : {}),
        ...(formalExecution ? { remoteUnresolvedRequests: budget.remoteUnresolvedRequests,
          remoteUnresolvedIncludedUsd: usd(budget.remoteUnresolvedAmount) } : {}) };
      const archive = { ...sealedManifest, protocol, limits, budget: publicBudget, rows, references, summary: summarize(rows, references),
        ...(stopCode ? { stopCode } : {}) };
      await writeJson(join(directory, 'public.json'), archive);
      if (controller.signal.aborted) process.exitCode = 130;
      else if (stopCode) process.exitCode = 2;
      return { matrix: config.matrix, planned: jobs.length, attempted: rows.filter(row => row.attempted).length,
        recorded: rows.filter(row => row.status === 'recorded').length, budget: publicBudget, ...(stopCode ? { stopCode } : {}),
        archive: `${relativeData}/${manifest.runId}/public.json` };
    } finally {
      process.removeListener('SIGINT', abort);
      process.removeListener('SIGTERM', abort);
    }
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const result = await main(parseArguments(process.argv.slice(2)));
    process.stdout.write((typeof result === 'string' ? result : JSON.stringify(result, null, 2)) + '\n');
  } catch (error) {
    const code = /^[A-Z0-9_]{1,96}$/u.test(error?.code ?? '') ? error.code : 'E2E_RUN_ERROR';
    process.stderr.write(`${code}\n${help}\n`);
    process.exitCode = 2;
  }
}
