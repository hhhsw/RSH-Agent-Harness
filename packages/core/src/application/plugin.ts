import { HarnessError } from '../domain/errors';
import type { CordisComponent, CordisFiber, PluginContext } from './cordis';
import { createPluginContext } from './events';
import type { AgentEventBus } from './events';

export interface AgentPlugin {
  id: string;
  requires?: readonly string[];
  provides?: readonly string[];
  setup(context: PluginContext): void | (() => void) | Promise<void | (() => void)>;
}

interface NormalizedPlugin {
  id: string;
  requires: string[];
  provides: string[];
  setup: AgentPlugin['setup'];
}

export interface AssemblyPlan {
  order: NormalizedPlugin[];
  provides: Set<string>;
}

export interface StartedPlugin {
  id: string;
  fiber: CordisFiber;
}

export const CORDIS_BUILTIN_SERVICES = ['events', 'logger', 'reflect', 'registry', 'std'] as const;

function normalizeNames(value: unknown, owner: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new HarnessError('INVALID_COMPOSITION', `${owner} must be an array of service names`);
  }
  const names: string[] = [];
  const seen = new Set<string>();
  value.forEach((name, index) => {
    if (typeof name !== 'string' || name.length === 0) {
      throw new HarnessError('INVALID_COMPOSITION', `${owner}[${index}] must be a non-empty string`);
    }
    if (seen.has(name)) return;
    seen.add(name);
    names.push(name);
  });
  return names;
}

function normalizePlugins(plugins: readonly AgentPlugin[], scope: string): NormalizedPlugin[] {
  if (!Array.isArray(plugins)) {
    throw new HarnessError('INVALID_COMPOSITION', `${scope} plugins must be an array`);
  }
  const ids = new Set<string>();
  return plugins.map((plugin, index) => {
    if (typeof plugin !== 'object' || plugin === null || typeof plugin.setup !== 'function') {
      throw new HarnessError('INVALID_COMPOSITION', `${scope} plugin at index ${index} must declare id, provides/requires and setup()`);
    }
    if (typeof plugin.id !== 'string' || plugin.id.length === 0) {
      throw new HarnessError('INVALID_COMPOSITION', `${scope} plugin at index ${index} has no id`);
    }
    if (ids.has(plugin.id)) {
      throw new HarnessError('DUPLICATE_PLUGIN', `${scope} registers plugin "${plugin.id}" more than once`);
    }
    ids.add(plugin.id);
    const provides = normalizeNames(plugin.provides, `plugin "${plugin.id}" provides`);
    const provided = new Set<string>();
    for (const service of provides) {
      if (provided.has(service)) {
        throw new HarnessError('DUPLICATE_SERVICE', `plugin "${plugin.id}" declares service "${service}" more than once in ${scope}`);
      }
      provided.add(service);
    }
    return {
      id: plugin.id,
      requires: normalizeNames(plugin.requires, `plugin "${plugin.id}" requires`),
      provides,
      setup: plugin.setup,
    };
  });
}

export function providedServices(plugins: readonly AgentPlugin[], scope: string): Set<string> {
  const normalized = normalizePlugins(plugins, scope);
  const services = new Set<string>();
  for (const plugin of normalized) {
    for (const service of plugin.provides) services.add(service);
  }
  return services;
}

function findCycle(ids: readonly string[], dependencies: Map<string, Set<string>>): string[] {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const path: string[] = [];

  const visit = (id: string): string[] | undefined => {
    if (visiting.has(id)) return [...path.slice(path.indexOf(id)), id];
    if (visited.has(id)) return undefined;
    visiting.add(id);
    path.push(id);
    for (const dependency of dependencies.get(id) ?? []) {
      const cycle = visit(dependency);
      if (cycle) return cycle;
    }
    path.pop();
    visiting.delete(id);
    visited.add(id);
    return undefined;
  };

  for (const id of ids) {
    const cycle = visit(id);
    if (cycle) return cycle;
  }
  return [...ids];
}

// 启动前建立服务的提供与依赖关系，检查缺失、冲突与循环，并生成可执行的装配顺序。
export function planAssembly(
  plugins: readonly AgentPlugin[],
  inheritedServices: readonly string[],
  scope: string,
): AssemblyPlan {
  const normalized = normalizePlugins(plugins, scope);
  const inherited = new Set(inheritedServices);
  const providers = new Map<string, string>();

  for (const plugin of normalized) {
    for (const service of plugin.provides) {
      const existing = providers.get(service);
      if (existing !== undefined) {
        throw new HarnessError(
          'DUPLICATE_SERVICE',
          `service "${service}" is provided by both plugin "${existing}" and plugin "${plugin.id}" in ${scope}`,
        );
      }
      if (inherited.has(service)) {
        throw new HarnessError(
          'DUPLICATE_SERVICE',
          `service "${service}" from plugin "${plugin.id}" is already provided by the enclosing scope of ${scope}`,
        );
      }
      providers.set(service, plugin.id);
    }
  }

  const missing: string[] = [];
  for (const plugin of normalized) {
    for (const service of plugin.requires) {
      if (!providers.has(service) && !inherited.has(service)) {
        missing.push(`plugin "${plugin.id}" requires missing service "${service}"`);
      }
    }
  }
  if (missing.length > 0) {
    throw new HarnessError('MISSING_SERVICE', `${scope} cannot start: ${missing.join('; ')}`);
  }

  const dependencies = new Map<string, Set<string>>();
  const dependents = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const plugin of normalized) {
    const required = new Set<string>();
    for (const service of plugin.requires) {
      const provider = providers.get(service);
      if (provider !== undefined) required.add(provider);
    }
    dependencies.set(plugin.id, required);
    indegree.set(plugin.id, required.size);
    for (const provider of required) {
      const list = dependents.get(provider) ?? [];
      list.push(plugin.id);
      dependents.set(provider, list);
    }
  }

  const order: NormalizedPlugin[] = [];
  const remaining = new Set(normalized.map(plugin => plugin.id));
  while (remaining.size > 0) {
    const next = normalized.find(plugin => remaining.has(plugin.id) && indegree.get(plugin.id) === 0);
    if (!next) {
      const cycle = findCycle([...remaining], dependencies);
      throw new HarnessError('PLUGIN_CYCLE', `plugin dependency cycle in ${scope}: ${cycle.join(' → ')}`);
    }
    remaining.delete(next.id);
    order.push(next);
    for (const dependent of dependents.get(next.id) ?? []) {
      indegree.set(dependent, (indegree.get(dependent) ?? 1) - 1);
    }
  }

  return { order, provides: new Set(providers.keys()) };
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

function checkSetupResult(plugin: NormalizedPlugin, value: unknown): void | (() => void) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'function') return value as () => void;
  throw new HarnessError(
    'PLUGIN_STARTUP_FAILED',
    `plugin "${plugin.id}" setup() must return a cleanup function or nothing`,
  );
}

function toCordisPlugin(plugin: NormalizedPlugin, events: AgentEventBus): CordisComponent {
  return {
    name: plugin.id,
    inject: plugin.requires,
    provide: plugin.provides,
    apply: (context: PluginContext) => {
      const result = plugin.setup(createPluginContext(context, events));
      if (isPromiseLike(result)) return Promise.resolve(result).then(value => checkSetupResult(plugin, value));
      return checkSetupResult(plugin, result);
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function disposeQuietly(fiber: CordisFiber | undefined): Promise<void> {
  if (!fiber) return;
  try {
    await fiber.dispose();
  } catch {
    // Cordis logs cleanup failures and continues; disposal must not mask the startup error.
  }
}

// 插件逐个启动并检查声明的服务，任一失败都回收本次已启动的组件。
export async function startAssembly(
  context: PluginContext,
  plan: AssemblyPlan,
  scope: string,
  events: AgentEventBus,
): Promise<StartedPlugin[]> {
  const started: StartedPlugin[] = [];
  try {
    for (const plugin of plan.order) {
      let fiber: CordisFiber | undefined;
      try {
        fiber = context.use(toCordisPlugin(plugin, events));
        await fiber;
      } catch (error) {
        await disposeQuietly(fiber);
        throw new HarnessError(
          'PLUGIN_STARTUP_FAILED',
          `plugin "${plugin.id}" failed to start in ${scope}: ${errorMessage(error)}`,
          { cause: error },
        );
      }
      if (!fiber || !fiber.isReady) {
        const unresolved = plugin.requires.filter(name => context.get(name) === undefined);
        await disposeQuietly(fiber);
        throw new HarnessError(
          'MISSING_SERVICE',
          `plugin "${plugin.id}" did not start in ${scope}; unresolved services: ${unresolved.join(', ') || 'unknown'}`,
        );
      }
      started.push({ id: plugin.id, fiber });
    }

    for (const plugin of plan.order) {
      for (const service of plugin.provides) {
        if (context.get(service) === undefined) {
          throw new HarnessError(
            'PLUGIN_STARTUP_FAILED',
            `plugin "${plugin.id}" declared service "${service}" but did not provide it in ${scope}`,
          );
        }
      }
    }
    return started;
  } catch (error) {
    for (const entry of [...started].reverse()) {
      await disposeQuietly(entry.fiber);
    }
    throw error;
  }
}
