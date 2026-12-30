import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readRows, runTrial } from '../../evaluations/e2e/driver.mjs';
import { createBudget, limits, phaseCompleter } from '../../evaluations/e2e/provider.mjs';

const method = 'Use the same sample-matching procedure across cohorts.';
const claim = { text: method, type: 'method', confidence: 'inferred', sourceIds: ['file:source.txt'] };
const rates = { context: 65_536, input: 1, output: 2 };
const usage = { prompt_tokens: 300, completion_tokens: 4 };
const fee = usage.prompt_tokens * rates.input + usage.completion_tokens * rates.output;
const reserve = rates.context * rates.input + 4096 * rates.output;

function reply(content, calls, finish = calls ? 'tool_calls' : 'stop') {
  return { choices: [{ finish_reason: finish, message: { role: 'assistant', content, ...(calls && { tool_calls: calls }) } }], usage };
}

function call(id, name, args) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

async function run(t, value, response, cap = 1_000_000) {
  const directory = await mkdtemp(join(tmpdir(), 'rsh-e2e-extraction-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const journal = [];
  const budget = createBudget({ cap, append: async row => journal.push(row) });
  const task = { id: 'offline', phases: [{ prompt: 'Read source.txt and write report.json.', files: { 'source.txt': method } }] };
  let main = 0;
  let extraction = 0;
  await runTrial({ job: { id: 'offline', task: task.id, model: 'deepseek-flash', arm: 'D', repeat: 1 }, task,
    directory, rates, budget, protocol: 5, researchOptions: { extractionValidation: value },
    grade: (_task, trial) => ({ passed: trial.phases.every(phase => phase.status === 'completed') }),
    transport: async ({ messages, tools, signal }) => {
      if (messages[0].content.startsWith('Extract long-term')) {
        assert.deepEqual(tools, []);
        assert.equal(Boolean(signal?.aborted), false);
        return response(++extraction);
      }
      if (++main === 1) return reply(null, [call('read', 'read_file', { path: 'source.txt' }),
        call('write', 'write_file', { path: 'report.json', content: '{"result":"completed"}' })]);
      return reply('The report is complete.\nMEMORY: Retain the sample-matching procedure.');
    },
  });
  const rows = await readRows(join(directory, 'trace.jsonl'));
  const retained = rows.find(row => row.type === 'memory_retain')?.records.find(row => row.name === 'memory.retain');
  const requests = rows.filter(row => row.type === 'model_request' && row.purpose === 'memory-extraction');
  const responses = rows.filter(row => row.type === 'model_response' && row.purpose === 'memory-extraction');
  return { main, extraction, retained, requests, responses, rows, journal, budget: budget.snapshot() };
}

test('R47 worker retry uses the same provider gate and settles each sent request without recording extraction text', async t => {
  const retryResponse = attempt => reply(JSON.stringify(attempt === 1 ? [claim] : { candidates: [claim] }));
  const result = await run(t, 'retry', retryResponse);
  assert.equal(result.main, 2);
  assert.equal(result.extraction, 2);
  assert.equal(result.retained.status, 'completed');
  assert.equal(result.retained.diagnostics.formatCorrection, 'model-resubmission');
  assert.deepEqual(result.responses.map(row => row.id), result.requests.map(row => row.id));
  for (const request of result.requests) {
    assert.equal(request.extractionContent, 'withheld');
    assert.equal(Object.hasOwn(request, 'messages'), false);
    assert.deepEqual(result.journal.filter(row => row.id === request.id).map(row => [row.type, row.amount]),
      [['reserve', reserve], ['settle', fee]]);
  }
  for (const response of result.responses) {
    assert.equal(response.extractionContent, 'withheld');
    assert.equal(Object.hasOwn(response, 'message'), false);
  }
  assert.equal(result.budget.spent, (result.main + result.extraction) * fee);
  assert.equal(result.budget.reserved, 0);

  const unfunded = await run(t, 'retry', retryResponse, reserve + 2 * fee);
  assert.equal(unfunded.extraction, 1);
  assert.equal(unfunded.retained.extractionBlocked, 'SPEND_LIMIT');
  assert.equal(unfunded.retained.status, 'failed');
  assert.deepEqual(unfunded.retained.diagnostics.reasons, ['request-blocked']);
  assert.deepEqual(unfunded.retained.receipts, []);
  const blocked = unfunded.rows.find(row => row.type === 'model_blocked' && row.purpose === 'memory-extraction');
  assert.equal(blocked.extractionContent, 'withheld');
  assert.equal(Object.hasOwn(blocked, 'messages'), false);
  assert.equal(unfunded.budget.spent, (unfunded.main + unfunded.extraction) * fee);
  assert.equal(unfunded.budget.reserved, 0);
});

test('R47 rejects malformed or tool-bearing extraction responses after preserving per-request usage', async t => {
  const invalidResponses = [
    ['INVALID_TOOL_CALLS', reply(null, [call('denied', 'write_file', { path: 'denied.json', content: 'sensitive-payload' })], 'stop')],
    ['INVALID_RESPONSE', reply({ payload: 'sensitive-payload' })],
  ];
  for (const [code, response] of invalidResponses) {
    const result = await run(t, 'retry', () => response);
    assert.equal(result.extraction, 1);
    assert.equal(result.retained.status, 'invalid');
    assert.deepEqual(result.retained.diagnostics, { reasons: ['response-format'] });
    assert.deepEqual(result.retained.receipts, []);
    assert.equal(result.responses[0].error, code);
    assert.equal(result.responses[0].usage.inputTokens, usage.prompt_tokens);
    assert.equal(result.responses[0].amount, fee);
    assert.deepEqual(result.journal.filter(row => row.id === result.responses[0].id).map(row => [row.type, row.amount]),
      [['reserve', reserve], ['settle', fee]]);
    assert.equal(result.budget.reserved, 0);
    assert.doesNotMatch(JSON.stringify(result.rows), /sensitive-payload/u);
  }
});

test('R47 worker recognizes a metered truncation and leaves a valid normal extraction at one request', async t => {
  const truncated = await run(t, 'retry', () => reply('{"candidates":', undefined, 'length'));
  assert.equal(truncated.extraction, 1);
  assert.equal(truncated.retained.status, 'invalid');
  assert.deepEqual(truncated.retained.diagnostics.reasons, ['truncated']);
  assert.equal(truncated.responses[0].finish, 'length');
  const normal = await run(t, true, () => reply(JSON.stringify({ candidates: [claim] })));
  assert.equal(normal.extraction, 1);
  assert.equal(normal.retained.receipts[0].decision, 'committed');
  const legacy = await run(t, false, () => reply(JSON.stringify({ candidates: [claim] })));
  assert.equal(legacy.extraction, 1);
  assert.equal(legacy.retained.receipts[0].decision, 'committed');
  assert.equal(Object.hasOwn(legacy.retained, 'diagnostics'), false);
  assert.ok(legacy.requests[0].messages.length);
  assert.ok(legacy.responses[0].message.content);
});

test('the provider aborts at the shared extraction deadline and settles or denies without a second clock', async () => {
  const trace = [];
  const journal = [];
  const budget = createBudget({ cap: 1_000_000, append: async row => journal.push(row) });
  let sends = 0;
  const complete = phaseCompleter({ key: 'offline:0', rates, budget, trace: async row => trace.push(row), researchEnabled: true,
    researchOptions: { extractionValidation: 'retry' }, policy: { ...limits, deadlineMs: 5000 },
    transport: async ({ signal }) => {
      sends++;
      if (sends === 1) return reply(JSON.stringify([claim]));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('missing shared deadline')), 2000);
        const cancel = () => {
          clearTimeout(timer);
          reject(signal.reason);
        };
        if (signal.aborted) cancel();
        else signal.addEventListener('abort', cancel, { once: true });
      });
    },
  });
  const input = { messages: [{ role: 'system', content: 'Extract long-term memory.' }], tools: [], purpose: 'memory-extraction',
    extractionDeadline: Date.now() + 250 };
  await complete(input);
  await assert.rejects(complete(input), { code: 'MEMORY_EXTRACTION_TIMEOUT' });
  await assert.rejects(complete(input), { code: 'MEMORY_EXTRACTION_TIMEOUT' });
  assert.equal(sends, 2);
  assert.deepEqual(trace.filter(row => row.type === 'model_response').map(row => row.error ?? null),
    [null, 'MEMORY_EXTRACTION_TIMEOUT']);
  assert.deepEqual(journal.map(row => [row.type, row.amount]),
    [['reserve', reserve], ['settle', fee], ['reserve', reserve], ['settle', reserve]]);
  assert.equal(budget.snapshot().reserved, 0);
});
