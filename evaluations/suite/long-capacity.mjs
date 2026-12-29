import { mkdir, mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSystemB } from '../../packages/memory/dist/index.js';

export const capacityLevels = Object.freeze([100, 1000, 10000]);
export const capacityTarget = count => 'Reference aliquot ' + count + ' requires cobalt shielding.';
export const capacityQuery = count => 'longsuitecapacitymarker' + count;

// 一个连续的真实项目增长到三个容量档，每档从独立会话读回。其余组复用观测作为容量旁证。
async function occupiedBytes(directory) {
  let bytes = 0;
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, item.name);
    bytes += item.isDirectory() ? await occupiedBytes(path) : (await stat(path)).size;
  }
  return bytes;
}

export async function runCapacityProbe(levels = capacityLevels, { onCheckpoint = () => {} } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rsh-suite-capacity-')));
  const project = join(root, 'project');
  let store;
  try {
    await mkdir(project);
    const binding = { directory: join(root, 'memory'), principal: 'capacity-observer', project, branch: 'main' };
    store = await openSystemB({ ...binding, session: 'source-session' });
    const scopes = ['project'];
    const rows = [];
    let count = 0;
    for (const limit of levels) {
      if (!Number.isSafeInteger(limit) || limit <= count || limit > 10000) throw new Error('Invalid capacity checkpoint');
      const start = performance.now();
      let writes = 0;
      while (count < limit) {
        count++;
        const text = count === limit ? capacityQuery(count) + ' ' + capacityTarget(count)
          : 'Unrelated culture time entry ' + count + '. Keep the incubation tray level.';
        const source = { id: 'source-' + count, version: 'v1', text };
        const receipt = store.record({
          operation: 'retain-' + count, requestId: 'retain-' + count, actor: 'capacity-host',
          scope: 'project', sources: [source],
          candidate: { text, type: 'method', confidence: 'inferred', sourceIds: [source.id] },
        });
        if (receipt.decision === 'committed') writes++;
      }
      const writeMs = performance.now() - start;
      const probeStarted = performance.now();
      const observer = await openSystemB({ ...binding, session: 'observer-' + count });
      try {
        const query = capacityQuery(count);
        const search = observer.search({ scopes, query });
        const projection = observer.project({ scopes, query, budget: 420 });
        const recallMs = performance.now() - probeStarted;
        rows.push({
          formalEntriesAttempted: count, formalEntriesCommitted: (rows.at(-1)?.formalEntriesCommitted ?? 0) + writes,
          sourceDocuments: count, occupiedBytes: await occupiedBytes(binding.directory), writer: 'SystemBStore.record', reader: 'SystemBStore.search/project', writeMs,
          recallMs, query, searchHits: search.entries.map(entry => entry.text),
          searchDegraded: search.degraded,
          projection: {
            text: projection.text, selected: projection.entries.map(entry => entry.text),
            omittedByReason: Object.fromEntries([...new Set(projection.omitted.map(item => item.reason))]
              .map(reason => [reason, projection.omitted.filter(item => item.reason === reason).length])),
            estimatedTokens: projection.estimatedTokens, degraded: projection.degraded,
          },
        });
      } finally { observer.close(); }
      onCheckpoint(rows.at(-1));
    }
    return rows;
  } finally {
    try { store?.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}
