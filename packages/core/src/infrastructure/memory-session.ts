import { randomUUID } from 'node:crypto';
import type { AgentMessage } from '../domain/messages';
import type { ActiveBranchRef, SessionPort, StoredMessage } from '../domain/ports';
import { HarnessError } from '../domain/errors';
import { ServiceName } from '../domain/ports';
import type { AgentPlugin } from '../application/plugin';

// 内存会话借父指针读取历史；配置分支后，每次追加还须匹配当前分支头与指定版本。
export function memorySessionPlugin(options: { branchId?: string } = {}): AgentPlugin {
  return {
    id: 'harness.memory-session',
    provides: [ServiceName.session],
    setup(context) {
      const nodes = new Map<string, StoredMessage>();
      const branch: ActiveBranchRef | undefined = options.branchId === undefined
        ? undefined
        : { branchId: options.branchId, headNodeId: null, version: 0 };
      const session: SessionPort = {
        async read(nodeId) {
          if (nodeId === null) return [];
          const chain: StoredMessage[] = [];
          let cursor = nodes.get(nodeId);
          if (!cursor) throw new Error(`unknown session node "${nodeId}"`);
          while (cursor) {
            chain.push(cursor);
            cursor = cursor.parentNodeId === null ? undefined : nodes.get(cursor.parentNodeId);
          }
          return chain.reverse();
        },
        async append(parentNodeId, message: AgentMessage, appendOptions) {
          if (branch && (
            parentNodeId !== branch.headNodeId
            || (appendOptions?.branchId !== undefined && appendOptions.branchId !== branch.branchId)
            || (appendOptions?.expectedVersion !== undefined && appendOptions.expectedVersion !== branch.version)
          )) {
            throw new HarnessError('SESSION_CONFLICT', 'the in-memory session head or branch version has changed');
          }
          if (parentNodeId !== null && !nodes.has(parentNodeId)) {
            throw new Error(`unknown session node "${parentNodeId}"`);
          }
          const nodeId = randomUUID();
          nodes.set(nodeId, { nodeId, parentNodeId, message });
          if (branch) {
            branch.headNodeId = nodeId;
            branch.version += 1;
            return { nodeId, parentNodeId, branchId: branch.branchId, branchVersion: branch.version };
          }
          return { nodeId, parentNodeId };
        },
      };
      if (branch) {
        session.activeBranch = async () => ({ ...branch });
        session.branchForNode = async nodeId => nodeId === branch.headNodeId ? { ...branch } : null;
      }
      context.provide(ServiceName.session, session);
    },
  };
}
