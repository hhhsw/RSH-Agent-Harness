import type { ToolDefinition, ToolRegistry } from '../domain/ports';
import { ServiceName } from '../domain/ports';
import type { AgentPlugin } from '../application/plugin';

const CATALOG = new Map<string, string>([
  ['probe.alpha', 'Deterministic alpha probe'],
  ['probe.beta', 'Deterministic beta probe'],
  ['probe.shared', 'Probe whose result identifies its owning agent'],
]);

export interface ProbeToolsOptions {
  instanceId: string;
  tools: readonly string[];
}

// 探针回传实例 ID，测试可凭同名工具的结果核对服务隔离与路由归属。
export function probeToolsPlugin(options: ProbeToolsOptions): AgentPlugin {
  return {
    id: 'harness.probe-tools',
    provides: [ServiceName.tools],
    setup(context) {
      const definitions = new Map<string, ToolDefinition>();
      for (const name of options.tools) {
        const description = CATALOG.get(name);
        if (description === undefined) {
          throw new Error(`unknown probe tool "${name}"`);
        }
        definitions.set(name, {
          name,
          description,
          parameters: { type: 'object' },
          async execute(args) {
            return { instanceId: options.instanceId, tool: name, arguments: args ?? null };
          },
        });
      }
      const registry: ToolRegistry = {
        list: () => [...definitions.values()].map(({ name, description, parameters }) => ({ name, description, parameters })),
        get: name => definitions.get(name),
      };
      context.provide(ServiceName.tools, registry);
    },
  };
}
