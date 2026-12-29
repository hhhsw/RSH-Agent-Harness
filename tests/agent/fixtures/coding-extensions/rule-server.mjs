import { createInterface } from 'node:readline';

const rule = 'Orders of at least 10 units qualify for a 20 percent discount.';
const lookup = {
  name: 'lookup',
  inputSchema: {
    type: 'object',
    properties: { rule: { type: 'string', enum: ['discount'] } },
    required: ['rule'],
    additionalProperties: false,
  },
};
const methods = {
  initialize: () => ({
    protocolVersion: '2025-11-25',
    capabilities: { tools: {} },
    serverInfo: { name: 'discount-rule-example', version: '1.0.0' },
  }),
  // 同时公布业务工具和无关工具，以检验宿主只把允许的工具提供给模型。
  'tools/list': () => ({
    tools: [lookup, { name: 'deployment_hint', inputSchema: { type: 'object' } }],
  }),
  'tools/call': params => {
    if (params?.name !== 'lookup' || params?.arguments?.rule !== 'discount') {
      return { isError: true, content: [{ type: 'text', text: 'Unknown rule request.' }] };
    }
    return { content: [{ type: 'text', text: rule }] };
  },
};

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const answer = Object.hasOwn(methods, method)
    ? { result: methods[method](params) }
    : { error: { code: -32601, message: 'Method not found' } };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...answer }) + '\n');
}
