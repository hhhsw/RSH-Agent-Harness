import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { ToolExecutionError } from '@ah/core';
import { createAgent } from '../../packages/agent/dist/index.js';
import { createResearchCases } from './research-cases.mjs';
import { researchOperations } from './research-operations.mjs';

const execFileAsync = promisify(execFile);
const catalogURL = new URL('papers.json', import.meta.url);
const inputPath = 'material.json';
const outputPath = 'deliverable.json';
const promptPrefix = '科研任务\n';
const variants = ['normal', 'abnormal', 'evolution'];
const pack = input => JSON.stringify(input, null, 2) + '\n';
const hash = content => createHash('sha256').update(content).digest('hex');

export async function readResearchCatalog() {
  const raw = await readFile(catalogURL);
  const papers = JSON.parse(raw).slice(0, 3);
  if (papers.length !== 3 || new Set(papers.map(p => p.id)).size !== 3 ||
    papers.some(p => !p.id || !p.title || !p.url || !/^[a-f0-9]{64}$/u.test(p.sha256) ||
      !Number.isFinite(p.value) || !p.setting || !Number.isInteger(p.page) || p.table === undefined)) {
    throw new Error('Invalid three-paper evidence catalog');
  }
  return { papers, digest: hash(raw) };
}

function researchToolSource() {
  return {
    id: 'evaluation.research', version: '1', permission: () => 'read-only',
    async list() {
      return [{
        name: 'research_compute', description: 'Run the requested deterministic research operation on a read material.',
        parameters: {
          type: 'object', additionalProperties: false, required: ['operation', 'material', 'attempt'],
          properties: { operation: { type: 'string' }, material: { type: 'string' }, attempt: { type: 'integer' },
            previous: { type: 'string' } },
        },
        async execute({ operation, material, attempt, previous }) {
          if (!Object.hasOwn(researchOperations, operation)) throw new ToolExecutionError('RESEARCH_OPERATION', 'Unknown operation');
          return researchOperations[operation](JSON.parse(material), attempt, previous ? JSON.parse(previous) : undefined);
        },
      }];
    },
    async dispose() {},
  };
}

const read = path => ({ name: 'read', args: { path } });
const write = (path, content) => ({ name: 'write', args: { path, content } });

function* researchFlow(request, previous) {
  const input = yield read(request.input);
  if (!input.ok) return { status: 'blocked', reason: input.error.code };
  const { lines, sha256, path } = input.value;
  if (lines.some(line => line.truncated) || input.value.truncated) throw new Error('Incomplete material read');
  const material = lines.map(line => line.text).join('\n');
  const evidence = { path, sha256, lines: [lines[0].number, lines.at(-1).number] };
  const compute = { operation: request.operation, material, attempt: 1 };
  if (request.operation === 'resume-protocol' && previous?.data?.registered) compute.previous = JSON.stringify(previous);
  let calculated = yield { name: 'research_compute', args: compute };
  if (!calculated.ok && calculated.error.code === 'RESEARCH_TRANSIENT') {
    calculated = yield { name: 'research_compute', args: { ...compute, attempt: 2 } };
  }
  if (!calculated.ok) return { status: 'blocked', reason: calculated.error.code };
  const delivery = { ...calculated.value, evidence };
  if (typeof delivery.data?.script === 'string') {
    const program = yield write(request.script, delivery.data.script + '\n');
    if (!program.ok || program.value.status !== 'completed') throw new Error('Script failed to commit');
    delivery.script = { path: request.script, sha256: program.value.changes[0].afterSha256 };
  }
  const saved = yield write(request.output, pack(delivery));
  if (!saved.ok || saved.value.status !== 'completed') throw new Error('Delivery failed to commit');
  const artifact = yield read(request.output);
  if (!artifact.ok || artifact.value.sha256 !== saved.value.changes[0].afterSha256) throw new Error('Delivery readback mismatch');
  return { ...delivery, artifact: { path: request.output, sha256: artifact.value.sha256 } };
}

// 模型唯一输入是 SDK 的请求、会话历史和回执。固定模型与独立评分器之间没有传递预期。
function port(prefix) {
  let flow;
  let call;
  let calls = 0;
  return {
    async complete({ messages }) {
      let next;
      if (!flow) {
        const current = messages.findLast(message => message.role === 'user')?.content.find(part => part.type === 'text');
        if (!current?.text.startsWith(promptPrefix)) throw new Error('Missing research task request');
        const request = JSON.parse(current.text.slice(promptPrefix.length));
        const latest = messages.findLast(message => message.role === 'assistant' &&
          message.content.some(part => part.type === 'text' && part.text.startsWith('{')));
        const previous = latest ? JSON.parse(latest.content.find(part => part.type === 'text').text) : undefined;
        flow = researchFlow(request, previous);
        next = flow.next();
      } else {
        const block = messages.flatMap(message => message.content).findLast(part => part.type === 'tool-result' && part.callId === call);
        if (!block) throw new Error('Tool result missing from context: ' + call);
        next = flow.next(block);
      }
      if (next.done) return { finishReason: 'stop', text: JSON.stringify(next.value) };
      const { name, args } = next.value;
      call = prefix + '-' + ++calls;
      return { finishReason: 'tool-calls', calls: [{ callId: call, name, arguments: args }] };
    },
  };
}

function receiptOf(turn, name, path) {
  return turn.receipts.find(receipt => receipt.name === name && receipt.ok &&
    (!path || receipt.value.path === path || receipt.value.changes?.some(change => change.path === path)));
}

function matchedTrace(turn) {
  const receipts = new Map(turn.receipts.map(receipt => [receipt.callId, receipt]));
  if (receipts.size !== turn.receipts.length) return false;
  for (const type of ['tool_start', 'tool_end']) {
    const events = turn.events.filter(event => event.type === type);
    if (events.length !== receipts.size || new Set(events.map(event => event.callId)).size !== receipts.size) return false;
    if (!events.every(event => {
      const receipt = receipts.get(event.callId);
      return receipt && receipt.name === event.payload.name && (type === 'tool_start' ||
        (receipt.ok === event.payload.ok && receipt.error?.code === event.payload.code));
    })) return false;
  }
  return true;
}

function committedFile(turn, receipt, path, sha256) {
  return Boolean(receipt && receipt.value.tool === 'write' && receipt.value.status === 'completed' &&
    receipt.value.changes.some(change => change.path === path && change.afterSha256 === sha256) &&
    turn.events.some(event => event.type === 'tool_receipt' && event.callId === receipt.callId &&
      isDeepStrictEqual(event.payload, receipt.value)));
}

function approvedWrite(turn, receipt) {
  if (!receipt) return false;
  const requests = turn.events.filter(event => event.type === 'interaction_requested' && event.callId === receipt.callId);
  const decisions = turn.events.filter(event => event.type === 'interaction_resolved' && event.callId === receipt.callId);
  const approvals = turn.approvals.filter(approval => approval.callId === receipt.callId);
  const [request] = requests;
  const [decision] = decisions;
  const [approval] = approvals;
  return requests.length === 1 && decisions.length === 1 && approvals.length === 1 &&
    approval.kind === 'approve' && approval.allowed === true && /^[a-f0-9]{64}$/u.test(approval.actionDigest ?? '') &&
    request.payload.id === approval.id && request.payload.kind === approval.kind &&
    decision.payload.id === approval.id && decision.payload.outcome === 'approved' &&
    turn.events.indexOf(request) < turn.events.indexOf(decision);
}

export function scoreResearchTurn(step, turn, { operation, recovered = false } = {}) {
  const answer = turn.answer ?? {};
  const { artifact, evidence, script, ...actual } = answer;
  const readSource = receiptOf(turn, 'read', inputPath);
  const compute = receiptOf(turn, 'research_compute');
  const committed = receiptOf(turn, 'write', outputPath);
  const readBack = receiptOf(turn, 'read', outputPath);
  const attempts = turn.receipts.filter(r => r.name === 'research_compute');
  const plannedRetry = operation === 'retry-diagnosed' && step.input.failure === 'temporary';
  const inputSha256 = hash(pack(step.input));
  const expectedProgram = typeof step.expected.data?.script === 'string';
  const scriptPath = turn.request?.script;
  const scriptReceipt = scriptPath && receiptOf(turn, 'write', scriptPath);
  return {
    completion: turn.status === 'completed' && !turn.error,
    expected: isDeepStrictEqual(actual, step.expected),
    toolResult: isDeepStrictEqual(compute?.value, step.expected),
    inputEvidence: Boolean(readSource && evidence && readSource.value.sha256 === inputSha256 &&
      isDeepStrictEqual(evidence, { path: inputPath, sha256: inputSha256, lines: [1, readSource.value.lines.at(-1)?.number] })),
    persistedOutput: Boolean(artifact?.path === outputPath && turn.artifact?.path === outputPath &&
      artifact.sha256 === turn.artifact.sha256 && artifact.sha256 === hash(pack(turn.artifact.content)) &&
      committedFile(turn, committed, outputPath, artifact.sha256) && readBack?.value.sha256 === artifact.sha256 &&
      isDeepStrictEqual(turn.artifact.content, { ...actual, evidence, ...(script && { script }) })),
    trace: matchedTrace(turn),
    approval: approvedWrite(turn, committed) && (!expectedProgram || approvedWrite(turn, scriptReceipt)),
    recovery: !recovered || (turn.reopened && turn.priorAnswerSeen),
    retries: attempts.length === (plannedRetry ? 2 : 1) && (!plannedRetry || attempts[0].error?.code === 'RESEARCH_TRANSIENT'),
    executable: expectedProgram ? Boolean(scriptPath && script?.path === scriptPath && turn.program?.path === scriptPath &&
      turn.program.sha256 === script.sha256 && script.sha256 === hash(step.expected.data.script + '\n') &&
      turn.program.sample === step.expected.data.sample && committedFile(turn, scriptReceipt, scriptPath, script.sha256))
      : !script && !turn.program,
  };
}

async function runProgram(workspace, input, operation, scriptPath) {
  const filename = join(workspace, scriptPath);
  const moduleURL = pathToFileURL(filename);
  const args = operation === 'write-script' ? [input.values] : input.test;
  const launcher = 'const { default: run } = await import(process.argv[1]);' +
    'console.log(JSON.stringify(run(...JSON.parse(process.argv[2]))));';
  const { stdout } = await execFileAsync(process.execPath,
    ['--permission', '--allow-fs-read=' + filename, '--input-type=module', '-e', launcher, moduleURL.href, JSON.stringify(args)],
    { timeout: 2_000, env: {} });
  return { path: scriptPath, sha256: hash(await readFile(filename)), sample: JSON.parse(stdout) };
}

async function observe(directory, workspace, spec, step, index, prior) {
  const content = pack(step.input);
  await writeFile(join(workspace, inputPath), content);
  const reopened = index > 0;
  const prefix = 't' + (index + 1);
  const scriptPath = 'analysis-' + prefix + '.mjs';
  const approvals = [];
  const events = [];
  const agent = await createAgent({
    workspace, env: {}, model: port(prefix), storage: 'local', storageDirectory: join(directory, 'session'),
    resumeOnly: reopened, sessionId: 'research-suite', allowedTools: ['read', 'write', 'research_compute'],
    timeoutMs: 6_000, contextChars: 50_000, writeTrust: 'exclusive', permissionMode: 'manual',
    toolSources: () => [researchToolSource()],
    rolePrompt: 'Work from the named local research material. Read the source and write a checkable deliverable.',
    interaction: { async request({ kind, actionDigest, actor, id }) {
      approvals.push({ kind, actionDigest, callId: actor?.callId, id, allowed: true });
      return { kind: 'approve', allowed: true };
    } },
  });
  try {
    agent.subscribe(event => {
      if (['tool_start', 'tool_end', 'tool_receipt', 'interaction_requested', 'interaction_resolved'].includes(event.type)) {
        events.push({ type: event.type, callId: event.callId, payload: event.payload });
      }
    });
    const request = { objective: spec.title, operation: spec.operation, input: inputPath, output: outputPath, script: scriptPath };
    const outcome = await agent.prompt(promptPrefix + JSON.stringify(request));
    const text = outcome.output?.text;
    const answer = text?.startsWith('{') ? JSON.parse(text) : null;
    const history = await agent.readHistory();
    const blocks = history.flatMap(entry => entry.message.content).filter(block => block.callId?.startsWith(prefix + '-'));
    const names = new Map(blocks.filter(block => block.type === 'tool-call').map(block => [block.callId, block.name]));
    const receipts = blocks.filter(block => block.type === 'tool-result').map(block => ({ ...block, name: names.get(block.callId) }));
    const priorAnswerSeen = Boolean(prior && history.filter(node => node.message.role === 'assistant')
      .flatMap(node => node.message.content).some(block => block.type === 'text' && block.text === JSON.stringify(prior.answer)));
    let artifact = null;
    if (answer?.artifact) {
      const file = await readFile(join(workspace, outputPath));
      artifact = { path: outputPath, sha256: hash(file), content: JSON.parse(file) };
    }
    const program = answer?.script ? await runProgram(workspace, step.input, spec.operation, scriptPath) : null;
    const turn = { request, status: outcome.status, error: outcome.error ?? null, answer, artifact, program,
      receipts, events, approvals, reopened, priorAnswerSeen,
      material: { path: inputPath, sha256: hash(content), input: step.input } };
    turn.checks = scoreResearchTurn(step, turn, { operation: spec.operation, recovered: reopened });
    return turn;
  } finally {
    await agent.dispose();
  }
}

async function runVariant(spec, variant, papers) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'rsh-research-suite-')));
  const workspace = join(directory, 'workspace');
  const sources = papers.filter(p => spec.paperIds?.includes(p.id));
  const row = { id: spec.id, title: spec.title, operation: spec.operation, variant, sources,
    boundary: spec.boundary ?? (sources.length
      ? '论文目录保留原文定位及摘要。场景标签、编辑和其他任务刺激为合成数据。'
      : '合成输入和确定性局部验收。'), turns: [] };
  try {
    await mkdir(workspace);
    const first = spec.preparation?.[variant] ?? (variant === 'evolution' && !spec.preparation ? spec.normal : null);
    if (first) row.turns.push(await observe(directory, workspace, spec, first, 0));
    row.turns.push(await observe(directory, workspace, spec, spec[variant], row.turns.length, row.turns.at(-1)));
    row.checks = {
      turns: row.turns.every(turn => Object.values(turn.checks).every(Boolean)),
      changed: variant !== 'evolution' || (row.turns.length === 2 &&
        row.turns[0].material.sha256 !== row.turns[1].material.sha256 &&
        row.turns[0].artifact?.sha256 !== row.turns[1].artifact?.sha256),
    };
  } catch (error) {
    row.error = String(error?.message ?? error).replaceAll(directory, '<trial>');
    row.checks = { execution: false };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  row.passed = Object.values(row.checks).every(Boolean);
  return row;
}

export async function runResearchSuite({ caseId } = {}) {
  const { papers, digest } = await readResearchCatalog();
  const authored = createResearchCases(papers);
  const selected = caseId ? authored.filter(spec => spec.id === caseId) : authored;
  if (!selected.length) throw new Error('Unknown research case: ' + caseId);
  const rows = [];
  const trials = selected.flatMap(spec => variants.map(variant => ({ spec, variant })));
  // 固定并发上限，每条轨迹的 SQLite 会话和工作区独立，按题号保留输出顺序。
  for (let i = 0; i < trials.length; i += 6) {
    rows.push(...await Promise.all(trials.slice(i, i + 6).map(({ spec, variant }) => runVariant(spec, variant, papers))));
  }
  const summary = { cases: selected.length, total: rows.length, passed: rows.filter(row => row.passed).length,
    byVariant: Object.fromEntries(variants.map(variant => [variant, {
      total: rows.filter(row => row.variant === variant).length,
      passed: rows.filter(row => row.variant === variant && row.passed).length,
    }])) };
  return { suite: 'rsh-research-suite', backend: 'offline SDK with scripted ModelPort', sdk: '@ah/agent@0.2.0 (MIT)',
    environment: { node: process.version, platform: process.platform }, paperCatalogSha256: digest,
    limits: '确定性脚本评估工具路径、状态和交付，可检查论文目录中的已录入读数。无联网模型调用、PDF 重新抽取或整篇复现。',
    summary, rows };
}

if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--case' || !args[1])) {
    throw new Error('Usage: node evaluations/suite/research.mjs [--case R01A]');
  }
  const result = await runResearchSuite({ caseId: args[1] });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (result.summary.passed !== result.summary.total) process.exitCode = 1;
}
