import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const output = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const send = (id, result) => output({ id, result });
const tool = { name: process.argv.find(arg => arg.startsWith('--tool='))?.slice(7) ?? 'lookup', description: 'A fixture for build metadata', inputSchema: {
  type: 'object', properties: { query: { type: 'string', minLength: 3 } }, required: ['query'], additionalProperties: false,
} };
const server = createInterface({ input: process.stdin });
const pending = new Map();
const refreshMarker = process.argv.find(arg => arg.startsWith('--refresh-marker='))?.slice(17);
let generation = 0;
const callCount = new Map();
let childPid;
if (process.argv.includes('child')) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  childPid = child.pid;
}
for await (const line of server) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'notifications/cancelled') {
    clearTimeout(pending.get(params.requestId));
    pending.delete(params.requestId);
    continue;
  }
  if (id === undefined) continue;
  if (method === 'initialize') send(id, {
    serverInfo: { name: 'legacy-fixture', version: '1' },
    protocolVersion: process.argv.includes('--older-version') ? '2025-06-18' : '2025-11-25',
    capabilities: { tools: { listChanged: true } },
  });
  else if (method === 'tools/list') {
    // 把第二次工具变化通知插入尚未返回的刷新请求，用文件标记让测试同步到这一窗口。
    if (generation === 1 && refreshMarker) {
      writeFileSync(refreshMarker, 'refresh started');
      output({ method: 'notifications/tools/list_changed' });
      await delay(250);
      generation++;
    }
    send(id, generation ? { tools: [{ ...tool, name: 'replacement' }] } : params?.cursor
      ? { tools: [
        tool,
        { ...tool, name: 'unsafe', inputSchema: { type: 'object', $ref: 'https://untrusted.invalid/tool' } },
        { ...tool, name: 'regex', inputSchema: { type: 'object', properties: { name: { type: 'string', pattern: '^[a-z]+$' } } } },
        { ...tool, name: 'recursive', inputSchema: { type: 'object', properties: { parent: { $ref: '#' } } } },
      ] }
      : { tools: [], nextCursor: 'page-2' });
  } else if (method === 'tools/call') {
    const query = params.arguments.query;
    callCount.set(query, (callCount.get(query) ?? 0) + 1);
    if (query === 'drop') process.exit(2);
    if (query === 'stall') {
      pending.set(id, setTimeout(() => send(id, { content: [{ type: 'text', text: 'too late' }] }), 60_000));
      continue;
    }
    send(id, { content: [{ type: 'text', text: query === 'child' ? `child=${childPid}` : `lookup:${query}:${callCount.get(query)}` }] });
    if (query === 'change') {
      generation++;
      output({ method: 'notifications/tools/list_changed' });
    }
  } else {
    output({ id, error: { code: -32601, message: 'not found' } });
  }
}
