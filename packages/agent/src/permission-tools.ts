import { createHash } from 'node:crypto';
import { ToolExecutionError } from '@ah/core';
import type { ToolDispatchGuard } from '@ah/tools';
import { WorkspaceError, type WorkspacePolicy } from '@ah/workspace';

// 为宿主提供统一调度门。计划模式只允许显式只读，受管理工具在允许的模式下沿用自身审批。
export function guardPermissionTools(policy: WorkspacePolicy): ToolDispatchGuard {
  return async (source, name, input, context, dispatch, diagnostic) => {
    const mode = policy.permissionMode;
    if (mode === 'manual' || mode === 'acceptEdits') return dispatch();
    const permission = source.permission?.(name, input);
    if (permission === 'read-only') return dispatch();
    if (mode === 'plan') {
      if (diagnostic) return undefined;
      throw new ToolExecutionError('PERMISSION_PLAN_READ_ONLY', 'Plan mode only permits read-only tools and previews.');
    }
    if (permission === 'managed') return dispatch();
    if (diagnostic) return undefined;
    // 把实际入参的摘要绑定到审批请求，授权消费成功后才调度工具。
    const encoded = JSON.stringify(input) ?? 'null';
    if (Buffer.byteLength(encoded) > 64 * 1024) {
      throw new ToolExecutionError('INVALID_ARGUMENTS', 'Tool arguments exceed the approval size limit');
    }
    const request = {
      tool: name,
      source: source.id,
      targets: [],
      summary: `Run ${source.id}/${name} with these arguments:\n${encoded}`,
      operationDigest: createHash('sha256').update(encoded).digest('hex'),
    };
    try {
      const permit = await policy.approve(request, context, context.signal);
      permit.consume(request, context);
      return dispatch();
    } catch (error) {
      if (error instanceof WorkspaceError) throw new ToolExecutionError(error.code, error.message);
      throw error;
    }
  };
}
