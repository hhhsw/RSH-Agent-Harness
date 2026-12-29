export type FinishReason = 'stop' | 'tool-calls' | 'cancelled' | 'error' | 'length';

export interface TextContent {
  type: 'text';
  text: string;
}

export interface ToolCall {
  callId: string;
  name: string;
  arguments: unknown;
}

export type ToolResult =
  | { callId: string; ok: true; value: unknown }
  | { callId: string; ok: false; error: { code: string; message: string } };

// 结构化工具调用与结果依靠调用 ID 关联，文本内容始终是单独的消息块。
export type ContentBlock =
  | TextContent
  | ({ type: 'tool-call' } & ToolCall)
  | ({ type: 'tool-result' } & ToolResult);

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface AgentMessage {
  role: MessageRole;
  content: readonly ContentBlock[];
}

export interface ToolDescriptor {
  name: string;
  description?: string;
  parameters?: unknown;
}

export interface ModelRequest {
  messages: readonly AgentMessage[];
  tools: readonly ToolDescriptor[];
  model?: string;
  signal?: AbortSignal;
  /** The host has reserved this request for a tool-free final answer. */
  closing?: boolean;
}

export interface ModelOutput {
  finishReason: FinishReason;
  text?: string;
  calls?: readonly ToolCall[];
  usage?: ModelUsage;
}

export interface ModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export type ModelStreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'done'; output: ModelOutput };

export function userTextMessage(text: string): AgentMessage {
  return { role: 'user', content: [{ type: 'text', text }] };
}

export function assistantTextMessage(text: string): AgentMessage {
  return { role: 'assistant', content: [{ type: 'text', text }] };
}

export function assistantToolCallMessage(
  text: string | undefined,
  calls: readonly ToolCall[],
): AgentMessage {
  return {
    role: 'assistant',
    content: [
      ...(text ? [{ type: 'text' as const, text }] : []),
      ...calls.map(call => ({ type: 'tool-call' as const, ...call })),
    ],
  };
}

export function toolResultsMessage(results: readonly ToolResult[]): AgentMessage {
  return {
    role: 'tool',
    content: results.map(result => ({ type: 'tool-result' as const, ...result })),
  };
}

export function isUnverifiedToolResult(result: ToolResult): boolean {
  if (!result.ok) return /OUTCOME_UNKNOWN$/u.test(result.error.code) || result.error.code === 'PROCESS_CLEANUP_FAILED';
  const value = result.value;
  return !!value && typeof value === 'object' && 'status' in value && value.status === 'partial'
    && 'failure' in value && !!value.failure && typeof value.failure === 'object'
    && 'state' in value.failure && value.failure.state === 'unknown';
}
