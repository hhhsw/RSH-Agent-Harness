import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { WorkspaceError } from './errors';

export interface ApprovalActor {
  readonly principal: string;
  readonly scopeId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly callId: string;
}

export interface ApprovalAction {
  readonly tool: string;
  readonly source: string;
  readonly targets: readonly string[];
  readonly summary: string;
  readonly operationDigest: string;
  readonly trustRequirement?: 'exclusive-workspace';
  /** Classified by the host from a prepared direct edit, never from model arguments. */
  readonly automaticEdit?: 'ordinary' | 'low-risk-create';
}

export interface InteractionPort {
  request(input: {
    readonly id: string;
    readonly kind: 'approve' | 'question';
    readonly summary: string;
    readonly actionDigest?: string;
    readonly actor?: ApprovalActor;
    readonly workspaceRoot?: string;
    readonly trustRequirement?: 'exclusive-workspace';
  }, signal: AbortSignal): Promise<
    | { kind: 'approve'; allowed: boolean }
    | { kind: 'answer'; text: string }
  >;
}

export interface ApprovalPermit {
  /** Recheck lifetime and consume before dispatching this exact action once. */
  consume(action: ApprovalAction, actor: ApprovalActor): void;
}

// 许可绑定动作内容、工作区与具体工具调用者，防止将一次批准转给其他目标或回合。
function digest(root: string, action: ApprovalAction, actor: ApprovalActor): string {
  return createHash('sha256').update(JSON.stringify([
    root, action.tool, action.source, action.targets, action.summary, action.operationDigest, action.trustRequirement,
    action.automaticEdit,
    actor.principal, actor.scopeId, actor.sessionId, actor.turnId, actor.callId,
  ])).digest('hex');
}

export async function requestApproval(
  root: string, interaction: InteractionPort | undefined, maxAgeMs: number,
  action: ApprovalAction, actor: ApprovalActor, signal: AbortSignal, automatic = false,
): Promise<ApprovalPermit> {
  signal.throwIfAborted();
  const deadline = performance.now() + maxAgeMs;
  const actionDigest = digest(root, action, actor);
  if (automatic) return createPermit(root, deadline, actionDigest, signal);
  if (!interaction) throw new WorkspaceError('APPROVAL_UNAVAILABLE', 'No approval channel is available');
  const expires = AbortSignal.timeout(maxAgeMs);
  const requestSignal = AbortSignal.any([signal, expires]);
  const request = {
    id: randomUUID(),
    kind: 'approve' as const,
    actionDigest,
    actor: {
      principal: actor.principal, scopeId: actor.scopeId, sessionId: actor.sessionId,
      turnId: actor.turnId, callId: actor.callId,
    },
    summary: action.summary,
    workspaceRoot: root,
    ...(action.trustRequirement ? { trustRequirement: action.trustRequirement } : {}),
  };
  // 同时等待撤销信号和交互结果。即使宿主交互忽略信号，调用也会按时结束。
  let removeListener: (() => void) | undefined;
  const interrupted = new Promise<never>((_, reject) => {
    const onAbort = () => reject(requestSignal.reason);
    requestSignal.addEventListener('abort', onAbort, { once: true });
    removeListener = () => requestSignal.removeEventListener('abort', onAbort);
  });
  let decision;
  try {
    decision = await Promise.race([
      interrupted,
      Promise.resolve().then(() => {
        requestSignal.throwIfAborted();
        return interaction.request(request, requestSignal);
      }),
    ]);
  } catch {
    signal.throwIfAborted();
    if (expires.aborted) throw new WorkspaceError('APPROVAL_EXPIRED', 'Approval request expired');
    throw new WorkspaceError('APPROVAL_UNAVAILABLE', 'Approval channel failed');
  } finally {
    removeListener?.();
  }
  signal.throwIfAborted();
  if (performance.now() >= deadline) throw new WorkspaceError('APPROVAL_EXPIRED', 'Approval request expired');
  if (decision?.kind !== 'approve' || decision.allowed !== true) {
    throw new WorkspaceError('APPROVAL_DENIED', 'Operation was declined');
  }
  return createPermit(root, deadline, actionDigest, signal);
}

function createPermit(root: string, deadline: number, actionDigest: string, signal: AbortSignal): ApprovalPermit {
  let used = false;
  return {
    consume(requested, requestedActor) {
      signal.throwIfAborted();
      if (used || performance.now() >= deadline || digest(root, requested, requestedActor) !== actionDigest) {
        throw new WorkspaceError('APPROVAL_EXPIRED', 'Approval no longer applies to this operation');
      }
      used = true;
    },
  };
}
