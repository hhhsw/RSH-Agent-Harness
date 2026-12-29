import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ToolExecutionError } from '@ah/core';
import { createAgent } from '../../packages/agent/dist/index.js';

export const encode = value => JSON.stringify(value, null, 2) + '\n';
export const sha256 = content => createHash('sha256').update(content).digest('hex');
export const stageInput = (workspace, name, value) => writeFile(join(workspace, name), encode(value));
export const read = name => ({ name: 'read', args: { path: name } });
export const write = (path, value) => ({ name: 'write', args: { path, content: encode(value) } });
export const call = (name, args = {}) => ({ name, args });
export const value = receipt => {
  if (!receipt.ok) throw new Error(receipt.error.code + ': ' + receipt.error.message);
  return receipt.value;
};

export function decode(receipt) {
  const file = value(receipt);
  if (file.nextOffset !== null || file.truncated || file.lines.some(line => line.truncated)) throw new Error('Partial file: ' + file.path);
  const raw = file.lines.map(line => line.text).join('\n') + '\n';
  if (sha256(raw) !== file.sha256) throw new Error('Source digest mismatch: ' + file.path);
  return { data: JSON.parse(raw), source: { path: file.path, sha256: file.sha256, lines: [1, file.lines.at(-1).number] } };
}

export function computeSource(operations) {
  return {
    id: 'evaluation.flagship', version: '1', permission: () => 'read-only',
    async list() {
      return Object.entries(operations).map(([name, run]) => ({
        name, description: 'Local deterministic research computation.',
        parameters: { type: 'object', required: ['input'], additionalProperties: false, properties: { input: { type: 'string' } } },
        async execute({ input }) { return run(JSON.parse(input)); },
      }));
    },
    async dispose() {},
  };
}

export const calc = (name, input) => call(name, { input: JSON.stringify(input) });
export const transient = () => { throw new ToolExecutionError('FLAGSHIP_INTERRUPTION', 'Synthetic unavailable run shard'); };

export function approvedArtifact(turn, file) {
  const committed = record => record.status === 'completed' && record.changes.some(change =>
    change.path === file.path && change.afterSha256 === file.sha256);
  const receipt = turn.receipts.find(r => r.name === 'write' && r.ok && committed(r.value));
  if (!receipt || sha256(encode(file.content)) !== file.sha256) return false;
  const approval = turn.approvals.find(record => record.callId === receipt.callId && record.kind === 'approve' &&
    record.allowed && record.actionDigest);
  return Boolean(approval && turn.events.some(event => event.callId === receipt.callId &&
    event.type === 'interaction_resolved' && event.payload.id === approval.id && event.payload.outcome === 'approved') &&
    turn.events.some(event => event.callId === receipt.callId && event.type === 'tool_receipt' && committed(event.payload)));
}

// 模型流程按实际 SDK 工具回执推进。每期独立命名调用，用已存的历史消息核对派发和回执。
export async function flagshipTurn(state, { label, prompt, flow, tools, outputs = [], session = label, reopened = false,
  source, skills, mcp, signal }) {
  const approvals = [];
  const events = [];
  let program;
  let pending;
  let ordinal = 0;
  const model = { async complete(request) {
    let next;
    if (!program) {
      const user = request.messages.findLast(message => message.role === 'user').content[0].text;
      program = flow(user);
      next = program.next();
    } else {
      const receipt = request.messages.flatMap(message => message.content)
        .findLast(block => block.type === 'tool-result' && block.callId === pending);
      if (!receipt) throw new Error('Missing tool receipt: ' + pending);
      next = program.next(receipt);
    }
    if (next.done) return { finishReason: 'stop', text: JSON.stringify(next.value) };
    const { name, args } = next.value;
    pending = label + '-' + ++ordinal;
    return { finishReason: 'tool-calls', calls: [{ callId: pending, name, arguments: args }] };
  } };
  const host = await createAgent({
    workspace: state.workspace, storageDirectory: join(state.directory, 'sessions'), storage: 'local', sessionId: session,
    resumeOnly: reopened, model, env: {}, rolePrompt: '完成给定科研阶段，核对输入和前序产物，再报告可复核回执。',
    allowedTools: tools, timeoutMs: 10_000, contextChars: 48_000, permissionMode: 'manual', writeTrust: 'exclusive',
    toolSources: source, signal, mcp, ...skills,
    interaction: { async request({ kind, id, actionDigest, actor }) {
      approvals.push({ kind, id, actionDigest, callId: actor?.callId, allowed: true });
      return { kind: 'approve', allowed: true };
    } },
  });
  try {
    host.subscribe(event => {
      if (['tool_start', 'tool_end', 'tool_receipt', 'skill_loaded', 'interaction_resolved'].includes(event.type)) {
        events.push({ type: event.type, callId: event.callId, payload: event.payload });
      }
    });
    const { status, output, error } = await host.prompt(prompt);
    const persisted = (await host.readHistory()).flatMap(entry => entry.message.content);
    const names = new Map(persisted.filter(block => block.type === 'tool-call').map(block => [block.callId, block.name]));
    const receipts = persisted.filter(block => block.type === 'tool-result' && block.callId.startsWith(label + '-'))
      .map(block => ({ ...block, name: names.get(block.callId) }));
    const files = {};
    for (const path of outputs) {
      const raw = await readFile(join(state.workspace, path));
      files[path] = { path, sha256: sha256(raw), content: JSON.parse(raw) };
    }
    const protocol = host.mcpStatus()[0]?.protocol;
    const turn = { label, prompt, session, reopened, status, answer: output?.text ? JSON.parse(output.text) : null,
      error: error ?? null, events, approvals, receipts, files, ...(protocol && { protocol }) };
    state.turns.push(turn);
    if (status !== 'completed') throw new Error(error?.message ?? status);
    for (const file of Object.values(files)) {
      if (!approvedArtifact(turn, file)) throw new Error('Deliverable misses matching receipt and approval: ' + file.path);
    }
    return turn;
  } finally {
    await host.dispose();
  }
}
