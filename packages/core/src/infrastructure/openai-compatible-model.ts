import { ModelRequestError } from '../domain/errors';
import type { AgentMessage, FinishReason, ModelOutput, ModelRequest, ModelUsage, ToolCall, ToolDescriptor } from '../domain/messages';
import type { ModelPort } from '../domain/ports';
import { ServiceName } from '../domain/ports';
import type { AgentPlugin } from '../application/plugin';
import { guardedToolText, hasToolText } from './tool-text-guard';

export interface OpenAiCompatibleOptions {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  headers?: Record<string, string>;
  thinking?: { type: 'disabled' };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function openAiCompatibleOverflow(payload: unknown): ModelRequestError | undefined {
  if (!isRecord(payload) || !isRecord(payload.error)) return undefined;
  const { code, type, message } = payload.error;
  if (code === 'context_length_exceeded' || code === 'context_window_exceeded' || type === 'context_length_exceeded'
    || type === 'invalid_request_error' && typeof message === 'string' && (
      /(?:^|[.!] )This model(?:'s)? maximum context length is [\d,]+ tokens\b/iu.test(message)
      || /^(?:the )?(?:request|input|prompt|combined length of input messages) exceeds (?:the )?(?:model(?:'s)? )?maximum context (?:length|window)\b/iu.test(message)
    )) {
    return new ModelRequestError('PROVIDER_CONTEXT_OVERFLOW', 'model provider reported that the request exceeds its context window');
  }
  return undefined;
}

async function readErrorEnvelope(response: Response, signal?: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const onAbort = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal?.aborted) return undefined;
    const buffer = Buffer.alloc(16_384);
    let offset = 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) return JSON.parse(buffer.toString('utf8', 0, offset));
      if (offset + next.value.length > buffer.length) return undefined;
      buffer.set(next.value, offset);
      offset += next.value.length;
    }
  } catch {
    return undefined;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    onAbort();
    reader.releaseLock();
  }
}

export function readOpenAiCompatibleUsage(value: unknown): ModelUsage | undefined {
  if (!isRecord(value)) return undefined;
  const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
  const inputTokens = count(value.prompt_tokens);
  const outputTokens = count(value.completion_tokens);
  const totalTokens = count(value.total_tokens);
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) return undefined;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

// 将核心结构化调用和结果转换为提供方消息，保留调用 ID 的配对关系。
function toOpenAiMessages(messages: readonly AgentMessage[]): unknown[] {
  const output: unknown[] = [];
  for (const message of messages) {
    if (message.role === 'tool') {
      for (const block of message.content) {
        if (block.type !== 'tool-result') continue;
        output.push({
          role: 'tool',
          tool_call_id: block.callId,
          content: JSON.stringify(block.ok ? { ok: true, value: block.value } : { ok: false, error: block.error }),
        });
      }
      continue;
    }

    const text = message.content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('\n');

    if (message.role === 'assistant') {
      const toolCalls = message.content
        .filter(block => block.type === 'tool-call')
        .map(block => ({
          id: block.callId,
          type: 'function',
          function: { name: block.name, arguments: JSON.stringify(block.arguments ?? {}) },
        }));
      // Older sessions can contain a leaked provider marker in assistant text.
      // Keep structured tool calls and their results paired on the next request.
      const safeText = hasToolText(text) ? '' : text;
      if (!safeText && text && toolCalls.length === 0) continue;
      output.push({
        role: 'assistant',
        content: safeText || null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }

    output.push({ role: message.role, content: text });
  }
  return output;
}

function toOpenAiTools(tools: readonly ToolDescriptor[]): unknown[] {
  return tools.map(tool => {
    if (!/^[a-zA-Z0-9_-]+$/.test(tool.name)) {
      throw new ModelRequestError(
        'CONFIG',
        `tool name "${tool.name}" is not compatible with the OpenAI-compatible provider`,
      );
    }
    return {
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters ?? { type: 'object', properties: {} },
      },
    };
  });
}

// 将提供方终止原因与工具参数转换为核心契约，严格模式额外验证响应及工具调用的一致性。
function fromOpenAiResponse(data: unknown, strict: boolean): ModelOutput {
  const choices = isRecord(data) && Array.isArray(data.choices) ? data.choices : [];
  const choice = isRecord(choices[0]) ? choices[0] : undefined;
  const message = choice && isRecord(choice.message) ? choice.message : undefined;
  if (!message) {
    throw new ModelRequestError('PROTOCOL', 'model provider response has no message');
  }

  if (message.role != null && message.role !== 'assistant') {
    throw new ModelRequestError('PROTOCOL', 'model provider returned a non-assistant message');
  }
  const usage = readOpenAiCompatibleUsage(isRecord(data) ? data.usage : undefined);
  const finish = choice?.finish_reason;
  const text = typeof message.content === 'string'
    ? guardedToolText(message.content, finish === 'stop' || finish === 'tool_calls')
    : undefined;
  if (strict) {
    if (choices.length !== 1 || (choice?.index != null && choice.index !== 0)
      || typeof finish !== 'string' || !finish) {
      throw new ModelRequestError('PROTOCOL', 'model response did not include one finished choice');
    }
    if (message.content != null && typeof message.content !== 'string') {
      throw new ModelRequestError('PROTOCOL', 'model provider returned invalid text content');
    }
    if (finish !== 'stop' && finish !== 'length' && finish !== 'tool_calls') {
      return { finishReason: finish === 'aborted' ? 'cancelled' : 'error', ...(usage ? { usage } : {}) };
    }
  }
  if (finish === 'length') {
    return {
      finishReason: 'length',
      ...(text !== undefined ? { text } : {}),
      ...(usage ? { usage } : {}),
    };
  }

  const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  if (strict && (
    (message.tool_calls != null && !Array.isArray(message.tool_calls))
    || (finish === 'tool_calls') !== (rawCalls.length > 0)
  )) {
    throw new ModelRequestError('PROTOCOL', 'model response finish reason disagrees with its tool calls');
  }
  const calls: ToolCall[] = [];
  const ids = new Set<string>();
  for (const rawCall of rawCalls) {
    if (!isRecord(rawCall) || !isRecord(rawCall.function)) {
      throw new ModelRequestError('PROTOCOL', 'model provider returned an invalid tool call');
    }
    const callId = rawCall.id;
    const name = rawCall.function.name;
    const rawArguments = rawCall.function.arguments;
    if (typeof callId !== 'string' || callId.length === 0 || typeof name !== 'string' || name.length === 0) {
      throw new ModelRequestError('PROTOCOL', 'model provider returned an incomplete tool call');
    }
    if (strict && (
      rawCall.type !== 'function' || /\s/u.test(callId) || !/^[a-zA-Z0-9_-]+$/.test(name)
      || typeof rawArguments !== 'string' || ids.has(callId)
    )) {
      throw new ModelRequestError('PROTOCOL', 'model provider returned invalid or duplicate tool call fields');
    }
    if (strict) ids.add(callId);
    let args: unknown;
    try {
      args = JSON.parse(typeof rawArguments === 'string' ? rawArguments : 'null');
    } catch {
      throw new ModelRequestError('PROTOCOL', 'model provider returned tool arguments that are not valid JSON');
    }
    calls.push({ callId, name, arguments: args });
  }

  let finishReason: FinishReason;
  if (calls.length > 0) finishReason = 'tool-calls';
  else if (finish === 'stop') finishReason = 'stop';
  else finishReason = 'error';

  return {
    finishReason,
    ...(text !== undefined ? { text } : {}),
    ...(calls.length > 0 ? { calls } : {}),
    ...(usage ? { usage } : {}),
  };
}

function completionsUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/chat/completions`;
  return url.toString();
}

// 集中管理请求构造、取消与提供方错误映射，供 JSON 和 SSE 两种读取方式共用。
export async function requestOpenAiCompatible(
  request: ModelRequest,
  config: OpenAiCompatibleOptions,
  streaming?: { includeUsage?: boolean },
): Promise<Response> {
  if (request.signal?.aborted) throw new ModelRequestError('CANCELLED', 'model request was cancelled');
  if (!request.model) {
    throw new ModelRequestError('CONFIG', 'request.model is required for the OpenAI-compatible provider');
  }

  const baseUrl = config.baseUrl ?? 'https://api.openai.com/v1';
  const fetchImpl = config.fetch ?? fetch;
  let target: string;
  try {
    target = completionsUrl(baseUrl);
  } catch {
    throw new ModelRequestError('CONFIG', 'base URL is not a valid URL for the OpenAI-compatible provider');
  }
  let response: Response;
  try {
    response = await fetchImpl(target, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.apiKey}`,
        ...config.headers,
      },
      body: JSON.stringify({
        model: request.model,
        messages: toOpenAiMessages(request.messages),
        ...(request.tools.length > 0 ? { tools: toOpenAiTools(request.tools), tool_choice: 'auto' } : {}),
        ...(config.thinking ? { thinking: config.thinking } : {}),
        stream: streaming !== undefined,
        ...(streaming?.includeUsage ? { stream_options: { include_usage: true } } : {}),
      }),
      signal: request.signal,
    });
  } catch (error) {
    if (error instanceof ModelRequestError) throw error;
    if (request.signal?.aborted) {
      throw new ModelRequestError('CANCELLED', 'model request was cancelled', { cause: error });
    }
    throw new ModelRequestError('NETWORK', 'model request failed', { cause: error });
  }

  if (request.signal?.aborted) {
    void response.body?.cancel().catch(() => undefined);
    throw new ModelRequestError('CANCELLED', 'model request was cancelled');
  }
  if (!response.ok) {
    if (response.status === 400 || response.status === 413 || response.status === 422) {
      const providerError = openAiCompatibleOverflow(await readErrorEnvelope(response, request.signal));
      if (request.signal?.aborted) throw new ModelRequestError('CANCELLED', 'model request was cancelled');
      if (providerError) throw providerError;
    } else {
      void response.body?.cancel().catch(() => undefined);
    }
    if (response.status === 401 || response.status === 403) {
      throw new ModelRequestError('AUTH', `model provider rejected credentials (HTTP ${response.status})`);
    }
    if (response.status === 429) {
      throw new ModelRequestError('RATE_LIMIT', 'model provider rate limit exceeded');
    }
    throw new ModelRequestError('HTTP', `model provider returned HTTP ${response.status}`);
  }

  return response;
}

export async function readOpenAiCompatibleResponse(
  response: Response,
  options?: { strict?: boolean; toolFree?: boolean; signal?: AbortSignal },
): Promise<ModelOutput> {
  let data: unknown;
  try {
    const body = response.body;
    // Keep cancellation connected to the underlying body during native JSON parsing.
    const source = options?.signal && body && !body.locked
      ? new Response(body.pipeThrough(new TransformStream(), { signal: options.signal }))
      : response;
    data = await source.json();
  } catch (error) {
    if (options?.signal?.aborted) {
      throw new ModelRequestError('CANCELLED', 'model request was cancelled', { cause: error });
    }
    throw new ModelRequestError('PROTOCOL', 'model provider returned invalid JSON', { cause: error });
  }
  const overflow = openAiCompatibleOverflow(data);
  if (overflow) throw overflow;
  const output = fromOpenAiResponse(data, options?.strict === true);
  if (options?.toolFree && output.finishReason === 'tool-calls') {
    throw new ModelRequestError('PROTOCOL', 'model provider returned tool calls in a tool-free request');
  }
  return output;
}

export function createOpenAiCompatibleModel(options: OpenAiCompatibleOptions): ModelPort {
  return {
    async complete(request) {
      if (request.signal?.aborted) return { finishReason: 'cancelled' };
      return readOpenAiCompatibleResponse(await requestOpenAiCompatible(request, options), {
        strict: true,
        toolFree: request.tools.length === 0,
        signal: request.signal,
      });
    },
  };
}

export function openAiCompatibleModelPlugin(options: OpenAiCompatibleOptions): AgentPlugin {
  return {
    id: 'harness.openai-compatible-model',
    provides: [ServiceName.model],
    setup(context) {
      context.provide(ServiceName.model, createOpenAiCompatibleModel(options));
    },
  };
}
