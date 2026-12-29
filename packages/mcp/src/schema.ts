import Ajv2020 from 'ajv/dist/2020';
import { ToolExecutionError, assertSupportedToolSchema } from '@ah/core';

const types = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const simpleKeywords = new Set([
  'type', 'title', 'description', 'required', 'additionalProperties',
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf',
  'minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties',
]);

// 在编译远端 Schema 前限制结构和成本，仅接受本地能够安全处理的关键字。
function inspect(schema: unknown, limits: { nodes: number }, depth = 0): void {
  if (++limits.nodes > 256 || depth > 16 || !schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new Error('Unsupported schema shape or size');
  }
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid schema properties');
      for (const [name, child] of Object.entries(value)) {
        if (name === '__proto__') throw new Error('Unsupported schema property name');
        inspect(child, limits, depth + 1);
      }
    } else if (key === 'items') {
      inspect(value, limits, depth + 1);
    } else if (key === 'additionalProperties' && typeof value !== 'boolean') {
      throw new Error('Unsupported additionalProperties schema');
    } else if (key === 'enum' || key === 'const') {
      const values = key === 'const' ? [value] : value;
      if (!Array.isArray(values) || values.length > 64 || values.some(item => item !== null && typeof item === 'object')) {
        throw new Error('Unsupported enum or const values');
      }
    } else if (!simpleKeywords.has(key)) {
      throw new Error('Unsupported schema keyword');
    } else if (Array.isArray(value) ? value.some(item => typeof item !== 'string') : value !== null && typeof value === 'object') {
      throw new Error('Invalid simple schema value');
    }
  }
}

function project(schema: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'type' && typeof value === 'string' && types.has(value) ||
      key === 'required' && Array.isArray(value) ||
      key === 'additionalProperties' && typeof value === 'boolean') {
      output[key] = value;
    }
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      output.properties = Object.fromEntries(Object.entries(value).map(([name, child]) => [
        name,
        child && typeof child === 'object' && !Array.isArray(child) ? project(child) : {},
      ]));
    }
    if (key === 'items' && value && typeof value === 'object' && !Array.isArray(value)) output.items = project(value as Record<string, unknown>);
  }
  return output;
}

function compileSchema(ajv: Ajv2020, schema: Record<string, unknown>) {
  inspect(schema, { nodes: 0 });
  if (Buffer.byteLength(JSON.stringify(schema)) > 16 * 1024) throw new Error('Schema exceeds size limit');
  try {
    return ajv.compile(schema);
  } finally {
    ajv.removeSchema(schema);
  }
}

export function compileTool(ajv: Ajv2020, input: Record<string, unknown>, output?: Record<string, unknown>) {
  const validateInput = compileSchema(ajv, input);
  const validateOutput = output ? compileSchema(ajv, output) : undefined;
  // 模型只看到输入 Schema 的受限投影。派发使用完整的已编译输入 Schema，远端声明输出 Schema 时才校验结果。
  const parameters = project(input);
  parameters.type = 'object';
  assertSupportedToolSchema(parameters, 'mcp parameters');
  return {
    parameters,
    checkInput(value: unknown) {
      if (!validateInput(value)) throw new ToolExecutionError('INVALID_ARGUMENTS', 'Arguments did not match the remote tool schema');
    },
    checkOutput(value: unknown) {
      if (validateOutput && !validateOutput(value)) {
        throw new ToolExecutionError('MCP_INVALID_RESULT', 'Remote tool result did not match its declared schema');
      }
    },
  };
}
