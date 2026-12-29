import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { memoryBackend } from './memory-variant.mjs';
import { validName } from './sandbox.mjs';

export const memoryAblations = Object.freeze(['no-extraction', 'no-conflict', 'no-invalidation', 'no-ranking', 'no-dedup']);
const projectionBudget = 3500;
const sourceLimit = 16;
const sourceExcerptBytes = 6000;
const principal = 'rsh-e2e';
const scope = 'project';

function digest(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function proposal(answer) {
  if (typeof answer !== 'string') return;
  const lines = answer.split(/\r?\n/u).filter(line => line.startsWith('MEMORY:'));
  if (lines.length !== 1) return;
  const text = lines[0].slice('MEMORY:'.length).trim();
  if (text && !text.includes('\0') && Buffer.byteLength(text) <= 8192) return text;
}

function observedSources(files, events) {
  const sources = new Map();
  // 绑定真实 read_file 回执。脚本输出或模型声称读过的文件不能证明读取与版本。
  for (const event of [...events].reverse()) {
    const path = event.args?.path;
    if (event.name !== 'read_file' || event.ok !== true || !validName(path)
      || !Object.hasOwn(files, path) || event.value !== files[path]
      || typeof event.value !== 'string' || !event.value.trim()) continue;
    const id = 'file:' + path;
    if (sources.has(id)) continue;
    const text = Buffer.from(event.value).subarray(0, sourceExcerptBytes).toString('utf8');
    sources.set(id, { id, version: digest(event.value), text, tool: 'read_file' });
    if (sources.size === sourceLimit) break;
  }
  return [...sources.values()];
}

function changedSource(files, source) {
  const path = source.id.slice('file:'.length);
  return !Object.hasOwn(files, path) || digest(files[path]) !== source.version;
}

async function isolatedDirectory(directory, name) {
  const path = join(directory, name);
  await mkdir(path, { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) {
    throw new Error('Invalid evaluation memory directory');
  }
  return path;
}

async function readDirect(path) {
  try {
    const entry = await lstat(path);
    if (!entry.isFile() || entry.nlink !== 1) throw new Error('Invalid evaluation memory file');
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
}

async function writeDirect(path, entries) {
  const draft = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(draft, JSON.stringify(entries), { flag: 'wx', mode: 0o600 });
    await rename(draft, path);
  } finally {
    await rm(draft, { force: true });
  }
}

function directMemory(path) {
  return {
    async recall({ files, phase }) {
      const started = performance.now();
      const entries = await readDirect(path);
      const blocks = [];
      let remaining = projectionBudget * 3;
      let stale = 0;
      for (const entry of entries) {
        if (entry.sources.some(source => changedSource(files, source))) stale++;
        const block = '- ' + entry.text;
        const bytes = Buffer.byteLength(block + '\n');
        if (bytes > remaining) continue;
        remaining -= bytes;
        blocks.push(block);
      }
      return { text: blocks.join('\n'), events: [{ name: 'memory.recall', phase, backend: 'direct', entries: entries.length,
        projected: blocks.length, omitted: entries.length - blocks.length, stale, bytes: projectionBudget * 3 - remaining,
        ms: performance.now() - started }] };
    },
    async retain({ files, phase, answer, events = [] }) {
      const text = proposal(answer);
      if (!text) return { events: [] };
      const started = performance.now();
      const sources = observedSources(files, events).map(({ id, version }) => ({ id, version }));
      const entries = await readDirect(path);
      await writeDirect(path, [{ text, phase, sources }, ...entries]);
      return { events: [{ name: 'memory.retain', phase, backend: 'direct', decision: 'committed', sources,
        ms: performance.now() - started }] };
    },
    async close() {},
  };
}

function extractionModel(complete) {
  return {
    async complete({ messages, signal }) {
      const converted = messages.map(({ role, content }) => ({ role, content: content.map(part => part.text).join('\n') }));
      const answer = await complete(converted, [], { signal, purpose: 'memory-extraction' });
      return { text: answer?.content, calls: answer?.tool_calls, finishReason: signal.aborted ? 'cancelled'
        : typeof answer?.content === 'string' ? 'stop' : 'error' };
    },
  };
}

function updatedSourceEvents(store, files, phase, ablation) {
  const audited = store.audit(scope);
  const operations = new Set(audited.map(receipt => receipt.operation));
  const changed = new Map();
  for (const receipt of audited) {
    // 已拒绝且没有保留的候选不产生新的退役记录。
    if (!['committed', 'pending', 'duplicate'].includes(receipt.decision)) continue;
    for (const source of receipt.sources) {
      if (!source.id.startsWith('file:') || !changedSource(files, source)) continue;
      const operation = 'retire:' + digest(JSON.stringify([source.id, source.version]));
      if (!operations.has(operation)) changed.set(operation, source);
    }
  }
  return [...changed].map(([operation, source]) => {
    const started = performance.now();
    const receipt = ablation === 'no-invalidation' ? undefined : store.invalidateEvidence({
      operation, requestId: 'phase:' + phase, actor: principal, scope, evidenceId: source.id, version: source.version,
    });
    return { name: 'memory.invalidate', phase, source: { id: source.id, version: source.version },
      replacement: Object.hasOwn(files, source.id.slice('file:'.length)) ? 'updated' : 'removed',
      skipped: receipt === undefined, receipt, affected: receipt?.affectedIds?.length ?? 0,
      ms: performance.now() - started };
  });
}

async function systemMemory(directory, ablation, complete) {
  const backend = await memoryBackend(ablation);
  let store;
  try {
    const project = await isolatedDirectory(directory, 'project');
    store = new backend.SystemBStore({ directory: join(directory, 'store'), principal, project });
  } catch (error) {
    await backend.dispose();
    throw error;
  }

  return {
    async recall({ files, phase, query }) {
      const started = performance.now();
      const events = updatedSourceEvents(store, files, phase, ablation);
      const projection = store.project({ scopes: [scope], query, budget: projectionBudget });
      events.push({ name: 'memory.recall', phase, backend: 'system-b', ablation, projected: projection.entries.length,
        omitted: projection.omitted, degraded: projection.degraded, estimatedTokens: projection.estimatedTokens,
        stale: projection.entries.filter(entry => entry.sources.some(source => changedSource(files, source))).length,
        entries: projection.entries.map(({ id, type, verification, sources }) => ({ id, type, verification, sources })),
        ms: performance.now() - started });
      return { text: projection.text, events };
    },
    async retain({ files, phase, answer, events = [] }) {
      const instruction = proposal(answer);
      if (!instruction) return { events: [] };
      const started = performance.now();
      const sources = observedSources(files, events);
      const requestId = 'retain:phase:' + phase;
      let extraction;
      let extractionCalls = 0;
      if (!sources.length) {
        extraction = { status: 'invalid', receipts: [], error: 'no observed current source files' };
      } else if (ablation === 'no-extraction') {
        // 只替换候选提取，仍经真实 System B 的来源、文本、冲突及去重治理。
        const sourceIds = sources.map(source => source.id);
        const receipt = store.record({ operation: requestId, requestId, actor: principal, scope, sources,
          candidate: { text: instruction, type: 'finding', confidence: 'inferred', sourceIds, evidenceIds: sourceIds } });
        extraction = { status: 'completed', receipts: [receipt] };
      } else {
        const model = extractionModel(async (...args) => {
          extractionCalls++;
          if (typeof complete !== 'function') throw new Error('extraction model unavailable');
          return complete(...args);
        });
        extraction = await backend.extractSystemBMemory({ store, model,
          request: { id: requestId, purpose: 'retain', instruction, scope, sources, deadline: Date.now() + 120_000 },
          revalidate: () => sources.every(source => !changedSource(files, source)) });
      }
      return { events: [{ name: 'memory.retain', phase, backend: 'system-b', ablation, status: extraction.status,
        error: extraction.error, extractionCalls, sources: sources.map(({ id, version }) => ({ id, version })),
        receipts: extraction.receipts, ms: performance.now() - started }] };
    },
    async close() {
      try { store.close(); } finally { await backend.dispose(); }
    },
  };
}

export async function openMemory({ arm, directory, ablation, complete }) {
  if (!['A', 'B', 'C', 'D'].includes(arm)) throw new Error('Unknown evaluation arm');
  if (ablation !== undefined && (arm !== 'D' || !memoryAblations.includes(ablation))) {
    throw new Error('Unknown or incompatible System B evaluation ablation');
  }
  if (arm === 'A' || arm === 'B') {
    return { async recall() { return { text: '', events: [] }; }, async retain() { return { events: [] }; }, async close() {} };
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const root = await isolatedDirectory(await realpath(directory), 'rsh-e2e-memory');
  const isolated = await isolatedDirectory(root, arm === 'C' ? 'direct' : ablation ?? 'system-b');
  return arm === 'C' ? directMemory(join(isolated, 'entries.json')) : systemMemory(isolated, ablation, complete);
}
