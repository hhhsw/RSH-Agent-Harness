import type { ModelOutput, ModelRequest } from '../domain/messages';
import type { ModelPort } from '../domain/ports';
import { ServiceName } from '../domain/ports';
import type { AgentPlugin } from '../application/plugin';

export interface DeterministicModelOptions {
  respond?: (request: ModelRequest) => string | ModelOutput | Promise<string | ModelOutput>;
}

function lastUserText(request: ModelRequest): string {
  for (let index = request.messages.length - 1; index >= 0; index -= 1) {
    const message = request.messages[index];
    if (message.role !== 'user') continue;
    return message.content
      .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
      .map(part => part.text)
      .join('');
  }
  return '';
}

// 提供无需网络的 ModelPort，测试和示例可注入固定响应来验证正常回合入口。
export function deterministicModelPlugin(options: DeterministicModelOptions = {}): AgentPlugin {
  return {
    id: 'harness.deterministic-model',
    provides: [ServiceName.model],
    setup(context) {
      const model: ModelPort = {
        async complete(request) {
          if (request.signal?.aborted) return { finishReason: 'cancelled' };
          const result = await (options.respond?.(request) ?? lastUserText(request));
          return typeof result === 'string' ? { finishReason: 'stop', text: result } : result;
        },
      };
      context.provide(ServiceName.model, model);
    },
  };
}
