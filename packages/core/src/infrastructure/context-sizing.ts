import type { ContextBudget } from '../domain/context';
import type { AgentMessage, ToolDescriptor } from '../domain/messages';
import { messagesLength } from '../application/context-builder';

export function projectionBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** Usage belongs to the actual routed request, including its visible tool schemas. */
export class ContextSizing {
  #lastTokensPerByte?: number;

  constructor(readonly contextWindowTokens?: number) {}

  estimate(bytes: number): number {
    return Math.ceil(bytes * (this.#lastTokensPerByte ?? 0.25));
  }

  observe(inputTokens: number | undefined, bytes: number): void {
    if (inputTokens && Number.isSafeInteger(inputTokens) && inputTokens > 0 && bytes > 0) {
      this.#lastTokensPerByte = inputTokens / bytes;
    }
  }

  // 以实际入口的工具描述估计占用，先扣除工具和预留输出，再限制可见消息预算。
  budget(configured: ContextBudget, tools: readonly ToolDescriptor[]): ContextBudget {
    if (this.contextWindowTokens === undefined) return configured;
    const ratio = this.#lastTokensPerByte ?? 0.25;
    const toolTokens = this.estimate(projectionBytes(tools));
    const reservedTokens = Math.ceil(configured.reservedOutputChars * ratio);
    const inputChars = Math.max(0, Math.floor((this.contextWindowTokens - reservedTokens - toolTokens) / ratio));
    return { ...configured, maxChars: Math.min(configured.maxChars, configured.reservedOutputChars + inputChars) };
  }
}

export function overflowBudget(budget: ContextBudget, messages: readonly AgentMessage[]): ContextBudget {
  return { ...budget, maxChars: budget.reservedOutputChars + Math.floor(messagesLength(messages) * 0.65) };
}
