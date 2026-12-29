import { ToolExecutionError } from '../domain/errors';
import type { ToolDefinition, ToolRegistry } from '../domain/ports';
import { ServiceName } from '../domain/ports';
import type { AgentPlugin } from '../application/plugin';

/**
 * A small set of fully generic tools that exercise registration, schema
 * validation, error mapping and recovery without any domain knowledge.
 * They are used by the examples and the offline test-suite.
 */
export const EXAMPLE_TOOL_NAMES = ['echo', 'calculator', 'current_time'] as const;
export type ExampleToolName = typeof EXAMPLE_TOOL_NAMES[number];

const MAX_INPUT_CHARS = 20_000;
const MAX_EXPRESSION_CHARS = 500;

// The loop accepts the core JSON Schema subset only; size limits are enforced in `execute`.
const echo: ToolDefinition = {
  name: 'echo',
  description: 'Return the supplied text unchanged. Read-only and safe to replay.',
  parameters: {
    type: 'object',
    required: ['text'],
    additionalProperties: false,
    properties: { text: { type: 'string' } },
  },
  async execute(args) {
    const { text: value } = args as { text: string };
    if (typeof value !== 'string') throw new ToolExecutionError('INVALID_ARGUMENTS', 'text must be a string');
    if (value.length > MAX_INPUT_CHARS) throw new ToolExecutionError('INVALID_ARGUMENTS', `text exceeds ${MAX_INPUT_CHARS} characters`);
    return { text: value, chars: value.length };
  },
  // Read-only: an interrupted call can be replayed under the current lease.
  recover: args => echo.execute(args, undefined as never),
};

const calculator: ToolDefinition = {
  name: 'calculator',
  description: 'Evaluate an arithmetic expression over numbers with + - * / % ** and parentheses.',
  parameters: {
    type: 'object',
    required: ['expression'],
    additionalProperties: false,
    properties: { expression: { type: 'string' } },
  },
  async execute(args) {
    const { expression } = args as { expression: string };
    if (typeof expression !== 'string' || expression.trim().length === 0) {
      throw new ToolExecutionError('INVALID_ARGUMENTS', 'expression must be a non-empty string');
    }
    if (expression.length > MAX_EXPRESSION_CHARS) {
      throw new ToolExecutionError('INVALID_ARGUMENTS', `expression exceeds ${MAX_EXPRESSION_CHARS} characters`);
    }
    return { expression, value: evaluate(expression) };
  },
  recover: args => calculator.execute(args, undefined as never),
};

const currentTime: ToolDefinition = {
  name: 'current_time',
  description: 'Return the current UTC time in ISO-8601 format.',
  parameters: { type: 'object', additionalProperties: false, properties: {} },
  async execute() {
    return { iso: new Date().toISOString(), epochMs: Date.now() };
  },
};

/** Tokenize and evaluate a arithmetic expression without `eval`. */
export function evaluate(expression: string): number {
  const tokens = expression.replace(/\s+/g, '').match(/(\d+\.?\d*|\*\*|[-+*/%()])/g) ?? [];
  if (tokens.join('') !== expression.replace(/\s+/g, '') || tokens.length === 0) {
    throw new ToolExecutionError('INVALID_ARGUMENTS', 'expression contains unsupported characters');
  }
  let index = 0;
  const peek = () => tokens[index];
  const next = () => tokens[index++];
  function primary(): number {
    const token = next();
    if (token === undefined) throw new ToolExecutionError('INVALID_ARGUMENTS', 'expression ended unexpectedly');
    if (token === '(') {
      const value = sum();
      if (next() !== ')') throw new ToolExecutionError('INVALID_ARGUMENTS', 'unbalanced parentheses');
      return value;
    }
    if (token === '-') return -primary();
    if (token === '+') return primary();
    if (/^\d/.test(token)) return Number(token);
    throw new ToolExecutionError('INVALID_ARGUMENTS', `unexpected token "${token}"`);
  }
  function power(): number {
    const base = primary();
    if (peek() === '**') {
      next();
      if (base === 0) return 0;
      const exponent = power();
      if (Math.abs(exponent) > 1024 || Math.abs(base) > 1e6 && Math.abs(exponent) > 64) {
        throw new ToolExecutionError('INVALID_ARGUMENTS', 'exponent is too large');
      }
      return base ** exponent;
    }
    return base;
  }
  function product(): number {
    let value = power();
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const operator = next();
      const rhs = power();
      if (operator === '*') value *= rhs;
      else if (operator === '/') {
        if (rhs === 0) throw new ToolExecutionError('INVALID_ARGUMENTS', 'division by zero');
        value /= rhs;
      } else {
        if (rhs === 0) throw new ToolExecutionError('INVALID_ARGUMENTS', 'modulo by zero');
        value %= rhs;
      }
    }
    return value;
  }
  function sum(): number {
    let value = product();
    while (peek() === '+' || peek() === '-') {
      const operator = next();
      const rhs = product();
      value = operator === '+' ? value + rhs : value - rhs;
    }
    return value;
  }
  const result = sum();
  if (index !== tokens.length) throw new ToolExecutionError('INVALID_ARGUMENTS', 'expression has trailing tokens');
  if (!Number.isFinite(result)) throw new ToolExecutionError('INVALID_ARGUMENTS', 'result is not finite');
  return result;
}

const DEFINITIONS: readonly ToolDefinition[] = [echo, calculator, currentTime];

export interface ExampleToolsOptions {
  /** Restrict the registry to a subset; defaults to every example tool. */
  tools?: readonly ExampleToolName[];
  /** Extra developer tools to merge into the same registry. */
  extra?: readonly ToolDefinition[];
}

// 示例工具按宿主选择发布；额外工具与示例工具共享同一个唯一名称空间。
export function exampleToolsRegistry(options: ExampleToolsOptions = {}): ToolRegistry {
  const selected = options.tools ? new Set<string>(options.tools) : undefined;
  const definitions = new Map<string, ToolDefinition>();
  for (const tool of DEFINITIONS) {
    if (!selected || selected.has(tool.name)) definitions.set(tool.name, tool);
  }
  for (const tool of options.extra ?? []) {
    if (definitions.has(tool.name)) throw new Error(`tool "${tool.name}" is registered twice`);
    definitions.set(tool.name, tool);
  }
  return {
    list: () => [...definitions.values()].map(({ name, description, parameters }) => ({ name, description, parameters })),
    get: name => definitions.get(name),
  };
}

export function exampleToolsPlugin(options: ExampleToolsOptions = {}): AgentPlugin {
  return {
    id: 'harness.example-tools',
    provides: [ServiceName.tools],
    setup(context) {
      context.provide(ServiceName.tools, exampleToolsRegistry(options));
    },
  };
}
