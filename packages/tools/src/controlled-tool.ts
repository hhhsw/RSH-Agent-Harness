import { ToolExecutionError } from '@ah/core';
import type { ToolDefinition, ToolExecutionContext } from '@ah/core';
import { WorkspaceError } from '@ah/workspace';

export function controlledTool<Args>(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
  handler: (args: Args, context: ToolExecutionContext) => Promise<unknown>,
): ToolDefinition {
  return {
    name,
    description,
    parameters: { type: 'object', additionalProperties: false, properties, required },
    async execute(args, context) {
      try {
        return await handler(args as Args, context);
      } catch (error) {
        if (error instanceof WorkspaceError) throw new ToolExecutionError(error.code, error.message);
        throw error;
      }
    },
  };
}
