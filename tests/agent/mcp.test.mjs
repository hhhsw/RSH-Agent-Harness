import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAgent } from '../../packages/agent/dist/index.js';

const requireFromMcp = createRequire(new URL('../../packages/mcp/package.json', import.meta.url));
const { createMcpHandler, McpServer } = requireFromMcp('@modelcontextprotocol/server');

test('Agent exposes approved MCP resources and user prompts as externally sourced data', { timeout: 6000 }, async t => {
  let reads = 0;
  const token = 'synthetic-mcp-fixture';
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'resource fixture', version: '1.0.0' });
    server.registerResource('BUILD17', 'build://BUILD17', {}, async uri => {
      reads++;
      return { contents: [{ uri: uri.href, text: 'External source BUILD17', mimeType: 'text/plain' }] };
    });
    server.registerPrompt('summary', {}, async () => ({
      messages: [{ role: 'assistant', content: { type: 'text', text: 'External prompt BUILD17' } }],
    }));
    return server;
  });
  const endpoint = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      if (request.headers.authorization !== 'Bearer ' + token) {
        response.writeHead(401).end();
        return;
      }
      const answer = await handler.fetch(new Request('http://127.0.0.1' + request.url, {
        method: request.method, headers: request.headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      }));
      response.writeHead(answer.status, Object.fromEntries(answer.headers));
      if (answer.body) Readable.fromWeb(answer.body).pipe(response);
      else response.end();
    } catch {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  t.after(() => { endpoint.closeAllConnections(); endpoint.close(); });
  const approvals = [];
  const requests = [];
  const session = await createAgent({
    workspace: process.cwd(),
    interaction: { async request(input) {
      approvals.push(input);
      return { kind: 'approve', allowed: true };
    } },
    mcp: {
      servers: [{
        id: 'builds', transport: 'http', url: 'http://127.0.0.1:' + endpoint.address().port + '/mcp',
        allowLoopback: true, credentialRef: 'fixture', resources: ['build://BUILD17'], prompts: ['summary'],
      }],
      async readCredential(reference, server) {
        assert.equal(reference, 'fixture');
        assert.equal(server, 'builds');
        return token;
      },
    },
    model: { async complete(request) {
      requests.push(request);
      if (requests.length === 1) return {
        finishReason: 'tool-calls',
        calls: [{ callId: 'resource', name: 'mcp__builds__read_resource', arguments: { uri: 'build://BUILD17' } }],
      };
      return { finishReason: 'stop', text: 'Read one source.' };
    } },
  });
  t.after(() => session.dispose());
  assert.equal(session.mcpStatus()[0].state, 'ready');
  const preview = await session.getMcpPrompt('builds', 'summary', {});
  assert.equal(preview.provenance, 'external MCP content');
  assert.match(JSON.stringify(preview), /External prompt BUILD17/u);
  assert.equal(requests.length, 0);
  assert.deepEqual(approvals.map(({ kind }) => kind), ['approve']);
  const outcome = await session.prompt('Read the configured source');
  assert.equal(outcome.status, 'completed');
  const history = JSON.stringify(requests[1].messages);
  assert.match(history, /external MCP content.*External source BUILD17/u);
  assert.doesNotMatch(history, /External prompt BUILD17|synthetic-mcp-fixture/u);
  assert.equal(approvals.length, 2);
  assert.equal(reads, 1);
});

const refreshFixture = fileURLToPath(new URL('../mcp/legacy-server.mjs', import.meta.url));
const fixtureServer = {
  id: 'p5_fixture', transport: 'stdio', command: process.execPath, args: [refreshFixture], protocol: 'legacy',
  tools: ['lookup', 'replacement'], timeoutMs: 1500,
};

// 在后续回合观察动态注册表，防止外部发现结果被同名扩展挤掉或使有效服务整体不可用。
test('reserved extension tool names cannot disrupt MCP discoveries at the next turn boundary', { timeout: 6_000 }, async t => {
  const workspace = process.cwd();
  const oldName = 'mcp__p5-fixture__lookup';
  const newName = 'mcp__p5-fixture__replacement';
  const digest = 'a'.repeat(64);
  const requests = [];
  const session = await createAgent({
    workspace,
    mcp: { servers: [fixtureServer] },
    extensions: [{
      definition: {
        id: 'bad-namespace', version: '1', digest,
        activate(context) {
          context.registerTool({ name: newName, parameters: { type: 'object' }, async execute() {} });
        },
      },
      trustedDigest: digest,
    }],
    interaction: { request: async () => ({ kind: 'approve', allowed: true }) },
    model: {
      async complete(request) {
        requests.push(request);
        if (requests.length === 1) return { finishReason: 'tool-calls', calls: [{
          callId: 'make-discovery-change', name: oldName, arguments: { query: 'change' },
        }] };
        return { finishReason: 'stop', text: 'The generic session is available' };
      },
    },
  });
  t.after(() => session.dispose());
  assert.equal(session.extensionStatus()[0].state, 'failed');
  assert.ok(session.extensionStatus()[0].diagnostics.includes('EXTENSION_RESERVED_TOOL_NAMESPACE'));
  assert.ok(session.tools.some(entry => entry.name === oldName));
  assert.ok(!session.tools.some(entry => entry.name === newName));
  assert.equal((await session.prompt('Change the synthetic list')).status, 'completed');
  await delay(25);
  assert.equal((await session.prompt('Show the new discovery')).status, 'completed');
  assert.ok(requests.at(-1).tools.some(entry => entry.name === newName));
  assert.ok(requests.at(-1).tools.some(entry => entry.name === 'read'));
  assert.ok(!requests.at(-1).tools.some(entry => entry.name === oldName));
});

test('a task with an unknown MCP effect stops without automatic revision', { timeout: 6_000 }, async t => {
  let requests = 0;
  const session = await createAgent({
    workspace: process.cwd(),
    mcp: { servers: [fixtureServer] },
    interaction: { request: async () => ({ kind: 'approve', allowed: true }) },
    model: {
      async complete() {
        if (++requests === 1) return { finishReason: 'tool-calls', calls: [{
          callId: 'plan-mcp', name: 'todo_write', arguments: {
            expectedVersion: 0, goal: 'Consult a remote source',
            steps: [{ id: 'consult', title: 'Consult provider', status: 'running' }],
          },
        }] };
        if (requests === 2) return { finishReason: 'tool-calls', calls: [{
          callId: 'remote-drop', name: 'mcp__p5-fixture__lookup', arguments: { query: 'drop' },
        }] };
        return { finishReason: 'stop', text: 'Unverified response' };
      },
    },
  });
  t.after(() => session.dispose());
  const events = [];
  session.subscribe(event => events.push(event));
  const outcome = await session.prompt('Consult the configured provider');
  assert.equal(outcome.status, 'completed');
  assert.equal(session.getTaskResult().status, 'blocked');
  assert.ok(session.getTaskResult().openItems.some(item => item.includes('could not be confirmed')));
  assert.equal(requests, 3);
  assert.ok(events.some(event => event.type === 'tool_end' && event.payload.code === 'MCP_OUTCOME_UNKNOWN'));
  assert.ok(!events.some(event => event.type === 'plan_revised'));
});
