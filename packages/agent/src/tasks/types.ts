import type { CheckResult, TaskResult } from '../planning/types';

export type TaskValidatorKind = 'program' | 'model' | 'human';

export interface TaskCheckRequirement {
  readonly id: string;
  readonly kind: TaskValidatorKind;
  readonly validator: string;
  readonly required: boolean;
  readonly instruction: string;
}

export interface TaskRequirements {
  readonly goal: string;
  readonly constraints: readonly string[];
  readonly checks: readonly TaskCheckRequirement[];
  readonly maxRevisions?: number;
  readonly parameters?: Readonly<Record<string, string>>;
}

export interface TaskVersion extends TaskRequirements {
  readonly version: number;
  readonly maxRevisions: number;
}

export interface TaskSnapshot {
  readonly id: string;
  readonly requirements: TaskVersion;
  readonly status: TaskResult['status'] | 'active';
  readonly result?: TaskResult;
  readonly revisions: number;
  readonly invalidEvidence: readonly string[];
}

// 持久化回执绑定语义意图和需求版本，验收引用其中已提交的证据 ID。
export interface TaskReceipt {
  readonly operationId: string;
  readonly intent: string;
  /** Recovered legacy receipts may lack a version and cannot satisfy a check. */
  readonly taskVersion: number | null;
  readonly status: 'in-flight' | 'committed' | 'failed' | 'unknown';
  readonly evidenceIds: readonly string[];
  readonly value?: unknown;
  readonly reason?: string;
}

export type TaskOperationDecision =
  | { readonly action: 'dispatch'; readonly receipt: TaskReceipt }
  | { readonly action: 'reuse' | 'reconcile'; readonly receipt: TaskReceipt };

export interface TaskValidationInput {
  readonly task: TaskSnapshot;
  readonly check: TaskCheckRequirement;
  readonly receipts: readonly TaskReceipt[];
  readonly candidate: string;
  readonly signal: AbortSignal;
}

export type TaskValidator = (input: TaskValidationInput) => Pick<CheckResult, 'status' | 'observation' | 'refs'>
  | Promise<Pick<CheckResult, 'status' | 'observation' | 'refs'>>;

export type TaskValidators = Readonly<Partial<Record<TaskValidatorKind, Readonly<Record<string, TaskValidator>>>>>;

export interface TaskEvaluation {
  readonly action: 'revise' | 'settled';
  readonly result: TaskResult;
}
