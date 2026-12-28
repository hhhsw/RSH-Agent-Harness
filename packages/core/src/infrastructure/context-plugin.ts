import { recentContextBuilder } from '../application/context-builder';
import { createLayeredContextBuilder } from '../application/layered-context-builder';
import { ServiceName } from '../domain/ports';
import type { AgentBlueprint } from '../domain/profile';
import type { ContextBuilderPort } from '../domain/context';
import type { WorkingMemoryPort } from '../domain/working-memory';
import type { AgentPlugin } from '../application/plugin';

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
