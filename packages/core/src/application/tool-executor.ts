import { ToolExecutionError } from '../domain/errors';
import type { ToolCall, ToolResult } from '../domain/messages';
import type { ToolExecutionContext, ToolRegistry } from '../domain/ports';

function failure(callId: string, code: string, message: string): ToolResult {
  return { callId, ok: false, error: { code, message } };
}

const SUPPORTED_SCHEMA_KEYS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'description',
  'title',
  'default',
]);

const SUPPORTED_SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

// 明确拒绝运行时无法执行的 schema 关键字，防止工具声明中的校验约束被静默跳过。
export function assertSupportedToolSchema(schema: unknown, path: string): void {
  if (schema === undefined || schema === null) return;
  if (typeof schema !== 'object' || Array.isArray(schema)) {
    throw new Error(`${path} must be a schema object`);
  }
  const spec = schema as Record<string, unknown>;
  for (const key of Object.keys(spec)) {
    if (!SUPPORTED_SCHEMA_KEYS.has(key)) {
      throw new Error(`${path} uses unsupported JSON Schema keyword "${key}"`);
    }
  }
  if (spec.type !== undefined && (typeof spec.type !== 'string' || !SUPPORTED_SCHEMA_TYPES.has(spec.type))) {
    throw new Error(`${path}.type is not supported`);
  }
  if (spec.properties !== undefined) {
    if (typeof spec.properties !== 'object' || spec.properties === null || Array.isArray(spec.properties)) {
      throw new Error(`${path}.properties must be an object`);
    }
    for (const [name, property] of Object.entries(spec.properties as Record<string, unknown>)) {
      assertSupportedToolSchema(property, `${path}.properties.${name}`);
    }
  }
  if (spec.required !== undefined) {
    if (!Array.isArray(spec.required) || spec.required.some(item => typeof item !== 'string')) {
      throw new Error(`${path}.required must be an array of strings`);
    }
  }
  if (spec.additionalProperties !== undefined && typeof spec.additionalProperties !== 'boolean') {
    throw new Error(`${path}.additionalProperties must be a boolean in the supported subset`);
  }
  if (spec.items !== undefined) {
    assertSupportedToolSchema(spec.items, `${path}.items`);
  }
}

export function validateToolArguments(schema: unknown, value: unknown): boolean {
  assertSupportedToolSchema(schema, 'schema');
  if (schema === undefined || schema === null) return true;
  if (typeof schema !== 'object') return true;

  const spec = schema as Record<string, unknown>;
  const type = spec.type;
  const objectLike = type === 'object' || (type === undefined && (
    spec.properties !== undefined
    || spec.required !== undefined
    || spec.additionalProperties !== undefined
  ));
  const arrayLike = type === 'array' || (type === undefined && spec.items !== undefined);

  if (objectLike) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    const required = Array.isArray(spec.required) ? spec.required : [];
    for (const key of required) {
      if (typeof key === 'string' && !Object.hasOwn(record, key)) return false;
    }
    const properties = spec.properties;
    const propertySchemas = typeof properties === 'object' && properties !== null && !Array.isArray(properties)
      ? properties as Record<string, unknown>
      : {};
    for (const [key, propertySchema] of Object.entries(propertySchemas)) {
      if (Object.hasOwn(record, key) && !validateToolArguments(propertySchema, record[key])) return false;
    }
    if (spec.additionalProperties === false) {
      for (const key of Object.keys(record)) {
        if (!Object.hasOwn(propertySchemas, key)) return false;
      }
    }
    return true;
  }

  if (arrayLike) {
    if (!Array.isArray(value)) return false;
    return spec.items === undefined || value.every(item => validateToolArguments(spec.items, item));
  }

  if (type === 'string') return typeof value === 'string';
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'null') return value === null;
  return true;
}

// 调度前检查工具许可与参数。支持等待结算的工具在取消后仍可返回其最终效果或未知状态。
export async function executeToolCall(
  call: ToolCall,
  registry: ToolRegistry,
  context: ToolExecutionContext,
  allowedTools?: ReadonlySet<string>,
  recovery = false,
  preserveSettledResult = false,
): Promise<ToolResult> {
  if (allowedTools && !allowedTools.has(call.name)) {
    return failure(call.callId, 'TOOL_NOT_ALLOWED', `tool "${call.name}" is not available`);
  }
  const tool = registry.get(call.name);
  if (!tool || recovery && !tool.recover) {
    return failure(call.callId, 'TOOL_NOT_ALLOWED', `tool "${call.name}" is not available`);
  }
  let valid: boolean;
  try {
    valid = validateToolArguments(tool.parameters, call.arguments);
  } catch {
    return failure(call.callId, 'INVALID_ARGUMENTS', `schema for tool "${call.name}" is not supported`);
  }
  if (context.signal.aborted) {
    return failure(call.callId, 'CANCELLED', 'tool call was cancelled');
  }
  try {
    if (!valid) {
      await tool.onInvalidArguments?.(call.arguments, context);
      return failure(call.callId, 'INVALID_ARGUMENTS', `arguments for tool "${call.name}" are invalid`);
    }
    const value = await (recovery ? tool.recover!(call.arguments, context) : tool.execute(call.arguments, context));
    if (context.signal.aborted && !preserveSettledResult) {
      return failure(call.callId, 'CANCELLED', 'tool call was cancelled');
    }
    return { callId: call.callId, ok: true, value };
  } catch (error) {
    if (error instanceof ToolExecutionError && (error.outcomeUnknown || preserveSettledResult)) {
      return failure(call.callId, error.code, error.message);
    }
    if (context.signal.aborted) {
      return failure(call.callId, 'CANCELLED', 'tool call was cancelled');
    }
    if (error instanceof ToolExecutionError) {
      return failure(call.callId, error.code, error.message);
    }
    return failure(call.callId, 'TOOL_FAILED', `tool "${call.name}" failed`);
  }
}
