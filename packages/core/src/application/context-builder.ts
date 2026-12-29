import { HarnessError } from '../domain/errors';
import type { AgentMessage, ContentBlock } from '../domain/messages';
import type { StoredMessage, TemporaryMaterial } from '../domain/ports';
import { DEFAULT_CONTEXT_BUDGET } from '../domain/context';
import type { BuiltContext, ContextBuildInput, ContextBuilderPort } from '../domain/context';

export { DEFAULT_CONTEXT_BUDGET };
export type { BuiltContext, ContextBudget, ContextBuildInput } from '../domain/context';

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '[unserializable]';
  }
}

function blockLength(block: ContentBlock): number {
  switch (block.type) {
    case 'text':
      return block.text.length;
    case 'tool-call':
      return block.callId.length + block.name.length + safeJson(block.arguments).length;
    case 'tool-result':
      return block.callId.length + safeJson(block.ok ? block.value : block.error).length;
  }
}

export function messageLength(message: AgentMessage): number {
  return message.role.length + message.content.reduce((total, block) => total + blockLength(block), 0);
}

export function messagesLength(messages: readonly AgentMessage[]): number {
  return messages.reduce((total, message) => total + messageLength(message), 0);
}

// 按用户提问划分历史，必要时把引导输入归到原回合，保持该回合的工具交换完整。
export function groupTurns(history: readonly StoredMessage[], groupSteering = false): StoredMessage[][] {
  const groups: StoredMessage[][] = [];
  for (const stored of history) {
    if (groups.length === 0 || stored.message.role === 'user' && (!groupSteering || stored.inputKind !== 'steering')) {
      groups.push([]);
    }
    groups[groups.length - 1].push(stored);
  }
  return groups;
}

export function systemMessage(rolePrompt: string): AgentMessage {
  return { role: 'system', content: [{ type: 'text', text: rolePrompt }] };
}

export function temporaryMessage(
  materials: readonly TemporaryMaterial[] | undefined,
): AgentMessage | undefined {
  if (!materials || materials.length === 0) return undefined;
  const text = [
    '以下为临时参考材料，仅用于本轮回答，不是用户的新问题。',
    ...materials.map(material => `[source: ${material.id}]\n${material.text}`),
  ].join('\n\n');
  return { role: 'user', content: [{ type: 'text', text }] };
}

export function assertContextBudget(budget: ContextBuildInput['budget']): number {
  const { maxChars, reservedOutputChars } = budget;
  if (
    !Number.isFinite(maxChars)
    || !Number.isFinite(reservedOutputChars)
    || maxChars <= reservedOutputChars
  ) {
    throw new HarnessError('CONTEXT_OVERFLOW', 'context budget leaves no room for output');
  }
  return maxChars - reservedOutputChars;
}

// 最近历史以完整回合裁剪，并优先为角色提示和最新回合留出空间。
export function buildContext(input: ContextBuildInput): BuiltContext {
  const available = assertContextBudget(input.budget);
  const system = systemMessage(input.rolePrompt);
  let temporary = temporaryMessage(input.temporaryMaterials);
  let groups = groupTurns(input.history, input.groupSteering);

  const length = () =>
    messageLength(system)
    + messagesLength(groups.flat().map(stored => stored.message))
    + (temporary ? messageLength(temporary) : 0);

  if (temporary && length() > available) {
    temporary = undefined;
  }
  while (length() > available && groups.length > 1) {
    groups = groups.slice(1);
  }

  const selected = groups.flat();
  if (length() > available) {
    throw new HarnessError(
      'CONTEXT_OVERFLOW',
      `context requires ${length()} characters but only ${available} are available`,
    );
  }

  return {
    messages: [
      system,
      ...selected.map(stored => stored.message),
      ...(temporary ? [temporary] : []),
    ],
    selectedNodeIds: selected.map(stored => stored.nodeId),
  };
}

export const recentContextBuilder: ContextBuilderPort = {
  build: async input => buildContext(input),
};

export const completeContextBuilder: ContextBuilderPort = {
  allowLossyReduction: false,
  async build(input) {
    const messages = [systemMessage(input.rolePrompt), ...input.history.map(stored => stored.message)];
    const temporary = temporaryMessage(input.temporaryMaterials);
    if (temporary) messages.push(temporary);
    if (messagesLength(messages) > assertContextBudget(input.budget)) {
      throw new HarnessError('CONTEXT_OVERFLOW', 'complete context exceeds the local character budget');
    }
    return { messages, selectedNodeIds: input.history.map(stored => stored.nodeId) };
  },
};
