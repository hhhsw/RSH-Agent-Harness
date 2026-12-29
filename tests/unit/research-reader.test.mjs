import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { observeReport, reportPath } from '../../packages/agent/dist/research/report-reader.js';
import { exactDifference, findReportMeasurement } from '../../packages/agent/dist/research/report-table.js';
import { createWorkspacePolicy } from '../../packages/workspace/dist/index.js';

const live = () => new AbortController().signal;
const rawDigest = bytes => createHash('sha256').update(bytes).digest('hex');
const header = '| Metric | Value | Unit | Dataset | Dataset Version | Split | Setting |';
const divider = '| --- | --- | --- | --- | --- | --- | --- |';
const row = value => '| Accuracy | ' + value + ' | % | unit-data | 1 | holdout | seeded |';

async function openWorkspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'rsh-reader-unit-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  return createWorkspacePolicy({ root });
}

test('report reader applies the byte limit at 512 KiB and rejects a NUL independently of UTF-8', async t => {
  const policy = await openWorkspace(t);
  const path = 'at-limit.md';
  const accepted = Buffer.from('a'.repeat(512 * 1024 - 2) + 'é');
  await writeFile(join(policy.root, path), accepted);
  const result = await observeReport(policy, path, undefined, live());
  assert.equal(result.content.sha256, rawDigest(accepted));
  assert.equal(result.content.text.endsWith('é'), true);

  await writeFile(join(policy.root, path), Buffer.concat([accepted, Buffer.from('0')]));
  assert.deepEqual(await observeReport(policy, path, 'before', live()),
    { path, previousId: 'before', content: { issue: 'unreadable' } });

  await writeFile(join(policy.root, path), Buffer.from([0x61, 0x00, 0x65]));
  assert.deepEqual((await observeReport(policy, path, undefined, live())).content, { issue: 'unreadable' });
  await writeFile(join(policy.root, path), Buffer.from([0x61, 0xff]));
  assert.deepEqual((await observeReport(policy, path, undefined, live())).content, { issue: 'unreadable' });

  await mkdir(join(policy.root, 'directory.md'));
  assert.deepEqual((await observeReport(policy, 'directory.md', undefined, live())).content, { issue: 'unreadable' });
});

// 夹具在文件已打开后替换路径，覆盖路径当前版本与已打开文件句柄不一致的情况。
test('report reader does not publish evidence from a file replaced after opening', async t => {
  const policy = await openWorkspace(t);
  const path = 'report.md';
  await writeFile(join(policy.root, path), 'original report bytes');
  await writeFile(join(policy.root, 'replacement.txt'), 'replacement report bytes');
  let resolves = 0;
  const instrumented = {
    ...policy,
    async resolve(...input) {
      if (++resolves === 2) await rename(join(policy.root, 'replacement.txt'), join(policy.root, path));
      return policy.resolve(...input);
    },
  };
  assert.deepEqual(await observeReport(instrumented, path, 'previous', live()),
    { path, previousId: 'previous', content: { issue: 'changed-during-read' } });
  assert.equal(resolves, 2);
  const current = await observeReport(policy, path, undefined, live());
  assert.deepEqual(current.content, {
    sha256: rawDigest('replacement report bytes'), text: 'replacement report bytes',
  });
});

test('report file path rules preserve case, reject unsupported extensions and block hardlinked material', async t => {
  const policy = await openWorkspace(t);
  assert.equal(reportPath(policy, './Study.TXT'), 'Study.TXT');
  assert.throws(() => reportPath(policy, 'study.csv'), { code: 'RESEARCH_REPORT_PATH' });
  assert.throws(() => reportPath(policy, 'a'.repeat(4097) + '.md'), { code: 'RESEARCH_REPORT_PATH' });
  await writeFile(join(policy.root, 'study.md'), 'one inode shared by two paths');
  await link(join(policy.root, 'study.md'), join(policy.root, 'alias.md'));
  await assert.rejects(observeReport(policy, 'study.md', undefined, live()), { code: 'PATH_UNSAFE' });
  assert.deepEqual((await observeReport(policy, 'study.md', 'previous', live())).content, { issue: 'unreadable' });
});

test('report table excludes indented and unterminated blocks and preserves a real row after closing front matter', () => {
  const hidden = [header, divider, row('11.0')];
  const markdown = ['---', ...hidden, '...', '    ' + header, '    ' + divider, '    ' + row('12.0'),
    '## Visible', header, divider, row('13.0'), '', '<template>', ...hidden].join('\r');
  const result = findReportMeasurement(markdown, 'accuracy');
  assert.equal(result.measurement.value, '13.0');
  assert.deepEqual(result.location, { headerLine: 10, headerQuote: header, rowLine: 12, quote: row('13.0'), tableHeading: 'Visible' });
});

test('signed decimals retain exact boundary precision without binary rounding', () => {
  assert.deepEqual(exactDifference('999999999999999999.999999999999', '999999999999999999.999999999998'),
    { order: 1, absolute: '0.000000000001' });
  assert.deepEqual(exactDifference('-0.001', '+0.0090'), { order: -1, absolute: '0.0100' });
  assert.deepEqual(exactDifference('-000', '+00.0000'), { order: 0, absolute: '0.0000' });
});

// 示例块与真实表格长得一样。使用空行恢复 Markdown 判定后，正文仍须保留原始行号。
test('known raw HTML blocks exclude example rows and keep visible Markdown after a blank line', () => {
  const sample = [header, divider, row('100')];
  const visible = [header, divider, row('80')];
  for (const opener of ['<aside class="example">', '</FOOTER>', '<nav>', '<td/>', '<section></section>']) {
    const raw = [opener, ...sample];
    assert.deepEqual(findReportMeasurement(raw.join('\n'), 'accuracy'), { issue: 'metric-missing' }, opener);
    const checked = findReportMeasurement([...raw, '', '## Actual result', ...visible].join('\n'), 'accuracy');
    assert.equal(checked.measurement.value, '80', opener);
    assert.equal(checked.location.headerLine, 7, opener);
    assert.equal(checked.location.rowLine, 9, opener);
  }
  const nonTag = '<asides-extra text';
  assert.equal(findReportMeasurement([nonTag, ...visible].join('\n'), 'accuracy').measurement.value, '80');
});

test('CDATA and complete standalone custom tags exclude raw example rows while normal prose remains eligible', () => {
  const sample = [header, divider, row('100')];
  const visible = [header, divider, row('83')];
  const blocks = [
    ['<![CDATA[', ...sample, '', ']]>'],
    ['<x-export data-state="a > b" enabled>', ...sample, '</x-export>'],
    ['</x-export>', ...sample],
  ];
  for (const block of blocks) {
    assert.deepEqual(findReportMeasurement(block.join('\n'), 'accuracy'), { issue: 'metric-missing' });
    const after = findReportMeasurement([...block, '', ...visible].join('\n'), 'accuracy');
    assert.equal(after.measurement.value, '83');
    assert.equal(after.location.rowLine, block.length + 4);
  }
  for (const prose of [
    ['Normal report prose', '<x-note>'],
    ['<x-note> with more prose on the same line'],
    ['Normal prose with <x-note> markup inside'],
    ['<![CDATA[ one-line example ]]>'],
  ]) {
    assert.equal(findReportMeasurement([...prose, ...visible].join('\n'), 'accuracy').measurement.value, '83');
  }
});

test('CDATA inside a comment and custom HTML after a thematic break respect their surrounding blocks', () => {
  const visible = [header, divider, row('79')];
  const comment = ['<!-- comment', '<![CDATA[ literal', '-->', ...visible];
  assert.equal(findReportMeasurement(comment.join('\n'), 'accuracy').measurement.value, '79');
  for (const separator of ['---', '* * *', ' ___ ']) {
    const content = ['Report context.', separator, '<rsh-example>', header, divider, row('100'),
      '</rsh-example>', '', ...visible];
    const result = findReportMeasurement(content.join('\n'), 'accuracy');
    assert.equal(result.measurement.value, '79', separator);
    assert.equal(result.location.rowLine, 11, separator);
  }
});
