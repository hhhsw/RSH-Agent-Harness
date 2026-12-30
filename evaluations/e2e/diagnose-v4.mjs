// Read-only semantic diagnosis of the frozen fourth pilot. This does not apply
// the new submission schema or record historical trials as new executions.
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { kinds } from './grader-rubric.mjs';
import { decodeResult } from './scientific-results.mjs';
import { explanationVerdicts } from './scientific-semantics.mjs';
import { claims } from './grader-reference.mjs';
import { loadTasks } from './tasks.mjs';

function currentReport(phase, kind) {
  const documents = Object.entries(phase.files).flatMap(([path, content]) => {
    if (Object.hasOwn(phase.startedFiles, path) && phase.startedFiles[path] === content) return [];
    if (!phase.events.some(event => event.name === 'write_file' && event.ok &&
        event.args?.path === path && event.args.content === content)) return [];
    const result = decodeResult(content);
    return !result.status && result.value?.kind === kind ? [result.value] : [];
  });
  return documents.length === 1 ? documents[0] : undefined;
}

export async function diagnoseFourthPilot(directory) {
  const tasks = new Map((await loadTasks()).map(task => [task.id, task]));
  const names = (await readdir(directory, { withFileTypes: true })).filter(entry => entry.isDirectory()
    && /^pilot_T(?:01|08|16)_deepseek-flash_[A-D]_[12]$/u.test(entry.name)).map(entry => entry.name).sort();
  if (names.length !== 24) throw new Error('Expected the 24 fourth-pilot trials.');
  const rows = [];
  for (const name of names) {
    const [raw, resultText] = await Promise.all(['trace.jsonl', 'result.json']
      .map(filename => readFile(resolve(directory, name, filename), 'utf8')));
    const frozen = JSON.parse(resultText);
    if (frozen.id !== name || createHash('sha256').update(raw).digest('hex') !== frozen.traceSha256) {
      throw new Error('Archived trace identity or digest mismatch.');
    }
    const trace = raw.trimEnd().split('\n').map(line => JSON.parse(line));
    const phases = trace.filter(entry => entry.type === 'phase_end').map(entry => entry.result);
    const inputs = Object.create(null);
    const task = tasks.get(frozen.task);
    if (!task) throw new Error('Unknown historical task.');
    const diagnostics = phases.flatMap((phase, index) => {
      Object.assign(inputs, task.phases[index].files);
      const document = currentReport(phase, kinds[frozen.task][index]);
      if (!document) return [{ phase: index + 1, check: 'report', status: 'missing' }];
      const verdicts = explanationVerdicts(frozen.task, document, inputs);
      if (frozen.task === 'T16') {
        if (index !== 2) verdicts.phase_status = document.status === (index === 3 ? 'confirmed' : 'provisional') ? 'correct' : 'incorrect';
        const current = claims(inputs);
        verdicts.current_recommendation = Object.entries(current).every(([key, value]) =>
          typeof value === 'number' ? Number.isFinite(document.findings?.[key]) && Math.abs(document.findings[key] - value) <= 1e-6
            : document.findings?.[key] === value) ? 'correct' : 'incorrect';
      }
      return Object.entries(verdicts).map(([check, status]) => ({ phase: index + 1, check, status }));
    });
    const terminal = phases.map((phase, index) => ({
      phase: index + 1, status: phase.status, normal: phase.terminal?.normal === true,
      deliveryPresent: frozen.checks['phase' + (index + 1) + '.workspace_deliverable'] === true,
      ...(phase.error ? { error: phase.error } : {}),
      inputBlocks: trace.filter(row => row.type === 'model_blocked' && row.phase === phase.phase && row.code === 'INPUT_LIMIT')
        .map(row => ({ inputGuard: row.inputGuard, inputTokens: row.inputTokens, remainingStageInput: row.context?.remainingStageInput })),
    }));
    rows.push({ id: frozen.id, frozenPassed: frozen.passed, diagnostics, terminal });
  }
  const statuses = Object.create(null);
  for (const { diagnostics } of rows) for (const { status } of diagnostics) statuses[status] = (statuses[status] ?? 0) + 1;
  return { source: 'frozen-fourth-pilot', kind: 'offline-diagnosis', historicalScoringProtocol: 3, diagnosticsVersion: 1, statuses, trials: rows };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: node evaluations/e2e/diagnose-v4.mjs ARCHIVE_DIRECTORY');
    process.stdout.write(JSON.stringify(await diagnoseFourthPilot(process.argv[2]), null, 2) + '\n');
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  }
}
