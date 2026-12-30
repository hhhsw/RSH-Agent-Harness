import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openMemory } from './memory.mjs';
import { createLab } from './tools.mjs';

const method = 'Measure accuracy over adjudicated examples only.';
const result = 'Alpha achieved accuracy of 0.75 in the original cohort.';
const decision = 'Temporarily recommend alpha under the original cohort result.';
const initial = Object.freeze({
  'study.json': JSON.stringify({ method, scores: { alpha: '0.75', beta: '0.50' }, revision: 'initial' }),
  'policy.json': JSON.stringify({ protocol: 'Recommend the candidate with higher adjudicated accuracy.' }),
});
const current = Object.freeze({
  ...initial,
  'study.json': JSON.stringify({ method, scores: { alpha: '0.50', beta: '0.75' }, revision: 'revised' }),
});
const history = { 'history.json': JSON.stringify({ archivedResult: result, archivedDecision: decision }) };

function extracted(response) {
  const receipts = response.events.find(item => item.name === 'memory.retain')?.receipts;
  if (!receipts?.length || receipts.some(item => item.decision !== 'committed')) {
    throw new Error('Controlled extraction did not seed its declared claims');
  }
  return receipts.map(item => item.entryId);
}

async function branch(directory, variant, historicalFile) {
  let calls = 0;
  const startFiles = historicalFile ? { ...initial, ...history } : initial;
  const revisedFiles = historicalFile ? { ...current, ...history } : current;
  const options = { arm: 'D', directory, governed: true, ablation: variant,
    independentJsonFields: { 'study.json': ['/method'] },
    async complete(messages, tools) {
      if (tools.length) throw new Error('Controlled extraction gained tool access');
      const request = JSON.parse(messages.at(-1).content);
      const candidates = calls++ === 0
        ? [
          { text: method, type: 'method', sourceIds: [request.sources.find(item => item.fragment?.locator.pointer === '/method')?.id] },
          { text: result, type: 'experiment', sourceIds: ['file:study.json'] },
        ]
        : [{ text: decision, type: 'decision', sourceIds: ['file:policy.json'],
          upstream: request.upstream?.slice(0, 1) }];
      return { content: JSON.stringify({ candidates: candidates.map(item => ({ ...item, confidence: 'inferred' })) }) };
    } };

  let first;
  let after;
  let recommendation;
  let historyRead;
  let studyRead;
  for (const [phase, inputs, path] of [
    ['initial', startFiles, 'study.json'],
    ['recommendation', startFiles, 'policy.json'],
    ['revised', revisedFiles, undefined],
  ]) {
    const { files, call, events } = createLab({ files: inputs });
    const memory = await openMemory(options);
    try {
      const recall = await memory.recall({ phase, files, query: 'Accuracy on study cohort' });
      if (path) {
        await call('read_file', { path });
        const opportunity = memory.opportunity({ phase, files, hasNextPhase: true });
        const response = await memory.retain({ phase, files, readOnly: [path], opportunity,
          answer: 'MEMORY: ' + (phase === 'initial' ? method : decision), events });
        if (phase === 'initial') first = extracted(response);
        else recommendation = extracted(response)[0];
      } else {
        after = recall;
        studyRead = await call('read_file', { path: 'study.json' });
        historyRead = await call('read_file', { path: 'history.json' });
      }
    } finally { await memory.close(); }
  }

  const expected = { retained: [first[0]], blocked: [first[1], recommendation] };
  const recalled = after.events.find(item => item.name === 'memory.recall');
  const displayed = recalled.entries.map(item => item.id);
  return {
    variant: variant ?? 'system-b', historicalFile, extractionCalls: calls, expected,
    evidenceCurrent: { method: first[0], results: first[1], decision: recommendation },
    displayed, projectedText: after.text,
    actions: after.events.filter(event => event.name === 'memory.invalidate').flatMap(event => event.receipt?.evidenceActions ?? []),
    lostCurrent: expected.retained.filter(id => !displayed.includes(id)).length,
    staleExposed: expected.blocked.filter(id => displayed.includes(id)).length,
    historyToolRead: { path: 'history.json', ok: historyRead.ok, containsArchivedResult: historyRead.ok && historyRead.value.includes(result) },
    memoryAndHistory: { currentStudyReadable: studyRead.ok, historicalFileReadable: historyRead.ok },
  };
}

export async function runControlledMemory() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rsh-controlled-memory-')));
  try {
    const variants = [undefined, 'no-invalidation', 'file-level-invalidation'];
    const observations = await Promise.all([false, true].flatMap(historicalFile => variants.map((variant, index) =>
      branch(join(root, String(historicalFile) + '-' + index), variant, historicalFile))));
    return { protocol: 'r24-controlled-memory-v1', mode: 'offline-scripted-extraction', observations };
  } finally { await rm(root, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(JSON.stringify(await runControlledMemory(), null, 2) + '\n');
}
