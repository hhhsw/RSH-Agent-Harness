import type { AgentFactory, AgentHandle, CommittedToolBatch, LocalSession, ModelEvent, ModelUsage, StoredMessage, ToolEvent, TurnOutcome } from '@ah/core';
import type { LocalMemoryChange, SystemBReceipt, SystemBScope } from '@ah/memory';
import type { WriteReceipt } from '@ah/tools';
import type { InteractionPort, PermissionMode } from '@ah/workspace';
import { AgentConfigError, type ModelSelection } from './config';
import type { bootstrapAgent } from './bootstrap';
import type { McpStatus } from '@ah/mcp';
import type { ExtensionStatus } from '@ah/extensions';
import type { SkillDescriptor, SkillDiagnostic, SkillPin } from '@ah/skills';
import { randomUUID } from 'node:crypto';
import { InputQueue, type QueuedInput } from './input-queue';
import type { Planner } from './planning/planner';
import type { PlanningNotice, TaskPlan, TaskResult } from './planning/types';
import { restoreToolBatches } from './planning/checks';
import { SessionEvents } from './session-events';
import type { AgentSystemBNotice } from './system-b';

type StartedTurnOutcome = Exclude<TurnOutcome, { status: 'busy' | 'disposed' }>;
type AgentState = 'idle' | 'running' | 'waiting' | 'cancelling' | 'disposed';
type TurnEvent =
  | { type: 'turn_start'; payload: { source?: 'follow-up' } }
  | { type: 'turn_end'; payload: { outcome: StartedTurnOutcome; source?: 'follow-up' } }
  | { type: 'draft_discarded'; payload: { reason: 'steering' | 'revision' | 'stopped' } }
  | { type: 'steering_applied'; payload: { inputId: string } }
  | { type: 'skill_loaded'; callId: string; payload: SkillPin };

type SessionModelEvent<Event extends ModelEvent = ModelEvent> = Event extends ModelEvent
  ? { type: Event['type']; round: number; payload: Omit<Event, 'type' | 'turnId' | 'round'> }
  : never;

type Assembly = Awaited<ReturnType<typeof bootstrapAgent>>;
type ToolNotice = { callId: string } & (
  | { type: 'tool_start'; payload: { name: string } }
  | { type: 'tool_end'; payload: Omit<Extract<ToolEvent, { type: 'tool_end' }>, 'type' | 'turnId' | 'callId' | 'round'> }
  | { type: 'tool_receipt'; payload: WriteReceipt }
  | { type: 'interaction_requested'; payload: { id: string; kind: 'approve' | 'question' } }
  | { type: 'interaction_resolved'; payload: { id: string; outcome: 'approved' | 'denied' | 'answered' | 'cancelled' | 'failed' } }
);
type SessionEvent = TurnEvent | SessionModelEvent | ToolNotice | PlanningNotice | AgentSystemBNotice;

export interface AgentEventCursor {
  readonly streamId: string;
  readonly seq: number;
}

type SnapshotNotice = { type: 'snapshot_changed'; payload: { field: 'branch' | 'model' | 'permission' | 'inputs' } };
type SessionNotice = SnapshotNotice | Extract<AgentSystemBNotice, { type: 'memory_retention' }>;

export type AgentEvent = ((SessionEvent & { turnId: string }) | (SessionNotice & { turnId?: never })) & AgentEventCursor & {
  schemaVersion: 1;
  sessionId: string;
  branchId: string;
  taskId?: string;
  timestamp: string;
};

export interface PendingAgentInteraction {
  readonly id: string;
  readonly turnId: string;
  readonly callId: string;
  readonly kind: 'approve' | 'question';
}

export interface AgentSnapshot {
  readonly schemaVersion: 1;
  readonly cursor: AgentEventCursor;
  readonly sessionId: string;
  readonly branchId: string;
  readonly modelId: string;
  readonly permissionMode: PermissionMode;
  readonly state: AgentState;
  readonly activeTurnId?: string;
  readonly draft?: { readonly round: number; readonly model: string; readonly text: string };
  readonly lastTurn?: StartedTurnOutcome;
  readonly plan?: TaskPlan;
  readonly task?: TaskResult;
  readonly pendingInteractions: readonly PendingAgentInteraction[];
  readonly queuedInputs: readonly QueuedInput[];
  readonly memory?: Readonly<{ projection?: Extract<AgentSystemBNotice, { type: 'memory_projection' }>['payload'];
    extraction?: Extract<AgentSystemBNotice, { type: 'memory_extraction' }>['payload'] }>;
}

type Listener = (event: AgentEvent) => unknown;

export interface AgentSession {
  readonly id: string;
  readonly modelId: string;
  readonly state: AgentState;
  readonly tools: Assembly['tools'];
  readonly unavailableTools: Assembly['unavailableTools'];
  readonly permissions: Assembly['permissions'];
  prompt(text: string, options?: { requestId?: string }): Promise<TurnOutcome>;
  /** With a cursor, replay retained events before live delivery. An unavailable cursor requires a new snapshot. */
  subscribe(listener: Listener, options?: { after: AgentEventCursor }): () => void;
  /** Read on each connection. The cursor orders events, while the snapshot also samples current runtime state. */
  getSnapshot(): AgentSnapshot;
  readHistory(): Promise<readonly StoredMessage[]>;
  systemBReceipt(scope: SystemBScope, operation: string): Promise<SystemBReceipt | undefined>;
  abort(): Promise<void>;
  dispose(): Promise<void>;
  setModel(modelId: string): Promise<void>;
  cyclePermissionMode(): PermissionMode;
  mcpStatus(): readonly McpStatus[];
  reconnectMcp(serverId: string): Promise<void>;
  disableMcp(serverId: string): Promise<void>;
  getMcpPrompt(serverId: string, name: string, args: Record<string, string>): Promise<unknown>;
  getPlan(): TaskPlan | undefined;
  getTaskResult(): TaskResult | undefined;
  pendingInputs(): readonly QueuedInput[];
  steer(text: string): Promise<void>;
  followUp(text: string): Promise<void>;
  resumeInputs(): Promise<void>;
  skillStatus(): { skills: readonly SkillDescriptor[]; selection?: readonly string[]; diagnostics: readonly SkillDiagnostic[] };
  selectSkills(ids?: readonly string[]): Promise<void>;
  extensionStatus(): readonly ExtensionStatus[];
  runExtensionCommand(name: string, args: string): Promise<unknown>;
  unloadExtension(id: string): Promise<void>;
  resumeTurn(): Promise<TurnOutcome>;
  fork(branchId: string): Promise<unknown>;
  checkoutBranch(branchId: string): Promise<unknown>;
  listSessions(): ReturnType<Assembly['listSessions']>;
  inspectLocalState(): Promise<unknown>;
  inspectContext(): Promise<unknown>;
  compactContext(): Promise<unknown>;
  readMemory(): ReturnType<NonNullable<Assembly['markdownMemory']>['read']>;
  memoryReceipt(operation: string): ReturnType<NonNullable<Assembly['markdownMemory']>['receipt']>;
  changeMemory(input: LocalMemoryChange): ReturnType<NonNullable<Assembly['markdownMemory']>['change']>;
}

// 维护 SDK 会话的活动回合、交互和输入队列，并把执行层通知映射成带游标的宿主事件。
export class LocalAgentSession implements AgentSession {
  readonly id: string;
  #assembly: Assembly;
  readonly unavailableTools: Assembly['unavailableTools'];
  readonly permissions: Assembly['permissions'];
  #factory: AgentFactory;
  #handle: AgentHandle;
  #disposeTools: Assembly['disposeTools'];
  #model: ModelSelection;
  #planner: Planner;
  #inputs = new InputQueue();
  #streaming: boolean;
  #lastModelUsage: ModelUsage | null = null;
  #signal?: AbortSignal;
  #events = new SessionEvents();
  #branchId: string;
  #snapshotPermissionMode: PermissionMode;
  #activeTurnId?: string;
  #lastTurn?: StartedTurnOutcome;
  #draft?: NonNullable<AgentSnapshot['draft']>;
  #pending?: Promise<TurnOutcome>;
  #management?: Promise<unknown>;
  #preflight?: AbortController;
  #cancelRequested = false;
  #interactions = new Map<string, PendingAgentInteraction>();
  #disposal?: Promise<void>;
  #stopObservingMode: () => void;
  #memory: NonNullable<AgentSnapshot['memory']> = {};

  constructor(
    assembly: Assembly,
    model: ModelSelection,
    planner: Planner,
    streaming: boolean,
    signal?: AbortSignal,
  ) {
    this.id = assembly.handle.blueprint.sessionId;
    this.#factory = assembly.factory;
    this.#assembly = assembly;
    this.#handle = assembly.handle;
    this.#disposeTools = assembly.disposeTools;
    this.unavailableTools = assembly.unavailableTools;
    this.permissions = assembly.permissions;
    this.#model = model;
    this.#planner = planner;
    this.#branchId = assembly.branchId;
    this.#snapshotPermissionMode = assembly.mode.mode;
    planner.setNotify((turnId, event) => this.#emit(turnId, event));
    this.#streaming = streaming;
    this.#signal = signal;
    this.#stopObservingMode = assembly.mode.onChange(mode => {
      if (this.#disposal) return;
      this.#snapshotPermissionMode = mode;
      this.#snapshotChanged('permission');
    });
    signal?.addEventListener('abort', this.#onAbort, { once: true });
  }

  get state(): AgentState {
    if (this.#disposal) return 'disposed';
    if (this.#cancelRequested) return 'cancelling';
    if (this.#interactions.size > 0) return 'waiting';
    return this.#pending || this.#management ? 'running' : 'idle';
  }

  get modelId(): string {
    return this.#model.modelId;
  }

  get tools(): Assembly['tools'] {
    return this.#assembly.tools;
  }

  #local() {
    const session = this.#assembly.persisted;
    if (!session) throw new AgentConfigError('This command requires local session storage.');
    return session;
  }

  #idle(): void {
    if (this.state !== 'idle') throw new AgentConfigError('Wait for the active turn to finish.');
  }

  cyclePermissionMode(): PermissionMode {
    this.#idle();
    return this.#assembly.mode.cycle();
  }

  #noPlanMutation(): void {
    if (this.permissions.mode === 'plan') throw new AgentConfigError('Plan mode only permits read-only tools and previews.');
  }

  resumeTurn(): Promise<TurnOutcome> {
    this.#local();
    this.#idle();
    return this.#start('', undefined, undefined, true);
  }

  fork(branchId: string): Promise<unknown> {
    return this.#manageLocal(async session => {
      const branch = await session.fork(branchId, undefined, { checkout: true });
      this.#branchId = branch.branchId;
      this.#lastTurn = undefined;
      this.#memory = {};
      this.#lastModelUsage = null;
      this.#planner.reset();
      return branch;
    });
  }

  checkoutBranch(branchId: string): Promise<unknown> {
    return this.#manageLocal(async session => {
      const branch = await session.checkoutBranch(branchId);
      this.#branchId = branch.branchId;
      this.#lastTurn = undefined;
      this.#memory = {};
      this.#lastModelUsage = null;
      this.#planner.reset();
      return branch;
    });
  }

  // 管理本地状态时独占会话，并用权限租约约束操作期间的模式；待处理输入必须先解决。
  async #manageLocal<T>(operation: (session: LocalSession) => Promise<T>): Promise<T> {
    this.#idle();
    if (this.#inputs.snapshot().length) throw new AgentConfigError('Resolve queued inputs before managing local state.');
    const releaseMode = this.#assembly.mode.acquire();
    const branchId = this.#branchId;
    const controller = new AbortController();
    this.#preflight = controller;
    const pending = Promise.resolve().then(() => operation(this.#local()));
    this.#management = pending;
    try { return await pending; }
    finally {
      releaseMode();
      this.#management = undefined;
      this.#preflight = undefined;
      this.#cancelRequested = false;
      if (branchId !== this.#branchId) this.#snapshotChanged('branch');
    }
  }

  listSessions() { return this.#assembly.listSessions(); }

  async readHistory(): Promise<readonly StoredMessage[]> {
    const session = this.#handle.getService('session');
    const branch = await session.activeBranch?.();
    return structuredClone(await session.read(branch?.headNodeId ?? null));
  }

  async systemBReceipt(scope: SystemBScope, operation: string): Promise<SystemBReceipt | undefined> {
    if (this.#disposal || !this.#assembly.systemB) throw new AgentConfigError('System B memory is unavailable.');
    return this.#assembly.systemB.receipt(this.#branchId, scope, operation);
  }

  async inspectLocalState(): Promise<unknown> {
    const branch = await this.#local().activeBranch();
    const memory = this.#assembly.markdownMemory?.scope;
    try {
      const summary = branch.headNodeId && this.#assembly.workingMemory
        ? (await this.#assembly.workingMemory.read({
          scopeId: this.#handle.blueprint.scopeId, sessionId: this.id,
          branchId: branch.branchId, headNodeId: branch.headNodeId,
        })).latest : null;
      return {
        sessionId: this.id, branch, memory,
        summary: summary && {
          id: summary.id, branchId: summary.branchId, version: summary.version,
          coveredThroughNodeId: summary.coveredThroughNodeId, sourceNodeIds: summary.sourceNodeIds,
        },
      };
    } catch (error) {
      return {
        sessionId: this.id, branch, memory,
        summaryDiagnostic: error instanceof Error ? error.message : 'Working summary could not be read.',
      };
    }
  }

  async inspectContext(): Promise<unknown> {
    const branch = await this.#handle.getService('session').activeBranch?.();
    const history = await this.#handle.getService('session').read(branch?.headNodeId ?? null);
    const summary = branch?.headNodeId && this.#assembly.workingMemory
      ? (await this.#assembly.workingMemory.read({
        scopeId: this.#handle.blueprint.scopeId, sessionId: this.id, branchId: branch.branchId, headNodeId: branch.headNodeId,
      })).latest : null;
    return {
      branch, historyCharacterEstimate: JSON.stringify(history.map(node => node.message)).length,
      characterBudget: this.#assembly.budget, lastModelUsage: this.#lastModelUsage,
      projectInstructions: await this.#assembly.inspectProjectInstructions(history),
      lastRequestInstructions: this.#assembly.lastProjectInstructions,
      lastRequestContext: this.#assembly.lastRequestContext,
      ...(this.#assembly.systemB && { systemB: structuredClone(this.#memory) }),
      summary: summary && { branchId: summary.branchId, version: summary.version, sourceNodeIds: summary.sourceNodeIds, coveredThroughNodeId: summary.coveredThroughNodeId },
    };
  }

  compactContext(): Promise<unknown> {
    return this.#manageLocal(async session => {
      const branch = await session.activeBranch();
      if (!branch.headNodeId) throw new AgentConfigError('There is no committed history to compact.');
      const history = await session.read(branch.headNodeId);
      const lastUser = history.map(node => node.message.role === 'user' && node.inputKind !== 'steering').lastIndexOf(true);
      const memory = this.#assembly.workingMemory!;
      const scope = { scopeId: this.#handle.blueprint.scopeId, sessionId: this.id, branchId: branch.branchId, headNodeId: branch.headNodeId };
      const { latest } = await memory.read(scope);
      const covered = latest ? history.findIndex(node => node.nodeId === latest.coveredThroughNodeId) : -1;
      const turns = history.slice(covered + 1, Math.max(0, lastUser));
      const end = turns.at(-1);
      if (!end) return latest;
      return memory.compact({
        ...scope, prior: latest, turns, coveredThroughNodeId: end.nodeId,
        maxSummaryChars: Math.min(1200, Math.floor(this.#assembly.budget.maxChars / 3)),
        maxInputChars: 8000, signal: this.#preflight?.signal,
      });
    });
  }

  async readMemory() {
    const memory = this.#assembly.markdownMemory;
    if (!memory) throw new AgentConfigError('Memory requires local storage.');
    return memory.read();
  }

  async memoryReceipt(operation: string) {
    const memory = this.#assembly.markdownMemory;
    if (!memory) throw new AgentConfigError('Memory requires local storage.');
    return memory.receipt(operation);
  }

  changeMemory(input: LocalMemoryChange) {
    return this.#manageLocal(async () => {
      this.#noPlanMutation();
      const memory = this.#assembly.markdownMemory!;
      const signal = this.#preflight!.signal;
      return memory.change({ ...input, signal: input.signal ? AbortSignal.any([signal, input.signal]) : signal });
    });
  }

  mcpStatus(): readonly McpStatus[] {
    return this.#assembly.mcp?.status() ?? [];
  }

  reconnectMcp(serverId: string): Promise<void> {
    return this.#manageMcp(async (manager, signal) => {
      this.#noPlanMutation();
      await manager.reconnect(serverId, signal);
      await this.#assembly.publishTools(signal);
    });
  }

  disableMcp(serverId: string): Promise<void> {
    return this.#manageMcp(async (manager, signal) => {
      await manager.disable(serverId);
      await this.#assembly.publishTools(signal);
    });
  }

  getMcpPrompt(serverId: string, name: string, args: Record<string, string>): Promise<unknown> {
    return this.#manageMcp(async (manager, signal) => {
      this.#noPlanMutation();
      const turnId = randomUUID();
      this.#activeTurnId = turnId;
      try {
        return await manager.getPrompt(serverId, name, args, {
          principal: this.#handle.blueprint.principal, scopeId: this.#handle.blueprint.scopeId,
          sessionId: this.id, turnId, callId: randomUUID(), signal,
        });
      } finally {
        this.#activeTurnId = undefined;
      }
    });
  }

  async #manageMcp<T>(
    action: (mcp: NonNullable<Assembly['mcp']>, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const manager = this.#assembly.mcp;
    if (!manager) throw new AgentConfigError('No MCP servers are configured.');
    return this.#manage(signal => action(manager, signal));
  }

  skillStatus() {
    const runtime = this.#assembly.skills;
    return { skills: runtime?.catalog.list() ?? [], selection: runtime?.selection, diagnostics: runtime?.catalog.diagnostics() ?? [] };
  }

  async selectSkills(ids?: readonly string[]): Promise<void> {
    if (this.state !== 'idle') throw new AgentConfigError('Select skills only while the session is idle.');
    if (!this.#assembly.skills) throw new AgentConfigError('No skill roots are configured.');
    this.#assembly.skills.select(ids);
  }

  extensionStatus(): readonly ExtensionStatus[] { return this.#assembly.extensions?.status() ?? []; }

  async runExtensionCommand(name: string, args: string): Promise<unknown> {
    this.#noPlanMutation();
    const manager = this.#assembly.extensions;
    if (!manager) throw new AgentConfigError('No trusted extensions are configured.');
    return this.#manage(signal => manager.runCommand(name, args, signal));
  }

  async unloadExtension(id: string): Promise<void> {
    this.#noPlanMutation();
    const manager = this.#assembly.extensions;
    if (!manager) throw new AgentConfigError('No trusted extensions are configured.');
    return this.#manage(async signal => {
      await manager.unload(id);
      await this.#assembly.publishTools(signal);
    });
  }

  async #manage<T>(action: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.state !== 'idle') throw new AgentConfigError('Manage tools only while the session is idle.');
    const releaseMode = this.#assembly.mode.acquire();
    const controller = new AbortController();
    this.#preflight = controller;
    const pending = Promise.resolve().then(() => action(controller.signal));
    this.#management = pending;
    try {
      return await pending;
    } finally {
      releaseMode();
      this.#management = undefined;
      this.#preflight = undefined;
      this.#cancelRequested = false;
      queueMicrotask(() => this.#drain());
    }
  }

  async setModel(modelId: string): Promise<void> {
    if (this.state !== 'idle') {
      throw new AgentConfigError('The model can only be switched while the session is idle.');
    }
    const previous = this.modelId;
    this.#model.switchModel(modelId);
    if (this.modelId !== previous) this.#snapshotChanged('model');
  }

  subscribe(listener: Listener, options?: { after: AgentEventCursor }): () => void {
    if (this.#disposal) return () => undefined;
    return this.#events.subscribe(listener, options?.after);
  }

  getSnapshot(): AgentSnapshot {
    return {
      schemaVersion: 1,
      cursor: this.#events.cursor(),
      sessionId: this.id,
      branchId: this.#branchId,
      modelId: this.modelId,
      permissionMode: this.#snapshotPermissionMode,
      state: this.state,
      activeTurnId: this.#activeTurnId,
      draft: this.#draft && { ...this.#draft },
      lastTurn: structuredClone(this.#lastTurn),
      plan: this.getPlan(),
      task: this.getTaskResult(),
      pendingInteractions: structuredClone([...this.#interactions.values()]),
      queuedInputs: this.pendingInputs(),
      ...(this.#assembly.systemB && { memory: structuredClone(this.#memory) }),
    };
  }

  prompt(text: string, options?: { requestId?: string }): Promise<TurnOutcome> {
    if (this.#disposal) return Promise.resolve({ status: 'disposed' });
    if (this.#pending || this.#management) return Promise.resolve({ status: 'busy' });
    if (typeof text !== 'string' || !text.trim()) {
      return Promise.reject(new TypeError('prompt text must not be blank'));
    }
    return this.#start(text, options?.requestId);
  }

  getPlan(): TaskPlan | undefined { return this.#planner.plan(); }
  getTaskResult(): TaskResult | undefined { return this.#planner.result(); }
  pendingInputs(): readonly QueuedInput[] { return this.#inputs.snapshot(); }

  async steer(text: string): Promise<void> {
    if (!this.#pending || this.#disposal) throw new AgentConfigError('Steering requires an active turn.');
    this.#inputs.enqueue('steer', text);
    if (this.#cancelRequested) this.#inputs.pause();
    this.#snapshotChanged('inputs');
  }

  async followUp(text: string): Promise<void> {
    if (this.#disposal) throw new AgentConfigError('The session is disposed.');
    this.#inputs.enqueue('follow-up', text);
    if (this.#cancelRequested) this.#inputs.pause();
    this.#snapshotChanged('inputs');
    this.#drain();
  }

  async resumeInputs(): Promise<void> {
    if (this.state !== 'idle') throw new AgentConfigError('Queued inputs can be resumed only when idle.');
    this.#inputs.resume();
    if (this.#inputs.snapshot().length) this.#snapshotChanged('inputs');
    this.#drain();
  }

  #drain(): void {
    if (this.state !== 'idle') return;
    const next = this.#inputs.next();
    if (next) {
      void this.#start(next.text, next.id, 'follow-up').catch(() => undefined);
      this.#snapshotChanged('inputs');
    }
  }

  #start(text: string, requestId?: string, source?: 'follow-up', resume = false): Promise<TurnOutcome> {
    // Publish the pending promise before notifying start listeners, which may cancel the turn.
    const releaseMode = this.#assembly.mode.acquire();
    const settle = (completed: boolean) => {
      releaseMode();
      this.#inputs.finish(completed && !this.#cancelRequested);
      this.#pending = undefined;
      this.#cancelRequested = false;
      queueMicrotask(() => this.#drain());
    };
    this.#pending = Promise.resolve().then(() => this.#run(text, requestId, source, resume)).then(outcome => {
      let task: TaskResult | undefined;
      try {
        if ('turnId' in outcome) {
          this.#activeTurnId = undefined;
          this.#draft = undefined;
          this.#interactions.clear();
          this.#lastTurn = structuredClone(outcome);
          task = this.#planner.end(outcome);
          this.#assembly.skills?.end();
          this.#assembly.setContextTurnId();
        }
      } finally {
        settle(outcome.status === 'completed' && (!task || task.status === 'completed'));
      }
      if ('turnId' in outcome) {
        this.#emit(outcome.turnId, { type: 'turn_end', payload: { outcome, ...(source ? { source } : {}) } }, task?.taskId);
        if (task) this.#emit(outcome.turnId, { type: 'task_end', payload: { result: task } });
      }
      return outcome;
    }, error => {
      settle(false);
      throw error;
    });
    return this.#pending;
  }

  async #run(text: string, requestId?: string, source?: 'follow-up', resume = false): Promise<TurnOutcome> {
    let startedId: string | undefined;
    let outcome: TurnOutcome;
    try {
      if (this.#assembly.deferredTools) {
        const controller = new AbortController();
        this.#preflight = controller;
        if (this.#cancelRequested || this.#disposal) controller.abort();
        try {
          await this.#assembly.refreshTools(controller.signal);
        } finally {
          this.#preflight = undefined;
        }
        if (controller.signal.aborted) {
          return { status: 'cancelled', turnId: randomUUID() };
        }
      }
      const branch = resume ? await this.#local().activeBranch() : undefined;
      let restored: readonly CommittedToolBatch[] = [];
      let userInputs = text === undefined ? [] : [text];
      if (branch) {
        const session = this.#local();
        const history = await session.read(branch.headNodeId);
        const last = history.at(-1);
        if (!last || last.message.role === 'assistant' && !last.message.content.some(block => block.type === 'tool-call')) {
          throw new AgentConfigError('This branch has no interrupted turn to resume.');
        }
        restored = await restoreToolBatches(session, history);
        let first = history.length - 1;
        while (first >= 0 && (history[first].message.role !== 'user' || history[first].inputKind === 'steering')) first--;
        userInputs = history.slice(Math.max(first, 0)).filter(node => node.message.role === 'user')
          .map(node => node.message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n'));
      }
      outcome = await this.#handle.runTurn({
        text,
        ...(branch && { committed: true, nodeId: branch.headNodeId ?? undefined, branchId: branch.branchId, expectedVersion: branch.version }),
        requestId,
        model: this.#model.modelId,
        stream: this.#streaming,
        onModelEvent: event => this.#emitModel(event),
        onToolEvent: event => this.#emitTool(event),
        control: {
          steering: () => this.#inputs.steering().map(input => ({
            ...input,
            committed: () => {
              input.committed();
              this.#planner.steer(input.text);
              this.#emit(startedId!, { type: 'steering_applied', payload: { inputId: input.id } });
            },
          })),
          temporaryMaterials: () => {
            const guidance = this.#planner.researchGuidance();
            return [
              ...(this.permissions.mode === 'plan' ? [{
                id: 'permission-mode', text: 'Plan mode only permits read-only tools and previews. Inspect and propose a plan without publishing changes, running commands or contacting external tools.',
              }] : []),
              ...this.#assembly.skills?.materials() ?? [],
              ...(guidance ? [{ id: 'research-task-progress', text: guidance }] : []),
            ];
          },
          review: candidate => this.#planner.review(candidate, this.#assembly.execution),
          observeCommittedBatch: (batch, remaining) => this.#planner.committedBatch(batch, remaining),
          beforeTool: (call, callNodeId) => this.#planner.beforeTool(call, callNodeId),
          draftDiscarded: reason => {
            this.#draft = undefined;
            this.#emit(startedId!, { type: 'draft_discarded', payload: { reason } });
          },
        },
        onStart: turnId => {
          startedId = turnId;
          this.#activeTurnId = turnId;
          this.#assembly.setContextTurnId(turnId);
          this.#assembly.skills?.begin(turnId);
          const restoredPlan = this.#planner.begin(turnId, restored, userInputs);
          this.#emit(turnId, { type: 'turn_start', payload: source ? { source } : {} });
          if (restoredPlan) this.#emit(turnId, { type: 'plan_updated', payload: { plan: restoredPlan } });
          if (this.#cancelRequested || this.#disposal) this.#handle.cancel();
        },
      });
    } catch (error) {
      if (!startedId && this.#cancelRequested) return { status: 'cancelled', turnId: randomUUID() };
      if (!startedId) throw error;
      outcome = {
        status: 'internal-error',
        turnId: startedId,
        error: { code: 'INTERNAL_ERROR', message: 'agent turn failed unexpectedly' },
      };
    }
    return outcome;
  }

  async abort(): Promise<void> {
    const pending = this.#pending;
    if (!pending && !this.#management) return;
    this.#cancelRequested = true;
    this.#preflight?.abort();
    this.#inputs.pause();
    this.#handle.cancel();
    await this.#management?.catch(() => undefined);
    await pending;
  }

  dispose(): Promise<void> {
    return (this.#disposal ??= Promise.resolve().then(async () => {
      this.#signal?.removeEventListener('abort', this.#onAbort);
      this.#stopObservingMode();
      try {
        await this.abort();
      } finally {
        this.#events.clear();
        try {
          await this.#handle.dispose();
        } finally {
          try {
            await this.#factory.close();
          } finally {
            await this.#disposeTools();
          }
        }
      }
    }));
  }

  #onAbort = (): void => {
    void this.dispose().catch(() => undefined);
  };

  observeSkill(turnId: string, callId: string, pin: SkillPin): void {
    if (turnId !== this.#activeTurnId) return;
    this.#emit(turnId, { type: 'skill_loaded', callId, payload: pin });
  }

  observeMemory(turnId: string | undefined, event: AgentSystemBNotice): void {
    if (turnId && turnId !== this.#activeTurnId) return;
    if (event.type === 'memory_projection') this.#memory = { ...this.#memory, projection: structuredClone(event.payload) };
    if (event.type === 'memory_extraction') this.#memory = { ...this.#memory, extraction: structuredClone(event.payload) };
    if (turnId) this.#emit(turnId, event);
    else if (event.type === 'memory_retention') this.#events.publish({ ...this.#nextFrame(), ...event });
  }

  observeWrite(turnId: string, callId: string, callNodeId: string | undefined, receipt: WriteReceipt): void {
    if (turnId !== this.#activeTurnId) return;
    this.#planner.observeWrite(turnId, callId, callNodeId, receipt);
    this.#emit(turnId, { type: 'tool_receipt', callId, payload: receipt });
  }

  // 将带回合归属的交互纳入会话等待状态。取消先于宿主答复时，迟到的答复不能继续该回合。
  async requestInteraction(
    interaction: InteractionPort,
    request: Parameters<InteractionPort['request']>[0],
    signal: AbortSignal,
  ): ReturnType<InteractionPort['request']> {
    const actor = request.actor;
    if (!actor) return interaction.request(request, signal);
    signal.throwIfAborted();
    if (actor.turnId !== this.#activeTurnId) throw new AgentConfigError('The turn has already settled.');
    this.#interactions.set(request.id, { id: request.id, turnId: actor.turnId, callId: actor.callId, kind: request.kind });
    this.#emit(actor.turnId, {
      type: 'interaction_requested', callId: actor.callId, payload: { id: request.id, kind: request.kind },
    });
    let outcome: Extract<ToolNotice, { type: 'interaction_resolved' }>['payload']['outcome'] = 'failed';
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
    try {
      const result = await Promise.race([
        cancelled,
        Promise.resolve().then(() => {
          signal.throwIfAborted();
          return interaction.request(request, signal);
        }),
      ]);
      outcome = result.kind === 'answer' ? 'answered' : result.allowed ? 'approved' : 'denied';
      return result;
    } finally {
      signal.removeEventListener('abort', abort);
      if (actor.turnId === this.#activeTurnId) {
        this.#interactions.delete(request.id);
        this.#emit(actor.turnId, {
          type: 'interaction_resolved', callId: actor.callId,
          payload: { id: request.id, outcome: signal.aborted ? 'cancelled' : outcome },
        });
      }
    }
  }

  #emitTool(event: ToolEvent): void {
    const { turnId, callId, name } = event;
    if (turnId !== this.#activeTurnId) return;
    if (event.type === 'tool_start') this.#emit(turnId, { type: event.type, callId, payload: { name } });
    else {
      this.#emit(turnId, {
        type: event.type, callId, payload: { name, ok: event.ok, code: event.code, exitCode: event.exitCode,
          ...(event.process && { process: event.process }),
        },
      });
    }
  }

  #emitModel(event: ModelEvent): void {
    if (event.turnId !== this.#activeTurnId) return;
    if (event.type === 'model_end') this.#lastModelUsage = event.usage ?? null;
    const { turnId, round, model } = event;
    switch (event.type) {
      case 'model_start':
        this.#draft = { round, model, text: '' };
        this.#emit(turnId, { type: event.type, round, payload: { model, streaming: event.streaming } });
        break;
      case 'text_delta':
        this.#draft = { round, model, text: (this.#draft?.text ?? '') + event.text };
        this.#emit(turnId, { type: event.type, round, payload: { model, text: event.text } });
        break;
      case 'model_end':
        this.#emit(turnId, {
          type: event.type,
          round,
          payload: { model, finishReason: event.finishReason, usage: event.usage, error: event.error },
        });
        break;
    }
  }

  #nextFrame() {
    return {
      schemaVersion: 1 as const,
      sessionId: this.id,
      branchId: this.#branchId,
      ...this.#events.nextCursor(),
      timestamp: new Date().toISOString(),
    };
  }

  #snapshotChanged(field: SnapshotNotice['payload']['field']): void {
    this.#events.publish({ ...this.#nextFrame(), type: 'snapshot_changed', payload: { field } });
  }

  #emit(turnId: string, event: SessionEvent, taskId = this.#planner.taskId(turnId)): void {
    if (event.type === 'task_end') taskId = event.payload.result.taskId;
    const frame: AgentEvent = { ...event, ...this.#nextFrame(), ...(taskId && { taskId }), turnId };
    this.#events.publish(frame);
    if (this.#assembly.extensions && this.permissions.mode !== 'plan') {
      try {
        void this.#assembly.extensions.emit(frame.type, structuredClone(frame), this.#signal ?? new AbortController().signal)
          .catch(() => undefined);
      } catch { /* An extension never changes the session event. */ }
    }
  }
}
