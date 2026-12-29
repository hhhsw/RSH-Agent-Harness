import { randomUUID } from 'node:crypto';
import { HarnessError } from '../domain/errors';
import { userTextMessage } from '../domain/messages';
import type { AgentBlueprint, ExecutionPolicy } from '../domain/profile';
import { parseBudgetOverrides } from '../domain/profile';
import type {
  AgentHandle,
  HarnessServiceMap,
  ServiceKey,
  TurnInput,
  TurnOutcome,
} from '../domain/ports';
import { ServiceName } from '../domain/ports';
import type { CordisFiber, PluginContext } from './cordis';
import type { AgentEventBus } from './events';

export interface AgentHandleOptions {
  id?: string;
  blueprint: AgentBlueprint;
  context: PluginContext;
  container: CordisFiber;
  events: AgentEventBus;
  onDispose(handle: AgentHandleImpl): void;
}

// 管理实例级服务与单回合执行租约；取消发给当前回合，释放容器需要等待执行结算。
export class AgentHandleImpl implements AgentHandle {
  readonly id: string;
  readonly blueprint: AgentBlueprint;

  #context: PluginContext;
  #container: CordisFiber;
  #events: AgentEventBus;
  #onDispose: (handle: AgentHandleImpl) => void;
  #state: 'ready' | 'disposed' = 'ready';
  #busy = false;
  #current?: AbortController;
  #inflight?: Promise<TurnOutcome>;
  #disposePromise?: Promise<void>;

  constructor(options: AgentHandleOptions) {
    this.id = options.id ?? randomUUID();
    this.blueprint = options.blueprint;
    this.#context = options.context;
    this.#container = options.container;
    this.#events = options.events;
    this.#onDispose = options.onDispose;
  }

  get disposed(): boolean {
    return this.#state === 'disposed';
  }

  getService<K extends ServiceKey>(name: K): HarnessServiceMap[K];
  getService(name: string): unknown;
  getService(name: string): unknown {
    if (this.disposed) {
      throw new HarnessError('AGENT_DISPOSED', `agent "${this.id}" is disposed`);
    }
    const serviceName = (ServiceName as Record<string, string>)[name] ?? name;
    const service = this.#context.get(serviceName);
    if (service === undefined) {
      throw new HarnessError(
        'SERVICE_UNAVAILABLE',
        `service "${serviceName}" is not available for agent "${this.id}"`,
      );
    }
    return service;
  }

  broadcast(name: string, ...args: unknown[]): void {
    if (!this.disposed) {
      this.#events.emit(name, ...args);
    }
  }

  runTurn(input: TurnInput): Promise<TurnOutcome> {
    if (this.disposed) return Promise.resolve({ status: 'disposed' });
    if (this.#busy) return Promise.resolve({ status: 'busy' });
    if (input?.committed === true) {
      if (typeof input.nodeId !== 'string' || input.nodeId.length === 0) {
        return Promise.reject(new TypeError('committed turn requires a nodeId'));
      }
    } else if (typeof input?.text !== 'string') {
      return Promise.reject(new TypeError('turn text must be a string'));
    }

    let budget: Partial<ExecutionPolicy> | undefined;
    try {
      budget = parseBudgetOverrides(input?.budget);
    } catch (error) {
      return Promise.reject(error);
    }

    this.#busy = true;
    const turnId = randomUUID();
    const controller = new AbortController();
    this.#current = controller;

    const completion: Promise<TurnOutcome> = this.#execute(turnId, input, budget, controller).finally(() => {
      this.#busy = false;
      if (this.#current === controller) this.#current = undefined;
      if (this.#inflight === completion) this.#inflight = undefined;
    });
    this.#inflight = completion;
    return completion;
  }

  async #execute(
    turnId: string,
    input: TurnInput,
    budget: Partial<ExecutionPolicy> | undefined,
    controller: AbortController,
  ): Promise<TurnOutcome> {
    try {
      input.onStart?.(turnId);
      const tools = this.getService('tools').list();
      const loop = this.getService('loop');
      const committed = input.committed === true;
      const result = await loop.run({
        turnId,
        message: committed ? undefined : userTextMessage(input.text ?? ''),
        tools,
        signal: controller.signal,
        nodeId: input.nodeId ?? null,
        committed,
        branchId: input.branchId,
        expectedVersion: input.expectedVersion,
        requestId: input.requestId,
        temporaryMaterials: input.temporaryMaterials,
        budget,
        model: input.model,
        stream: input.stream,
        onModelEvent: input.onModelEvent,
        onToolEvent: input.onToolEvent,
        control: input.control,
      });
      if (result.status === 'completed') {
        return { status: 'completed', turnId, output: result.output, trace: result.trace };
      }
      if (result.status === 'cancelled' || result.status !== 'deadline' && controller.signal.aborted) {
        return { status: 'cancelled', turnId, trace: result.trace };
      }
      return { status: result.status, turnId, error: result.error, trace: result.trace };
    } catch (error) {
      if (controller.signal.aborted) {
        return { status: 'cancelled', turnId };
      }
      throw error;
    }
  }

  cancel(): void {
    this.#current?.abort();
  }

  dispose(): Promise<void> {
    return (this.#disposePromise ??= this.#dispose());
  }

  async #dispose(): Promise<void> {
    this.#state = 'disposed';
    this.#current?.abort();
    if (this.#inflight) {
      await this.#inflight.catch(() => undefined);
    }
    try {
      await this.#container.dispose();
    } finally {
      this.#onDispose(this);
    }
  }
}
