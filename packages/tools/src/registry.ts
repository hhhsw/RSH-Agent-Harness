import { ServiceName, assertSupportedToolSchema } from '@ah/core';
import type { AgentPlugin, ToolDefinition, ToolDescriptor, ToolExecutionContext, ToolRegistry } from '@ah/core';

/** Host metadata. Managed sources enforce their own operation-specific approval. */
export type ToolPermission = 'read-only' | 'managed';

export interface ToolSource {
  readonly id: string;
  readonly version: string;
  list(signal: AbortSignal): Promise<readonly ToolDefinition[]>;
  permission?(name: string, input: unknown): ToolPermission;
  dispose(): Promise<void>;
}

export interface ToolRegistration {
  readonly name: string;
  readonly source: string;
  readonly version: string;
}

export interface WorkspaceToolRegistry extends ToolRegistry {
  registrations(): readonly ToolRegistration[];
}

function freezeSchema(schema: unknown): unknown {
  const freeze = (value: unknown): void => {
    if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return;
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  };
  const snapshot = structuredClone(schema);
  freeze(snapshot);
  return snapshot;
}

export type ToolDispatchGuard = <Result>(
  source: ToolSource, name: string, input: unknown, context: ToolExecutionContext,
  dispatch: () => Promise<Result>, diagnostic: boolean,
) => Promise<Result | undefined>;

export function isPreview(input: unknown): boolean {
  return typeof input === 'object' && input !== null && 'preview' in input && input.preview === true;
}

export async function createToolRegistry(
  sources: readonly ToolSource[], signal: AbortSignal, guard?: ToolDispatchGuard,
): Promise<WorkspaceToolRegistry> {
  const ids = new Set<string>();
  const registrations = new Map<string, ToolRegistration>();
  const definitions = new Map<string, ToolDefinition>();
  const descriptors: ToolDescriptor[] = [];
  for (const source of sources) {
    signal.throwIfAborted();
    const id = source.id;
    const version = source.version;
    if (!id || !version || ids.has(id)) throw new Error(`Invalid or duplicate tool source "${id}"`);
    ids.add(id);
    const tools = await source.list(signal);
    signal.throwIfAborted();
    for (const tool of tools) {
      const { name, description } = tool;
      if (!/^[a-zA-Z0-9_-]{1,64}$/u.test(name) || typeof tool.execute !== 'function') {
        throw new Error(`Invalid tool definition "${name}" from "${id}"`);
      }
      const previous = registrations.get(name);
      if (previous) throw new Error(`Duplicate tool "${name}" from "${previous.source}" and "${id}"`);
      assertSupportedToolSchema(tool.parameters, `tool "${name}" from "${id}" parameters`);
      const parameters = freezeSchema(tool.parameters);
      const descriptor = Object.freeze({ name, description, parameters });
      descriptors.push(descriptor);
      const protect = <Result>(
        callback: ((input: unknown, context: ToolExecutionContext) => Promise<Result>) | undefined,
        diagnostic = false,
      ) => {
        if (!callback || !guard) return callback;
        return (input: unknown, context: ToolExecutionContext) =>
          guard(source, name, input, context, () => callback(input, context), diagnostic);
      };
      definitions.set(name, Object.freeze({
        ...descriptor,
        execute: protect(tool.execute)!,
        recover: protect(tool.recover),
        onInvalidArguments: protect(tool.onInvalidArguments, true),
        onExecutionLimit: protect(tool.onExecutionLimit, true),
      }));
      registrations.set(name, Object.freeze({ name, source: id, version }));
    }
  }
  signal.throwIfAborted();
  const snapshot = Object.freeze([...registrations.values()]);
  const visible = Object.freeze(descriptors);
  return Object.freeze({
    get: (name: string) => definitions.get(name),
    list: () => visible,
    registrations: () => snapshot,
  });
}

export function toolRegistryPlugin(registry: ToolRegistry): AgentPlugin {
  return {
    id: 'workspace.tool-registry',
    provides: [ServiceName.tools],
    setup(context) {
      context.provide(ServiceName.tools, registry);
    },
  };
}
