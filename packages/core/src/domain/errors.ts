// 分别表达宿主、工具和模型层的失败，调用者可按稳定错误码分流。
export type HarnessErrorCode =
  | 'INVALID_PROFILE'
  | 'INVALID_BLUEPRINT'
  | 'INVALID_COMPOSITION'
  | 'DUPLICATE_PLUGIN'
  | 'DUPLICATE_SERVICE'
  | 'MISSING_SERVICE'
  | 'PLUGIN_CYCLE'
  | 'PLUGIN_STARTUP_FAILED'
  | 'HOST_CLOSED'
  | 'AGENT_DISPOSED'
  | 'SERVICE_UNAVAILABLE'
  | 'CONTEXT_OVERFLOW'
  | 'CONTEXT_INSUFFICIENT'
  | 'SESSION_CONFLICT'
  | 'SESSION_CORRUPTED'
  | 'SESSION_LOCKED'
  | 'MEMORY_CONFLICT'
  | 'MEMORY_SUMMARY_FAILED'
  | 'MEMORY_INPUT_TOO_LARGE'
  | 'MEMORY_OUTPUT_TOO_LARGE'
  | 'MEMORY_UNAVAILABLE';

export class HarnessError extends Error {
  readonly code: HarnessErrorCode;

  constructor(code: HarnessErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'HarnessError';
    this.code = code;
  }
}

/** Built-in tool error codes. Extension tools may raise any additional string code. */
export type ToolErrorCode =
  | 'TOOL_NOT_ALLOWED'
  | 'INVALID_ARGUMENTS'
  | 'RESOURCE_UNAVAILABLE'
  | 'CANCELLED'
  | 'TOOL_FAILED'
  | 'TOOL_LIMIT'
  | (string & {});

export class ToolExecutionError extends Error {
  readonly code: ToolErrorCode;
  readonly outcomeUnknown: boolean;

  constructor(code: ToolErrorCode, message: string, options?: { cause?: unknown; outcomeUnknown?: boolean }) {
    super(message, options);
    this.name = 'ToolExecutionError';
    this.code = code;
    this.outcomeUnknown = options?.outcomeUnknown === true;
  }
}

export type ModelErrorCode =
  | 'PROVIDER_CONTEXT_OVERFLOW'
  | 'AUTH'
  | 'RATE_LIMIT'
  | 'PROTOCOL'
  | 'NETWORK'
  | 'CANCELLED'
  | 'HTTP'
  | 'CONFIG'
  | 'DEADLINE';

export class ModelRequestError extends Error {
  readonly code: ModelErrorCode;

  constructor(code: ModelErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ModelRequestError';
    this.code = code;
  }
}
