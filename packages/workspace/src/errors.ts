// 路径与审批失败使用稳定错误码，供工具和宿主映射用户可见的结果。
export type WorkspaceErrorCode =
  | 'PATH_OUTSIDE_ROOT'
  | 'PATH_PROTECTED'
  | 'PATH_UNSAFE'
  | 'PATH_NOT_FOUND'
  | 'PATH_TYPE_UNSUPPORTED'
  | 'WORKSPACE_CHANGED'
  | 'WORKSPACE_WRITE_UNTRUSTED'
  | 'PERMISSION_PLAN_READ_ONLY'
  | 'PERMISSION_MODE_BUSY'
  | 'APPROVAL_UNAVAILABLE'
  | 'APPROVAL_DENIED'
  | 'APPROVAL_EXPIRED';

export class WorkspaceError extends Error {
  constructor(readonly code: WorkspaceErrorCode, message: string) {
    super(message);
    this.name = 'WorkspaceError';
  }
}
