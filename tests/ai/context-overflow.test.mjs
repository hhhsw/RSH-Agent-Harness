import assert from 'node:assert/strict';
import test from 'node:test';
import { createModelRegistry } from '../../packages/ai/dist/index.js';

const request = { messages: [{ role: 'user', content: [{ type: 'text', text: 'check' }] }], tools: [] };
const contextError = { error: { code: 'context_length_exceeded', message: 'private provider echo' } };
function model(fetch) {
  return createModelRegistry({
    defaultModelId: 'fixture', baseUrl: 'https://example.test/v1', apiKey: 'fake', fetch,
    contextWindowTokens: { fixture: 4096 },
  }).resolve('fixture');
}

test('structured HTTP overflow is diagnostic and generic bad requests remain generic', async () => {
  const typed = model(async () => Response.json(contextError, { status: 400 }));
  assert.equal(typed.contextWindowTokens('fixture'), 4096);
  await assert.rejects(typed.complete(request), error => {
    assert.equal(error.code, 'PROVIDER_CONTEXT_OVERFLOW');
    assert.doesNotMatch(error.message, /private provider echo/u);
    return true;
  });
  for (const [status, body] of [
    [400, { error: { code: 'invalid_parameter', message: 'contact help about context' } }],
    [413, { error: { code: 'request_too_large' } }],
    [400, { error: { ...contextError.error, message: 'x'.repeat(17_000) } }],
  ]) {
    await assert.rejects(model(async () => Response.json(body, { status })).complete(request), { code: 'HTTP' });
  }
});

// 长度截断是模型的正常终止原因之一，只有显式溢出错误才允许上层进入上下文恢复。
test('stream transport distinguishes an explicit context error frame from length completion', async () => {
  const stream = frames => new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''),
    { headers: { 'Content-Type': 'text/event-stream' } });
  const typed = model(async () => stream([contextError]));
  await assert.rejects(async () => {
    for await (const event of typed.stream(request)) assert.fail(`unexpected event: ${event.type}`);
  }, { code: 'PROVIDER_CONTEXT_OVERFLOW' });
  const truncated = model(async () => new Response(
    'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } },
  ));
  assert.deepEqual(await Array.fromAsync(truncated.stream(request)), [{ type: 'done', output: { finishReason: 'length' } }]);
});
