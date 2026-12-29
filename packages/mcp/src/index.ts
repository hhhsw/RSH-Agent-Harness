import Ajv2020 from 'ajv/dist/2020';
import { createHash } from 'node:crypto';
import { Client, ProtocolErrorCode, SdkErrorCode, StreamableHTTPClientTransport, type McpSubscription, type Transport } from '@modelcontextprotocol/client';
import { CallToolResultSchema } from '@modelcontextprotocol/core';
import { ToolExecutionError, type ToolDefinition } from '@ah/core';
import { withSignal, type ToolSource } from '@ah/tools';
import { WorkspaceError } from '@ah/workspace';
import { endpointFetch, parseEndpoint } from './http';
import { compileTool } from './schema';
import { ManagedStdio } from './stdio';
import type { McpManager, McpOptions, McpServerConfig, McpStatus } from './types';

export type { McpManager, McpOptions, McpServerConfig, McpStatus } from './types';

type Tool = Awaited<ReturnType<Client['listTools']>>['tools'][number];

const transportErrors = new Set(['CONNECTION_CLOSED', 'REQUEST_TIMEOUT', 'CLIENT_HTTP_AUTHENTICATION', 'CLIENT_HTTP_SEND']);
const mcpToolName = (serverId: string, toolName: string) => `mcp__${serverId.replaceAll('_', '-')}__${toolName}`;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

interface Connection {
  readonly client: Client;
  readonly transport: Transport;
  readonly lifetime: AbortController;
  subscription?: McpSubscription;
  readonly bearer?: string;
}

interface Server {
  readonly config: McpServerConfig;
  state: McpStatus['state'];
  generation: number;
  revision: number;
  catalogEpoch: number;
  changed: boolean;
  discoveredAt: number;
  protocol?: string;
  diagnostics: string[];
  capabilities: string[];
  definitions: ToolDefinition[];
  resources: string[];
  prompts: string[];
  connection?: Connection;
  connecting?: AbortController;
  pending?: Promise<void>;
}

function isAuthFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, data } = error as { code?: string | number; data?: { status?: number } };
  return data?.status === 401 || data?.status === 403 ||
    typeof code === 'string' && /AUTHENTICATION|UNAUTHORIZED/u.test(code);
}

function isClosed(server: Server): boolean {
  return server.state === 'closed';
}

function redactBearer(value: unknown, bearer: string): unknown {
  if (typeof value === 'string') return value.replaceAll(bearer, '[REDACTED]');
  if (Array.isArray(value)) return value.map(item => redactBearer(item, bearer));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key.replaceAll(bearer, '[REDACTED]'), redactBearer(item, bearer),
    ]));
  }
  return value;
}

function compactResult(value: unknown, bearer?: string): unknown {
  const data = bearer ? redactBearer(value, bearer) : value;
  if (Buffer.byteLength(JSON.stringify(data)) > 64 * 1024) {
    throw new ToolExecutionError('MCP_RESULT_TOO_LARGE', 'Remote result exceeds the configured limit');
  }
  return { provenance: 'external MCP content', data };
}

function safeTextValue(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map(item => {
    if (!item || typeof item !== 'object') return item;
    const block = item as Record<string, unknown>;
    if (block.type === 'text') return { type: block.type, text: block.text };
    if (block.type === 'resource' && block.resource && typeof block.resource === 'object') {
      const resource = block.resource as Record<string, unknown>;
      return { type: block.type, uri: resource.uri, mimeType: resource.mimeType, text: resource.text };
    }
    if (block.type === 'resource_link') return { type: block.type, uri: block.uri, name: block.name, mimeType: block.mimeType };
    return { type: block.type, mimeType: block.mimeType };
  });
}

async function shutdown(connection: Connection): Promise<void> {
  connection.lifetime.abort();
  await connection.subscription?.close().catch(() => undefined);
  if (connection.transport instanceof StreamableHTTPClientTransport && connection.transport.sessionId) {
    const closing = AbortSignal.timeout(500);
    await withSignal(() => (connection.transport as StreamableHTTPClientTransport).terminateSession(), closing).catch(() => undefined);
  }
  await connection.client.close().catch(() => undefined);
}

function validateConfig(config: McpServerConfig): McpServerConfig {
  if (!config || typeof config.id !== 'string' || !/^[a-z0-9][a-z0-9_]{0,19}$/u.test(config.id) ||
      config.timeoutMs !== undefined && (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 50 || config.timeoutMs > 120_000) ||
      config.protocol !== undefined && !['auto', 'modern', 'legacy'].includes(config.protocol)) {
    throw new Error('Invalid MCP server ID, timeout or protocol');
  }
  for (const values of [config.tools, config.resources, config.prompts]) {
    if (values !== undefined && (!Array.isArray(values) || values.length > 256 ||
        !values.every(value => typeof value === 'string' && value.length > 0 && value.length <= 4096))) {
      throw new Error('Invalid MCP tool, resource or prompt allowlist');
    }
  }
  if (config.transport === 'stdio') {
    if (typeof config.command !== 'string' || config.command.length > 4096 ||
        config.args !== undefined && (!Array.isArray(config.args) || config.args.length > 256 ||
          !config.args.every(arg => typeof arg === 'string' && arg.length <= 4096)) ||
        config.cwd !== undefined && typeof config.cwd !== 'string' ||
        config.env !== undefined && (typeof config.env !== 'object' || config.env === null || Array.isArray(config.env) ||
          Object.values(config.env).some(value => typeof value !== 'string'))) {
      throw new Error('Invalid MCP STDIO configuration');
    }
  } else if (config.transport === 'http') {
    if (typeof config.url !== 'string' || config.url.length > 2048 ||
        config.credentialRef !== undefined && (typeof config.credentialRef !== 'string' || !config.credentialRef) ||
        config.allowLoopback !== undefined && typeof config.allowLoopback !== 'boolean') {
      throw new Error('Invalid MCP HTTP configuration');
    }
  } else {
    throw new Error('Unsupported MCP transport');
  }
  return structuredClone(config);
}

export function createMcpManager(options: McpOptions): McpManager {
  const servers = new Map<string, Server>();
  let disposed = false;
  for (const input of options.servers) {
    const config = validateConfig(input);
    if (servers.has(config.id)) throw new Error(`Duplicate MCP server "${config.id}"`);
    servers.set(config.id, {
      config, state: 'disconnected', generation: 0, revision: 0, catalogEpoch: 0, changed: true, discoveredAt: 0,
      diagnostics: [], capabilities: [], definitions: [], resources: [], prompts: [],
    });
  }

  function status(server: Server): McpStatus {
    const visible = server.state === 'ready' && !server.changed;
    const catalogStale = server.state === 'ready' && server.changed;
    return {
      id: server.config.id, transport: server.config.transport, state: server.state,
      protocol: server.protocol,
      protocolMode: server.config.protocol ?? 'auto', catalogStale,
      tools: visible ? server.definitions.map(tool => tool.name) : [],
      capabilities: visible || catalogStale ? [...server.capabilities] : [],
      diagnostics: [...server.diagnostics],
      resources: visible ? [...server.resources] : [], prompts: visible ? [...server.prompts] : [],
    };
  }

  function report(server: Server): void {
    try { options.onStatus?.(status(server)); } catch { /* Observe independently of connection ownership. */ }
  }

  function find(serverId: string): Server {
    const server = servers.get(serverId);
    if (!server) throw new Error(`Unknown MCP server "${serverId}"`);
    return server;
  }

  // 工具注册快照可能跨越目录刷新或重连。派发时必须校验连接身份和快照版本。
  function live(server: Server, connection: Connection, revision: number): void {
    if (server.state !== 'ready' || connection.lifetime.signal.aborted ||
        server.connection !== connection || server.revision !== revision || server.changed) {
      throw new ToolExecutionError('MCP_TOOL_STALE', 'Remote tool availability changed. Refresh the source before invoking it');
    }
  }

  function securedTool(server: Server, connection: Connection, revision: number, name: string, definition: Pick<ToolDefinition, 'description' | 'parameters'>, run: (args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>, validate?: (args: Record<string, unknown>) => void): ToolDefinition {
    return {
      name, ...definition,
      async execute(input, actor) {
        live(server, connection, revision);
        const payload = structuredClone(input) as Record<string, unknown>;
        const encoded = JSON.stringify(payload);
        if (Buffer.byteLength(encoded) > 64 * 1024) {
          throw new ToolExecutionError('INVALID_ARGUMENTS', 'Remote arguments exceed the size limit');
        }
        validate?.(payload);
        const action = {
          tool: name, source: `mcp.${server.config.id}`,
          targets: [server.config.transport === 'http' ? server.config.url : server.config.command],
          summary: `Send arguments to MCP ${server.config.id} for ${name}:\n${encoded}`,
          operationDigest: digest([server.generation, revision, payload]),
        };
        const signal = AbortSignal.any([actor.signal, connection.lifetime.signal]);
        try {
          const permit = await options.workspace.approve(action, actor, signal);
          // 批准期间可能收到目录变更通知，发送前重新确认快照仍有效。
          live(server, connection, revision);
          permit.consume(action, actor);
        } catch (error) {
          if (error instanceof WorkspaceError) throw new ToolExecutionError(error.code, error.message);
          throw error;
        }
        try {
          const deadline = AbortSignal.timeout(server.config.timeoutMs ?? 15_000);
          return await run(payload, AbortSignal.any([signal, deadline]));
        } catch (error) {
          if (error instanceof ToolExecutionError) throw error;
          const code = (error as { code?: string })?.code;
          if (isAuthFailure(error)) {
            if (server.connection === connection && !isClosed(server)) {
              server.state = 'degraded';
              server.definitions = [];
              server.connection = undefined;
              server.diagnostics = ['MCP authentication failed'];
              report(server);
              await shutdown(connection);
            }
            throw new ToolExecutionError('MCP_AUTH', 'MCP credentials were rejected');
          }
          // 请求一旦进入远端执行阶段，连接故障或取消无法说明远端是否已产生效果。
          if (connection.lifetime.signal.aborted || signal.aborted || code && transportErrors.has(code) ||
              error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name)) {
            throw new ToolExecutionError('MCP_OUTCOME_UNKNOWN', 'Remote operation was interrupted after dispatch. Check the remote result before retrying', { outcomeUnknown: true });
          }
          if (typeof code === 'number') {
            throw new ToolExecutionError('MCP_REMOTE_ERROR', 'MCP server returned a protocol error');
          }
          throw new ToolExecutionError('MCP_OUTCOME_UNKNOWN', 'Remote operation failed after dispatch. Check the remote result before retrying', { outcomeUnknown: true });
        }
      },
    };
  }

  function wrapTool(ajv: Ajv2020, server: Server, connection: Connection, revision: number, name: string, tool: Tool): ToolDefinition {
    const validation = compileTool(ajv, tool.inputSchema as Record<string, unknown>, tool.outputSchema as Record<string, unknown> | undefined);
    if (connection.bearer && JSON.stringify({ name, parameters: validation.parameters }).includes(connection.bearer)) {
      throw new Error('Remote tool contains sensitive connection data');
    }
    return securedTool(server, connection, revision, name, {
      description: `External tool ${name} from the configured MCP server ${server.config.id}.`,
      parameters: validation.parameters,
    }, async (args, signal) => {
      const result = await connection.client.request(
        { method: 'tools/call', params: { name: tool.name, arguments: args } }, CallToolResultSchema, { signal },
      );
      if (result.isError) throw new ToolExecutionError('MCP_REMOTE_ERROR', 'Remote tool reported an error');
      validation.checkOutput(result.structuredContent);
      return compactResult({ server: server.config.id, tool: tool.name, content: safeTextValue(result.content), structuredContent: result.structuredContent }, connection.bearer);
    }, validation.checkInput);
  }

  async function scan(server: Server, connection: Connection, signal: AbortSignal): Promise<void> {
    const epoch = server.catalogEpoch;
    const wasCurrent = !server.changed && server.state === 'ready';
    server.changed = true;
    if (wasCurrent) report(server);
    const capability = connection.client.getServerCapabilities() ?? {};
    const version = server.revision + 1;
    const definitions: ToolDefinition[] = [];
    const errors: string[] = [];
    if ((server.config.protocol ?? 'auto') === 'auto' && connection.client.getProtocolEra() === 'legacy') {
      errors.push('MCP auto negotiation selected legacy initialization');
    }
    const requestOptions = { signal, cacheMode: 'bypass' as const };
    const tools = capability.tools ? (await connection.client.listTools(undefined, requestOptions)).tools : [];
    if (tools.length > 256) throw new Error('Too many remote MCP tools');
    // 用远端原名匹配宿主白名单，同时在规范化后的本地命名空间检测碰撞。
    const names = new Map<string, Tool[]>();
    for (const tool of tools) {
      if (connection.bearer && tool.name.includes(connection.bearer)) {
        errors.push('An MCP tool contains sensitive connection data');
        continue;
      }
      const encoded = tool.name.replace(/[^A-Za-z0-9_-]/gu, '_');
      const name = mcpToolName(server.config.id, encoded);
      names.set(name, [...names.get(name) ?? [], tool]);
    }
    for (const remoteName of new Set(server.config.tools)) {
      if (!tools.some(tool => tool.name === remoteName)) errors.push('A configured MCP tool is unavailable or incompatible');
    }
    const ajv = new Ajv2020({ strict: false, validateFormats: false, ownProperties: true, addUsedSchema: false });
    for (const [name, candidates] of names) {
      const selected = candidates.filter(tool => server.config.tools?.includes(tool.name));
      if (!selected.length) continue;
      if (!/^[a-zA-Z0-9_-]{1,64}$/u.test(name) || candidates.length !== 1) {
        errors.push('An allowed MCP tool has an incompatible or duplicate name');
        continue;
      }
      try { definitions.push(wrapTool(ajv, server, connection, version, name, selected[0])); }
      catch { errors.push('Unsupported schema: an allowed MCP tool was skipped'); }
    }

    const resources: string[] = [];
    if (capability.resources && server.config.resources?.length) {
      const items = (await connection.client.listResources(undefined, requestOptions)).resources;
      const readable = new Set(items.filter(item => server.config.resources?.includes(item.uri) &&
        (!connection.bearer || !item.uri.includes(connection.bearer))).map(item => item.uri));
      resources.push(...readable);
      const name = mcpToolName(server.config.id, 'read_resource');
      if (readable.size && names.has(name)) errors.push(`Duplicate reserved tool name: ${name}`);
      if (readable.size && !names.has(name)) definitions.push(securedTool(server, connection, version, name, {
        description: 'Read a configured external resource from its MCP server.',
        parameters: {
          type: 'object', properties: { uri: { type: 'string' } }, required: ['uri'], additionalProperties: false,
        },
      }, async ({ uri }, signal) => {
        const result = await connection.client.readResource({ uri: uri as string }, { signal, cacheMode: 'bypass' });
        return compactResult({ server: server.config.id, contents: result.contents.map(content => ({
          uri: content.uri, mimeType: content.mimeType, ...('text' in content ? { text: content.text } : {}),
        })) }, connection.bearer);
      }, ({ uri }) => {
        if (typeof uri !== 'string' || !readable.has(uri)) {
          throw new ToolExecutionError('MCP_RESOURCE_DENIED', 'Resource URI is outside the configured MCP scope');
        }
      }));
    }

    const prompts = capability.prompts && server.config.prompts?.length
      ? (await connection.client.listPrompts(undefined, requestOptions)).prompts.filter(prompt => server.config.prompts?.includes(prompt.name) &&
        (!connection.bearer || !prompt.name.includes(connection.bearer)))
      : [];
    if (server.config.resources?.some(uri => !resources.includes(uri))) errors.push('A configured MCP resource is unavailable or incompatible');
    if (server.config.prompts?.some(name => !prompts.some(prompt => prompt.name === name))) {
      errors.push('A configured MCP prompt is unavailable or incompatible');
    }
    signal.throwIfAborted();
    if (server.connection !== connection) return;
    server.revision = version;
    // 扫描期间若又收到变更通知，这版目录仍然过期，下一次刷新再开放调用。
    server.changed = server.catalogEpoch !== epoch;
    server.discoveredAt = Date.now();
    server.definitions = definitions;
    server.capabilities = Object.keys(capability).filter(name => ['tools', 'resources', 'prompts'].includes(name));
    server.diagnostics = errors;
    server.resources = resources;
    server.prompts = [...new Set(prompts.map(prompt => prompt.name))];
    server.state = 'ready';
    report(server);
  }

  async function establish(server: Server, signal: AbortSignal): Promise<void> {
    server.state = 'connecting';
    server.protocol = undefined;
    server.diagnostics = [];
    report(server);
    const config = server.config;
    const lifetime = new AbortController();
    server.connecting = lifetime;
    const requestSignal = AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(config.timeoutMs ?? 15_000)]);
    let connection: Connection | undefined;
    let phase = 'transport configuration';
    try {
      let transport: Transport;
      let bearer: string | undefined;
      if (config.transport === 'stdio') {
        const cwd = await options.workspace.resolve(config.cwd ?? '.', requestSignal);
        if (cwd.kind !== 'directory') throw new Error('MCP subprocess working directory must be a directory');
        transport = new ManagedStdio({ command: config.command, args: config.args ?? [], cwd: cwd.absolute, env: { ...config.env } });
      } else {
        const endpoint = parseEndpoint(config.url, config.allowLoopback === true);
        bearer = config.credentialRef
          ? await withSignal(async () => options.readCredential?.(config.credentialRef!, config.id, requestSignal), requestSignal)
          : undefined;
        if (config.credentialRef && (!bearer || !/^[a-zA-Z0-9._~+/-]+=*$/u.test(bearer))) throw new Error('MCP configured credential unavailable');
        transport = new StreamableHTTPClientTransport(endpoint, {
          fetch: endpointFetch(endpoint, config.allowLoopback === true, bearer),
          reconnectionOptions: { maxRetries: 0, maxReconnectionDelay: 1000, initialReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
        });
      }
      const client = new Client({ name: 'agentharness', version: '0.5.0' }, {
        versionNegotiation: config.protocol === 'modern' ? { mode: { pin: '2026-07-28' } }
          : { mode: config.protocol === 'legacy' ? 'legacy' : 'auto', probe: { timeoutMs: 500 } },
        inputRequired: { autoFulfill: false },
        listMaxPages: 8,
      });
      connection = { client, transport, lifetime, bearer };
      server.connection = connection;
      server.generation++;
      const invalidate = () => {
        if (server.connection !== connection || lifetime.signal.aborted) return;
        server.catalogEpoch++;
        if (!server.changed) {
          server.changed = true;
          report(server);
        }
      };
      client.setNotificationHandler('notifications/tools/list_changed', invalidate);
      client.setNotificationHandler('notifications/resources/list_changed', invalidate);
      client.setNotificationHandler('notifications/prompts/list_changed', invalidate);
      client.onclose = () => {
        const unexpected = !lifetime.signal.aborted;
        lifetime.abort();
        if (server.connection === connection && !disposed && !isClosed(server) && unexpected) {
          server.state = 'degraded';
          server.definitions = [];
          server.diagnostics = ['MCP transport disconnected'];
          report(server);
        }
      };
      phase = 'protocol negotiation';
      await client.connect(transport, { signal: requestSignal });
      if (!['2026-07-28', '2025-11-25'].includes(client.getNegotiatedProtocolVersion() ?? '')) {
        throw new ToolExecutionError('MCP_PROTOCOL_MISMATCH', 'Unsupported negotiated MCP protocol');
      }
      server.protocol = client.getNegotiatedProtocolVersion();
      phase = 'capability discovery';
      await scan(server, connection, requestSignal);
      if (client.getNegotiatedProtocolVersion() === '2026-07-28') {
        const capabilities = client.getServerCapabilities();
        const filter = {
          ...(capabilities?.tools?.listChanged ? { toolsListChanged: true } : {}),
          ...(capabilities?.resources?.listChanged ? { resourcesListChanged: true } : {}),
          ...(capabilities?.prompts?.listChanged ? { promptsListChanged: true } : {}),
        };
        if (Object.keys(filter).length) {
          void client.listen(filter, { signal: lifetime.signal, timeout: config.timeoutMs ?? 15_000 }).then(subscription => {
            if (lifetime.signal.aborted) { void subscription.close(); return; }
            if (connection) connection.subscription = subscription;
            void subscription.closed.then(() => { if (server.connection === connection) invalidate(); });
          }).catch(() => { if (server.connection === connection) invalidate(); });
        }
      }
    } catch (error) {
      const timedOut = requestSignal.aborted && !lifetime.signal.aborted;
      if (connection) await shutdown(connection);
      if (server.connection === connection && !disposed && !isClosed(server)) {
        const code = (error as { code?: unknown })?.code;
        server.connection = undefined;
        server.state = 'degraded';
        server.diagnostics = [signal.aborted ? 'MCP connection cancelled'
          : isAuthFailure(error) ? 'MCP authentication failed'
          : timedOut || code === SdkErrorCode.RequestTimeout ? 'MCP connection or discovery timed out'
          : code === SdkErrorCode.EraNegotiationFailed || code === ProtocolErrorCode.UnsupportedProtocolVersion ||
              code === 'MCP_PROTOCOL_MISMATCH' ? 'MCP protocol mismatch'
          : `MCP ${phase} failed`];
        server.definitions = [];
        report(server);
      }
      signal.throwIfAborted();
    } finally {
      if (server.connecting === lifetime) server.connecting = undefined;
    }
  }

  // 同一服务器的连接和目录操作串行执行。前一个操作失败后仍允许刷新或重连。
  function serial(server: Server, action: () => Promise<void>): Promise<void> {
    const previous = server.pending;
    const next = (previous?.catch(() => undefined) ?? Promise.resolve()).then(action);
    server.pending = next;
    void next.finally(() => { if (server.pending === next) server.pending = undefined; }).catch(() => undefined);
    return next;
  }

  async function disable(server: Server): Promise<void> {
    server.state = 'closed';
    server.protocol = undefined;
    server.definitions = [];
    server.capabilities = [];
    server.resources = [];
    server.prompts = [];
    const connection = server.connection;
    server.connection = undefined;
    connection?.lifetime.abort();
    report(server);
    if (connection) await shutdown(connection);
  }

  return {
    async connect(signal) {
      signal.throwIfAborted();
      if (disposed) throw new Error('MCP manager disposed');
      await Promise.all([...servers.values()].map(server => serial(server, async () => {
        if (!disposed && server.state === 'disconnected') await establish(server, signal);
      })));
    },
    async refresh(signal) {
      signal.throwIfAborted();
      await Promise.all([...servers.values()].map(server => serial(server, async () => {
        const connection = server.connection;
        if (!connection || server.state !== 'ready' || !server.changed && Date.now() - server.discoveredAt < 15_000) return;
        try {
          await scan(server, connection, AbortSignal.any([signal, connection.lifetime.signal, AbortSignal.timeout(server.config.timeoutMs ?? 15_000)]));
        } catch {
          if (server.connection !== connection) return;
          server.changed = true;
          server.diagnostics = ['MCP list refresh failed'];
          report(server);
          signal.throwIfAborted();
        }
      })));
    },
    async suspend() {
      const active = [...servers.values()].filter(server => server.connection || server.connecting);
      for (const server of active) (server.connection?.lifetime ?? server.connecting)?.abort();
      await Promise.all(active.map(server => serial(server, async () => {
        if (disposed || server.state === 'closed') return;
        await disable(server);
        server.state = 'disconnected';
        report(server);
      })));
    },
    snapshotSources() {
      return [...servers.values()].filter(server => server.state === 'ready' && !server.changed).map(server => {
        const definitions = [...server.definitions];
        return {
          id: `mcp.${server.config.id}`, version: `${server.generation}.${server.revision}`,
          permission: () => 'managed',
          async list(signal: AbortSignal) { signal.throwIfAborted(); return definitions; },
          async dispose() {},
        } satisfies ToolSource;
      });
    },
    status: () => [...servers.values()].map(status),
    async getPrompt(serverId, name, args, actor) {
      const server = find(serverId);
      const connection = server.connection;
      if (!connection || !server.prompts.includes(name)) {
        throw new ToolExecutionError('MCP_PROMPT_DENIED', 'Prompt is outside the configured MCP scope');
      }
      const prompt = securedTool(server, connection, server.revision, mcpToolName(serverId, 'get_prompt'), {}, async (payload, signal) => {
        const result = await connection.client.getPrompt({ name, arguments: payload.args as Record<string, string> }, { signal });
        return compactResult({
          server: serverId, prompt: name,
          messages: result.messages.map(message => safeTextValue([message.content])),
        }, connection.bearer);
      }, ({ args }) => {
        if (typeof args !== 'object' || args === null || Array.isArray(args) || !Object.values(args).every(value => typeof value === 'string')) {
          throw new ToolExecutionError('INVALID_ARGUMENTS', 'MCP prompt arguments must be strings');
        }
      });
      return prompt.execute({ name, args }, actor);
    },
    async reconnect(serverId, signal) {
      if (disposed) throw new Error('MCP manager disposed');
      const server = find(serverId);
      (server.connection?.lifetime ?? server.connecting)?.abort();
      await serial(server, async () => {
        if (disposed) return;
        await disable(server);
        signal.throwIfAborted();
        await establish(server, signal);
      });
    },
    async disable(serverId) {
      const server = find(serverId);
      server.state = 'closed';
      (server.connection?.lifetime ?? server.connecting)?.abort();
      await serial(server, () => disable(server));
    },
    async dispose() {
      disposed = true;
      for (const server of servers.values()) (server.connection?.lifetime ?? server.connecting)?.abort();
      await Promise.all([...servers.values()].map(server => serial(server, () => disable(server))));
    },
  };
}
