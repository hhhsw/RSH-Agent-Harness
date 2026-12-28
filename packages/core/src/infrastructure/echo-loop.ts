import type { LoopPort, LoopTurnResult, ModelPort } from '../domain/ports';
import { ServiceName } from '../domain/ports';
import type { AgentPlugin } from '../application/plugin';

export function echoLoopPlugin(): AgentPlugin {
  return {
    id: 'harness.echo-loop',
    requires: [ServiceName.model],
    provides: [ServiceName.loop],
    setup(context) {
      const model = context.get(ServiceName.model) as ModelPort | undefined;
      if (!model) throw new Error(`service "${ServiceName.model}" is unavailable`);
      const loop: LoopPort = {
        async run({ message, tools, signal }): Promise<LoopTurnResult> {
          if (signal.aborted) return { status: 'cancelled' };
          if (!message) {
            return {
              status: 'protocol-error',
              error: { code: 'INVALID_INPUT', message: 'turn message is required' },
            };
          }
          const output = await model.complete({ messages: [message], tools, signal });
          if (signal.aborted || output.finishReason === 'cancelled') return { status: 'cancelled' };
          return { status: 'completed', output };
        },
      };
      context.provide(ServiceName.loop, loop);
    },
  };
}
