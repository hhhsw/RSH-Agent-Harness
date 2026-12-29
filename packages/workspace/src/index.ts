import { WorkspaceError } from './errors';
import { requestApproval, type ApprovalAction, type ApprovalActor, type ApprovalPermit, type InteractionPort } from './approval';
import { createWorkspaceRoots, type WorkspaceRoots } from './roots';
import { PermissionModeState, type PermissionMode } from './permission-mode';

export { WorkspaceError, type WorkspaceErrorCode } from './errors';
export { fileVersion, identity, isProtectedName, workspaceReadPath, type WorkspacePath } from './roots';
export type { ApprovalAction, ApprovalActor, ApprovalPermit, InteractionPort } from './approval';
export { PermissionModeState, permissionModes, type PermissionMode } from './permission-mode';

export interface WorkspacePolicy extends WorkspaceRoots {
  readonly writeTrust: 'read-only' | 'exclusive';
  readonly permissionMode?: PermissionMode;
  approve(action: ApprovalAction, actor: ApprovalActor, signal: AbortSignal): Promise<ApprovalPermit>;
}

export async function createWorkspacePolicy(options: {
  root: string;
  interaction?: InteractionPort;
  approvalMaxAgeMs?: number;
  /** The host attests this root and its ancestors have no concurrent external writers during publication. */
  writeTrust?: 'exclusive';
  /** The interactive host may ask the user to make the same attestation for this workspace policy. */
  requestWriteTrust?: boolean;
  permissionMode?: PermissionModeState;
}): Promise<WorkspacePolicy> {
  const maxAgeMs = options.approvalMaxAgeMs ?? 120_000;
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1 || maxAgeMs > 2_147_483_647) {
    throw new RangeError('approvalMaxAgeMs must be a positive timer interval');
  }
  const roots = await createWorkspaceRoots(options.root);
  const interaction = options.interaction;
  const requestWriteTrust = options.requestWriteTrust === true;
  const mode = options.permissionMode ?? new PermissionModeState();
  let writeTrust: WorkspacePolicy['writeTrust'] = options.writeTrust === 'exclusive' ? 'exclusive' : 'read-only';
  let trustDeclined = false;
  let trustPending = false;
  return Object.freeze({
    ...roots,
    get writeTrust() { return writeTrust; },
    get permissionMode() { return mode.mode; },
    async approve(action: ApprovalAction, actor: ApprovalActor, signal: AbortSignal) {
      signal.throwIfAborted();
      if (mode.mode === 'plan') {
        throw new WorkspaceError('PERMISSION_PLAN_READ_ONLY', 'Plan mode only permits read-only tools and previews.');
      }
      // 将调用取消与权限模式的版本绑定，模式切换后等待中的批准和未消费的许可都会失效。
      const selected = mode.mode;
      const revision = mode.signal;
      const active = AbortSignal.any([signal, revision]);
      const invalidated = () => {
        signal.throwIfAborted();
        if (revision.aborted) throw new WorkspaceError('APPROVAL_EXPIRED', 'Permission mode changed. Request a new approval');
      };
      try {
        // 写入信任是当前策略内对独占条件的确认。取得信任后仍会按当前模式判定本次操作的审批。
        if (action.trustRequirement === 'exclusive-workspace' && writeTrust !== 'exclusive') {
          if (!requestWriteTrust || !interaction || trustDeclined) {
            throw new WorkspaceError('WORKSPACE_WRITE_UNTRUSTED', 'File publication requires a trusted workspace with no concurrent external writers');
          }
          if (trustPending) throw new WorkspaceError('APPROVAL_UNAVAILABLE', 'Workspace write trust confirmation is already pending');
          const grant: ApprovalAction = {
            tool: 'grant_workspace_writes', source: 'local.workspace-policy', targets: [roots.root],
            operationDigest: action.operationDigest, trustRequirement: 'exclusive-workspace',
            summary: 'Enable local file writes for this session only in ' + JSON.stringify(roots.root) + '.\n'
              + 'Approve only if you have exclusive control of this directory and its parents and can ensure no concurrent external writers.\n'
              + 'This enables workspace writes subject to the selected mode. Declining keeps files read-only in this session.',
          };
          trustPending = true;
          try {
            const permit = await requestApproval(roots.root, interaction, maxAgeMs, grant, actor, active);
            invalidated();
            permit.consume(grant, actor);
            writeTrust = 'exclusive';
          } catch (error) {
            invalidated();
            if (error instanceof WorkspaceError && error.code === 'APPROVAL_DENIED') trustDeclined = true;
            throw error;
          } finally {
            trustPending = false;
          }
        }
        // 自动许可只接受内建文件源给出的编辑分类。其余受控工具仍由交互通道决定。
        const automatic = action.source === 'local.workspace' && action.trustRequirement === 'exclusive-workspace'
          && writeTrust === 'exclusive' && Boolean(interaction) && (
          selected === 'acceptEdits' && action.automaticEdit !== undefined ||
          selected === 'auto' && action.automaticEdit === 'low-risk-create'
        );
        const permit = await requestApproval(roots.root, interaction, maxAgeMs, action, actor, active, automatic);
        invalidated();
        return {
          consume(current: ApprovalAction, currentActor: ApprovalActor) {
            invalidated();
            permit.consume(current, currentActor);
          },
        };
      } catch (error) {
        invalidated();
        throw error;
      }
    },
  });
}
