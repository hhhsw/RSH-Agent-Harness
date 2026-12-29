import { ModelRequestError, openAiCompatibleOverflow, readOpenAiCompatibleUsage, ToolTextGuard } from '@ah/core';
import type { ModelOutput, ModelStreamEvent, ModelUsage, ToolCall } from '@ah/core';
import { readServerSentEvents } from './sse';

const MAX_RESPONSE_CHARS = 8_000_000;
const MAX_TOOLS = 128;
type RecordValue = Record<string, unknown>;

function record(value: unknown): value is RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function protocol(message: string): never {
  throw new ModelRequestError('PROTOCOL', message);
}

interface PendingCall {
  callId?: string;
  type?: 'function';
  name: string;
  arguments: string[];
}

// 以工具索引归并各帧的参数片段，只有收到终止标记并通过协议校验后才向循环交付完整调用。
class ChatStream {
  #calls = new Map<number, PendingCall>();
  #finish?: string;
  #usage?: ModelUsage;
  #chars = 0;

  #spend(text: string): string {
    this.#chars += text.length;
    if (this.#chars > MAX_RESPONSE_CHARS) protocol('model stream exceeded the response size limit');
    return text;
  }

  #appendCall(value: unknown): void {
    if (!record(value) || typeof value.index !== 'number' || !Number.isInteger(value.index)
      || value.index < 0 || value.index >= MAX_TOOLS || (value.type != null && value.type !== 'function')) {
      protocol('model stream returned an invalid tool index or type');
    }
    const index = value.index;
    const call: PendingCall = this.#calls.get(index) ?? { name: '', arguments: [] };
    if (value.type === 'function') call.type = value.type;
    if (value.id != null) {
      if (typeof value.id !== 'string' || !value.id || (call.callId !== undefined && call.callId !== value.id)) {
        protocol('model stream returned a conflicting tool call ID');
      }
      if (call.callId === undefined) call.callId = this.#spend(value.id);
    }
    const fields = value.function;
    if (fields != null) {
      if (!record(fields)) protocol('model stream returned invalid function fields');
      if (fields.name != null) {
        if (typeof fields.name !== 'string') protocol('model stream returned an invalid function name');
        call.name += this.#spend(fields.name);
      }
      if (fields.arguments != null) {
        if (typeof fields.arguments !== 'string') protocol('model stream returned invalid function arguments');
        const fragment = this.#spend(fields.arguments);
        if (fragment) call.arguments.push(fragment);
      }
    }
    this.#calls.set(index, call);
  }

  read(data: string): string | undefined {
    let value: unknown;
    try {
      value = JSON.parse(data);
    } catch {
      protocol('model stream contained invalid JSON');
    }
    const overflow = openAiCompatibleOverflow(value);
    if (overflow) throw overflow;
    if (!record(value) || !Array.isArray(value.choices) || value.choices.length > 1) {
      protocol('model stream returned an invalid response frame');
    }
    this.#usage = readOpenAiCompatibleUsage(value.usage) ?? this.#usage;
    // OpenAI's optional usage frame arrives after the choice containing the finish reason.
    if (value.choices.length === 0) return undefined;
    const choice: unknown = value.choices[0];
    if (!record(choice) || (choice.index != null && choice.index !== 0) || this.#finish !== undefined) {
      protocol('model stream returned an invalid or repeated choice');
    }
    if (choice.finish_reason != null) {
      if (typeof choice.finish_reason !== 'string' || !choice.finish_reason) {
        protocol('model stream returned an invalid finish reason');
      }
      this.#finish = choice.finish_reason;
    }

    const delta = choice.delta;
    if (delta == null) return undefined;
    if (!record(delta)) protocol('model stream returned an invalid delta');
    if (delta.role != null && delta.role !== 'assistant') protocol('model stream returned a non-assistant delta');
    if (delta.tool_calls != null) {
      if (!Array.isArray(delta.tool_calls)) protocol('model stream returned invalid tool calls');
      for (const call of delta.tool_calls) this.#appendCall(call);
    }
    if (delta.content == null) return undefined;
    if (typeof delta.content !== 'string') protocol('model stream returned an invalid text delta');
    return this.#spend(delta.content);
  }

  finish(toolFree: boolean): ModelOutput {
    const usage = this.#usage ? { usage: this.#usage } : {};
    switch (this.#finish) {
      case undefined:
        return protocol('model stream signalled completion without a finish reason');
      case 'length':
        return { finishReason: 'length', ...usage };
      case 'stop':
        if (this.#calls.size) protocol('model stream stopped with pending tool calls');
        return { finishReason: 'stop', ...usage };
      case 'tool_calls':
        if (toolFree) protocol('model stream returned tool calls in a tool-free request');
        return { finishReason: 'tool-calls', calls: this.#finishedCalls(), ...usage };
      case 'aborted':
        return { finishReason: 'cancelled', ...usage };
      default:
        return { finishReason: 'error', ...usage };
    }
  }

  // 校验索引连续、调用 ID 唯一，防止把截断或重复的工具调用交给执行层。
  #finishedCalls(): ToolCall[] {
    if (!this.#calls.size) protocol('model stream completed without the requested tool calls');
    const seen = new Set<string>();
    return [...this.#calls].sort(([left], [right]) => left - right).map(([index, call], position) => {
      if (index !== position) protocol('model stream skipped a tool call index');
      if (call.type !== 'function' || !call.callId || !call.name || call.arguments.length === 0) {
        protocol('model stream returned an incomplete tool call');
      }
      if (/\s/u.test(call.callId) || !/^[a-zA-Z0-9_-]+$/.test(call.name)) {
        protocol('model stream returned invalid tool call fields');
      }
      if (seen.has(call.callId)) protocol('model stream returned a duplicate tool call ID');
      seen.add(call.callId);
      let args: unknown;
      try {
        args = JSON.parse(call.arguments.join(''));
      } catch {
        protocol('model stream returned invalid tool argument JSON');
      }
      return { callId: call.callId, name: call.name, arguments: args };
    });
  }
}

export async function* streamChatResponse(
  body: ReadableStream<Uint8Array>,
  toolFree: boolean,
  signal?: AbortSignal,
): AsyncGenerator<ModelStreamEvent> {
  const state = new ChatStream();
  const guard = new ToolTextGuard();
  for await (const event of readServerSentEvents(body, signal)) {
    if (event.trim() === '[DONE]') {
      const output = state.finish(toolFree);
      const tail = guard.finish(output.finishReason === 'stop' || output.finishReason === 'tool-calls');
      if (tail) yield { type: 'text_delta', text: tail };
      yield { type: 'done', output };
      return;
    }
    const text = state.read(event);
    const safe = text && guard.push(text);
    if (safe) yield { type: 'text_delta', text: safe };
  }
  if (signal?.aborted) throw new ModelRequestError('CANCELLED', 'model request was cancelled');
  protocol('model stream ended before its completion marker');
}
