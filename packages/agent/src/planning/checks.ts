import { localToolIntent } from '@ah/core';
import type { CommittedToolBatch, LocalSession, StoredMessage, ToolCall, ToolResult } from '@ah/core';
import type { ExecutionToolSource } from '@ah/tools';
import type { CheckResult, PlanCheck, ToolEvidence } from './types';

export function callKey(callNodeId: string, callId: string): string {
  return JSON.stringify([callNodeId, callId]);
}

// 从当前问题的历史边界恢复调用和已提交回执；未证实的结果明确作为未知保存到恢复视图。
export async function restoreToolBatches(
  session: Pick<LocalSession, 'toolReceipt'>,
  history: readonly StoredMessage[],
): Promise<CommittedToolBatch[]> {
  let start = history.length - 1;
  while (start >= 0 && (history[start].message.role !== 'user' || history[start].inputKind === 'steering')) start--;
  if (start < 0) return [];
  const pending = new Map<string, { call: ToolCall; nodeId: string }>();
  const batches: CommittedToolBatch[] = [];
  const record = (call: ToolCall, result: ToolResult, nodeId: string, callNodeId: string) => {
    batches.push({ round: 0, nodeId, callNodeId, calls: [call], results: [result] });
  };
  for (const { nodeId, message } of history.slice(start + 1)) {
    for (const block of message.content) {
      if (message.role === 'assistant' && block.type === 'tool-call') {
        pending.set(block.callId, { call: block, nodeId });
      } else if (message.role === 'tool' && block.type === 'tool-result') {
        const prior = pending.get(block.callId);
        if (!prior) continue;
        record(prior.call, block, nodeId, prior.nodeId);
        pending.delete(block.callId);
      }
    }
  }
  for (const { call, nodeId } of pending.values()) {
    const receipt = await session.toolReceipt(localToolIntent(call, nodeId));
    if (receipt?.status === 'completed') record(call, receipt.result, nodeId, nodeId);
    else record(call, { callId: call.callId, ok: false, error: {
      code: 'TOOL_OUTCOME_UNKNOWN', message: 'No verified result was committed for the interrupted call.',
    } }, nodeId, nodeId);
  }
  return batches;
}

export function toolEvidence(batches: readonly CommittedToolBatch[]): ToolEvidence[] {
  return batches.flatMap(batch => batch.calls.map((call, index) => ({
    call, result: batch.results[index], nodeId: batch.nodeId, callNodeId: batch.callNodeId,
  })).filter(entry => entry.result?.callId === entry.call.callId));
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
}

export function normalizedTestCwd(value: unknown): string | undefined {
  if (value === undefined) return '.';
  if (typeof value !== 'string' || !value || value.length > 4096 || value.startsWith('/')
    || value.includes('\\') || /^[a-z]:/iu.test(value)) return;
  const parts = value.split('/');
  if (parts.includes('..')) return;
  return parts.filter(part => part && part !== '.').join('/') || '.';
}

export function testInvocation(call: ToolCall): { command: string; cwd: string | undefined } | undefined {
  if (call.name !== 'shell') return;
  const command = field(call.arguments, 'command');
  const cwd = normalizedTestCwd(field(call.arguments, 'cwd'));
  if (typeof command === 'string') return { command, cwd };
}

function testCount(stdout: string, label: string): number | undefined {
  const figures = [...stdout.matchAll(new RegExp('^(?:#|ℹ) ' + label + ' ([0-9]+)\\r?$', 'gm'))];
  if (figures.length !== 1) return undefined;
  const count = Number(figures[0][1]);
  return Number.isSafeInteger(count) ? count : undefined;
}

// 验收使用最近一次匹配命令及目录的真实回执。恢复前或工作区变更前的测试只提供追溯线索。
export async function checkTest(
  check: PlanCheck, evidence: readonly ToolEvidence[], changedCalls: ReadonlySet<string>, restoredCount: number,
  execution: Pick<ExecutionToolSource, 'inspectCommand' | 'testResult'>, signal: AbortSignal,
): Promise<CheckResult> {
  const base = { id: check.id, required: check.required };
  const cwd = check.cwd ?? '.';
  const index = evidence.map(item => {
    const invocation = testInvocation(item.call);
    return invocation?.command === check.command && invocation.cwd === cwd;
  }).lastIndexOf(true);
  if (index < 0) return { ...base, status: 'unknown', observation: 'No matching test command ran', refs: [] };
  const selected = evidence[index];
  const refs = [selected.nodeId, selected.call.callId];
  if (evidence.slice(index + 1).some(item => changedCalls.has(callKey(item.callNodeId, item.call.callId)))) {
    return { ...base, status: 'unknown', observation: 'Workspace changed after the last test run', refs };
  }
  if (index < restoredCount) {
    return { ...base, status: 'unknown', observation: 'The last test ran before recovery. Run it again against the current workspace', refs };
  }
  const result = selected.result;
  if (!result.ok || field(result.value, 'status') !== 'exited') {
    return { ...base, status: 'unknown', observation: 'The selected test command did not exit normally', refs };
  }
  const binding = await execution.inspectCommand(check.command, cwd, signal).catch(() => undefined);
  signal.throwIfAborted();
  if (!binding || field(result.value, 'command') !== check.command || field(result.value, 'cwd') !== binding.cwd
    || field(result.value, 'directoryIdentity') !== binding.directoryIdentity
    || field(result.value, 'commandIdentity') !== binding.commandIdentity) {
    return { ...base, status: 'unknown', observation: 'The command or working directory no longer matches the test receipt', refs };
  }
  const status = field(result.value, 'exitCode');
  if (typeof status === 'number' && status !== 0) {
    return { ...base, status: 'failed', observation: 'Test command exited with code ' + status, refs };
  }
  if (status === 0 && execution.testResult(check.command) === 'exit-code') {
    return { ...base, status: 'passed', observation: 'Registered test command exited with code 0', refs };
  }
  // 常规 Node 测试须有完整汇总和非零用例，失败、取消、跳过和待办计数均须为零。
  const stdout = field(result.value, 'stdout');
  const text = field(stdout, 'text');
  if (status !== 0 || typeof text !== 'string' || field(stdout, 'truncated') !== false) {
    return { ...base, status: 'unknown', observation: 'The test run lacks a complete test summary', refs };
  }
  const tests = testCount(text, 'tests');
  const pass = testCount(text, 'pass');
  const remaining = ['fail', 'cancelled', 'skipped', 'todo'].map(label => testCount(text, label));
  if (tests === undefined || tests === 0 || pass !== tests || remaining.some(count => count !== 0)) {
    return { ...base, status: 'unknown', observation: 'Test counts are missing, inconsistent, or include skipped or unfinished tests', refs };
  }
  return { ...base, status: 'passed', observation: tests + ' tests passed with none omitted', refs };
}
