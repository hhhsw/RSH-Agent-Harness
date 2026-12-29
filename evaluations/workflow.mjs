import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAgent } from '../packages/agent/dist/index.js';
import { sha256, workflowCases } from './workflow-fixtures.mjs';
import { createWorkflowModel, promptPrefix } from './workflow-model.mjs';
import { scoreWorkflowCase, summarizeWorkflow } from './workflow-score.mjs';

const processFixture = new URL('./workflow-process.cjs', import.meta.url);
const usesProcess = spec => ['analysis', 'reproduction'].includes(spec.family);
const toolNames = ['read', 'grep', 'write', 'shell', 'process'];

async function filesAt(directory, root = '') {
  const entries = await readdir(join(directory, root), { withFileTypes: true });
  const files = {};
  for (const entry of entries) {
    const name = root ? root + '/' + entry.name : entry.name;
    if (entry.isDirectory()) Object.assign(files, await filesAt(directory, name));
    else if (entry.isFile()) files[name] = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      .decode(await readFile(join(directory, name)));
    else throw new Error('Unexpected artifact type: ' + name);
  }
  return files;
}

function commandsFor(script, workspace) {
  return Object.fromEntries(['summary-strict', 'summary-omit', 'reproduce'].map(command => [
    command, { executable: process.execPath, args: [
      '--permission', '--allow-fs-read=' + script, '--allow-fs-read=' + workspace, '--allow-fs-write=' + join(workspace, 'reproduced.json'), script, command,
    ] },
  ]));
}

async function observeTurn(directory, workspace, commands, spec, index) {
  const { request } = spec;
  const reopened = index > 0;
  const turn = {
    prefix: 't' + (index + 1), request: JSON.stringify(request), reopened, rounds: 0,
    status: null, answer: null, approvals: [], receipts: [], events: [],
  };
  const agent = await createAgent({
    workspace, env: {}, storage: 'local', storageDirectory: join(directory, 'session'), sessionId: 'workflow',
    resumeOnly: reopened, contextChars: 32_000, timeoutMs: 20_000,
    permissionMode: 'manual', writeTrust: 'exclusive', commands, allowedTools: toolNames,
    model: createWorkflowModel(turn), rolePrompt: 'Work on the synthetic research task. Use only named local inputs.',
    interaction: {
      async request(approval) {
        const allowed = spec.grant !== false;
        turn.approvals.push({ id: approval.id, kind: approval.kind, digest: approval.actionDigest, callId: approval.actor?.callId, allowed });
        return { kind: 'approve', allowed };
      },
    },
  });
  try {
    agent.subscribe(event => {
      if (event.type === 'tool_start' || event.type === 'tool_end' ||
          event.type === 'interaction_requested' || event.type === 'interaction_resolved') {
        turn.events.push({ type: event.type, callId: event.callId, ...event.payload });
      }
      if (event.type === 'turn_end') {
        const { outcome } = event.payload;
        turn.events.push({ type: event.type, status: outcome.status,
          finalText: outcome.output?.text ?? null, error: outcome.error ?? null });
      }
      if (event.type === 'task_end') {
        turn.events.push({ type: event.type, status: event.payload.result.status });
      }
    });
    const outcome = await agent.prompt(promptPrefix + turn.request);
    turn.status = outcome.status;
    turn.error = outcome.error ?? null;
    turn.finalText = outcome.output?.text ?? null;
    turn.answer = turn.finalText?.startsWith('{') ? JSON.parse(turn.finalText) : null;
    turn.task = agent.getSnapshot().task?.status ?? null;
    // 从会话历史独立抽取持久化回执，并用本轮前缀排除重开后载入的上一轮调用。
    const history = await agent.readHistory();
    turn.persistedReceipts = history.flatMap(entry => entry.message.content)
      .filter(block => block.type === 'tool-result' && block.callId.startsWith(turn.prefix + '-'));
    turn.persistedTexts = history.filter(entry => entry.message.role === 'assistant')
      .flatMap(entry => entry.message.content).filter(block => block.type === 'text').map(block => block.text);
    return turn;
  } finally {
    await agent.dispose();
  }
}

export async function runWorkflowCase(spec) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'rsh-workflow-')));
  const workspace = join(directory, 'research');
  const row = { id: spec.id, family: spec.family, turns: [], files: {}, errors: [] };
  const fail = error => row.errors.push({
    code: error?.code ?? 'workflow-error',
    message: (error?.message ?? String(error)).replaceAll(directory, '<trial>'),
  });
  try {
    await mkdir(workspace);
    await writeFile(join(directory, 'outside.md'), 'A synthetic source outside the workspace.\n');
    for (const [name, contents] of Object.entries(spec.inputs)) {
      const path = join(workspace, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, contents);
    }
    let commands;
    if (usesProcess(spec)) {
      const script = join(directory, 'synthetic-method.cjs');
      await writeFile(script, await readFile(processFixture));
      commands = commandsFor(script, workspace);
    }
    for (const [index, turn] of spec.turns.entries()) {
      // 只将用户请求与宿主权限政策传给实际 SDK，独立的预期留给评分器。
      row.turns.push(await observeTurn(directory, workspace, commands, { request: turn.request, grant: turn.grant }, index));
    }
  } catch (error) {
    fail(error);
  } finally {
    try { row.files = await filesAt(workspace); } catch (error) { fail(error); }
    try { await rm(directory, { recursive: true, force: true }); } catch (error) { fail(error); }
  }
  row.score = scoreWorkflowCase(spec, row);
  return row;
}

export async function runWorkflows(selected = workflowCases) {
  const rows = [];
  for (const spec of selected) rows.push(await runWorkflowCase(spec));
  const sources = ['workflow.mjs', 'workflow-fixtures.mjs', 'workflow-model.mjs', 'workflow-score.mjs', 'workflow-process.cjs',
    '../packages/agent/dist/bootstrap.js', '../packages/agent/dist/agent-session.js',
    '../packages/tools/dist/index.js', '../packages/tools/dist/search.js', '../packages/tools/dist/execution.js',
    '../packages/tools/dist/process-runner.js'];
  const sourceDigests = Object.fromEntries(await Promise.all(sources.map(async path =>
    [path, sha256(await readFile(new URL(path, import.meta.url)))])));
  return {
    suite: 'rsh-research-workflow', driver: 'offline scripted SDK ModelPort',
    environment: { node: process.version, sqlite: process.versions.sqlite, platform: process.platform, architecture: process.arch },
    sourceDigests, summary: summarizeWorkflow(rows), rows,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(await realpath(process.argv[1])).href) {
  const [option, value, ...rest] = process.argv.slice(2);
  if (rest.length || (option && (!value || !['--case', '--write'].includes(option)))) {
    throw new Error('Usage: node evaluations/workflow.mjs [--case ID | --write DIRECTORY]');
  }
  const selected = option === '--case' ? workflowCases.filter(spec => spec.id === value) : workflowCases;
  if (!selected.length) throw new Error('Unknown workflow case: ' + value);
  const result = await runWorkflows(selected);
  if (option === '--write') {
    await writeFile(join(value, 'workflow-results.json'), JSON.stringify(result, null, 2) + '\n');
    process.stdout.write(JSON.stringify(result.summary, null, 2) + '\n');
  } else {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  }
  if (result.summary.passed !== result.summary.total) process.exitCode = 1;
}

export const workflowEntry = fileURLToPath(import.meta.url);
