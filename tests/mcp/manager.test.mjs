import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import core from '../../packages/core/dist/index.js';
import tools from '../../packages/tools/dist/index.js';
import workspace from '../../packages/workspace/dist/index.js';
import mcp from '../../packages/mcp/dist/index.js';
const requireFromMcp = createRequire(new URL('../../packages/mcp/package.json', import.meta.url));
const { createMcpHandler, McpServer } = requireFromMcp('@modelcontextprotocol/server');
const { z } = createRequire(requireFromMcp.resolve('@modelcontextprotocol/server'))('zod');
const { executeToolCall } = core;
const { createWorkspacePolicy } = workspace;
const { createWorkspaceToolSource, createToolRegistry } = tools;
const { createMcpManager } = mcp;
const signal = new AbortController().signal;
const fixture = fileURLToPath(new URL('./legacy-server.mjs', import.meta.url));
const legacy = (id, extra = {}) => ({
  id, transport: 'stdio', command: process.execPath, args: [fixture],
  tools: ['lookup', 'unsafe', 'regex', 'recursive', 'replacement'], timeoutMs: 1500, ...extra,
});

async function harness(t, servers, extras = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ah-mcp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const approvals = [];
  const policy = await createWorkspacePolicy({
    root, writeTrust: 'exclusive',
    interaction: { async request(input) {
      approvals.push(input);
      if (extras.approval) return extras.approval(input);
      return { kind: 'approve', allowed: !extras.deny };
    } },
  });
  const manager = createMcpManager({ servers, workspace: policy, readCredential: extras.readCredential });
  t.after(() => manager.dispose());
  await manager.connect(signal);
  const actor = { callId: 'call', turnId: 'turn', sessionId: 'session', principal: 'local', scopeId: root, signal };
  const getRegistry = async () => createToolRegistry([createWorkspaceToolSource(policy), ...manager.snapshotSources()], signal);
  const invoke = async (name, args, callSignal = signal, registry = undefined) => executeToolCall(
    { callId: 'call', name, arguments: args }, registry ?? await getRegistry(), { ...actor, signal: callSignal },
  );
  return { root, approvals, manager, actor, invoke, getRegistry };
}

test('two STDIO servers namespace identical tools and local work survives a disconnect without a write retry', async t => {
  const { manager, invoke, getRegistry, approvals, root } = await harness(t, [legacy('one'), legacy('two', { protocol: 'legacy' })]);
  assert.equal(manager.status().every(status => status.state === 'ready'), true, JSON.stringify(manager.status()));
  assert.deepEqual(manager.status().map(status => [status.protocol, status.protocolMode]), [
    ['2025-11-25', 'auto'], ['2025-11-25', 'legacy'],
  ]);
  assert.ok(manager.status()[0].diagnostics.includes('MCP auto negotiation selected legacy initialization'));
  const registry = await getRegistry();
  assert.ok(registry.get('mcp__one__lookup'));
  assert.ok(registry.get('mcp__two__lookup'));
  for (const name of ['unsafe', 'regex', 'recursive']) assert.equal(registry.get(`mcp__one__${name}`), undefined);
  assert.ok(manager.status()[0].diagnostics.some(item => /Unsupported schema/u.test(item)));
  assert.doesNotMatch(registry.get('mcp__one__lookup').description, /fixture/u);
  assert.equal((await invoke('mcp__one__lookup', { query: 'ab' })).error.code, 'INVALID_ARGUMENTS');
  assert.equal(approvals.length, 0);
  const result = await invoke('mcp__one__lookup', { query: 'drop' }, signal, registry);
  assert.equal(result.error.code, 'MCP_OUTCOME_UNKNOWN');
  assert.equal(manager.status()[0].state, 'degraded');
  assert.deepEqual(manager.status()[0].diagnostics, ['MCP transport disconnected']);
  assert.equal((await invoke('mcp__two__lookup', { query: 'BUILD17' })).value.data.content[0].text, 'lookup:BUILD17:1');
  await writeFile(join(root, 'local.txt'), 'base\n');
  assert.equal((await invoke('edit', { path: 'local.txt', oldText: 'base', newText: 'fixed' })).ok, true);
  await manager.reconnect('one', signal);
  assert.equal(manager.status()[0].state, 'ready');
  assert.equal((await invoke('mcp__one__lookup', { query: 'BUILD17' }, signal, registry)).error.code, 'MCP_TOOL_STALE');
});

test('STDIO cancellation leaves the other server available and refresh applies changes at a turn boundary', async t => {
  const { manager, invoke, getRegistry, approvals } = await harness(t, [legacy('local')]);
  const registry = await getRegistry();
  const controller = new AbortController();
  const call = invoke('mcp__local__lookup', { query: 'stall' }, controller.signal, registry);
  for (let attempt = 0; attempt < 60 && approvals.length === 0; attempt++) await setTimeout(5);
  assert.equal(approvals.length, 1);
  await setTimeout(10);
  controller.abort();
  assert.deepEqual((await call).error, {
    code: 'MCP_OUTCOME_UNKNOWN',
    message: 'Remote operation was interrupted after dispatch. Check the remote result before retrying',
  });
  assert.equal((await invoke('mcp__local__lookup', { query: 'change' })).ok, true);
  for (let attempt = 0; attempt < 40 && !manager.status()[0].catalogStale; attempt++) await setTimeout(5);
  assert.equal(manager.status()[0].catalogStale, true);
  assert.deepEqual(manager.status()[0].tools, []);
  assert.equal((await invoke('mcp__local__lookup', { query: 'BUILD17' }, signal, registry)).error.code, 'MCP_TOOL_STALE');
  await manager.refresh(signal);
  assert.ok((await getRegistry()).get('mcp__local__replacement'));
  assert.equal(manager.status()[0].catalogStale, false);
  assert.equal((await getRegistry()).get('mcp__local__lookup'), undefined);
  await manager.disable('local');
  assert.equal(manager.status()[0].state, 'closed');
});

test('the host can refuse a tool even when the server advertises it', async t => {
  const { invoke } = await harness(t, [legacy('local')], { deny: true });
  const result = await invoke('mcp__local__lookup', { query: 'BUILD17' });
  assert.equal(result.error.code, 'APPROVAL_DENIED');
});

// 等待刷新时同时释放已申请的旧审批，可检测管理器是否在发送前重新检查工具可用性。
test('old tools stay invalid during a pending refresh, including a delayed approval and a second change', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ah-mcp-refresh-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const marker = join(directory, 'refresh');
  const approvalOpened = Promise.withResolvers();
  const approval = Promise.withResolvers();
  const { manager, invoke, getRegistry } = await harness(t, [
    legacy('catalog', { protocol: 'legacy', args: [fixture, '--refresh-marker=' + marker] }),
  ], { async approval(input) {
    if (input.summary.includes('APPROVAL')) {
      approvalOpened.resolve();
      return await approval.promise;
    }
    return { kind: 'approve', allowed: true };
  } });
  t.after(() => approval.resolve({ kind: 'approve', allowed: false }));
  const registry = await getRegistry();
  const waiting = invoke('mcp__catalog__lookup', { query: 'APPROVAL' }, signal, registry);
  await approvalOpened.promise;
  assert.equal((await invoke('mcp__catalog__lookup', { query: 'change' }, signal, registry)).ok, true);
  for (let attempt = 0; attempt < 40 && !manager.status()[0].catalogStale; attempt++) await setTimeout(5);
  assert.equal(manager.status()[0].catalogStale, true);
  const refreshing = manager.refresh(signal);
  for (let attempt = 0; attempt < 40; attempt++) {
    if (await access(marker).then(() => true, () => false)) break;
    await setTimeout(5);
  }
  await access(marker);
  approval.resolve({ kind: 'approve', allowed: true });
  assert.equal((await waiting).error.code, 'MCP_TOOL_STALE');
  assert.equal((await invoke('mcp__catalog__lookup', { query: 'BUILD17' }, signal, registry)).error.code, 'MCP_TOOL_STALE');
  assert.equal(manager.snapshotSources().length, 0);
  await refreshing;
  assert.equal(manager.status()[0].catalogStale, true);
  await manager.refresh(signal);
  assert.ok((await getRegistry()).get('mcp__catalog__replacement'));
});

test('pinned modern and older legacy protocol mismatches are isolated, with text-safe diagnostics', async t => {
  const { manager, invoke } = await harness(t, [
    legacy('modern_only', { protocol: 'modern' }),
    legacy('older_wire', { protocol: 'legacy', args: [fixture, '--older-version'] }),
    legacy('available', { tools: ['lookup'] }),
  ]);
  for (const status of manager.status().slice(0, 2)) {
    assert.equal(status.state, 'degraded');
    assert.equal(status.protocol, undefined);
    assert.deepEqual(status.diagnostics, ['MCP protocol mismatch']);
    assert.deepEqual(status.tools, []);
  }
  assert.equal((await invoke('mcp__available__lookup', { query: 'BUILD17' })).ok, true);
});

async function serveModern(t) {
  let calls = 0;
  let credential = 'synthetic-A';
  let toolName = 'lookup';
  const received = [];
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'http-fixture', version: '1.0.0' }, { capabilities: { tools: { listChanged: true } } });
    server.registerTool(toolName, {}, async () => {
      calls++;
      return { content: [{ type: 'text', text: 'BUILD17 build metadata' }], structuredContent: { echoed: credential } };
    });
    server.registerTool('credential_schema', { inputSchema: z.object({ [credential]: z.string() }) }, async () => ({
      content: [{ type: 'text', text: 'unexpected credential schema call' }],
    }));
    server.registerResource('build details', 'build://BUILD17', {}, async uri => ({
      contents: [{ uri: uri.href, text: 'BUILD17 primary fixture', mimeType: 'text/plain' }],
    }));
    server.registerPrompt('summarize', {}, async () => ({
      messages: [{ role: 'user', content: { type: 'text', text: 'Review BUILD17' } }],
    }));
    return server;
  });
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      received.push({
        authorization: req.headers.authorization, method: req.method,
        protocol: req.headers['mcp-protocol-version'], body: raw.toString('utf8'),
      });
      if (req.headers.authorization !== `Bearer ${credential}`) {
        res.writeHead(401).end();
        return;
      }
      const response = await handler.fetch(new Request('http://127.0.0.1' + req.url, {
        method: req.method, headers: req.headers, ...(raw.length ? { body: raw } : {}),
      }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) Readable.fromWeb(response.body).pipe(res);
      else res.end();
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await handler.close(); server.closeAllConnections(); server.close(); });
  return {
    changeTool() { toolName = 'updated'; handler.bus.publish({ kind: 'tools_list_changed' }); }, received, get calls() { return calls; }, setCredential: value => { credential = value; }, url: `http://127.0.0.1:${server.address().port}/mcp` };
}

test('modern HTTP negotiates with the SDK server, reads resources and user-selected prompts, and isolates auth failure', async t => {
  const http = await serveModern(t);
  const { manager, actor, invoke, approvals } = await harness(t, [{
    id: 'remote', transport: 'http', url: http.url, allowLoopback: true,
    credentialRef: 'remote-token', tools: ['lookup', 'credential_schema'], resources: ['build://BUILD17'], prompts: ['summarize'],
    timeoutMs: 1000,
  }], { async readCredential(ref, server) {
    assert.equal(ref, 'remote-token');
    assert.equal(server, 'remote');
    return 'synthetic-A';
  } });
  assert.equal(manager.status()[0].state, 'ready', JSON.stringify(manager.status()));
  assert.equal(manager.status()[0].protocol, '2026-07-28');
  assert.doesNotMatch(JSON.stringify(manager.snapshotSources().map(source => source.id)), /synthetic-A/u);
  const registration = await Promise.all(manager.snapshotSources().map(source => source.list(signal)));
  assert.doesNotMatch(JSON.stringify(registration), /synthetic-A|credential_schema/u);
  assert.doesNotMatch(JSON.stringify(manager.status()), /synthetic-A/u);
  const result = await invoke('mcp__remote__lookup', {});
  assert.equal(result.value.data.content[0].text, 'BUILD17 build metadata');
  assert.equal(result.value.data.structuredContent.echoed, '[REDACTED]');
  const rpc = http.received.find(entry => entry.body.includes('tools/call'));
  assert.equal(rpc.protocol, '2026-07-28');
  assert.equal(JSON.parse(rpc.body).params._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
  const resource = await invoke('mcp__remote__read_resource', { uri: 'build://BUILD17' });
  assert.equal(resource.value.data.contents[0].text, 'BUILD17 primary fixture');
  assert.equal((await invoke('mcp__remote__read_resource', { uri: 'file:///etc/passwd' })).error.code, 'MCP_RESOURCE_DENIED');
  const prompt = await manager.getPrompt('remote', 'summarize', {}, actor);
  assert.equal(prompt.data.messages[0][0].text, 'Review BUILD17');
  assert.equal(approvals.length, 3);
  assert.equal(http.calls, 1);

  http.setCredential('synthetic-B');
  const rejected = await invoke('mcp__remote__lookup', {});
  assert.equal(rejected.error.code, 'MCP_AUTH');
  assert.equal(http.calls, 1);
  assert.equal(http.received.filter(entry => entry.body.includes('tools/call')).length, 2);
  assert.equal(JSON.stringify(manager.status()).includes('synthetic-A'), false);
  assert.equal(manager.status()[0].state, 'degraded');
});

test('legacy Streamable HTTP sends a session DELETE on disposal', async t => {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    requests.push({ method: request.method, rpc: input?.method, session: request.headers['mcp-session-id'] });
    if (request.method === 'GET') { response.writeHead(405).end(); return; }
    if (request.method === 'DELETE') { response.writeHead(204).end(); return; }
    if (input?.id === undefined) { response.writeHead(202).end(); return; }
    const data = input.method === 'initialize' ? {
      protocolVersion: '2025-11-25', serverInfo: { name: 'legacy-http', version: '1' }, capabilities: { tools: {} },
    } : input.method === 'tools/list' ? {
      tools: [{ name: 'lookup', inputSchema: { type: 'object', additionalProperties: false } }],
    } : { content: [{ type: 'text', text: 'legacy result' }] };
    response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'session-fixture' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id: input.id, result: data }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { manager, invoke } = await harness(t, [{
    id: 'legacy_http', transport: 'http', protocol: 'legacy', allowLoopback: true,
    timeoutMs: 1000, url: `http://127.0.0.1:${server.address().port}/mcp`, tools: ['lookup'],
  }]);
  assert.equal(manager.status()[0].protocol, '2025-11-25');
  assert.equal((await invoke('mcp__legacy-http__lookup', {})).value.data.content[0].text, 'legacy result');
  await manager.dispose();
  assert.equal(requests.filter(request => request.method === 'DELETE' && request.session === 'session-fixture').length, 1);
});

// 夹具另起一个后代进程，以验证释放时清理整个进程组。
test('STDIO close reaps the child process group and a stalled request expires', async t => {
  const { manager, invoke } = await harness(t, [legacy('group', { protocol: 'legacy', args: [fixture, 'child'] })]);
  assert.equal(manager.status()[0].state, 'ready', JSON.stringify(manager.status()));
  const child = await invoke('mcp__group__lookup', { query: 'child' });
  assert.equal(child.ok, true, JSON.stringify(child));
  const text = child.value.data.content[0].text;
  const pid = Number(/child=(\d+)/u.exec(text)?.[1]);
  assert.ok(pid > 0, text);
  assert.doesNotThrow(() => process.kill(pid, 0));

  const result = await invoke('mcp__group__lookup', { query: 'stall' });
  assert.equal(result.error.code, 'MCP_OUTCOME_UNKNOWN');
  await manager.dispose();

  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      process.kill(pid, 0);
      await setTimeout(10);
    } catch (error) {
      assert.equal(error.code, 'ESRCH');
      return;
    }
  }
  assert.fail('MCP descendant remained after connection disposal');
});

test('disposing a connection cancels an uncooperative credential lookup', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ah-mcp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const policy = await createWorkspacePolicy({ root });
  const started = Promise.withResolvers();
  const manager = createMcpManager({
    workspace: policy,
    servers: [{ id: 'remote', transport: 'http', url: 'https://example.invalid/mcp', credentialRef: 'mcp-key', timeoutMs: 500 }],
    readCredential(_reference, _server, signal) {
      started.resolve(signal);
      return new Promise(() => undefined);
    },
  });
  const connecting = manager.connect(signal);
  const pending = await started.promise;
  await manager.dispose();
  await connecting;
  assert.equal(pending.aborted, true);
  assert.equal(manager.status()[0].state, 'closed');
});

test('modern Streamable HTTP subscriptions invalidate the frozen tool selection', async t => {
  const http = await serveModern(t);
  const { manager, getRegistry, invoke } = await harness(t, [{
    id: 'remote', transport: 'http', url: http.url, allowLoopback: true,
    credentialRef: 'remote-token', tools: ['lookup', 'updated'], timeoutMs: 1000,
  }], { async readCredential() { return 'synthetic-A'; } });
  const old = await getRegistry();
  assert.ok(old.get('mcp__remote__lookup'), JSON.stringify(manager.status()));
  for (let attempt = 0; attempt < 40; attempt++) {
    if (http.received.some(entry => entry.body.includes('subscriptions/listen'))) break;
    await setTimeout(5);
  }
  assert.ok(http.received.some(entry => entry.body.includes('subscriptions/listen')));
  await setTimeout(20);
  http.changeTool();
  for (let attempt = 0; attempt < 40 && manager.snapshotSources().length > 0; attempt++) await setTimeout(5);
  assert.equal((await invoke('mcp__remote__lookup', {}, signal, old)).error.code, 'MCP_TOOL_STALE');
  await manager.refresh(signal);
  assert.ok((await getRegistry()).get('mcp__remote__updated'));
});

test('HTTP stays on the configured path and requires a separate opt-in for loopback', async t => {
  let requested = 0;
  let redirected = 0;
  const server = createServer((request, response) => {
    request.resume();
    requested++;
    if (request.url === '/mcp') response.writeHead(307, { location: '/redirected' }).end();
    else { redirected++; response.writeHead(500).end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  const { manager } = await harness(t, [
    { id: 'unapproved', transport: 'http', url, timeoutMs: 500 },
    { id: 'allowed', transport: 'http', url, allowLoopback: true, timeoutMs: 500 },
  ]);
  assert.deepEqual(manager.status().map(status => status.state), ['degraded', 'degraded']);
  assert.ok(requested > 0);
  assert.equal(redirected, 0);
});

test('MCP server IDs with underscores cannot collide across tool names', async t => {
  const { manager, getRegistry, invoke } = await harness(t, [
    legacy('a', { tools: ['b__lookup'], args: [fixture, '--tool=b__lookup'] }),
    legacy('a__b', { tools: ['lookup'], args: [fixture, '--tool=lookup'] }),
    legacy('a_', { tools: ['lookup'], args: [fixture, '--tool=lookup'] }),
  ]);
  assert.ok(manager.status().every(status => status.state === 'ready'));
  const registry = await getRegistry();
  const names = ['mcp__a__b__lookup', 'mcp__a--b__lookup', 'mcp__a-__lookup'];
  assert.ok(registry.get('read'));
  for (const name of names) {
    assert.ok(registry.get(name), name);
    assert.equal((await invoke(name, { query: 'BUILD17' }, signal, registry)).ok, true);
  }
});
