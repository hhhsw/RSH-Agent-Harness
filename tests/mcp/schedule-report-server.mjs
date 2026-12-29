import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [reportPath, tracePath, mode] = process.argv.slice(2);
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
const trace = value => appendFileSync(tracePath, `${value}\n`);
trace('started');
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === 'initialize') {
    send(id, { protocolVersion: '2025-11-25', serverInfo: { name: 'synthetic-reports', version: '1' }, capabilities: { tools: {} } });
  } else if (method === 'tools/list') {
    send(id, { tools: [{ name: 'report', inputSchema: {
      type: 'object', properties: { report: { type: 'string', enum: ['experiment-b'] } },
      required: ['report'], additionalProperties: false,
    } }] });
  } else if (method === 'tools/call') {
    // 收到调用先写追踪文件，随后才选择正常返回、报错或断连，便于区分未派发和派发后未取件。
    trace(`${params.name}:${params.arguments.report}`);
    if (mode === 'disconnect') process.exit(2);
    if (mode === 'error') send(id, { isError: true, content: [{ type: 'text', text: 'Report unavailable' }] });
    else send(id, { content: [{ type: 'text', text: readFileSync(reportPath, 'utf8') }] });
  }
}
