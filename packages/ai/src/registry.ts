import {
  ModelRequestError,
  createOpenAiCompatibleModel,
  readOpenAiCompatibleResponse,
  requestOpenAiCompatible,
} from '@ah/core';
import type { ModelPort, ModelRequest, ModelStreamEvent, OpenAiCompatibleOptions } from '@ah/core';
import { streamChatResponse } from './chat-stream';

export interface ModelRegistryOptions {
  defaultModelId: string;
  baseUrl: string;
  apiKey: string;
  fetch?: typeof fetch;
  streaming?: boolean;
  contextWindowTokens?: Readonly<Record<string, number>>;
}

export interface ModelRegistry {
  readonly defaultModelId: string;
  resolve(modelId: string): ModelPort;
}

function normalizeModelId(id: string): string {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/+\-]*$/.test(id.trim())) {
    throw new ModelRequestError('CONFIG', 'model ID must be a single non-empty value');
  }
  return id.trim();
}

function endpointUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ModelRequestError('CONFIG', 'model endpoint must be a valid HTTP or HTTPS URL');
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.hash) {
    throw new ModelRequestError('CONFIG', 'model endpoint must use HTTP or HTTPS without credentials or fragments');
  }
  return url;
}

async function* streamRequest(
  request: ModelRequest,
  transport: OpenAiCompatibleOptions,
  includeUsage: boolean,
): AsyncGenerator<ModelStreamEvent> {
  const response = await requestOpenAiCompatible(request, transport, { includeUsage });
  const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType === 'application/json' || contentType?.endsWith('+json')) {
    // Some compatible endpoints return JSON even with stream:true. Consume that same response.
    yield { type: 'done', output: await readOpenAiCompatibleResponse(response, {
      strict: true,
      toolFree: request.tools.length === 0,
      signal: request.signal,
    }) };
    return;
  }
  if (contentType !== 'text/event-stream' || !response.body) {
    void response.body?.cancel().catch(() => undefined);
    throw new ModelRequestError('PROTOCOL', 'model endpoint did not provide a supported streaming response');
  }
  yield* streamChatResponse(response.body, request.tools.length === 0, request.signal);
}

// 固定每个端口的模型 ID 和传输配置。实际请求沿用宿主的取消信号，且传输禁止重定向。
export function createModelRegistry(options: ModelRegistryOptions): ModelRegistry {
  const defaultModelId = normalizeModelId(options.defaultModelId);
  const url = endpointUrl(options.baseUrl);
  const apiKey = options.apiKey.trim();
  if (!apiKey) throw new ModelRequestError('CONFIG', 'model endpoint requires an API key');
  const deepSeek = url.origin === 'https://api.deepseek.com'
    && (url.pathname === '/' || url.pathname === '/v1' || url.pathname === '/v1/');
  const includeUsage = deepSeek || url.origin === 'https://api.openai.com';
  const transportFetch = options.fetch ?? ((input, init) => fetch(input, init));

  return {
    defaultModelId,
    resolve(id) {
      const modelId = normalizeModelId(id);
      const transport: OpenAiCompatibleOptions = {
        apiKey,
        baseUrl: url.href,
        fetch: (input, init) => transportFetch(input, { ...init, redirect: 'error' }),
        ...(deepSeek && ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-pro'].includes(modelId)
          ? { thinking: { type: 'disabled' } } : {}),
      };
      const complete = createOpenAiCompatibleModel(transport);
      return {
        contextWindowTokens: () => options.contextWindowTokens?.[modelId],
        complete: request => complete.complete({ ...request, model: modelId }),
        ...(options.streaming === false ? {} : {
          stream: (request: ModelRequest) => streamRequest({ ...request, model: modelId }, transport, includeUsage),
        }),
      };
    },
  };
}
