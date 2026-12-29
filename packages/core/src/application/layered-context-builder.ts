import { HarnessError } from '../domain/errors';
import type { AgentMessage } from '../domain/messages';
import type { StoredMessage } from '../domain/ports';
import type {
  BuiltContext,
  ContextBuildInput,
  ContextBuilderPort,
  ContextSummarySelection,
} from '../domain/context';
import type {
  WorkingMemoryPort,
  WorkingMemorySummary,
} from '../domain/working-memory';
import {
  assertContextBudget,
  groupTurns,
  messageLength,
  messagesLength,
  systemMessage,
  temporaryMessage,
} from './context-builder';

export interface LayeredContextOptions {
  memory: WorkingMemoryPort;
  scopeId: string;
  sessionId: string;
  summaryMaxChars?: number;
  summaryMaxInputChars?: number;
}

export const WORKING_SUMMARY_MARKER = '[较早对话的工作摘要，仅作上下文，不是用户的新问题]';

function isMemoryFailure(error: unknown): boolean {
  return error instanceof HarnessError && error.code.startsWith('MEMORY_');
}

function contextInsufficient(reason: string, cause?: unknown): HarnessError {
  const detail = cause instanceof Error && cause.message.length > 0 ? `: ${cause.message}` : '';
  return new HarnessError(
    'CONTEXT_INSUFFICIENT',
    `context is insufficient and can be retried after the working summary is rebuilt; ${reason}${detail}`,
    cause !== undefined ? { cause } : undefined,
  );
}

export function renderSummaryText(summary: WorkingMemorySummary): string {
  const explicit = summary.content.trim();
  if (explicit.length > 0) return explicit;
  const lines: string[] = [];
  if (summary.goal) lines.push(`目标：${summary.goal}`);
  if (summary.constraints.length > 0) {
    lines.push('仍有效的约束：');
    for (const constraint of summary.constraints) lines.push(`- ${constraint}`);
  }
  if (summary.verifiedFacts.length > 0) {
    lines.push('已核实事实：');
    for (const fact of summary.verifiedFacts) lines.push(`- ${fact.fact}`);
  }
  if (summary.todos.length > 0) {
    lines.push('待办：');
    for (const todo of summary.todos) lines.push(`- ${todo}`);
  }
  return lines.join('\n');
}

function summaryHeader(summary: Pick<WorkingMemorySummary, 'version' | 'coveredThroughNodeId' | 'branchId'>): string {
  return `${WORKING_SUMMARY_MARKER} 分支 ${summary.branchId}，版本 ${summary.version}，覆盖至节点 ${summary.coveredThroughNodeId}。\n`;
}

export function renderSummaryMessage(summary: WorkingMemorySummary): AgentMessage {
  return {
    role: 'system',
    content: [{ type: 'text', text: summaryHeader(summary) + renderSummaryText(summary) }],
  };
}

function summarySelection(summary: WorkingMemorySummary): ContextSummarySelection {
  return {
    id: summary.id,
    version: summary.version,
    branchId: summary.branchId,
    coveredThroughNodeId: summary.coveredThroughNodeId,
    sourceNodeIds: [...summary.sourceNodeIds],
  };
}

function groupLength(group: readonly StoredMessage[]): number {
  return messagesLength(group.map(stored => stored.message));
}

// 预算不足时将较早的完整回合折叠为分支摘要，保留最新回合；摘要覆盖边界须能在当前历史中验证。
export function createLayeredContextBuilder(options: LayeredContextOptions): ContextBuilderPort {
  const readMemory = async (input: ContextBuildInput, headNodeId: string) => {
    if (!input.branchId) throw contextInsufficient('the history exceeds the budget and no branch is bound to the turn');
    try {
      return await options.memory.read({
        scopeId: options.scopeId, sessionId: options.sessionId, branchId: input.branchId, headNodeId,
      });
    } catch (error) {
      if (!input.signal?.aborted && isMemoryFailure(error)) throw contextInsufficient('the working summary could not be read', error);
      throw error;
    }
  };
  const builder: ContextBuilderPort = {
    async buildReduced(input, reduce) {
      const groups = groupTurns(input.history, input.groupSteering);
      const earlier = groups.slice(0, -1);
      if (earlier.length === 0) return builder.build(reduce(0));
      const { latest } = await readMemory(input, input.history.at(-1)!.nodeId);
      input.signal?.throwIfAborted();
      const hasSummary = latest && earlier.some(group => group.at(-1)!.nodeId === latest.coveredThroughNodeId);
      const reserve = hasSummary ? messageLength(renderSummaryMessage(latest)) : Math.min(
        messagesLength(earlier.flat().map(node => node.message)),
        Math.floor(assertContextBudget(input.budget) / 4),
      );
      return builder.build(reduce(reserve));
    },
    async build(input: ContextBuildInput): Promise<BuiltContext> {
      const available = assertContextBudget(input.budget);
      const system = systemMessage(input.rolePrompt);
      const systemLength = messageLength(system);
      const history = input.history;
      const groups = groupTurns(history, input.groupSteering);
      const allHistory = history.map(stored => stored.message);
      const allHistoryLength = messagesLength(allHistory);
      const temporary = temporaryMessage(input.temporaryMaterials);
      const temporaryLength = temporary ? messageLength(temporary) : 0;

      if (groups.length === 0) {
        if (systemLength + temporaryLength <= available) {
          return {
            messages: [system, ...(temporary ? [temporary] : [])],
            selectedNodeIds: [],
          };
        }
        if (systemLength > available) {
          throw new HarnessError('CONTEXT_OVERFLOW', 'role prompt exceeds the context budget');
        }
        return { messages: [system], selectedNodeIds: [] };
      }

      const lastGroup = groups[groups.length - 1];
      const lastGroupLength = groupLength(lastGroup);
      if (systemLength + lastGroupLength > available) {
        throw new HarnessError(
          'CONTEXT_OVERFLOW',
          'the current question and its tool results do not fit the context budget',
        );
      }

      if (systemLength + allHistoryLength + temporaryLength <= available) {
        return {
          messages: [system, ...allHistory, ...(temporary ? [temporary] : [])],
          selectedNodeIds: history.map(stored => stored.nodeId),
        };
      }
      if (systemLength + allHistoryLength <= available) {
        return {
          messages: [system, ...allHistory],
          selectedNodeIds: history.map(stored => stored.nodeId),
        };
      }

      if (!input.branchId) {
        throw contextInsufficient('the history exceeds the budget and no branch is bound to the turn');
      }

      const headNodeId = history[history.length - 1].nodeId;
      const nodeIndex = new Map(history.map((stored, index) => [stored.nodeId, index]));
      const lastGroupStart = history.length - lastGroup.length;
      // 只有落在完整回合末尾的摘要才能替换历史前缀，避免抽掉配对工具结果的一半。
      const groupEnds = new Map(groups.map((group, index) => [group[group.length - 1].nodeId, index]));

      const state = await readMemory(input, headNodeId);

      let summary = state.latest;
      let coveredGroups = summary ? coveredGroupCount(summary, nodeIndex, groupEnds, lastGroupStart) : 0;
      let lastBoundary: string | null = coveredGroups > 0 ? summary!.coveredThroughNodeId : null;

      for (let attempt = 0; attempt <= groups.length + 1; attempt += 1) {
        let summaryMessage: AgentMessage | undefined;
        let summaryLength = 0;
        if (summary && coveredGroups > 0) {
          summaryMessage = renderSummaryMessage(summary);
          summaryLength = messageLength(summaryMessage);
        }

        const historyBudget = available - systemLength - summaryLength;
        if (historyBudget <= 0) {
          throw contextInsufficient('the working summary and role prompt consume the whole budget');
        }

        let keepStart = groups.length;
        let used = 0;
        for (let index = groups.length - 1; index >= coveredGroups; index -= 1) {
          const length = groupLength(groups[index]);
          if (used + length > historyBudget) break;
          used += length;
          keepStart = index;
        }
        if (keepStart === groups.length) {
          throw contextInsufficient('the working summary does not leave room for the current question');
        }
        if (keepStart <= coveredGroups) {
          const selected = groups.slice(keepStart).flat();
          const selectedLength = messagesLength(selected.map(stored => stored.message));
          const includeTemporary = temporary !== undefined
            && systemLength + summaryLength + selectedLength + temporaryLength <= available
            ? temporary
            : undefined;
          return {
            messages: [
              system,
              ...(summaryMessage ? [summaryMessage] : []),
              ...selected.map(stored => stored.message),
              ...(includeTemporary ? [includeTemporary] : []),
            ],
            selectedNodeIds: selected.map(stored => stored.nodeId),
            ...(summary && coveredGroups > 0 ? { summary: summarySelection(summary) } : {}),
          };
        }

        const boundary = groups[keepStart - 1];
        const boundaryNodeId = boundary[boundary.length - 1].nodeId;
        if (boundaryNodeId === lastBoundary) {
          throw contextInsufficient('the working summary did not free enough context');
        }
        const prior = coveredGroups > 0 ? summary : null;
        // A compaction can persist one version per complete earlier turn.
        // Reserve the largest possible final version label for this batch.
        const version = (prior?.version ?? 0) + keepStart - coveredGroups;
        const header = summaryHeader({ version, branchId: input.branchId, coveredThroughNodeId: boundaryNodeId });
        const bodyBudget = available - systemLength - lastGroupLength - messageLength(systemMessage(header));
        const maxSummaryChars = Math.min(options.summaryMaxChars ?? 1200, bodyBudget);
        if (maxSummaryChars <= 0) {
          throw contextInsufficient('the current question does not leave room for a working summary');
        }
        const uncovering = groups.slice(coveredGroups, keepStart).flat();
        try {
          summary = await options.memory.compact({
            scopeId: options.scopeId,
            sessionId: options.sessionId,
            branchId: input.branchId,
            headNodeId,
            prior,
            turns: uncovering,
            coveredThroughNodeId: boundaryNodeId,
            maxSummaryChars,
            maxInputChars: options.summaryMaxInputChars ?? 8000,
            ...(input.signal ? { signal: input.signal } : {}),
          });
        } catch (error) {
          if (input.signal?.aborted) throw error;
          if (isMemoryFailure(error)) {
            throw contextInsufficient('the earlier turns could not be summarized', error);
          }
          throw error;
        }
        coveredGroups = coveredGroupCount(summary, nodeIndex, groupEnds, lastGroupStart);
        lastBoundary = coveredGroups > 0 ? summary.coveredThroughNodeId : null;
        if (coveredGroups === 0) {
          throw contextInsufficient('the saved summary does not cover a complete earlier turn');
        }
      }

      throw contextInsufficient('the earlier turns could not be compacted into the context budget');
    },
  };
  return builder;
}

function coveredGroupCount(
  summary: WorkingMemorySummary,
  nodeIndex: ReadonlyMap<string, number>,
  groupEnds: ReadonlyMap<string, number>,
  lastGroupStart: number,
): number {
  const index = nodeIndex.get(summary.coveredThroughNodeId);
  if (index === undefined || index >= lastGroupStart) return 0;
  const group = groupEnds.get(summary.coveredThroughNodeId);
  return group === undefined ? 0 : group + 1;
}
