import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { approvedArtifact } from './flagship-runtime.mjs';
import { flagshipCases } from './flagship-cases.mjs';

async function execute(spec) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'rsh-flagship-')));
  const workspace = join(directory, 'workspace');
  const state = { directory, workspace, id: spec.id, goal: spec.goal, plan: spec.plan,
    inputs: null, turns: [], evidence: [], memory: null, deliverable: null };
  let acceptance;
  let error;
  try {
    await mkdir(workspace);
    acceptance = await spec.run(state);
  } catch (failure) {
    error = String(failure?.message ?? failure).replaceAll(directory, '<trial>');
    acceptance = { execution: false };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  const { id, goal, plan, inputs, turns, evidence, memory, deliverable } = state;
  const row = { id, goal, plan, inputs, turns, evidence, memory, deliverable };
  acceptance.delivered = Boolean(row.deliverable && row.turns.some(turn => approvedArtifact(turn, row.deliverable)));
  return { ...row, approvals: row.turns.flatMap(turn => turn.approvals), acceptance,
    passed: Object.values(acceptance).every(Boolean), ...(error && { error }) };
}

export async function runFlagshipSuite({ caseId } = {}) {
  const selected = caseId ? flagshipCases.filter(spec => spec.id === caseId) : flagshipCases;
  if (!selected.length) throw new Error('Unknown flagship case: ' + caseId);
  const rows = [];
  for (const spec of selected) rows.push(await execute(spec));
  return { suite: 'rsh-flagship', backend: 'offline scripted SDK ModelPort', node: process.version,
    limits: '本地固定模型、真实 SDK、真实 System B 和本机 MCP。两期追踪使用宿主测试时钟，论文定位源自本地已录入目录。',
    summary: { total: rows.length, passed: rows.filter(row => row.passed).length }, rows };
}

if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--case' || !args[1])) {
    throw new Error('Usage: node evaluations/suite/flagship.mjs [--case F01]');
  }
  const result = await runFlagshipSuite({ caseId: args[1] });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (result.summary.passed !== result.summary.total) process.exitCode = 1;
}
