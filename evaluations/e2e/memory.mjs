import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { memoryBackend } from './memory-variant.mjs';
import { validName } from './sandbox.mjs';

export const memoryAblations = Object.freeze(['no-extraction', 'no-conflict', 'no-invalidation', 'no-ranking', 'no-dedup', 'file-level-invalidation']);
const projectionBudget = 3500;
const sourceLimit = 16;
const sourceExcerptBytes = 6000;
const principal = 'rsh-e2e';
const scope = 'project';
const standaloneFields = ['method', 'protocol', 'convention', 'limitation', 'primary', 'eligibility', 'distance', 'tieBreak', 'rowIds'];
const validDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const referenceInstruction = '\nIf you relied on a projected memory, optionally cite its exact ID and digest in the JSON report as memoryReferences: [{id, digest}]. Include the underlying files you checked in sources.';
const extractionLimits = new Set(['RUN_CANCELLED', 'FINALIZATION_LIMIT', 'REQUEST_LIMIT', 'CONTEXT_UNPAIRED_TOOLS',
  'CONTEXT_WINDOW_LIMIT', 'INPUT_LIMIT', 'SPEND_LIMIT', 'PROVIDER_LIMIT_VIOLATION', 'MEMORY_EXTRACTION_NOT_STOPPED']);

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

function trustedFragments(backend, files, sources, readOnly, independentJsonFields) {
  const trusted = new Set(readOnly);
  const fragments = [];
  for (const source of sources) {
    const path = source.id.slice('file:'.length);
    const format = /\.(json|csv)$/u.exec(path)?.[1];
    // Only the host's provided inputs can supply narrow excerpts. Artifacts written
    // by the model and arbitrary pointers in its response never authorize them.
    if (!format || !trusted.has(path)) continue;
    for (const locator of backend.listSystemBLocators(files[path], format, standaloneFields, sourceLimit - fragments.length)) {
      const independent = locator.kind === 'json-pointer' && Object.hasOwn(independentJsonFields, path)
        && independentJsonFields[path].includes(locator.pointer);
      const fragment = backend.makeSystemBFragmentSource({ ...source, text: files[path] },
        independent ? { ...locator, independent: true } : locator);
      if (fragment && Buffer.byteLength(fragment.text) <= 1500) fragments.push(fragment);
    }
    if (fragments.length >= sourceLimit) break;
  }
  return fragments;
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
        const block = '- ' + entry.text;
        const bytes = Buffer.byteLength(block + '\n');
        if (bytes > remaining) continue;
        remaining -= bytes;
        blocks.push(block);
        if (entry.sources.some(source => changedSource(files, source))) stale++;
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
      const outcome = await complete(converted, [], { signal, purpose: 'memory-extraction' });
      const answer = outcome?.message ?? outcome;
      const finish = outcome?.finish ?? (outcome?.message === undefined ? 'stop' : undefined);
      return { text: answer?.content, calls: answer?.tool_calls, finishReason: signal.aborted ? 'cancelled'
        : finish === 'length' || finish === 'tool_calls' ? finish
          : finish === 'stop' && typeof answer?.content === 'string' ? 'stop' : 'error' };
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
      const document = source.fragment ? { id: source.fragment.documentId, version: source.fragment.documentVersion }
        : { id: source.id, version: source.version };
      const path = document.id.slice('file:'.length);
      if (!document.id.startsWith('file:') || !changedSource(files, document)) continue;
      const replacement = Object.hasOwn(files, path) ? files[path] : undefined;
      const operation = 'refresh:' + digest(JSON.stringify([document, replacement === undefined ? null : digest(replacement)]));
      if (!operations.has(operation)) changed.set(operation, { document, replacement });
    }
  }
  const granularity = ablation === 'file-level-invalidation' ? 'file' : 'fragment';
  const events = [...changed].flatMap(([operation, { document, replacement }]) => {
    const started = performance.now();
    const receipt = ablation === 'no-invalidation' ? undefined : store.refreshEvidence({
      operation, requestId: 'phase:' + phase, actor: principal, scope, document, replacement, granularity,
    });
    if (receipt?.decision === 'observed') return [];
    return [{ name: 'memory.invalidate', phase, source: document, granularity,
      replacement: replacement === undefined ? 'removed' : 'updated',
      skipped: receipt === undefined, receipt, affected: receipt?.affectedIds?.length ?? 0,
      ms: performance.now() - started }];
  });
  return events.map(event => {
    const retainedEntries = (event.receipt?.retainedIds ?? []).map(id => store.get(scope, id)).filter(entry => entry?.state === 'active');
    const refs = new Map();
    for (const entry of retainedEntries) {
      for (const { id, version, fragment } of entry.sources) {
        if (fragment?.documentId === event.source.id && fragment.documentVersion === event.source.version) {
          refs.set(id + '@' + version, { id, version });
        }
      }
    }
    return { ...event, retainedIds: retainedEntries.map(entry => entry.id), retained: retainedEntries.length,
      retainedFragments: [...refs.values()] };
  });
}

function documentPath(source) {
  const id = source.fragment?.documentId ?? source.id;
  return id.startsWith('file:') ? id.slice('file:'.length) : undefined;
}

function entryEvidence(entry, store, backend, files) {
  const paths = new Set();
  const checked = new Set();
  const queue = [entry];
  while (queue.length) {
    const current = queue.pop();
    if (checked.has(current.id)) continue;
    checked.add(current.id);
    if (current.state !== 'active' || ['refuted', 'conflicted', 'needs-review'].includes(current.verification)) return;
    for (const source of current.sources) {
      const path = documentPath(source);
      if (!path || !Object.hasOwn(files, path) || !backend.systemBSourceCurrent(source, files[path])) return;
      paths.add(path);
    }
    for (const ref of current.upstream ?? []) {
      const upstream = store.get(scope, ref.id);
      if (!upstream || upstream.digest !== ref.digest) return;
      queue.push(upstream);
    }
  }
  return paths;
}

function writtenReport(files, events, accepted) {
  if (!validName(accepted?.path) || !validDigest(accepted.sha256) || !Object.hasOwn(files, accepted.path)) return;
  const path = accepted.path;
  const content = files[path];
  if (typeof content !== 'string' || digest(content) !== accepted.sha256) return;
  const writeIndex = events.findLastIndex(event => event.name === 'write_file' && event.ok === true
    && event.args?.path === path && event.args.content === content && event.value?.path === path
    && event.value.bytes === Buffer.byteLength(content));
  if (writeIndex < 0) return;
  try { return { report: JSON.parse(content), beforeWrite: events.slice(0, writeIndex) }; }
  catch { /* Evidence feedback applies only to the accepted JSON deliverable. */ }
}

function feedbackItems({ projected, report, files, events, store, backend }) {
  const observedReads = new Set(events.filter(event => event.name === 'read_file' && event.ok === true
    && validName(event.args?.path) && Object.hasOwn(files, event.args.path) && event.value === files[event.args.path])
    .map(event => event.args.path));
  const citedPaths = new Set(Array.isArray(report?.sources) ? report.sources : []);
  const verify = (entry, listed = false) => {
    const paths = entryEvidence(entry, store, backend, files);
    if (!paths) return 'stale';
    return paths.size && [...paths].every(path => observedReads.has(path) && (!listed || citedPaths.has(path)))
      ? 'current' : 'unverified';
  };
  const items = [];
  const refs = new Map(projected.map(entry => [entry.id + '@' + entry.digest, entry]));
  const citations = Array.isArray(report?.memoryReferences) ? report.memoryReferences.slice(0, 128) : [];
  const uniqueCitations = new Set();
  for (const citation of citations) {
    if (!validDigest(citation?.id) || !validDigest(citation?.digest)) continue;
    const { id, digest } = citation;
    const key = id + '@' + digest;
    if (uniqueCitations.has(key)) continue;
    uniqueCitations.add(key);
    const entry = refs.get(key);
    items.push({ id, digest, activity: 'cited', outcome: entry ? verify(entry, true) : 'unknown' });
  }
  for (const entry of refs.values()) {
    if (verify(entry) === 'current') items.push({ id: entry.id, digest: entry.digest, activity: 'rechecked', outcome: 'current' });
  }
  return items;
}

async function systemMemory(directory, ablation, complete, independentJsonFields) {
  const backend = await memoryBackend(ablation);
  let store;
  try {
    const project = await isolatedDirectory(directory, 'project');
    store = new backend.SystemBStore({ directory: join(directory, 'store'), principal, project });
  } catch (error) {
    await backend.dispose();
    throw error;
  }

  let projected = [];
  return {
    async recall({ files, phase, query }) {
      const started = performance.now();
      const events = updatedSourceEvents(store, files, phase, ablation);
      const referenceTokens = Math.ceil(Buffer.byteLength(referenceInstruction) / 3);
      const projection = store.project({ scopes: [scope], query, budget: projectionBudget - referenceTokens, references: true });
      projected = projection.entries;
      const items = projected.map(({ id, digest }) => ({ id, digest, activity: 'projected', outcome: 'observed' }));
      if (items.length) store.recordFeedback({ operation: 'project:' + digest(JSON.stringify([phase, items])),
        requestId: 'phase:' + phase, actor: principal, scope, items });
      events.push({ name: 'memory.recall', phase, backend: 'system-b', ablation, projected: projection.entries.length,
        omitted: projection.omitted, degraded: projection.degraded,
        estimatedTokens: projection.estimatedTokens + (projection.text ? referenceTokens : 0),
        stale: projection.entries.filter(entry => !entryEvidence(entry, store, backend, files)).length,
        entries: projection.entries.map(({ id, digest, type, verification, sources, upstream }) => ({ id, digest, type, verification, sources, upstream })),
        ms: performance.now() - started });
      return { text: projection.text && projection.text + referenceInstruction, events };
    },
    async feedback({ files, phase, acceptedReport, events = [] }) {
      const accepted = writtenReport(files, events, acceptedReport);
      if (!accepted) return { events: [] };
      const items = feedbackItems({ projected, report: accepted.report, files, events: accepted.beforeWrite, store, backend });
      const receipt = items.length ? store.recordFeedback({ operation: 'feedback:' + digest(JSON.stringify([phase, items])),
        requestId: 'phase:' + phase, actor: principal, scope, items }) : undefined;
      const entries = receipt?.feedback ?? [];
      const cited = entries.filter(item => item.activity === 'cited');
      return { events: [{ name: 'memory.feedback', phase, backend: 'system-b', ablation, cited: cited.length,
        valid: cited.filter(item => item.outcome === 'current').length,
        rechecked: entries.filter(item => item.activity === 'rechecked' && item.outcome === 'current').length, entries }] };
    },
    async retain({ files, phase, answer, events = [], readOnly = [] }) {
      const instruction = proposal(answer);
      if (!instruction) return { events: [] };
      const started = performance.now();
      const whole = observedSources(files, events);
      const fragments = trustedFragments(backend, files, whole, readOnly, independentJsonFields);
      const sources = [...whole, ...fragments];
      const requestId = 'retain:phase:' + phase;
      let extraction;
      let extractionCalls = 0;
      let extractionBlocked;
      if (!sources.length) {
        extraction = { status: 'invalid', receipts: [], error: 'no observed current source files' };
      } else if (ablation === 'no-extraction') {
        // 只替换候选提取，仍经真实 System B 的来源、文本、冲突及去重治理。
        const sourceIds = whole.map(source => source.id);
        const receipt = store.record({ operation: requestId, requestId, actor: principal, scope, sources,
          candidate: { text: instruction, type: 'finding', confidence: 'inferred', sourceIds, evidenceIds: sourceIds } });
        extraction = { status: 'completed', receipts: [receipt] };
      } else {
        const model = extractionModel(async (...args) => {
          extractionCalls++;
          if (typeof complete !== 'function') throw new Error('extraction model unavailable');
          try { return await complete(...args); }
          catch (error) {
            if (extractionLimits.has(error?.code)) extractionBlocked = error.code;
            throw error;
          }
        });
        extraction = await backend.extractSystemBMemory({ store, model,
          request: { id: requestId, purpose: 'retain', instruction, scope, sources,
            requiredWholeSources: whole.map(source => source.id),
            upstream: projected.slice(0, 16).map(({ id, digest }) => ({ id, digest })), deadline: Date.now() + 120_000 },
          revalidate: () => whole.every(source => !changedSource(files, source)) });
      }
      return { events: [{ name: 'memory.retain', phase, backend: 'system-b', ablation, status: extraction.status,
        error: extraction.error, ...(extractionBlocked && { extractionBlocked }), extractionCalls,
        sources: sources.map(({ id, version }) => ({ id, version })),
        receipts: extraction.receipts, ms: performance.now() - started }] };
    },
    async close() {
      try { store.close(); } finally { await backend.dispose(); }
    },
  };
}

export async function openMemory({ arm, directory, ablation, complete, independentJsonFields = {} }) {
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
  return arm === 'C' ? directMemory(join(isolated, 'entries.json')) : systemMemory(isolated, ablation, complete, independentJsonFields);
}
