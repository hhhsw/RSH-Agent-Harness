import { mkdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { createModelRegistry } from '@ah/ai';
import type { ModelOutput, ModelPort, ProjectToolResult, SummarizeToolResults } from '@ah/core';
import type { InteractionPort, PermissionMode, PermissionModeState, WorkspacePolicy } from '@ah/workspace';
import type { ToolSource, TrustedCommand, WebToolOptions } from '@ah/tools';
import type { McpOptions } from '@ah/mcp';
import type { SkillRoot } from '@ah/skills';
import type { ExtensionDefinition } from '@ah/extensions';
import type { CompletionCheck } from './planning/types';
import type { AgentSystemBOptions } from './system-b';
import type { ResearchTaskInputs } from './tasks/research-task-control';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

// 宿主在此显式授予工具、凭据、交互回调和本地状态空间，装配层据此建立会话。
export interface AgentOptions {
  workspace: string;
  model?: string | ModelPort;
  sessionId?: string;
  storage?: 'memory' | 'local';
  storageDirectory?: string;
  branchId?: string;
  resumeOnly?: boolean;
  contextChars?: number;
  /** Keep the full current branch context and report overflow rather than summarize or truncate it. */
  contextHistory?: 'complete';
  contextWindowTokens?: Readonly<Record<string, number>>;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  streaming?: boolean;
  interaction?: InteractionPort;
  writeTrust?: 'exclusive';
  requestWriteTrust?: boolean;
  permissionMode?: PermissionMode | PermissionModeState;
  commands?: Readonly<Record<string, TrustedCommand>>;
  allowedTools?: readonly string[];
  /** Custom source IDs whose abort-aware tools finish publishing their final receipt before cancellation settles. */
  settledToolSources?: readonly string[];
  rolePrompt?: string;
  systemB?: AgentSystemBOptions;
  toolSources?: (policy: WorkspacePolicy) => readonly ToolSource[] | Promise<readonly ToolSource[]>;
  web?: WebToolOptions;
  mcp?: Pick<McpOptions, 'servers' | 'readCredential'>;
  skillRoots?: readonly SkillRoot[];
  skillSelection?: readonly string[];
  extensions?: readonly { definition: ExtensionDefinition; trustedDigest: string }[];
  completionCheck?: CompletionCheck;
  researchTask?: () => ResearchTaskInputs | undefined;
  executionLimits?: { readonly maxRounds?: number; readonly maxToolCalls?: number };
  projectToolResult?: ProjectToolResult;
  summarizeToolResults?: SummarizeToolResults;
}

export class AgentConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentConfigError';
  }
}

export async function resolveStorageDirectory(directory: string, workspace: string): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const storage = await realpath(directory);
  const inside = relative(workspace, storage);
  const outside = inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside);
  if (!outside && !inside.split(sep).some(component => component.toLowerCase() === '.coding-agent')) {
    throw new AgentConfigError('Place local storage outside the workspace or under a protected .coding-agent directory.');
  }
  const workspaceInside = relative(storage, workspace).split(sep)[0];
  if (workspaceInside === 'sessions' || workspaceInside === 'memory') {
    throw new AgentConfigError('The workspace cannot be inside the local session or memory data directory.');
  }
  return storage;
}

export async function resolveWorkspace(workspace: string): Promise<string> {
  if (typeof workspace !== 'string' || !workspace.trim()) {
    throw new AgentConfigError('workspace must be a directory');
  }
  try {
    const resolved = await realpath(workspace);
    if ((await stat(resolved)).isDirectory()) return resolved;
  } catch {
    // Filesystem diagnostics can include caller-supplied paths.
  }
  throw new AgentConfigError('workspace must be an accessible directory');
}

export function resolveTimeout(timeoutMs = DEFAULT_TIMEOUT_MS): number {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new AgentConfigError('timeoutMs must be a positive integer within the timer range');
  }
  return timeoutMs;
}

function cancellableModel(model: ModelPort): ModelPort {
  return {
    stream: model.stream?.bind(model),
    contextWindowTokens: model.contextWindowTokens?.bind(model),
    async complete(request) {
      const { signal } = request;
      if (!signal) return model.complete(request);
      if (signal.aborted) return { finishReason: 'cancelled' };

      let resolveCancelled!: (output: ModelOutput) => void;
      const cancelled = new Promise<ModelOutput>(resolve => { resolveCancelled = resolve; });
      const onAbort = () => resolveCancelled({ finishReason: 'cancelled' });
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        // A caller-owned model may ignore abort. Late replies must never reach the loop.
        return await Promise.race([cancelled, model.complete(request)]);
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    },
  };
}

export interface ModelSelection {
  readonly model: ModelPort;
  readonly modelId: string;
  switchModel(modelId: string): void;
}

export function resolveModel(options: AgentOptions): ModelSelection {
  if (typeof options.model === 'object' && options.model !== null) {
    if (typeof options.model.complete !== 'function') {
      throw new AgentConfigError('the injected model must provide complete()');
    }
    return {
      model: cancellableModel(options.model),
      modelId: 'injected',
      switchModel() { throw new AgentConfigError('An injected model cannot be switched.'); },
    };
  }

  const env = options.env ?? process.env;
  const modelId = (options.model ?? env.AH_LLM_MODEL)?.trim();
  const endpoint = env.AH_LLM_BASE_URL?.trim();
  const apiKey = env.AH_LLM_API_KEY?.trim();
  if (!modelId) throw new AgentConfigError('AH_LLM_MODEL is required');
  if (!endpoint) throw new AgentConfigError('AH_LLM_BASE_URL is required');
  if (!apiKey) throw new AgentConfigError('AH_LLM_API_KEY is required');

  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new AgentConfigError('AH_LLM_BASE_URL must be a valid HTTP or HTTPS URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new AgentConfigError('AH_LLM_BASE_URL must be a valid HTTP or HTTPS URL');
  }
  if (url.username || url.password || url.hash) {
    throw new AgentConfigError('AH_LLM_BASE_URL must omit credentials and URL fragments');
  }

  let activeId = modelId;
  let registry: ReturnType<typeof createModelRegistry>;
  let current: ModelPort;
  try {
    registry = createModelRegistry({
      defaultModelId: modelId,
      apiKey,
      baseUrl: url.href,
      streaming: options.streaming,
      contextWindowTokens: options.contextWindowTokens,
    });
    current = registry.resolve(modelId);
  } catch {
    throw new AgentConfigError('Invalid model configuration. Check AH_LLM_MODEL and AH_LLM_BASE_URL.');
  }
  return {
    model: {
      complete: request => current.complete(request),
      get stream() { return current.stream?.bind(current); },
      contextWindowTokens: id => current.contextWindowTokens?.(id),
    },
    get modelId() { return activeId; },
    switchModel(id) {
      const nextId = id.trim();
      let next: ModelPort;
      try {
        next = registry.resolve(nextId);
      } catch {
        throw new AgentConfigError('Invalid model ID.');
      }
      current = next;
      activeId = nextId;
    },
  };
}
