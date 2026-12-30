import { lstat, readFile, realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { executeOfflineBatch } from './r45-batch.mjs';
import { r45Check } from './r45-ledger.mjs';
import { resolveR45Plan } from './r45-plan.mjs';
import { assertR45Offline, runR45Offline } from './r45-offline-process.mjs';

const entry = fileURLToPath(import.meta.url);
async function locations(args) {
  const [mode, , , old, candidate] = args;
  r45Check(['plan', 'run', 'review', 'reconcile'].includes(mode) && args.length === (mode === 'plan' ? 5 : 7),
    'Usage: r45-paired.mjs plan MATRIX_JSON MATRIX_CSV OLD_WORKSPACE NEW_WORKSPACE | run|review|reconcile MATRIX_JSON MATRIX_CSV OLD_WORKSPACE NEW_WORKSPACE SEAL_JSON PRIVATE_OUTPUT');
  return Promise.all([realpath(old), realpath(candidate)]);
}

export async function runR45Sandboxed(args) {
  await assertR45Offline();
  const [mode, matrixPath, csvPath, , , sealPath, output] = args;
  const [oldRoot, newRoot] = await locations(args);
  const config = await resolveR45Plan({ matrixPath, csvPath, oldRoot, newRoot });
  if (mode === 'plan') {
    process.stdout.write(JSON.stringify(config.manifest, null, 2) + '\n');
    return 0;
  }
  const seal = JSON.parse(await readFile(sealPath, 'utf8'));
  r45Check(isDeepStrictEqual(config.manifest, seal), 'R45_SEAL_DRIFT');
  const directory = resolve(output);
  const parent = await realpath(resolve(directory, '..'));
  r45Check(directory.startsWith(parent + sep) && ![oldRoot, newRoot, resolve(oldRoot, '..')].some(root =>
    directory === root || directory.startsWith(root + sep)), 'INVALID_R45_RUN_DIRECTORY');
  const parentInfo = await lstat(parent);
  r45Check(parentInfo.isDirectory() && (parentInfo.mode & 0o077) === 0, 'R45_PRIVATE_DIRECTORY_REQUIRED');
  const script = mode === 'run' ? await config.loadScript() : undefined;
  r45Check(mode !== 'run' || typeof script === 'function', 'INVALID_R45_SCRIPT');
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  try {
    const summary = await executeOfflineBatch({ ...config, mode, directory, script, signal: controller.signal });
    const { rows, ...publicSummary } = summary;
    process.stdout.write(JSON.stringify({ ...publicSummary, incomplete: rows.filter(row => row.status !== 'recorded').map(row => row.id) }, null, 2) + '\n');
    return summary.recorded === 36 && summary.phasesRecorded === 84 ? 0 : 2;
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === entry) {
  process.exitCode = await (async () => {
    const args = process.argv.slice(2);
    const [oldRoot, newRoot] = await locations(args);
    return runR45Offline(entry, args, [resolve(oldRoot, '..'), newRoot]);
  })().catch(error => {
    process.stderr.write(String(error.message) + '\n');
    return 1;
  });
}
