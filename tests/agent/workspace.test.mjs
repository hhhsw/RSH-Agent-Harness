import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgent } from '../../packages/agent/dist/index.js';

// 取消发生在文件已发布之后，读取文件和回执可检测是否误报成从未执行。
test('a completed write keeps its receipt when the active turn is cancelled', { timeout: 3000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'coding-agent-receipt-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const requests = [];
  const session = await createAgent({
    workspace,
    writeTrust: 'exclusive',
    interaction: { request: async () => ({ kind: 'approve', allowed: true }) },
    model: {
      async complete(request) {
        requests.push(request.messages);
        if (requests.length > 1) return { finishReason: 'stop', text: 'Confirmed on the next turn' };
        return {
          finishReason: 'tool-calls',
          calls: [{ callId: 'committed-file', name: 'write', arguments: { path: 'receipt.md', content: 'committed\n' } }],
        };
      },
    },
  });
  t.after(() => session.dispose());
  const notices = [];
  session.subscribe(event => {
    notices.push(event);
    if (event.type === 'tool_receipt') void session.abort();
  });
  const result = await session.prompt('Record the approved file');
  assert.equal(result.status, 'cancelled');
  assert.equal(await readFile(join(workspace, 'receipt.md'), 'utf8'), 'committed\n');
  const tools = notices.filter(event => 'callId' in event);
  assert.deepEqual(tools.map(event => event.type), [
    'tool_start', 'interaction_requested', 'interaction_resolved', 'tool_receipt', 'tool_end',
  ]);
  const receipt = tools[3];
  assert.equal(receipt.turnId, result.turnId);
  assert.equal(receipt.callId, 'committed-file');
  assert.equal(receipt.payload.status, 'completed');
  assert.equal(receipt.payload.changes[0].path, 'receipt.md');
  assert.equal(tools[4].payload.ok, true);
  assert.equal(tools[4].payload.code, undefined);
  assert.ok(receipt.seq < notices.at(-1).seq);
  assert.equal((await session.prompt('Check the recorded file')).status, 'completed');
  const recorded = requests[1].flatMap(message => message.content).find(block => block.type === 'tool-result');
  assert.equal(recorded.callId, receipt.callId);
  assert.equal(recorded.ok, true);
  assert.deepEqual(recorded.value, receipt.payload);
});
