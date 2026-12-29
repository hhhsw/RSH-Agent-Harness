import type { ToolExecutionContext } from '@ah/core';
import type { ToolSource } from '@ah/tools';
import type { WorkspacePolicy } from '@ah/workspace';

// 宿主按服务配置远端工具、资源和提示的可见范围，连接发现只能在该范围内发布能力。
interface ServerOptions {
  readonly id: string;
  readonly tools?: readonly string[];
  readonly resources?: readonly string[];
  readonly prompts?: readonly string[];
  readonly timeoutMs?: number;
  readonly protocol?: 'auto' | 'modern' | 'legacy';
}

export type McpServerConfig = ServerOptions & ({
  readonly transport: 'stdio';
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
} | {
  readonly transport: 'http';
  readonly url: string;
  readonly credentialRef?: string;
  readonly allowLoopback?: boolean;
});

export interface McpOptions {
  readonly servers: readonly McpServerConfig[];
  readonly workspace: WorkspacePolicy;
  readonly readCredential?: (reference: string, serverId: string, signal: AbortSignal) => Promise<string | undefined>;
  readonly onStatus?: (status: McpStatus) => void;
}

export interface McpStatus {
  readonly id: string;
  readonly transport: 'stdio' | 'http';
  readonly state: 'disconnected' | 'connecting' | 'ready' | 'degraded' | 'closed';
  readonly protocol?: string;
  readonly protocolMode: 'auto' | 'modern' | 'legacy';
  readonly catalogStale: boolean;
  readonly tools: readonly string[];
  readonly capabilities: readonly string[];
  readonly resources: readonly string[];
  readonly prompts: readonly string[];
  readonly diagnostics: readonly string[];
}

export interface McpManager {
  connect(signal: AbortSignal): Promise<void>;
  refresh(signal: AbortSignal): Promise<void>;
  suspend(): Promise<void>;
  snapshotSources(): readonly ToolSource[];
  status(): readonly McpStatus[];
  getPrompt(serverId: string, name: string, args: Record<string, string>, actor: ToolExecutionContext): Promise<unknown>;
  reconnect(serverId: string, signal: AbortSignal): Promise<void>;
  disable(serverId: string): Promise<void>;
  dispose(): Promise<void>;
}
