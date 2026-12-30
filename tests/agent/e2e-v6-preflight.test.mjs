import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareEvidence, comparePublicTasks, scorerBoundary, verifyPreflight } from '../../evaluations/e2e/v6-preflight.mjs';

test('R32 permits only the registered T08 clarification when comparing against v5', () => {
  const frozen = [{ id: 'T08', phases: [{
    prompt: 'Base task. Retain your source files.',
    contract: { goal: 'Base task.', permissions: { tools: ['read_file'], inputs: 'read-only' } },
    files: { 'iris.data': 'public input' },
  }] }];
  const candidate = structuredClone(frozen);
  assert.deepEqual(comparePublicTasks(candidate, frozen), []);

  const phase = candidate[0].phases[0];
  const clarification = '辅助脚本全部写入或改完后，再运行要交付的修复脚本，并以这次运行的标准输出填写 findings。';
  phase.prompt = phase.prompt.replace(phase.contract.goal, phase.contract.goal + clarification);
  phase.contract.goal += clarification;
  assert.deepEqual(comparePublicTasks(candidate, frozen).map(row => row.fields), [['prompt', 'contract.goal']]);

  for (const mutate of [
    copy => { copy.files['iris.data'] += '\nchanged'; },
    copy => { copy.contract.permissions.tools.push('write_file'); },
    copy => { copy.prompt += ' Another adjustment.'; },
  ]) {
    const tampered = structuredClone(candidate);
    mutate(tampered[0].phases[0]);
    assert.throws(() => comparePublicTasks(tampered, frozen), /UNREGISTERED_PILOT_TASK_CHANGE/u);
  }
});

test('R32 rejects live flags without reading credentials or opening an output directory', () => {
  const entry = fileURLToPath(new URL('../../evaluations/e2e/v6-preflight.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [entry, '--live'], { env: {}, encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /INVALID_ARGUMENTS/u);
});

test('R32 verifies the evidence checksum before trusting the metering journal', async () => {
  const output = await mkdtemp(join(tmpdir(), 'rsh-r32-rejected-evidence-'));
  try {
    await Promise.all([
      writeFile(join(output, 'manifest.json'), '{}\n'),
      writeFile(join(output, 'scripted-budget.jsonl'), '{"type":"settle","amount":0}\n'),
      writeFile(join(output, 'SHA256SUMS'), 'invalid\n'),
    ]);
    await assert.rejects(compareEvidence(output, async () => assert.fail('checksum must be checked first')), /PREFLIGHT_EVIDENCE_MISMATCH/u);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

test('R32 refuses rewritten claims and ledgers even with newly computed checksums', async () => {
  const output = await mkdtemp(join(tmpdir(), 'rsh-r32-rewritten-evidence-'));
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const value = { liveRunAuthorized: false, matrix: { trials: 24 }, history: { controlledCases: [true, false] },
    baseline608: { manifestSha256: 'frozen' }, scoring: { hiddenReferenceAccessInLab: false } };
  const records = [{ type: 'reserve', id: 'scripted:1', amount: 100 }];
  const derive = async () => ({ value, records });
  async function writeEvidence(manifest, ledger) {
    const manifestBody = JSON.stringify(manifest, null, 2) + '\n';
    const journalBody = ledger.map(row => JSON.stringify(row) + '\n').join('');
    await Promise.all([
      writeFile(join(output, 'manifest.json'), manifestBody),
      writeFile(join(output, 'scripted-budget.jsonl'), journalBody),
      writeFile(join(output, 'SHA256SUMS'),
        `${hash(manifestBody)}  manifest.json\n${hash(journalBody)}  scripted-budget.jsonl\n`),
    ]);
  }
  try {
    await writeEvidence(value, records);
    assert.equal((await compareEvidence(output, derive)).verification, 'validated-local-evidence');
    for (const mutate of [
      state => { state.liveRunAuthorized = true; },
      state => { state.matrix.trials = 42; },
      state => { state.scoring.hiddenReferenceAccessInLab = true; },
      state => { state.baseline608.manifestSha256 = 'rewritten'; },
      state => { state.history.controlledCases = []; },
    ]) {
      const changed = structuredClone(value);
      mutate(changed);
      await writeEvidence(changed, records);
      await assert.rejects(compareEvidence(output, derive), /PREFLIGHT_MANIFEST_DERIVATION_MISMATCH/u);
    }
    await writeEvidence(value, [{ ...records[0], amount: 200 }]);
    await assert.rejects(compareEvidence(output, derive), /PREFLIGHT_LEDGER_DERIVATION_MISMATCH/u);
    await assert.rejects(verifyPreflight(output, output), /INDEPENDENT_BASELINE_REQUIRED/u);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

test('R32 traces worker imports into builds and rejects cross-directory scorers and unknown dynamic entries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rsh-r32-runtime-boundary-'));
  const e2e = join(root, 'evaluations', 'e2e');
  const dist = join(root, 'packages', 'agent', 'dist');
  try {
    await Promise.all([mkdir(e2e, { recursive: true }), mkdir(dist, { recursive: true })]);
    await Promise.all(['tools', 'memory', 'tasks', 'provider'].map(name => writeFile(join(e2e, name + '.mjs'), '')));
    const worker = join(e2e, 'worker.mjs');
    const agent = join(dist, 'index.js');
    await writeFile(worker, "import '../../packages/agent/dist/index.js';");
    await writeFile(agent, 'export const runtime = true;');
    assert.ok((await scorerBoundary(root)).modules.includes('packages/agent/dist/index.js'));
    await writeFile(agent, "export * from '../../../evaluations/scoring-blind/labels.mjs';");
    await assert.rejects(scorerBoundary(root), /GRADER_OR_NON_RUNTIME_IMPORT/u);
    await writeFile(worker, "await import('../scoring-blind/labels.mjs');");
    await assert.rejects(scorerBoundary(root), /GRADER_OR_NON_RUNTIME_IMPORT/u);
    await writeFile(worker, 'await import(userProvidedPath);');
    await assert.rejects(scorerBoundary(root), /UNREVIEWED_DYNAMIC_RUNTIME_IMPORT/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
