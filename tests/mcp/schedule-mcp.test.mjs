import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { createMcpManager } from '../../packages/mcp/dist/index.js';
import { compileTool } from '../../packages/mcp/dist/schema.js';
import { executeScheduleScenario, scheduleScenarios } from '../../evaluations/schedule-scenarios.mjs';

const requireMcp = createRequire(new URL('../../packages/mcp/package.json', import.meta.url));
const Ajv = requireMcp('ajv/dist/2020');

test('MCP input and result validators enforce the declared contract beyond the model-facing descriptor', () => {
  const ajv = new Ajv();
  const input = { type: 'object', properties: { report: { type: 'string', enum: ['experiment-b'] } },
    required: ['report'], additionalProperties: false };
  const output = { type: 'object', properties: { markdown: { type: 'string', minLength: 1 } },
    required: ['markdown'], additionalProperties: false };
  const tool = compileTool(ajv, input, output);
  assert.deepEqual(tool.parameters, { ...input, properties: { report: { type: 'string' } } });
  assert.doesNotThrow(() => tool.checkInput({ report: 'experiment-b' }));
  assert.doesNotThrow(() => tool.checkOutput({ markdown: '# Report' }));
  for (const args of [{}, { report: 'experiment-a' }, { report: 'experiment-b', extra: true }]) {
    assert.throws(() => tool.checkInput(args), { code: 'INVALID_ARGUMENTS' });
  }
  for (const result of [undefined, { markdown: '' }, { markdown: '# Report', extra: true }]) {
    assert.throws(() => tool.checkOutput(result), { code: 'MCP_INVALID_RESULT' });
  }
});

test('MCP schemas reject unsupported keywords before handing them to a validator', () => {
  const ajv = { compile: () => assert.fail('Unsupported schema reached Ajv') };
  for (const input of [
    { type: 'object', $ref: '#/$defs/report' },
    { type: 'object', properties: { report: { type: 'string', pattern: '^report' } } },
    { type: 'object', additionalProperties: { type: 'string' } },
  ]) assert.throws(() => compileTool(ajv, input), /Unsupported/u);
});

test('MCP validates and snapshots server configuration without connecting', async () => {
  const input = { id: 'reports', transport: 'stdio', command: process.execPath, tools: ['report'], protocol: 'legacy' };
  for (const invalid of [{ id: 'bad?' }, { tools: [''] }, { timeoutMs: 49 }, { protocol: 'other' }]) {
    assert.throws(() => createMcpManager({ servers: [{ ...input, ...invalid }] }), /Invalid MCP/u);
  }
  assert.throws(() => createMcpManager({ servers: [input, input] }), /Duplicate MCP server/u);
  const manager = createMcpManager({ servers: [input] });
  try {
    input.id = 'changed';
    input.protocol = 'modern';
    assert.deepEqual(manager.status().map(({ id, state, protocolMode, tools }) => ({ id, state, protocolMode, tools })),
      [{ id: 'reports', state: 'disconnected', protocolMode: 'legacy', tools: [] }]);
    assert.deepEqual(manager.snapshotSources(), []);
  } finally { await manager.dispose(); }
});

// 本地与 MCP 使用同一合成报告。以存储中的精确材料确认模型答复背后确有一次授权取件。
test('due SDK jobs compare local and stdio reports and persist only approved, retrieved evidence', { timeout: 20_000 }, async t => {
  const results = new Map();
  for (const scenario of scheduleScenarios) {
    await t.test(scenario.id + ' ' + scenario.transport + ' ' + (scenario.stimulus ?? scenario.material), async () => {
      const actual = await executeScheduleScenario(scenario);
      assert.deepEqual(Object.fromEntries(Object.keys(scenario.expected).map(key => [key, actual[key]])), scenario.expected);
      assert.deepEqual(actual.beforeDue, { status: 'pending', runs: 0, trace: null, staged: null });
      assert.equal(actual.sharedExecution, true);
      assert.equal(actual.replayedReceipt, true);
      assert.equal(actual.runs, 1);
      assert.equal(actual.rounds, scenario.stimulus === 'cancelled' ? 1 : 2);
      assert.equal(actual.protocol, scenario.transport === 'mcp' ? '2025-11-25' : null);
      assert.deepEqual(actual.trace, scenario.transport === 'local' ? [] :
        actual.dispatches === 1 ? ['started', 'report:experiment-b'] : ['started']);
      assert.equal(actual.toolCode, scenario.expected.error);
      if (actual.task === 'completed') {
        assert.equal(actual.receipt, 'committed');
        assert.equal(actual.current, true);
        assert.deepEqual(actual.checks, ['left-report', 'right-report', 'compare-conditions']
          .map(id => ({ id, status: 'passed', receiptLinked: true })));
        const revised = scenario.material === 'revised-split';
        assert.equal(actual.higher, revised ? undefined : 'right');
        for (const [index, source] of ['report-a.md', revised ? 'report-b-revised.md' : 'report-b.md'].entries()) {
          const stored = actual.reports[index];
          const fixture = await readFile(new URL('../../packages/research-host/src/reports/' + source, import.meta.url));
          assert.equal(stored.sha256, createHash('sha256').update(fixture).digest('hex'));
          assert.equal(stored.path, index === 0 ? 'report-a.md' : 'report-b.md');
          assert.equal(stored.status, 'verified');
          assert.equal(stored.row, 9);
          assert.equal(stored.versionResolved, true);
          assert.equal(stored.quoteResolved, true);
          assert.equal(stored.measurement.value, index === 0 ? '80.1' : revised ? '86.0' : '85.3');
        }
      }
      results.set(scenario.id, actual);
    });
  }

  await t.test('local and MCP arms agree on the comparison, evidence and task state for both inputs', () => {
    function quality({ task, outcome, difference, differences, higher, checks, reports, receipt, current }) {
      return { task, outcome, difference, differences, higher, checks, reports, receipt, current };
    }
    for (const [local, mcp] of [['SCH-01', 'SCH-02'], ['SCH-03', 'SCH-04']]) {
      assert.deepEqual(quality(results.get(local)), quality(results.get(mcp)));
    }
  });
});
