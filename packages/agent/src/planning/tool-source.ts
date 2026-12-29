import { ToolExecutionError } from '@ah/core';
import type { ToolDefinition, ToolExecutionContext } from '@ah/core';
import type { ToolSource } from '@ah/tools';
import type { TaskPlan } from './types';
import { stepStatuses, type validateChange } from './validation';

type PlanChange = Parameters<typeof validateChange>[0];
type WritePlan = (change: PlanChange, context: ToolExecutionContext) => TaskPlan;
const STATUS_DESCRIPTION = 'Use ' + stepStatuses.join(', ')
  + '. The aliases in_progress and completed are accepted and stored as running and done.';
const statusAliases = new Map([['completed', 'done'], ['in_progress', 'running']]);

// 模型只经由计划工具读取和提交当前回合的计划变更，版本与验收约束由规划器校验。
export function planningToolSource(read: (turnId: string) => TaskPlan | undefined, write: WritePlan): ToolSource {
  const string = { type: 'string' };
  const stringList = { type: 'array', items: string };
  const step = {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { ...string, description: 'Unique ID of 1 to 64 ASCII letters, digits, hyphens or underscores.' },
      title: { ...string, description: 'User-facing step title, 1 to 300 characters.' },
      status: { ...string, description: STATUS_DESCRIPTION },
      dependsOn: { ...stringList, description: 'IDs of steps in this plan that must be done before this step runs or finishes.' },
      reason: { ...string, description: 'Explain a blocked or skipped step. Omit when not needed.' },
    },
    required: ['id', 'title', 'status'],
  };
  const check = {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: string, kind: string, command: string, required: { type: 'boolean' },
      cwd: { ...string, description: 'Workspace-relative working directory. Defaults to the workspace root.' },
    },
    required: ['id', 'kind', 'command', 'required'],
  };
  const definitions: ToolDefinition[] = [{
    name: 'todo_read',
    description: 'Read the current structured plan. A new task starts at version zero.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    async execute(_args, context) { return read(context.turnId) ?? { version: 0 }; },
  }, {
    name: 'todo_write',
    description: 'Create or replace a plan for a multistep task, using expectedVersion from todo_read. '
      + STATUS_DESCRIPTION + ' Only one step can be running, and a running or done step requires all its dependencies to be done. '
      + 'Use kind shell-test with the registered command alias when the task needs actual tests. '
      + 'Keep required checks across revisions. Skip planning for a simple question.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        expectedVersion: { type: 'integer', description: 'The current version from todo_read, or 0 for a new plan.' },
        goal: string,
        steps: { type: 'array', items: step, description: 'Supply the full plan with 1 to 16 steps.' },
        checks: { type: 'array', items: check, description: 'Optional shell test checks. Omit to keep existing checks.' },
      },
      required: ['expectedVersion', 'goal', 'steps'],
    },
    async onInvalidArguments() {
      throw new ToolExecutionError('INVALID_ARGUMENTS', 'Pass an integer expectedVersion, a string goal, and a steps array. '
        + 'Each step needs string id, title and status. Omit unset optional fields. When revising, read the current plan first.');
    },
    async execute(args, context) {
      const change = args as PlanChange;
      // Store only canonical statuses so journal recovery and validation keep the same contract.
      const steps = change.steps.map(step => ({ ...step, status: statusAliases.get(step.status) ?? step.status }));
      return write({ ...change, steps }, context);
    },
  }];
  return {
    id: 'local.planning',
    version: '0.6.0',
    permission: () => 'read-only',
    async list(signal) { signal.throwIfAborted(); return definitions; },
    async dispose() {},
  };
}
