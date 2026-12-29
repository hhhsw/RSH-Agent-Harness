import { assertSupportedToolSchema, ToolExecutionError, type ToolDefinition } from '@ah/core';
import type { ToolSource } from '@ah/tools';

type Release = () => void | Promise<void>;
type Hook = (payload: unknown, signal: AbortSignal) => void | Promise<void>;
type Command = (args: string, signal: AbortSignal) => unknown | Promise<unknown>;

export interface ExtensionContext {
  readonly signal: AbortSignal;
  registerTool(tool: ToolDefinition): void;
  registerCommand(name: string, command: Command): void;
  on(event: string, handler: Hook): void;
  onDispose(release: Release): void;
}

export interface ExtensionDefinition {
  readonly id: string;
  readonly version: string;
  /** Digest supplied by the host that admitted and loaded the extension code. */
  readonly digest: string;
  activate(context: ExtensionContext): void | Release | Promise<void | Release>;
}

export interface ExtensionStatus {
  readonly id: string;
  readonly version: string;
  readonly digest: string;
  readonly state: 'active' | 'failed' | 'unloaded';
  readonly tools: readonly string[];
  readonly commands: readonly string[];
  readonly diagnostics: readonly string[];
}

export interface ExtensionManager {
  activate(extension: ExtensionDefinition, trust: { trustedDigest: string }): Promise<ExtensionStatus>;
  snapshotSources(): readonly ToolSource[];
  status(): readonly ExtensionStatus[];
  runCommand(name: string, args: string, signal: AbortSignal): Promise<unknown>;
  emit(event: string, payload: unknown, signal: AbortSignal): Promise<void>;
  unload(id: string): Promise<void>;
  dispose(): Promise<void>;
}

interface Entry {
  readonly id: string;
  readonly version: string;
  readonly digest: string;
  readonly controller: AbortController;
  readonly tools: Map<string, ToolDefinition>;
  readonly commands: Map<string, Command>;
  readonly hooks: Map<string, Hook[]>;
  readonly releases: Release[];
  readonly diagnostics: string[];
  readonly pending: Set<Promise<unknown>>;
  state: 'activating' | ExtensionStatus['state'];
  activation?: Promise<unknown>;
  disposal?: Promise<void>;
}

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;

function report(entry: Entry, code: string): void {
  if (entry.diagnostics.length < 16) entry.diagnostics.push(code);
}

function view(entry: Entry): ExtensionStatus {
  return {
    id: entry.id, version: entry.version, digest: entry.digest,
    state: entry.state === 'activating' ? 'unloaded' : entry.state,
    tools: entry.state === 'active' ? [...entry.tools.keys()] : [],
    commands: entry.state === 'active' ? [...entry.commands.keys()] : [],
    diagnostics: [...entry.diagnostics],
  };
}

function requireActive(entry: Entry): void {
  if (entry.state !== 'active' || entry.controller.signal.aborted) {
    throw new ToolExecutionError('EXTENSION_UNAVAILABLE', 'Extension is no longer active');
  }
}

function track<T>(entry: Entry, start: () => T | Promise<T>): Promise<T> {
  const pending = Promise.resolve().then(start);
  entry.pending.add(pending);
  void pending.finally(() => entry.pending.delete(pending)).catch(() => undefined);
  return pending;
}

function bindTool(entry: Entry, tool: ToolDefinition): ToolDefinition {
  const execute = tool.execute.bind(tool);
  return {
    name: tool.name, description: tool.description, parameters: structuredClone(tool.parameters),
    async execute(args, context) {
      requireActive(entry);
      const signal = AbortSignal.any([entry.controller.signal, context.signal]);
      return track(entry, () => {
        signal.throwIfAborted();
        return execute(args, { ...context, signal });
      });
    },
  };
}

export function createExtensionManager(options: {
  readonly reservedTools?: readonly string[];
  readonly reservedCommands?: readonly string[];
} = {}): ExtensionManager {
  const reservedTools = new Set(options.reservedTools);
  const reservedCommands = new Set(options.reservedCommands);
  const entries = new Map<string, Entry>();
  let isClosed = false;

  // 卸载先撤销扩展信号，等待激活结束后逆序释放资源，再等待已跟踪操作结算。
  const releaseEntry = (entry: Entry): Promise<void> => {
    entry.controller.abort();
    return entry.disposal ??= (async () => {
      await entry.activation?.catch(() => undefined);
      for (const release of entry.releases.splice(0).reverse()) {
        try { await release(); }
        catch { report(entry, 'EXTENSION_DISPOSAL_FAILED'); }
      }
      await Promise.allSettled([...entry.pending]);
      entry.tools.clear();
      entry.commands.clear();
      entry.hooks.clear();
    })();
  };

  return {
    async activate(extension, trust) {
      if (isClosed) throw new Error('Extension manager is closed');
      const { id, version, digest } = extension;
      if (!NAME.test(id) || !version || version.length > 64 || !/^[a-f0-9]{64}$/u.test(digest) ||
          trust.trustedDigest !== digest || entries.has(id) && entries.get(id)?.state !== 'unloaded') {
        throw new Error('Invalid, duplicate or untrusted extension');
      }
      const previous = entries.get(id);
      if (previous?.disposal) await previous.disposal;
      if (isClosed || entries.get(id) !== previous) throw new Error('Extension activation is no longer available');
      const controller = new AbortController();
      const entry: Entry = { id, version, digest, controller, state: 'activating',
        tools: new Map(), commands: new Map(), hooks: new Map(), releases: [], diagnostics: [], pending: new Set() };
      entries.set(id, entry);
      // 扩展仅能在激活阶段登记能力，激活完成后才进入可调用快照。
      const register = () => {
        controller.signal.throwIfAborted();
        if (entry.state !== 'activating') throw new Error('Extensions register capabilities during activation');
      };
      const namesTaken = (name: string, kind: 'tools' | 'commands') =>
        (kind === 'tools' ? reservedTools : reservedCommands).has(name) ||
        [...entries.values()].some(candidate => ['active', 'activating'].includes(candidate.state) && candidate[kind].has(name));
      const context: ExtensionContext = {
        signal: controller.signal,
        registerTool(tool) {
          register();
          if (typeof tool.name === 'string' && tool.name.startsWith('mcp__')) {
            report(entry, 'EXTENSION_RESERVED_TOOL_NAMESPACE');
            throw new Error('The MCP tool namespace is reserved');
          }
          if (!NAME.test(tool.name) || namesTaken(tool.name, 'tools')) throw new Error('Duplicate or invalid extension tool name');
          assertSupportedToolSchema(tool.parameters, 'extension tool schema');
          entry.tools.set(tool.name, bindTool(entry, tool));
        },
        registerCommand(name, command) {
          register();
          if (!NAME.test(name) || namesTaken(name, 'commands')) throw new Error('Duplicate or invalid extension command name');
          entry.commands.set(name, command);
        },
        on(event, handler) {
          register();
          if (!NAME.test(event)) throw new Error('Invalid extension event name');
          entry.hooks.set(event, [...entry.hooks.get(event) ?? [], handler]);
        },
        onDispose(release) {
          register();
          entry.releases.push(release);
        },
      };
      try {
        entry.activation = Promise.resolve().then(async () => {
          controller.signal.throwIfAborted();
          const release = await extension.activate(context);
          if (release) entry.releases.push(release);
        });
        await entry.activation;
        controller.signal.throwIfAborted();
        entry.state = 'active';
      } catch {
        if (!controller.signal.aborted) {
          entry.state = 'failed';
          report(entry, 'EXTENSION_ACTIVATION_FAILED');
        }
        await releaseEntry(entry);
      }
      return view(entry);
    },
    snapshotSources() {
      return [...entries.values()].filter(entry => entry.state === 'active' && entry.tools.size).map(entry => {
        const definitions = [...entry.tools.values()];
        return {
          id: `extension.${entry.id}`, version: entry.version,
          async list(signal: AbortSignal) { signal.throwIfAborted(); requireActive(entry); return definitions; },
          async dispose() {},
        };
      });
    },
    status() { return [...entries.values()].filter(entry => entry.state !== 'activating').map(view); },
    async runCommand(name, args, signal) {
      const entry = [...entries.values()].find(item => item.state === 'active' && item.commands.has(name));
      if (!entry) throw new Error('Unknown extension command');
      const combined = AbortSignal.any([signal, entry.controller.signal]);
      return track(entry, () => {
        combined.throwIfAborted();
        return entry.commands.get(name)!(args, combined);
      });
    },
    async emit(event, payload, signal) {
      for (const entry of entries.values()) {
        if (entry.state !== 'active') continue;
        const combined = AbortSignal.any([signal, entry.controller.signal]);
        for (const handler of entry.hooks.get(event) ?? []) {
          if (combined.aborted) break;
          try { await track(entry, () => handler(payload, combined)); }
          catch { if (!combined.aborted) report(entry, 'EXTENSION_HOOK_FAILED'); }
        }
      }
    },
    async unload(id) {
      const entry = entries.get(id);
      if (!entry) return;
      entry.state = 'unloaded';
      await releaseEntry(entry);
    },
    async dispose() {
      isClosed = true;
      await Promise.all([...entries.values()].map(entry => {
        entry.state = 'unloaded';
        return releaseEntry(entry);
      }));
    },
  };
}
