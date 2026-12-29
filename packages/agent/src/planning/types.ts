import type { ToolCall, ToolResult, ToolStopReason } from '@ah/core';

// 将调用、结果与对应的持久化节点绑定，供独立检查追溯。
export interface ToolEvidence {
  readonly call: ToolCall;
  readonly result: ToolResult;
  readonly nodeId: string;
  readonly callNodeId: string;
}

type CompletionEvidence = {
  readonly userInputs: readonly string[];
  readonly evidence: readonly ToolEvidence[];
};

export type CompletionCheck = (input: CompletionEvidence & {
  readonly candidateText: string;
  readonly toolStopReason?: ToolStopReason;
}) => {
  readonly openItems: readonly string[];
  readonly feedback?: string;
  readonly summary: string;
} | undefined;

export type PlanStepStatus = 'pending' | 'running' | 'done' | 'blocked' | 'skipped';

export interface PlanStep {
  readonly id: string;
  readonly title: string;
  readonly status: PlanStepStatus;
  readonly dependsOn: readonly string[];
  readonly reason?: string;
}

export interface PlanCheck {
  readonly id: string;
  readonly kind: 'shell-test';
  readonly command: string;
  /** Workspace-relative directory. Defaults to the workspace root. */
  readonly cwd?: string;
  readonly required: boolean;
}

export interface TaskPlan {
  readonly taskId: string;
  readonly version: number;
  readonly goal: string;
  readonly steps: readonly PlanStep[];
  readonly checks: readonly PlanCheck[];
}

export interface CheckResult {
  readonly id: string;
  readonly required: boolean;
  readonly status: 'passed' | 'failed' | 'unknown';
  readonly observation: string;
  readonly refs: readonly string[];
}

export interface TaskResult {
  readonly taskId: string;
  readonly status: 'completed' | 'partial' | 'blocked' | 'cancelled' | 'failed';
  readonly checks: readonly CheckResult[];
  readonly artifacts: readonly string[];
  readonly openItems: readonly string[];
}

export type PlanningNotice =
  | { type: 'plan_updated'; payload: { plan: TaskPlan } }
  | { type: 'check_result'; payload: { check: CheckResult } }
  | { type: 'plan_revised'; payload: { revision: number; reason: string } }
  | { type: 'task_end'; payload: { result: TaskResult } };
