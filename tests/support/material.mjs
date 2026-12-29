import {
  ServiceName,
  ToolExecutionError,
} from '@ah/core';

export function makeBlueprint({
  key = 'agent',
  tools = ['material_read'],
  scopeId = 'project-a',
  principal = 'agent-a',
  sessionId = 'session-a',
  maxTurns = 4,
  maxToolCalls,
  deadlineMs,
  rolePrompt = 'You are an assistant. Call the provided read tool when you need a material; never guess.',
  model = 'deterministic',
} = {}) {
  return {
    profile: {
      key,
      version: 1,
      rolePrompt,
      model,
      tools,
      executionPolicy: {
        maxTurns,
        ...(maxToolCalls !== undefined ? { maxToolCalls } : {}),
        ...(deadlineMs !== undefined ? { deadlineMs } : {}),
      },
    },
    location: 'conversation',
    principal,
    scopeId,
    sessionId,
  };
}

// 测试握手从实际执行到达的边界释放，不靠休眠猜测取消或重放的时点。
export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function lastToolResults(request) {
  const last = request.messages[request.messages.length - 1];
  if (!last || last.role !== 'tool') return [];
  return last.content.filter(block => block.type === 'tool-result');
}

export function toolResults(request) {
  const results = [];
  for (const message of request.messages) {
    if (message.role !== 'tool') continue;
    for (const block of message.content) {
      if (block.type === 'tool-result') results.push(block);
    }
  }
  return results;
}

export function materialToolsPlugin({ tools, materials, onExecute, beforeExecute }) {
  return {
    id: 'test.material-tools',
    provides: [ServiceName.tools],
    setup(context) {
      const definitions = new Map();
      for (const name of tools) {
        if (name !== 'material_read') throw new Error(`unknown material tool "${name}"`);
        definitions.set(name, {
          name,
          description: 'Read a material that belongs to the current scope',
          parameters: {
            type: 'object',
            properties: { materialId: { type: 'string' } },
            required: ['materialId'],
            additionalProperties: false,
          },
          async execute(args, execution) {
            if (onExecute) onExecute(args, execution);
            if (beforeExecute) await beforeExecute(args, execution);
            // 材料标识须与执行作用域同时匹配，避免同名材料跨项目时命中错误夹具。
            const material = materials.find(candidate =>
              candidate.scopeId === execution.scopeId && candidate.materialId === args.materialId);
            if (!material) {
              throw new ToolExecutionError('RESOURCE_UNAVAILABLE', 'material is not available');
            }
            return {
              materialId: material.materialId,
              scopeId: execution.scopeId,
              text: material.text,
              sourceId: material.sourceId ?? `material:${material.materialId}`,
            };
          },
        });
      }
      const registry = {
        list: () => [...definitions.values()].map(({ name, description, parameters }) => ({
          name,
          description,
          parameters,
        })),
        get: name => definitions.get(name),
      };
      context.provide(ServiceName.tools, registry);
    },
  };
}
