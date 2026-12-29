import { createInterface } from 'node:readline';

const tools = [
  { name: 'lookup_paper', inputSchema: {
    type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false,
  } },
  { name: 'sample_mean', inputSchema: {
    type: 'object', properties: { values: { type: 'array', minItems: 1, items: { type: 'number' } } },
    required: ['values'], additionalProperties: false,
  } },
];

const paper = {
  id: 'fixture:paper-17', title: 'Synthetic observations under stable conditions',
  source: 'fixture://literature/paper-17',
};

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result;
  if (method === 'initialize') {
    result = { protocolVersion: '2025-11-25', serverInfo: { name: 'research-fixture', version: '1' }, capabilities: { tools: {} } };
  } else if (method === 'tools/list') {
    result = { tools };
  } else if (method === 'tools/call' && params.name === 'lookup_paper') {
    const found = params.arguments.id === paper.id;
    result = {
      ...(found ? {} : { isError: true }),
      content: [{ type: 'text', text: JSON.stringify(found ? paper : { error: 'Unknown literature identifier' }) }],
    };
  } else if (method === 'tools/call' && params.name === 'sample_mean') {
    const values = params.arguments.values;
    result = { content: [{ type: 'text', text: JSON.stringify({
      n: values.length, mean: values.reduce((sum, value) => sum + value, 0) / values.length,
    }) }] };
  }
  const reply = result ? { result } : { error: { code: -32601, message: 'Unknown fixture method' } };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...reply }) + '\n');
}
