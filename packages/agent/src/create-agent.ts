import { randomUUID } from 'node:crypto';
import { PermissionModeState } from '@ah/workspace';
import { LocalAgentSession } from './agent-session';
import type { AgentSession } from './agent-session';
import { bootstrapAgent } from './bootstrap';
import { Planner } from './planning/planner';
import { AgentConfigError, resolveModel, resolveTimeout, resolveWorkspace } from './config';
import type { AgentOptions } from './config';

// 启动期间持有权限模式租约，避免恢复会话与激活工具时使用不同的权限视图。
export async function createAgent(options: AgentOptions): Promise<AgentSession> {
  options.signal?.throwIfAborted();
  const sessionId = options.sessionId ?? randomUUID();
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    throw new AgentConfigError('sessionId must not be blank');
  }
  if ((options.resumeOnly || options.branchId || options.storageDirectory) && options.storage !== 'local') {
    throw new AgentConfigError('Resume, branch selection and a storage directory require local storage.');
  }
  if (options.storage !== undefined && options.storage !== 'memory' && options.storage !== 'local') {
    throw new AgentConfigError('Storage must be memory or local.');
  }
  if (options.resumeOnly && !options.sessionId) throw new AgentConfigError('Resume requires a session ID.');
  if (options.skillSelection?.length && !options.skillRoots?.length) {
    throw new AgentConfigError('Selecting a skill requires a configured skill root.');
  }
  const mode = options.permissionMode instanceof PermissionModeState
    ? options.permissionMode : new PermissionModeState(options.permissionMode);
  const release = mode.acquire();
  try {
    return await openAgent({ ...options, permissionMode: mode }, sessionId);
  } finally {
    release();
  }
}

async function openAgent(options: AgentOptions & { permissionMode: PermissionModeState }, sessionId: string): Promise<AgentSession> {
  const workspace = await resolveWorkspace(options.workspace);
  const selection = resolveModel(options);
  const timeout = resolveTimeout(options.timeoutMs);
  options.signal?.throwIfAborted();

  const interaction = options.interaction;
  const planner = new Planner(options.completionCheck, options.researchTask);
  const assembly = await bootstrapAgent(workspace, sessionId, selection.model, selection.modelId, timeout, {
    ...options,
    interaction: interaction && {
      request: (request, signal) => session.requestInteraction(interaction, request, signal),
    },
  }, (receipt, { turnId, callId, callNodeId }) => session.observeWrite(turnId, callId, callNodeId, receipt), planner.source(),
  (loaded, { turnId, callId }) => session.observeSkill(turnId, callId, loaded.pin), {
    taskId: turnId => planner.taskId(turnId),
    notify: (turnId, event) => session.observeMemory(turnId, event),
  });
  if (options.signal?.aborted) {
    await assembly.factory.close().catch(() => undefined);
    await assembly.disposeTools().catch(() => undefined);
    options.signal.throwIfAborted();
  }
  const session = new LocalAgentSession(assembly, selection, planner, options.streaming !== false, options.signal);
  return session;
}
