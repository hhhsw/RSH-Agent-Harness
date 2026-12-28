import { HarnessError } from '../../domain/errors';
import { ServiceName } from '../../domain/ports';
import type { WorkingMemoryPort } from '../../domain/working-memory';
import type { AgentPlugin } from '../../application/plugin';

export function noMemoryPlugin(): AgentPlugin {
  return {
    id: 'harness.no-memory',
    provides: [ServiceName.memory],
    setup(context) {
      const memory: WorkingMemoryPort = {
        async read() {
          return { latest: null, applicable: [] };
        },
        async compact() {
          throw new HarnessError(
            'MEMORY_UNAVAILABLE',
            'working memory summarization is not enabled for this run',
          );
        },
      };
      context.provide(ServiceName.memory, memory);
    },
  };
}
