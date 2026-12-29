import { randomUUID } from 'node:crypto';
import { HarnessError } from '../domain/errors';
import type { AgentBlueprint } from '../domain/profile';
import { parseBlueprint } from '../domain/profile';
import type { AgentHandle } from '../domain/ports';
import { ServiceName } from '../domain/ports';
import type { PluginContext } from './cordis';
import { createRootContext } from './cordis';
import { AgentEventBus, ListenerErrorSink } from './events';
import type { ListenerErrorHandler } from './events';
import { AgentHandleImpl } from './handle';
import type { AgentPlugin, StartedPlugin } from './plugin';
import { CORDIS_BUILTIN_SERVICES, planAssembly, providedServices, startAssembly } from './plugin';

export interface RuntimeComposition {
  shared: readonly AgentPlugin[];
  compose(blueprint: AgentBlueprint): readonly AgentPlugin[];
}

export interface AgentFactory {
  create(blueprintInput: unknown): Promise<AgentHandle>;
  broadcast(name: string, ...args: unknown[]): void;
  onError(handler: ListenerErrorHandler): () => void;
  close(): Promise<void>;
}

const INSTANCE_SERVICES = [ServiceName.session, ServiceName.tools, ServiceName.loop] as const;
const REQUIRED_SERVICES = [ServiceName.model, ...INSTANCE_SERVICES] as const;

// 工厂拥有共享插件和每个实例的独立容器，装配失败时按已获得的资源边界回收。
export async function createAgentFactory(composition: RuntimeComposition): Promise<AgentFactory> {
  if (
    typeof composition !== 'object'
    || composition === null
    || !Array.isArray(composition.shared)
    || typeof composition.compose !== 'function'
  ) {
    throw new HarnessError(
      'INVALID_COMPOSITION',
      'runtime composition must provide a shared plugin array and a compose(blueprint) function',
    );
  }
  const root = await createRootContext();
  const errors = new ListenerErrorSink();
  const rootEvents = new AgentEventBus((event, error) => errors.report({ event, error }));
  const plan = planAssembly(composition.shared, [...CORDIS_BUILTIN_SERVICES], 'worker root');
  const conflicts = INSTANCE_SERVICES.filter(service => plan.provides.has(service));
  if (conflicts.length > 0) {
    throw new HarnessError(
      'INVALID_COMPOSITION',
      `shared plugins must not provide instance services: ${conflicts.join(', ')}`,
    );
  }
  const sharedStarted = await startAssembly(root, plan, 'worker root', rootEvents);
  return new AgentFactoryImpl(root, composition, sharedStarted, plan.provides, rootEvents, errors);
}

class AgentFactoryImpl implements AgentFactory {
  #root: PluginContext;
  #composition: RuntimeComposition;
  #sharedStarted: StartedPlugin[];
  #sharedProvides: ReadonlySet<string>;
  #rootEvents: AgentEventBus;
  #errors: ListenerErrorSink;
  #handles = new Set<AgentHandleImpl>();
  #creations = new Set<Promise<AgentHandle>>();
  #closed = false;
  #closePromise?: Promise<void>;

  constructor(
    root: PluginContext,
    composition: RuntimeComposition,
    sharedStarted: StartedPlugin[],
    sharedProvides: ReadonlySet<string>,
    rootEvents: AgentEventBus,
    errors: ListenerErrorSink,
  ) {
    this.#root = root;
    this.#composition = composition;
    this.#sharedStarted = sharedStarted;
    this.#sharedProvides = sharedProvides;
    this.#rootEvents = rootEvents;
    this.#errors = errors;
  }

  onError(handler: ListenerErrorHandler): () => void {
    return this.#errors.on(handler);
  }

  async create(blueprintInput: unknown): Promise<AgentHandle> {
    if (this.#closed) {
      throw new HarnessError('HOST_CLOSED', 'agent factory is closed');
    }
    const creation = this.#createAgent(blueprintInput);
    this.#creations.add(creation);
    try {
      return await creation;
    } finally {
      this.#creations.delete(creation);
    }
  }

  async #createAgent(blueprintInput: unknown): Promise<AgentHandle> {
    const blueprint = parseBlueprint(blueprintInput);
    const scope = `agent "${blueprint.profile.key}"`;
    const agentId = randomUUID();
    const plugins = this.#composition.compose(blueprint);
    if (!Array.isArray(plugins)) {
      throw new HarnessError('INVALID_COMPOSITION', `compose() must return an array of plugins for ${scope}`);
    }

    const provided = providedServices(plugins, scope);
    const missingInstance = INSTANCE_SERVICES.filter(service => !provided.has(service));
    if (missingInstance.length > 0) {
      throw new HarnessError(
        'MISSING_SERVICE',
        `${scope} must provide its own instance services: ${missingInstance.join(', ')}`,
      );
    }
    const inherited = new Set<string>([...this.#sharedProvides, ...CORDIS_BUILTIN_SERVICES]);
    for (const service of provided) inherited.delete(service);
    const plan = planAssembly(plugins, [...inherited], scope);

    let context = this.#root;
    for (const service of provided) {
      context = context.isolate(service);
    }
    const events = new AgentEventBus((event, error) => this.#errors.report({ event, error, agentId }));
    const container = context.use({ name: `agent:${blueprint.profile.key}:scope`, apply: () => undefined });
    let handle: AgentHandleImpl | undefined;
    try {
      await container;
      if (!container.isReady) {
        throw new HarnessError('PLUGIN_STARTUP_FAILED', `${scope} scope did not start`);
      }

      await startAssembly(container.ctx, plan, scope, events);

      const missing = REQUIRED_SERVICES.filter(service => container.ctx.get(service) === undefined);
      if (missing.length > 0) {
        throw new HarnessError('MISSING_SERVICE', `${scope} is missing required services: ${missing.join(', ')}`);
      }

      handle = new AgentHandleImpl({
        id: agentId,
        blueprint,
        context: container.ctx,
        container,
        events,
        onDispose: instance => this.#handles.delete(instance),
      });

      if (this.#closed) {
        throw new HarnessError('HOST_CLOSED', 'agent factory closed before the instance was published');
      }
      this.#handles.add(handle);
      return handle;
    } catch (error) {
      if (handle) {
        await handle.dispose();
      } else {
        await disposeQuietly(container);
      }
      throw error;
    }
  }

  broadcast(name: string, ...args: unknown[]): void {
    this.#rootEvents.emit(name, ...args);
    for (const handle of [...this.#handles]) {
      handle.broadcast(name, ...args);
    }
  }

  close(): Promise<void> {
    return (this.#closePromise ??= this.#close());
  }

  // 先等待已发起的创建，再释放实例与共享资源，避免新实例依赖已关闭的根容器。
  async #close(): Promise<void> {
    this.#closed = true;
    while (this.#creations.size > 0) {
      await Promise.allSettled([...this.#creations]);
    }
    await Promise.allSettled([...this.#handles].map(handle => handle.dispose()));
    for (const entry of [...this.#sharedStarted].reverse()) {
      await disposeQuietly(entry.fiber);
    }
    this.#sharedStarted = [];
  }
}

async function disposeQuietly(fiber: { dispose(): Promise<void> }): Promise<void> {
  try {
    await fiber.dispose();
  } catch {
    // Cordis logs cleanup failures and continues; shutdown must still finish.
  }
}
