import { DatabaseSync } from 'node:sqlite';
import { ToolExecutionError } from '@ah/core';
import { withSignal } from '@ah/tools';
import type { CheckResult, TaskResult } from '../planning/types';
import type {
  TaskEvaluation, TaskOperationDecision, TaskReceipt, TaskRequirements, TaskSnapshot, TaskValidators, TaskVersion,
} from './types';

type State = TaskSnapshot & { generation: number; progress?: string };
type FinalReceipt = Pick<TaskReceipt, 'operationId' | 'value' | 'reason'> & {
  readonly status: Exclude<TaskReceipt['status'], 'in-flight'>;
  readonly evidenceIds?: readonly string[];
};

const schema = `
  CREATE TABLE IF NOT EXISTS task_state (
    scope TEXT NOT NULL, id TEXT NOT NULL, generation INTEGER NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY (scope, id)
  );
  CREATE TABLE IF NOT EXISTS task_versions (
    scope TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY (scope, id, version),
    FOREIGN KEY (scope, id) REFERENCES task_state(scope, id)
  );
  CREATE TABLE IF NOT EXISTS task_assessments (
    scope TEXT NOT NULL, id TEXT NOT NULL, generation INTEGER NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY (scope, id, generation),
    FOREIGN KEY (scope, id, version) REFERENCES task_versions(scope, id, version)
  );
  CREATE TABLE IF NOT EXISTS task_operations (
    scope TEXT NOT NULL, id TEXT NOT NULL, sequence INTEGER NOT NULL,
    operation TEXT NOT NULL, intent TEXT NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY (scope, id, sequence), UNIQUE (scope, id, operation), UNIQUE (scope, id, intent),
    FOREIGN KEY (scope, id) REFERENCES task_state(scope, id)
  );
`;

const validId = (value: string) => /^[\p{L}\p{N}_.:@/+-]{1,256}$/u.test(value);
const validators = new Set(['program', 'model', 'human']);

function error(code: string, message: string): never {
  throw new ToolExecutionError(code, message);
}

function requirements(input: TaskRequirements, version: number): TaskVersion {
  const { goal, constraints, checks, maxRevisions = 2, parameters } = input;
  if (!goal.trim() || goal.length > 8192 || constraints.length > 32 ||
      constraints.some(value => !value.trim() || value.length > 8192) || checks.length > 32 ||
      checks.some(check => !validId(check.id) || !validId(check.validator) || !validators.has(check.kind) ||
        typeof check.required !== 'boolean' || !check.instruction.trim() || check.instruction.length > 8192) ||
      new Set(checks.map(check => check.id)).size !== checks.length ||
      !Number.isSafeInteger(maxRevisions) || maxRevisions < 0 || maxRevisions > 10 ||
      parameters && (Object.keys(parameters).length > 16 || Object.entries(parameters)
        .some(([key, value]) => !validId(key) || typeof value !== 'string' || value.length > 4096))) {
    error('TASK_INVALID_REQUIREMENTS', 'Task requirements or revision limit are invalid');
  }
  return { goal, constraints: [...constraints], checks: checks.map(check => ({
    id: check.id, kind: check.kind, validator: check.validator, required: check.required, instruction: check.instruction,
  })), maxRevisions, version, ...(parameters && { parameters: Object.fromEntries(Object.entries(parameters).sort()) }) };
}

function snapshot({ id, requirements, status, result, revisions, invalidEvidence }: State): TaskSnapshot {
  return { id, requirements, status, result, revisions, invalidEvidence };
}

// 按宿主作用域持久化需求版本、验收历史与操作回执。状态代次同时用于提交时的并发检查。
export class TaskStore {
  private readonly db: DatabaseSync;
  private readonly scope: string;
  private readonly validators: TaskValidators;

  constructor(databasePath: string, options: { readonly scope: string; readonly validators?: TaskValidators }) {
    if (!options.scope.trim()) error('TASK_SCOPE_INVALID', 'A host-selected task scope is required');
    this.scope = options.scope;
    this.validators = {
      program: { ...options.validators?.program }, model: { ...options.validators?.model }, human: { ...options.validators?.human },
    };
    this.db = new DatabaseSync(databasePath);
    try {
      this.db.exec('PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON');
      this.write(() => this.db.exec(schema));
    } catch (cause) {
      this.db.close();
      throw cause;
    }
  }

  close(): void { this.db.close(); }

  private write<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      this.db.exec('COMMIT');
      return value;
    } catch (cause) {
      try { this.db.exec('ROLLBACK'); } catch { /* SQLite may have rolled back the transaction. */ }
      throw cause;
    }
  }

  private state(id: string): State | undefined {
    const row = this.db.prepare('SELECT body FROM task_state WHERE scope = ? AND id = ?').get(this.scope, id);
    return row && JSON.parse(String(row.body)) as State;
  }

  private require(id: string): State {
    return this.state(id) ?? error('TASK_NOT_FOUND', 'Task is not available in this scope');
  }

  private update(previous: State, values: Partial<State>): State {
    const value = { ...previous, ...values, generation: previous.generation + 1 };
    const update = this.db.prepare('UPDATE task_state SET generation = ?, body = ? WHERE scope = ? AND id = ? AND generation = ?')
      .run(value.generation, JSON.stringify(value), this.scope, value.id, previous.generation);
    if (update.changes !== 1) error('TASK_CHANGED', 'Task changed during evaluation. Read the latest task');
    return value;
  }

  private rememberAssessment(value: State): void {
    this.db.prepare('INSERT INTO task_assessments VALUES (?, ?, ?, ?, ?)')
      .run(this.scope, value.id, value.generation, value.requirements.version, JSON.stringify(value.result));
  }

  get(id: string): TaskSnapshot | undefined {
    const value = this.state(id);
    return value && snapshot(value);
  }

  history(id: string): readonly TaskVersion[] {
    return this.db.prepare('SELECT body FROM task_versions WHERE scope = ? AND id = ? ORDER BY version')
      .all(this.scope, id).map(row => JSON.parse(String(row.body)) as TaskVersion);
  }

  assessments(id: string): readonly { readonly version: number; readonly result: TaskResult }[] {
    return this.db.prepare('SELECT version, body FROM task_assessments WHERE scope = ? AND id = ? ORDER BY generation')
      .all(this.scope, id).map(row => ({ version: Number(row.version), result: JSON.parse(String(row.body)) as TaskResult }));
  }

  create(input: TaskRequirements & { readonly id: string }): TaskSnapshot {
    const definition = requirements(input, 1);
    if (!validId(input.id)) error('TASK_ID_INVALID', 'Task ID is invalid');
    return this.write(() => {
      const existing = this.state(input.id);
      if (existing) {
        if (JSON.stringify(this.history(input.id)[0]) !== JSON.stringify(definition)) {
          error('TASK_ALREADY_EXISTS', 'Task identifier is already bound to different requirements');
        }
        return snapshot(existing);
      }
      const state: State = {
        id: input.id, requirements: definition, generation: 1, status: 'active', revisions: 0, invalidEvidence: [],
      };
      this.db.prepare('INSERT INTO task_state VALUES (?, ?, ?, ?)').run(this.scope, state.id, 1, JSON.stringify(state));
      this.db.prepare('INSERT INTO task_versions VALUES (?, ?, ?, ?)').run(this.scope, state.id, 1, JSON.stringify(definition));
      return snapshot(state);
    });
  }

  /** The trusted host calls this only for a new user-authored requirement version. */
  updateRequirements(id: string, expectedVersion: number, input: TaskRequirements): TaskSnapshot {
    return this.write(() => {
      const state = this.require(id);
      if (state.requirements.version !== expectedVersion) error('TASK_CHANGED', 'Task requirements version changed');
      if (state.status === 'cancelled' || state.status === 'failed') error('TASK_SETTLED', 'Task is already settled');
      const definition = requirements(input, expectedVersion + 1);
      this.db.prepare('INSERT INTO task_versions VALUES (?, ?, ?, ?)')
        .run(this.scope, id, definition.version, JSON.stringify(definition));
      return snapshot(this.update(state, { requirements: definition, status: 'active', revisions: 0, progress: undefined, result: undefined }));
    });
  }

  receipts(id: string): readonly TaskReceipt[] {
    return this.db.prepare('SELECT body FROM task_operations WHERE scope = ? AND id = ? ORDER BY sequence')
      .all(this.scope, id).map(row => JSON.parse(String(row.body)) as TaskReceipt);
  }

  /**
   * Persist dispatch intent before a side effect. Use the same semantic intent across retry call IDs.
   * A resumed in-flight or unknown operation requires reconciliation through the originating service.
   */
  beginOperation(id: string, operationId: string, intent = operationId, expectedVersion?: number): TaskOperationDecision {
    if (!validId(operationId) || !validId(intent)) error('TASK_INVALID_OPERATION', 'Operation ID or intent is invalid');
    return this.write(() => {
      const state = this.require(id);
      if (expectedVersion !== undefined && expectedVersion !== state.requirements.version) {
        error('TASK_CHANGED', 'Task requirements version changed before dispatch');
      }
      const prior = this.db.prepare('SELECT body FROM task_operations WHERE scope = ? AND id = ? AND (operation = ? OR intent = ?)')
        .all(this.scope, id, operationId, intent).map(row => JSON.parse(String(row.body)) as TaskReceipt);
      if (prior.length > 1 || prior[0] && prior[0].intent !== intent) {
        error('TASK_OPERATION_CONFLICT', 'Operation ID is already bound to another intent');
      }
      if (prior[0]) {
        return {
          action: prior[0].status === 'in-flight' || prior[0].status === 'unknown' ? 'reconcile' : 'reuse',
          receipt: prior[0],
        };
      }
      if (['completed', 'cancelled', 'failed'].includes(state.status)) error('TASK_SETTLED', 'Task is already settled');
      const receipt: TaskReceipt = { operationId, intent, taskVersion: state.requirements.version, status: 'in-flight', evidenceIds: [] };
      const updated = this.update(state, {});
      this.db.prepare('INSERT INTO task_operations VALUES (?, ?, ?, ?, ?, ?)')
        .run(this.scope, id, updated.generation, operationId, intent, JSON.stringify(receipt));
      return { action: 'dispatch', receipt };
    });
  }

  /** Only trusted execution or reconciliation adapters may publish receipts. */
  recordReceipt(id: string, input: FinalReceipt): TaskReceipt {
    return this.write(() => {
      const state = this.require(id);
      const row = this.db.prepare('SELECT body FROM task_operations WHERE scope = ? AND id = ? AND operation = ?')
        .get(this.scope, id, input.operationId);
      if (!row) error('TASK_OPERATION_NOT_FOUND', 'Operation was not registered');
      const prior = JSON.parse(String(row.body)) as TaskReceipt;
      const evidenceIds = [...new Set(input.evidenceIds ?? [])].sort();
      if (evidenceIds.length > 128 || evidenceIds.some(value => !validId(value)) || !['committed', 'failed', 'unknown'].includes(input.status)) {
        error('TASK_INVALID_RECEIPT', 'Receipt state or evidence IDs are invalid');
      }
      const receipt: TaskReceipt = {
        operationId: prior.operationId, intent: prior.intent, taskVersion: prior.taskVersion ?? null,
        status: input.status, evidenceIds, value: input.value, reason: input.reason,
      };
      const encoded = JSON.stringify(receipt);
      if (Buffer.byteLength(encoded) > 128 * 1024) error('TASK_INVALID_RECEIPT', 'Receipt exceeds the storage limit');
      if (encoded === String(row.body)) return prior;
      if (prior.status === 'committed' || prior.status === 'failed') {
        error('TASK_OPERATION_CONFLICT', 'Operation already has a final receipt');
      }
      this.update(state, {});
      this.db.prepare('UPDATE task_operations SET body = ? WHERE scope = ? AND id = ? AND operation = ?')
        .run(encoded, this.scope, id, input.operationId);
      return JSON.parse(encoded) as TaskReceipt;
    });
  }

  async evaluate(id: string, input: { readonly candidate: string; readonly signal: AbortSignal }): Promise<TaskEvaluation> {
    const state = this.require(id);
    const { signal } = input;
    signal.throwIfAborted();
    if (state.result && ['completed', 'cancelled', 'failed'].includes(state.status)) {
      return { action: 'settled', result: state.result };
    }
    // 仅当前需求版本的已提交且有效证据可支撑通过；任一版本尚未结算的操作都会阻止完成。
    const allReceipts = this.receipts(id);
    const receipts = allReceipts.filter(receipt => receipt.taskVersion === state.requirements.version);
    const invalid = new Set(state.invalidEvidence);
    const committed = receipts.filter(receipt => receipt.status === 'committed');
    const admissible = new Set(committed.flatMap(receipt => [
      ...receipt.evidenceIds.filter(ref => !invalid.has(ref)),
      ...receipt.evidenceIds.some(ref => invalid.has(ref)) || invalid.has(receipt.operationId) ? [] : [receipt.operationId],
    ]));
    // 验证器在数据库写事务外运行，最终提交时以代次拒绝并发修改后的旧评估。
    const checks: CheckResult[] = [];
    for (const check of state.requirements.checks) {
      const validator = Object.hasOwn(this.validators[check.kind] ?? {}, check.validator)
        ? this.validators[check.kind]?.[check.validator] : undefined;
      const base = { id: check.id, required: check.required };
      if (!validator) {
        checks.push({ ...base, status: 'unknown', observation: 'Required verifier is unavailable', refs: [] });
        continue;
      }
      try {
        const result = await withSignal(async () => validator({
          task: snapshot(structuredClone(state)), check: structuredClone(check), receipts: structuredClone(receipts),
          candidate: input.candidate, signal,
        }), signal);
        const refs = [...new Set(result.refs)];
        if (!['passed', 'failed', 'unknown'].includes(result.status) || typeof result.observation !== 'string' ||
            result.status === 'passed' && (!refs.length || refs.some(ref => !admissible.has(ref)))) {
          checks.push({ ...base, status: 'unknown', observation: 'Verification lacks current committed evidence', refs: [] });
        } else {
          checks.push({ ...base, status: result.status, observation: result.observation.slice(0, 8192), refs: refs.filter(ref => admissible.has(ref)) });
        }
      } catch {
        signal.throwIfAborted();
        checks.push({ ...base, status: 'unknown', observation: 'Verifier did not produce a usable result', refs: [] });
      }
    }
    const required = checks.filter(check => check.required);
    const missing = required.filter(check => check.status !== 'passed').map(check => check.id + ': ' + check.observation);
    const unsettled = allReceipts.some(receipt => receipt.status === 'in-flight' || receipt.status === 'unknown');
    if (!required.length) missing.push('No required verification is configured');
    if (unsettled) missing.push('An operation requires reconciliation');
    const status = missing.length === 0 ? 'completed' : checks.some(check => check.status === 'passed') ? 'partial' : 'blocked';
    const progress = JSON.stringify(checks.map(check => [check.id, check.status, [...check.refs].sort()]));
    const revise = status !== 'completed' && !unsettled && progress !== state.progress && state.revisions < state.requirements.maxRevisions;
    const result: TaskResult = { taskId: id, status, checks, artifacts: [], openItems: missing };
    signal.throwIfAborted();
    return this.write(() => {
      const value = this.update(state, { status, result, progress, revisions: state.revisions + Number(revise) });
      this.rememberAssessment(value);
      return { action: revise ? 'revise' : 'settled', result };
    });
  }

  cancel(id: string, reason: string): TaskSnapshot { return this.finish(id, 'cancelled', reason); }
  fail(id: string, reason: string): TaskSnapshot { return this.finish(id, 'failed', reason); }

  private finish(id: string, status: 'cancelled' | 'failed', reason: string): TaskSnapshot {
    return this.write(() => {
      const state = this.require(id);
      if (state.status === status) return snapshot(state);
      if (['completed', 'cancelled', 'failed'].includes(state.status)) error('TASK_SETTLED', 'Task is already settled');
      const result: TaskResult = { taskId: id, status, checks: state.result?.checks ?? [], artifacts: [], openItems: [reason] };
      const value = this.update(state, { status, result });
      this.rememberAssessment(value);
      return snapshot(value);
    });
  }

  // 来源改动后，凡直接引用旧证据或引用相关回执的检查都回到待核验状态。已取消或失败的任务保留终态。
  invalidateEvidence(ids: readonly string[]): readonly TaskSnapshot[] {
    if (!ids.length) return [];
    const invalid = new Set(ids);
    return this.write(() => {
      const affected: TaskSnapshot[] = [];
      for (const row of this.db.prepare('SELECT body FROM task_state WHERE scope = ? ORDER BY id').all(this.scope)) {
        const state = JSON.parse(String(row.body)) as State;
        if (state.status === 'cancelled' || state.status === 'failed') continue;
        const existing = new Set(state.invalidEvidence);
        const taskRefs = this.receipts(state.id).flatMap(receipt => receipt.evidenceIds);
        const added = taskRefs.filter(ref => invalid.has(ref) && !existing.has(ref));
        if (!added.length) continue;
        const invalidEvidence = [...new Set([...existing, ...added])].sort();
        const staleReceipts = this.receipts(state.id).filter(receipt => receipt.evidenceIds.some(ref => invalid.has(ref)));
        const affectedRefs = new Set([...invalid, ...staleReceipts.map(receipt => receipt.operationId)]);
        const checks = state.result?.checks.map(check => check.refs.some(ref => affectedRefs.has(ref))
          ? { ...check, status: 'unknown' as const, observation: 'Evidence changed and requires rechecking' } : check);
        const result = state.result && checks && checks.some((check, index) => check !== state.result?.checks[index])
          ? {
            ...state.result,
            status: checks.some(check => check.required && check.status !== 'passed')
              ? (checks.some(check => check.status === 'passed') ? 'partial' as const : 'blocked' as const)
              : state.result.status,
            checks,
            openItems: checks.filter(check => check.required && check.status !== 'passed').map(check => check.id + ': ' + check.observation),
          } : undefined;
        const value = this.update(state, {
          invalidEvidence, ...(result && { result, status: result.status, progress: undefined }),
        });
        if (result) this.rememberAssessment(value);
        affected.push(snapshot(value));
      }
      return affected;
    });
  }
}
