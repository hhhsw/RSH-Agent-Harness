// 以窄接口隔离 Cordis，运行时装配只依赖这里列出的服务查找、插件作用域和生命周期操作。
export interface CordisFiber extends PromiseLike<unknown> {
  readonly ctx: PluginContext;
  readonly isReady: boolean;
  dispose(): Promise<void>;
}

export interface CordisComponent {
  name?: string;
  inject?: readonly string[];
  provide?: readonly string[];
  apply(context: PluginContext): unknown;
}

export interface PluginContext {
  use(plugin: CordisComponent, config?: unknown): CordisFiber;
  get(name: string, strict?: boolean): unknown;
  provide(name: string, value: unknown): () => void;
  isolate(name: string, label?: symbol): PluginContext;
  on(name: string, listener: (...args: unknown[]) => unknown): () => boolean;
  emit(name: string, ...args: unknown[]): void;
  effect(execute: () => void | (() => void), label?: string): unknown;
}

type CordisModule = { Context: new () => unknown };

let modulePromise: Promise<CordisModule> | undefined;

export async function createRootContext(): Promise<PluginContext> {
  const module = await (modulePromise ??= import('cordis') as unknown as Promise<CordisModule>);
  return new module.Context() as PluginContext;
}
