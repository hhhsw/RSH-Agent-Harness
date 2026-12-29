import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { workflowCases } from '../../evaluations/workflow-fixtures.mjs';
import { runWorkflowCase, workflowEntry } from '../../evaluations/workflow.mjs';

// 只有统计和复现任务调用本机受控进程，在缺乏进程组支持的平台跳过这两组。
const supportsProcessGroups = ['darwin', 'linux'].includes(process.platform);
const supported = spec => !['analysis', 'reproduction'].includes(spec.family) || supportsProcessGroups;

for (const spec of workflowCases) {
  test(spec.id + ' ' + spec.title, { skip: !supported(spec), timeout: 30_000 }, async () => {
    const observed = await runWorkflowCase(spec);
    assert.equal(observed.score.passed, true, JSON.stringify(observed, null, 2));
  });
}

test('workflow evaluation CLI accepts a symbolic link as its entry point', { skip: process.platform === 'win32' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'rsh-workflow-entry-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const alias = join(directory, 'research-workflow.mjs');
  await symlink(workflowEntry, alias);
  const env = { PATH: process.env.PATH };
  const { stdout } = await promisify(execFile)(process.execPath, [alias, '--case', 'WF-01'], { env });
  const result = JSON.parse(stdout);
  assert.equal(result.summary.passed, 1);
  assert.deepEqual(result.rows.map(row => row.id), ['WF-01']);
});
