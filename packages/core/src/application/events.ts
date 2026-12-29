import type { CordisComponent, CordisFiber, PluginContext } from './cordis';

type EventListener = (...args: unknown[]) => unknown;

export interface ListenerFailure {
  event: string;
  error: unknown;
  agentId?: string;
}

export type ListenerErrorHandler = (failure: ListenerFailure) => unknown;

export class ListenerErrorSink {
  #handlers = new Set<ListenerErrorHandler>();

  on(handler: ListenerErrorHandler): () => void {
    this.#handlers.add(handler);
    return () => {
      this.#handlers.delete(handler);
    };
  }

  report(failure: ListenerFailure): void {
    for (const handler of [...this.#handlers]) {
      try {
        const result = handler(failure);
        if (isThenable(result)) {
          // The error channel is the terminal sink: reporter failures are dropped, not re-reported.
          Promise.resolve(result).then(undefined, () => undefined);
        }
      } catch {
        // An error handler must not break event dispatch or other handlers.
      }
    }
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

// 按实例分发事件。同步抛错和异步拒绝都交给诊断通道，后续监听器仍可收到通知。
export class AgentEventBus {
  #listeners = new Map<string, Set<EventListener>>();
  #report: (event: string, error: unknown) => void;

  constructor(report: (event: string, error: unknown) => void) {
    this.#report = report;
  }

  on(name: string, listener: EventListener): () => boolean {
    let listeners = this.#listeners.get(name);
    if (!listeners) {
      listeners = new Set();
      this.#listeners.set(name, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.#listeners.get(name);
      if (!current || !current.delete(listener)) return false;
      if (current.size === 0) this.#listeners.delete(name);
      return true;
    };
  }

  emit(name: string, ...args: unknown[]): void {
    const listeners = this.#listeners.get(name);
    if (!listeners || listeners.size === 0) return;
    for (const listener of [...listeners]) {
      try {
        const result = listener(...args);
        if (isThenable(result)) {
          Promise.resolve(result).then(undefined, error => this.#report(name, error));
        }
      } catch (error) {
        this.#report(name, error);
      }
    }
  }
}

function wrapComponent(component: CordisComponent, events: AgentEventBus): CordisComponent {
  return {
    ...component,
    apply: context => component.apply.call(component, createPluginContext(context, events)),
  };
}

function wrapFiber(fiber: CordisFiber, events: AgentEventBus): CordisFiber {
  return {
    then: (onFulfilled, onRejected) => fiber.then(onFulfilled, onRejected),
    get ctx() {
      return createPluginContext(fiber.ctx, events);
    },
    get isReady() {
      return fiber.isReady;
    },
    dispose: () => fiber.dispose(),
  };
}

// 包装传入插件的上下文，使其后续创建的组件和隔离作用域继续使用同一个事件总线。
export function createPluginContext(raw: PluginContext, events: AgentEventBus): PluginContext {
  return {
    use: (component, config) => wrapFiber(raw.use(wrapComponent(component, events), config), events),
    get: raw.get.bind(raw),
    provide: raw.provide.bind(raw),
    effect: raw.effect.bind(raw),
    isolate: (name, label) => createPluginContext(raw.isolate(name, label), events),
    emit: (name, ...args) => events.emit(name, ...args),
    on: (name, listener) => {
      const remove = events.on(name, listener);
      raw.effect(() => remove);
      return remove;
    },
  };
}
