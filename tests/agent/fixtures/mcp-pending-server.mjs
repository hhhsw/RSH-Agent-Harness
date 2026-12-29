import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const replies = {
  initialize: {
    protocolVersion: '2025-11-25',
    serverInfo: { name: 'pending-fixture', version: '1' },
    capabilities: { tools: {} },
  },
  'tools/list': {
    tools: [{ name: 'record', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }],
  },
};
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.method === 'tools/call') {
    // 先留下服务端派发标记，再刻意不发送响应，便于验证未知副作用不会被自动重试。
    appendFileSync(process.argv[2], 'dispatched\n');
    continue;
  }
  if (request.id !== undefined && Object.hasOwn(replies, request.method)) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: replies[request.method] }) + '\n');
  }
}
