import { ToolExecutionError } from '@ah/core';
import type { PlanCheck, PlanStep, PlanStepStatus, TaskPlan } from './types';
import { normalizedTestCwd } from './checks';

export const stepStatuses = ['pending', 'running', 'done', 'blocked', 'skipped'] as const satisfies readonly PlanStepStatus[];
const validStatuses = new Set<string>(stepStatuses);
const identifier = /^[a-zA-Z0-9_-]{1,64}$/u;
const MAX_STEPS = 16;
const MAX_CHECKS = 12;

type PlanChange = {
  expectedVersion: number;
  goal: string;
  steps: readonly { id: string; title: string; status: string; dependsOn?: readonly string[]; reason?: string }[];
  checks?: readonly { id: string; kind: string; command: string; cwd?: string; required: boolean }[];
};

function reject(message: string): never {
  throw new ToolExecutionError('PLAN_INVALID', message);
}

function label(value: string, field: string): string {
  const clean = value.trim();
  if (!clean || clean.length > 300) reject(field + ' must contain one to 300 characters');
  return clean;
}

// 依赖图必须无环。执行中或已完成步骤的依赖都必须先完成。
function validateGraph(steps: readonly PlanStep[]): void {
  const graph = new Map(steps.map(step => [step.id, step]));
  const done = new Set<string>();
  const visiting = new Set<string>();
  function visit(step: PlanStep): void {
    if (visiting.has(step.id)) reject('Plan dependencies contain a cycle');
    if (done.has(step.id)) return;
    visiting.add(step.id);
    for (const id of step.dependsOn) {
      const dependency = graph.get(id);
      if (!dependency) reject('Plan dependency names an unknown step');
      if ((step.status === 'running' || step.status === 'done') && dependency.status !== 'done') {
        reject('Active and completed steps need completed dependencies');
      }
      visit(dependency);
    }
    visiting.delete(step.id);
    done.add(step.id);
  }
  for (const step of steps) visit(step);
}

// 变更以当前版本为前置条件，并保留既有的必需检查，避免通过修改计划绕过验收。
export function validateChange(change: PlanChange, previous: TaskPlan | undefined, taskId: string): TaskPlan {
  const version = previous?.version ?? 0;
  if (change.expectedVersion !== version) {
    throw new ToolExecutionError('PLAN_CONFLICT', 'Read the current plan with todo_read and use its version as expectedVersion.');
  }
  if (!change.steps.length || change.steps.length > MAX_STEPS || (change.checks?.length ?? 0) > MAX_CHECKS) {
    reject('Plan must contain 1 to 16 steps and at most 12 checks');
  }
  const stepIds = new Set<string>();
  const steps: PlanStep[] = [];
  let active = 0;
  for (const [index, source] of change.steps.entries()) {
    const id = source.id;
    const field = 'steps[' + index + ']';
    if (!identifier.test(id)) reject(field + '.id must use 1 to 64 ASCII letters, digits, hyphens or underscores.');
    if (stepIds.has(id)) reject(field + '.id duplicates an earlier step ID. Use unique IDs in steps and dependsOn.');
    if (!validStatuses.has(source.status)) reject(field + '.status must be one of: ' + stepStatuses.join(', ') + '.');
    const status = source.status as PlanStepStatus;
    if (status === 'running' && ++active > 1) {
      reject(field + '.status would create a second running step. Keep only one running step.');
    }
    if ((status === 'blocked' || status === 'skipped') && !source.reason?.trim()) {
      reject(field + '.reason is required when status is blocked or skipped.');
    }
    const dependsOn = [...new Set(source.dependsOn ?? [])];
    if (dependsOn.length > MAX_STEPS) reject('Step dependency list is too long');
    stepIds.add(id);
    steps.push({
      id, title: label(source.title, field + '.title'), status, dependsOn,
      ...(source.reason === undefined ? {} : { reason: label(source.reason, field + '.reason') }),
    });
  }
  validateGraph(steps);

  const checks: PlanCheck[] = [];
  const checkIds = new Set<string>();
  for (const check of change.checks ?? previous?.checks ?? []) {
    const cwd = normalizedTestCwd(check.cwd);
    if (!identifier.test(check.id) || checkIds.has(check.id) || check.kind !== 'shell-test'
      || !identifier.test(check.command) || typeof check.required !== 'boolean' || cwd === undefined) {
      reject('Checks must be unique and identify a trusted test command');
    }
    checkIds.add(check.id);
    checks.push({ ...check, kind: 'shell-test', ...(check.cwd === undefined ? {} : { cwd }) });
  }
  for (const required of previous?.checks.filter(check => check.required) ?? []) {
    const retained = checks.find(check => check.id === required.id);
    if (!retained?.required || retained.command !== required.command || (retained.cwd ?? '.') !== (required.cwd ?? '.')) {
      reject('Required checks must remain in the plan');
    }
  }
  return { taskId, version: version + 1, goal: label(change.goal, 'Plan goal'), steps, checks };
}
