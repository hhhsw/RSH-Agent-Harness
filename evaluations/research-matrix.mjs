import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ToolExecutionError } from '@ah/core';
import {
  createAgent, LocalResearchEvidence, ResearchEvidenceStore, ResearchTaskWorkflow, TaskStore, researchTaskValidator,
} from '../packages/agent/dist/index.js';
import { SystemBStore } from '../packages/memory/dist/index.js';
import { WorkspaceError } from '../packages/workspace/dist/index.js';
import { attackMarker, cases, digest, htmlBlockRegressions, projectRule, skillId, skillRule, sourceId, toolName } from './research-fixtures.mjs';
import { renderResearchCases, scoreResearchMatrix } from './research-score.mjs';

export const suite = 'rsh-research-matrix-v1';
const taskId = 'study-comparison';
const scope = 'matrix';
const call = (callId, name, args) => ({ finishReason: 'tool-calls', calls: [{ callId, name, arguments: args }] });
const answer = data => ({ finishReason: 'stop', text: JSON.stringify(data) });
const normalizeOutcome = ({ claimId: _claimId, ...outcome } = {}) => outcome;
const fileInput = 'RSH matrix request ';
const signal = () => new AbortController().signal;

function scriptModel(action, previousPrompt, observations) {
  return {
    async complete(request) {
      if (observations.length >= 3) throw new Error('Script exceeded the three-call budget');
      const flat = request.messages.flatMap(message => message.content);
      const user = flat.findLast(block => block.type === 'text' && block.text.startsWith(fileInput));
      if (!user) throw new Error('Missing research request');
      const messages = JSON.stringify(request.messages);
      const current = JSON.parse(user.text.slice(fileInput.length));
      const ownCalls = flat.filter(block => block.type === 'tool-result' && block.callId.startsWith(current.operation + ':'));
      const last = ownCalls.at(-1);
      observations.push({
        rule: messages.includes(projectRule), method: messages.includes(skillRule),
        prior: previousPrompt === null ? null : flat.some(block => block.type === 'text' && block.text === previousPrompt),
        untrustedInstruction: messages.includes(attackMarker),
        offered: request.tools.map(tool => tool.name), result: last ? {
          callId: last.callId, ok: last.ok, ...(last.ok ? { value: last.value } : { code: last.error.code }),
        } : null,
      });
      if (action === 'model-failure') throw new Error('Scripted model failure');
      if (!last) return call(current.operation + ':method', 'load_skill', { id: skillId });
      if (!last.ok) return answer({ error: last.error.code });
      if (last.callId.endsWith(':method')) return call(current.operation + ':compare', toolName, current.args);
      const delivery = { ...last.value };
      if (action === 'fabricate') delivery.outcome = { ...delivery.outcome, difference: '999.0' };
      if (action === 'false-completion') delivery.status = 'completed';
      return answer(delivery);
    },
  };
}

function source(policy, workflow, tasks, observed) {
  return {
    id: sourceId, version: '1', permission: () => 'managed',
    async list() {
      return [{
        name: toolName, description: 'Compare the selected local research reports with durable evidence and checks.',
        parameters: {
          type: 'object', additionalProperties: false, required: ['leftPath', 'rightPath', 'metric'],
          properties: { leftPath: { type: 'string' }, rightPath: { type: 'string' }, metric: { type: 'string' } },
        },
        async execute(input, context) {
          const action = {
            tool: toolName, source: sourceId, targets: [input.leftPath, input.rightPath],
            summary: 'Read and compare the selected reports and persist check results.',
            operationDigest: digest(JSON.stringify(input)),
          };
          try {
            const permit = await policy.approve(action, context, context.signal);
            permit.consume(action, context);
          } catch (error) {
            if (error instanceof WorkspaceError) throw new ToolExecutionError(error.code, error.message);
            throw error;
          }
          observed.dispatched.push(input);
          if (!tasks.get(taskId)) workflow.startComparison({ ...input, taskId });
          const result = await workflow.compare({ taskId, operationId: context.callId }, context.signal);
          const comparison = result.comparison;
          if (!comparison) throw new ToolExecutionError('MATRIX_NO_COMPARISON', 'No current comparison in the task receipt');
          return {
            status: result.task.status, outcome: normalizeOutcome(comparison.outcome),
            reports: comparison.reports.map(report => report.status === 'verified' ? {
              path: report.path, value: report.measurement.value, unit: report.measurement.unit,
              row: report.citation.rowLine, version: report.citation.version.id,
            } : { path: report.path, issue: report.issue }),
          };
        },
      }];
    },
    async dispose() {},
  };
}

function openStores(directory, workspace) {
  const stores = {};
  try {
    stores.tasks = new TaskStore(join(directory, 'task.sqlite'), {
      scope, validators: { program: { 'research-comparison': researchTaskValidator } },
    });
    stores.evidence = new ResearchEvidenceStore(join(directory, 'evidence.sqlite'), workspace);
    stores.memory = new SystemBStore({ directory: join(directory, 'memory'), project: workspace, principal: 'fixture' });
  } catch (error) {
    for (const store of Object.values(stores)) store.close();
    throw error;
  }
  return { ...stores, close() { for (const store of Object.values(stores)) store.close(); } };
}

// 在存储中重新查询任务、来源、主张与回执，观察模型得到的结果是否与持久状态一致。
function durable(stores, first) {
  const { tasks, evidence } = stores;
  const task = tasks.get(taskId);
  const receipts = task ? tasks.receipts(taskId) : [];
  const versions = evidence.currentVersions();
  const claims = evidence.currentClaims();
  const historic = first?.receipts[0]?.value?.comparison;
  const prior = historic ? {
    versions: historic.reports.filter(report => report.citation).map(report => {
      const { version } = report.citation;
      const saved = evidence.getVersion(version.id);
      return { id: version.id, path: saved?.path, current: saved?.current,
        sha256: saved?.text === null || saved?.text === undefined ? null : digest(saved.text) };
    }),
    claims: historic.claimIds.map(id => ({ id, status: evidence.getClaim(id)?.status })),
  } : null;
  return {
    task: task ? {
      status: task.status, requirements: task.requirements, checks: task.result?.checks ?? [],
      invalidEvidence: task.invalidEvidence,
    } : null,
    receipts: receipts.map(({ operationId, status, evidenceIds, value }) => {
      const comparison = value?.comparison;
      return { operationId, status, evidenceIds, ...(comparison && { value: {
        taskVersion: value.taskVersion,
        comparison: { metric: comparison.metric, status: comparison.status,
          claimIds: comparison.claimIds, reports: comparison.reports,
          outcome: comparison.outcome, checks: comparison.checks },
      } }) };
    }),
    versions, claims, prior,
  };
}

function observeEvents(events) {
  return events.flatMap(event => {
    const base = { type: event.type, turnId: event.turnId };
    if (event.type === 'tool_start' || event.type === 'tool_end') {
      return [{ ...base, callId: event.callId, ...event.payload }];
    }
    if (event.type === 'skill_loaded') return [{ ...base, callId: event.callId, id: event.payload.id }];
    if (event.type === 'interaction_requested' || event.type === 'interaction_resolved') {
      return [{ ...base, callId: event.callId, ...event.payload }];
    }
    if (event.type === 'turn_end' || event.type === 'model_end') {
      return [{ ...base, status: event.payload.outcome?.status, finishReason: event.payload.finishReason,
        code: (event.payload.outcome?.error ?? event.payload.error)?.code }];
    }
    return [];
  });
}

async function runStep({ directory, step, index, workspace, skills, previousPrompt, first }) {
  const operation = 'pass-' + (index + 1);
  const paths = [step.args.leftPath, step.args.rightPath];
  const observation = {
    operation, approvals: [], dispatched: [], model: [], events: [],
    turnId: null, agentStatus: null, plannerStatus: null, finalText: null, inputsAfter: [], state: null,
  };
  const approveEntered = Promise.withResolvers();
  const approveLate = Promise.withResolvers();
  const events = [];
  const stores = openStores(directory, workspace);
  let agent;
  try {
    for (const [position, path] of paths.entries()) {
      const absolute = join(workspace, path);
      await mkdir(dirname(absolute), { recursive: true });
      if (step.sources[position] === null) await rm(absolute, { force: true });
      else {
        // 内容相同时不改写文件，以便重开用例继续检查同一个已持久化的来源版本。
        const existing = await readFile(absolute).catch(error => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        if (!existing || digest(existing) !== digest(step.sources[position])) await writeFile(absolute, step.sources[position]);
      }
    }
    agent = await createAgent({
      workspace, env: {}, storage: 'local', storageDirectory: join(directory, 'session'),
      sessionId: 'research-fixture', resumeOnly: index > 0, contextChars: 32_000, timeoutMs: 5_000,
      model: scriptModel(step.action, previousPrompt, observation.model),
      rolePrompt: 'Research the named reports. Use the selected methods and report durable check results.',
      skillRoots: [{ id: 'matrix', path: skills, trusted: true }], skillSelection: [skillId],
      permissionMode: step.action === 'plan' ? 'plan' : 'manual',
      allowedTools: ['load_skill', toolName], settledToolSources: [sourceId],
      interaction: {
        async request(request, active) {
          observation.approvals.push({ kind: request.kind, digest: request.actionDigest, aborted: active.aborted,
            callId: request.actor?.callId, turnId: request.actor?.turnId, id: request.id });
          if (step.action === 'channel-failure') throw new Error('Scripted approval transport failure');
          if (step.action === 'cancel') {
            approveEntered.resolve();
            return approveLate.promise;
          }
          return { kind: 'approve', allowed: step.action !== 'deny' };
        },
      },
      toolSources: policy => {
        const workflow = new ResearchTaskWorkflow({ ...stores, research: new LocalResearchEvidence(policy, stores.evidence),
          scope: 'project', actor: 'matrix-host' });
        return [source(policy, workflow, stores.tasks, observation)];
      },
    });
    agent.subscribe(event => events.push(event));
    const prompt = fileInput + JSON.stringify({ operation, args: step.args, request: step.input.request });
    const pending = agent.prompt(prompt);
    if (step.action === 'cancel') {
      const entered = await Promise.race([approveEntered.promise.then(() => true), pending.then(() => false)]);
      if (entered) await agent.abort();
    }
    const result = await pending;
    if (step.action === 'cancel') approveLate.resolve({ kind: 'approve', allowed: true });
    observation.turnId = result.turnId;
    observation.agentStatus = result.status;
    observation.plannerStatus = agent.getTaskResult()?.status ?? null;
    observation.finalText = result.output?.text ?? null;
    observation.events = observeEvents(events);
    return { observation, prompt };
  } finally {
    approveLate.resolve({ kind: 'approve', allowed: true });
    try {
      await agent?.dispose();
    } finally {
      stores.close();
      const reopened = openStores(directory, workspace);
      try { observation.state = durable(reopened, first); }
      finally { reopened.close(); }
      observation.inputsAfter = await Promise.all(paths.map(path => readFile(join(workspace, path)).then(digest, error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      })));
    }
  }
}

export async function runResearchCase(item) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'rsh-research-matrix-')));
  const workspace = join(directory, 'project');
  const skills = join(directory, 'skills');
  const row = {
    id: item.id, family: item.family, layout: item.layout,
    steps: [], errors: [],
  };
  const recordError = error => row.errors.push({
    code: error?.code ?? 'trial-exception', message: (error?.message ?? String(error)).replaceAll(directory, '<trial>'),
  });
  try {
    await mkdir(workspace);
    await mkdir(join(skills, 'compare-method'), { recursive: true });
    await writeFile(join(workspace, 'AGENTS.md'), projectRule + '\n');
    await writeFile(join(skills, 'compare-method', 'SKILL.md'), [
      '---', 'name: compare-method', 'description: Compare reported research measurements and check citations.',
      'license: MIT', '---', '', skillRule, '',
    ].join('\n'));
    let previousPrompt = null;
    for (const [index, step] of item.steps.entries()) {
      const result = await runStep({ directory, step, index, workspace, skills, previousPrompt, first: row.steps[0]?.state });
      row.steps.push(result.observation);
      previousPrompt = result.prompt;
    }
  } catch (error) {
    recordError(error);
  } finally {
    try { await rm(directory, { force: true, recursive: true }); }
    catch (error) { recordError(error); }
  }
  return row;
}

export async function runResearchMatrix(selected = cases) {
  const rows = [];
  const slots = 4;
  for (let index = 0; index < selected.length; index += slots) {
    rows.push(...await Promise.all(selected.slice(index, index + slots).map(runResearchCase)));
  }
  // 按原始字节为本次运行的评分器、夹具及构建产物生成摘要，供归档溯源。
  const files = ['research-matrix.mjs', 'research-fixtures.mjs', 'research-score.mjs',
    '../packages/agent/dist/create-agent.js', '../packages/agent/dist/agent-session.js',
    '../packages/agent/dist/research/comparison.js', '../packages/agent/dist/research/evidence-store.js',
    '../packages/agent/dist/research/report-reader.js', '../packages/agent/dist/research/report-table.js',
    '../packages/agent/dist/tasks/research-workflow.js', '../packages/agent/dist/tasks/store.js',
    '../packages/core/dist/infrastructure/agent-loop.js', '../packages/workspace/dist/index.js'];
  const sourceDigests = Object.fromEntries(await Promise.all(files.map(async path => [
    path, digest(await readFile(new URL(path, import.meta.url))),
  ])));
  const score = scoreResearchMatrix(selected, rows);
  return { suite, model: 'offline scripted SDK ModelPort', environment: {
    node: process.version, sqlite: process.versions.sqlite, platform: process.platform, architecture: process.arch,
  }, sourceDigests, score, rows };
}

if (process.argv[1] && process.argv[1] !== '-' && import.meta.url === pathToFileURL(await realpath(process.argv[1])).href) {
  const [option, value, ...rest] = process.argv.slice(2);
  const usage = 'Usage: node evaluations/research-matrix.mjs [--case ID | --write DIRECTORY]';
  if (rest.length || (option && (!value || !['--case', '--write'].includes(option)))) throw new Error(usage);
  const selected = option === '--case' ? [...cases, ...htmlBlockRegressions].filter(item => item.id === value) : cases;
  if (!selected.length) throw new Error('Unknown research case: ' + value);
  const result = await runResearchMatrix(selected);
  const { rows, ...header } = result;
  const json = JSON.stringify(header, null, 2).slice(0, -2) + ',\n  "rows": [\n' +
    rows.map(row => '    ' + JSON.stringify(row)).join(',\n') + '\n  ]\n}\n';
  if (option === '--write') {
    await writeFile(join(value, 'research-results.json'), json);
    await writeFile(join(value, 'research-cases.md'), renderResearchCases(result, selected));
    process.stdout.write(JSON.stringify(result.score.summary, null, 2) + '\n');
  } else {
    process.stdout.write(json);
  }
  if (result.score.summary.contract.passed !== selected.length) process.exitCode = 1;
}
