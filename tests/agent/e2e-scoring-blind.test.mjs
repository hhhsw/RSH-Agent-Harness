import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { predictModel } from '../../evaluations/scoring-blind/compare.mjs';

const bench = new URL('../../evaluations/scoring-blind/', import.meta.url);
const cli = fileURLToPath(new URL('compare.mjs', bench));

async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rsh-r29-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('blind scorer can import its own modules and is denied access to withheld labels', async t => {
  const directory = await workspace(t);
  const secret = join(directory, 'labels.json');
  const scorer = join(directory, 'scorer.mjs');
  const reference = join(directory, 'reference.mjs');
  await writeFile(secret, '{"withheld":"correct"}');
  await writeFile(reference, 'export const verdict = "pending_review";');
  await writeFile(scorer, `
    import { readFileSync } from 'node:fs';
    import { verdict } from './grader-reference.mjs';
    let denied = false;
    try { readFileSync(${JSON.stringify(secret)}, 'utf8'); }
    catch (error) { denied = error.code === 'ERR_ACCESS_DENIED'; }
    if (!denied) throw new Error('Expected hidden label access to be denied');
    export function scoreSemantics() { return { test: verdict }; }
  `);
  const payload = JSON.stringify({ sources: { source: {} }, cases: [{ id: '01', task: 'T01', check: 'test', source: 'source' }] });
  const { observations } = await predictModel([scorer, reference], null, payload);
  assert.deepEqual(observations, [{ id: '01', verdict: 'pending_review' }]);
  await assert.rejects(predictModel([scorer, reference], 'frozen', payload), /V5 source does not match frozen digests/u);
});

test('blind summary keeps missing separate and records unsupported as pending review', async t => {
  const directory = await workspace(t);
  const predictionPath = join(directory, 'predictions.json');
  const labelsPath = join(directory, 'labels.json');
  const bytes = await readFile(new URL('cases.json', bench));
  const corpus = JSON.parse(bytes);
  const identity = { version: corpus.version, inputsSha256: createHash('sha256').update(bytes).digest('hex') };
  const labels = { ...identity, cases: corpus.cases.map(({ id }, index) => ({
    id, expected: index === 0 ? 'missing' : 'pending_review', basis: 'Test-only comparator control',
  })) };
  const observations = corpus.cases.map(({ id }, index) => ({
    id, verdict: index === 0 ? 'missing' : index === 1 ? 'correct' : 'unsupported',
  }));
  const v5 = { observations };
  const current = { observations: observations.map((row, index) => index === 1 ? { ...row, verdict: 'pending_review' } : row) };
  const predictions = { ...identity, models: { 'v5-frozen': v5, current } };
  await writeFile(predictionPath, JSON.stringify(predictions));
  await writeFile(labelsPath, JSON.stringify(labels));
  const { models, differences } = JSON.parse(execFileSync(process.execPath, [cli, 'summarize', predictionPath, labelsPath]));
  assert.equal(models['v5-frozen'].overall.matrix.missing.missing, 1);
  assert.equal(models['v5-frozen'].overall.matrix.pending_review.correct, 1);
  assert.equal(models['v5-frozen'].overall.unsupported.count, corpus.cases.length - 2);
  assert.equal(models.current.overall.wrongAutoDecision.rate, null);
  assert.deepEqual(differences.map(row => row.id), [corpus.cases[1].id]);

  await writeFile(labelsPath, JSON.stringify({ ...labels, inputsSha256: 'wrong' }));
  assert.throws(() => execFileSync(process.execPath, [cli, 'summarize', predictionPath, labelsPath], { stdio: 'pipe' }),
    /Artifact belongs to a different blind corpus/u);
});
