import { recentContextBuilder } from '../application/context-builder';
import { createLayeredContextBuilder } from '../application/layered-context-builder';
import { ServiceName } from '../domain/ports';
import type { AgentBlueprint } from '../domain/profile';
import type { ContextBuilderPort } from '../domain/context';
import type { WorkingMemoryPort } from '../domain/working-memory';
import type { AgentPlugin } from '../application/plugin';

// 注册只依赖历史与预算的近期上下文策略；需要工作摘要时使用同文件的分层策略。
export function recentContextPlugin(): AgentPlugin {
  return {
    id: 'harness.recent-context',
    provides: [ServiceName.context],
    setup(context) {
      context.provide(ServiceName.context, recentContextBuilder);
    },
  };
}

export interface LayeredContextPluginOptions {
  blueprint: AgentBlueprint;
  summaryMaxChars: number;
  summaryMaxInputChars: number;
}

export function layeredContextPlugin(options: LayeredContextPluginOptions): AgentPlugin {
  return {
    id: 'harness.layered-context',
    requires: [ServiceName.memory],
    provides: [ServiceName.context],
    setup(context) {
      const memory = context.get(ServiceName.memory) as WorkingMemoryPort | undefined;
      if (!memory) throw new Error(`service "${ServiceName.memory}" is unavailable`);
      const builder: ContextBuilderPort = createLayeredContextBuilder({
        memory,
        scopeId: options.blueprint.scopeId,
        sessionId: options.blueprint.sessionId,
        summaryMaxChars: options.summaryMaxChars,
        summaryMaxInputChars: options.summaryMaxInputChars,
      });
      context.provide(ServiceName.context, builder);
    },
  };
}
