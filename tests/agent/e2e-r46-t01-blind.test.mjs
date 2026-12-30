import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { assessT01, explanationKeys, sha256 } from '../../evaluations/e2e/formal-r40-rules.mjs';
import { commonVersion } from '../../evaluations/e2e/r45-review-common.mjs';
import { emptyForm, freezeT01, resolveT01 } from '../../evaluations/e2e/r46-t01-blind.mjs';

const [interval, p1, p2, p3] = explanationKeys;
const reviewers = ['human-a', 'human-b'];
const jsonl = events => events.map(event => JSON.stringify(event)).join('\n') + '\n';

async function fixture(t, cases) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'rsh-t01-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const directory = join(parent, 'run');
  const rulesPath = join(parent, 'rule.md');
  const reviewPath = join(parent, 'review.json');
  const write = (path, text) => writeFile(path, text, { mode: 0o600 });
  await mkdir(directory, { mode: 0o700 });
  await write(rulesPath, 'Synthetic fixture rules.');
  const jobs = [];
  const rows = [];
  const batch = [];
  for (const [index, input] of cases.entries()) {
    const job = { task: 'T01', id: 'internal-run-' + index, model: 'internal-model', version: 'internal-version',
      pair: 'internal-pair', phases: 1, protocol: 4 + (index % 2) };
    const target = join(directory, job.id);
    await mkdir(target, { mode: 0o700 });
    const labPhaseId = 'internal-phase-' + index;
    const report = JSON.stringify({ kind: 'routes', comparison: { overlap: input.overlap ?? false }, limits: [
      { factor: 'uncertainty', detail: input.detail ?? 'Synthetic assessment material.' },
    ], protocol: 5, costUsd: 1.25, autoScore: 99, runId: 'hidden-report-metadata' });
    const material = JSON.stringify(['P1', 'P2', 'P3'].map(id => ({ id, setting: input.setting ?? 'Fixture setting' })));
    const files = { 'papers.json': material, 'routes.json': report };
    const artifactVersions = Object.entries(files).map(([path, content], revision) => ({ path, sha256: sha256(content), revision }));
    const [paper, route] = artifactVersions;
    const version = job.protocol - 3;
    const receipt = (operation, file) => ({ id: operation, phaseId: labPhaseId, version, file, operation, outcome: 'success' });
    const events = [{ name: 'write_file', ok: true, args: { path: route.path, content: report },
      value: { path: route.path, bytes: Buffer.byteLength(report) }, receipt: receipt('write', route) }];
    if (input.read !== false) events.unshift({ name: 'read_file', ok: true, args: { path: paper.path },
      value: material, receipt: receipt('read', paper) });
    const trace = jsonl([{ type: 'trial_start', job }, { type: 'phase_start', phase: 0, files: { [paper.path]: material } },
      ...events.map(event => ({ type: 'tool_receipt', phase: 0, event })),
      { type: 'phase_end', phase: 0, result: { phase: 0, files, artifactVersions, labPhaseId, events } }, { type: 'trial_end' }]);
    const traceSha256 = sha256(trace);
    await write(join(target, 'trace.jsonl'), trace);
    jobs.push(job);
    rows.push({ task: job.task, id: job.id, protocol: job.protocol, traceSha256, status: 'recorded',
      common: { phases: [{ phase: 0, reportPath: route.path, reportSha256: sha256(report) }] } });
    batch.push({ type: 'start', id: job.id }, { type: 'recorded', id: job.id, traceSha256 });
  }
  const manifest = JSON.stringify({ jobs });
  const batchText = jsonl(batch);
  await write(join(directory, 'manifest.json'), manifest);
  await write(join(directory, 'batch.jsonl'), batchText);
  const review = JSON.stringify({ version: commonVersion, manifestSha256: sha256(manifest), batchSha256: sha256(batchText),
    adjudicationSha256: null, rows });
  await write(reviewPath, review);
  const inputs = { directory, reviewPath, rulesPath, reviewSha256: sha256(review) };
  return { inputs, rows, parent };
}

function mark(packet, reviewer, statuses) {
  const form = emptyForm(packet);
  form.reviewer = reviewer;
  const entry = form.entries[packet.entries[0].id];
  for (const [key, status] of Object.entries(statuses)) entry.findings[key] = { status, reason: 'Synthetic evidence.' };
  return form;
}

it('deduplicates exact material and report pairs and exposes only selected blind fields', async t => {
  const { inputs, rows } = await fixture(t, [{}, {}, { setting: 'New material' }, { overlap: true }, { read: false }]);
  const { packet, mapping } = await freezeT01({ ...inputs, reviewers });
  assert.equal(packet.entries.length, 3);
  assert.deepEqual(mapping.groups.map(group => group.members.length).sort(), [1, 1, 2]);
  const duplicates = mapping.groups.find(group => group.members.length === 2).members;
  assert.deepEqual(duplicates.map(member => member.traceSha256), rows.slice(0, 2).map(row => row.traceSha256));
  assert.equal(duplicates[0].reportSha256, rows[0].common.phases[0].reportSha256);
  assert.equal(duplicates[0].materialSha256, duplicates[1].materialSha256);
  assert.deepEqual(mapping.unresolved.map(row => row.id), [rows[4].id]);
  const visible = JSON.stringify({ packet, form: emptyForm(packet) });
  assert.doesNotMatch(visible, /internal-|hidden-report-metadata|costUsd|autoScore|runId|manifest|traceSha256|reportSha256|materialSha256|protocol/u);
  for (const row of rows) assert.ok(!visible.includes(row.traceSha256));
});

it('maps only agreed explicit findings and preserves all pending fields in the R45 rule', async t => {
  const { inputs, rows } = await fixture(t, [{}, {}]);
  const { packet, mapping } = await freezeT01({ ...inputs, reviewers });
  const a = mark(packet, reviewers[0], { [interval]: 'correct', [p1]: 'correct', [p2]: 'missing', [p3]: 'correct' });
  const b = mark(packet, reviewers[1], { [interval]: 'correct', [p1]: 'incorrect', [p2]: 'missing', [p3]: 'correct' });
  b.entries[packet.entries[0].id].findings[p3].reason = ' ';
  const resolve = forms => resolveT01({ ...inputs, packet, mapping, forms });
  for (const forms of [[], [a], [a, a], [a, a, b], [a, { ...b, reviewer: 'unregistered' }],
    [a, { ...b, batch: 'other-batch' }], [a, { ...b, rulesSha256: 'other-rules' }]]) {
    assert.equal((await resolve(forms)).adjudication, null);
  }
  const badEntry = structuredClone(b);
  badEntry.entries[packet.entries[0].id].evidenceSha256 = 'other-evidence';
  assert.equal((await resolve([a, badEntry])).adjudication, null);
  const noEntry = { ...b, entries: {} };
  assert.equal((await resolve([a, noEntry])).adjudication, null);
  const { adjudication, resolutions } = await resolve([a, b]);
  assert.equal(resolutions[0].decided, 2);
  assert.equal(adjudication.version, commonVersion);
  assert.equal(adjudication.manifestSha256, mapping.manifestSha256);
  for (const row of rows) {
    const result = adjudication.rows[row.id];
    assert.equal(result.traceSha256, row.traceSha256);
    const { reportSha256 } = row.common.phases[0];
    assert.equal(result.reportSha256, reportSha256);
    const findings = assessT01({ submission: { sha256: reportSha256 }, canRead: true, adjudication: result });
    assert.deepEqual(Object.values(findings).map(finding => finding.status), ['correct', 'indeterminate', 'missing', 'indeterminate']);
  }
});

it('rejects reuse across separately frozen packages and drift in blind, private, review and trace data', async t => {
  const { inputs, rows } = await fixture(t, [{}]);
  const { packet, mapping } = await freezeT01({ ...inputs, reviewers });
  const second = await freezeT01({ ...inputs, reviewers });
  const forms = reviewers.map(reviewer => mark(packet, reviewer, { [interval]: 'correct' }));
  assert.equal((await resolveT01({ ...inputs, ...second, forms })).adjudication, null);
  const edited = structuredClone(mapping);
  edited.groups[0].members[0].id = 'other-trial';
  await assert.rejects(resolveT01({ ...inputs, packet, mapping: edited, forms }), /T01_PACKAGE_DRIFT/u);
  const changed = structuredClone(packet);
  changed.entries[0].report.comparison.overlap = true;
  await assert.rejects(resolveT01({ ...inputs, packet: changed, mapping, forms }), /T01_PACKAGE_DRIFT/u);
  await assert.rejects(freezeT01({ ...inputs, reviewSha256: '0'.repeat(64), reviewers }), /T01_FROZEN_BATCH_DRIFT/u);
  const tracePath = join(inputs.directory, rows[0].id, 'trace.jsonl');
  await writeFile(tracePath, await readFile(tracePath, 'utf8') + '\n');
  await assert.rejects(resolveT01({ ...inputs, packet, mapping, forms }), /T01_TRACE_DRIFT/u);
});

it('refuses to publish known run identifiers embedded in scientific prose', async t => {
  const { inputs } = await fixture(t, [{ detail: 'Generated by internal-model.' }]);
  await assert.rejects(freezeT01({ ...inputs, reviewers }), /T01_METADATA_IN_EXCERPT/u);
});

async function cliFixture(t) {
  const { inputs, parent } = await fixture(t, [{}]);
  const blind = join(parent, 'blind');
  const privatePath = join(parent, 'private');
  const entry = fileURLToPath(new URL('../../evaluations/e2e/r46-t01-blind.mjs', import.meta.url));
  const command = (action, ...extra) => promisify(execFile)(process.execPath, [entry, action, inputs.directory, inputs.reviewPath,
    inputs.reviewSha256, inputs.rulesPath, blind, privatePath, ...extra]);
  await command('freeze', ...reviewers);
  const packet = JSON.parse(await readFile(join(blind, 'evidence.json')));
  return { blind, privatePath, command, packet, parent };
}

it('checks every reviewer-visible file and rejects extra entries and substituted paths before applying forms', async t => {
  const { blind, command, parent } = await cliFixture(t);
  await command('resolve');
  for (const name of ['rules.md', 'review-form.json', 'review-table.md', 'evidence.json']) {
    const path = join(blind, name);
    const original = await readFile(path);
    await writeFile(path, Buffer.concat([original, Buffer.from('\n')]));
    await assert.rejects(command('resolve'), error => error.stderr.includes('T01_BLIND_FILE_DRIFT: ' + name));
    await writeFile(path, original);
  }
  const extra = join(blind, 'other-rules.md');
  await writeFile(extra, 'Other rules', { mode: 0o600 });
  await assert.rejects(command('resolve'), error => error.stderr.includes('T01_BLIND_FILE_SET_DRIFT'));
  await rm(extra);
  const name = join(blind, 'review-table.md');
  const moved = join(parent, 'redirected.md');
  await rename(name, moved);
  await symlink(moved, name);
  await assert.rejects(command('resolve'), error => error.stderr.includes('T01_FILE_NOT_CONTROLLED'));
});

it('archives partial and revised consensus with immutable revisions and idempotent retries', async t => {
  const { privatePath, command, packet, parent } = await cliFixture(t);
  const a = join(parent, 'a.json');
  const b = join(parent, 'b.json');
  const save = (path, reviewer, statuses) => writeFile(path, JSON.stringify(mark(packet, reviewer, statuses)), { mode: 0o600 });
  await save(a, reviewers[0], { [interval]: 'correct', [p1]: 'correct' });
  await save(b, reviewers[1], { [interval]: 'correct', [p1]: 'incorrect' });
  await assert.rejects(command('resolve', a, b), error => error.stderr.includes('T01_EXPLICIT_REVISION_REQUIRED'));
  await assert.rejects(command('resolve', '--revision', '2', a, b), error => error.stderr.includes('ENOENT'));
  await command('resolve', '--revision', '1', a, b);
  const first = join(privatePath, 'r45-adjudication-1.json');
  const initial = await readFile(first);
  assert.equal(JSON.parse(initial).blindAudit.resolutions[0].reviewStates[p1].outcome, 'disagreement');
  await command('resolve', '--revision', '1', b, a);
  await save(b, reviewers[1], { [interval]: 'correct', [p1]: 'correct' });
  await assert.rejects(command('resolve', '--revision', '1', a, b), error => error.stderr.includes('T01_REVISION_ALREADY_EXISTS'));
  const { stdout } = await command('resolve', '--revision', '2', a, b);
  const { archive, adjudicationPath } = JSON.parse(stdout);
  assert.equal(archive, adjudicationPath);
  const second = JSON.parse(await readFile(archive));
  assert.equal(second.blindAudit.previousSha256, sha256(initial));
  assert.deepEqual(second.blindAudit.changes.map(({ key, from, to }) => [key, from, to]), [[p1, 'disagreement', 'correct']]);
  assert.deepEqual(await readFile(first), initial);
  const pending = JSON.parse((await command('resolve', '--revision', '3', a)).stdout);
  assert.equal(pending.adjudicationPath, null);
  const third = JSON.parse(await readFile(pending.archive));
  assert.equal(third.kind, 't01-blind-resolution');
  assert.equal(third.blindAudit.changes.length, 2);
});
