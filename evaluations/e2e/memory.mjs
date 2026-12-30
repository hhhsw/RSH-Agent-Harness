import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { memoryValueMode, valueProjection } from './memory-value.mjs';
import { citationKey, citationReport, inspectMemoryCitations } from './memory-citation.mjs';
import { coverageReminder, evidenceAuthorization } from './memory-evidence.mjs';
import { memoryBackend } from './memory-variant.mjs';
import { validName } from './sandbox.mjs';

export const memoryAblations = Object.freeze(['no-extraction', 'no-conflict', 'no-invalidation', 'no-ranking', 'no-dedup', 'file-level-invalidation']);
const projectionBudget = 3500;
const sourceLimit = 16;
const sourceExcerptBytes = 6000;
const citationBudget = 650;
const valueBudget = projectionBudget - 200;
const principal = 'rsh-e2e';
const scope = 'project';
const standaloneFields = ['method', 'protocol', 'convention', 'limitation', 'primary', 'eligibility', 'distance', 'tieBreak', 'rowIds'];
const validDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const referenceInstruction = '\nIf you relied on a projected memory, optionally cite its exact ID and digest in the JSON report as memoryReferences: [{id, digest}]. Include the underlying files you checked in sources.';
const citationInstruction = '\nTo cite a memory, first use read_file on every filename in its complete list below in this phase, '
  + 'check the current content, and include every listed filename in the report sources before writing the report. '
  + 'An exact memory reference with no complete list below cannot be verified for citation. '
  + 'Memory citation is optional and does not replace the report’s own evidence requirements.';
const atomicFormatHint = '\nBefore returning the batch, check both sourceIds and evidenceIds. For a paraphrase, omit every fragment ID from both arrays. '
  + 'For a standalone quotation, use only its fragment ID and its exact supplied text. '
  + 'If any of subject, metric, dataset, datasetVersion, or split is unavailable, omit the entire research object. '
  + 'Do not use a source ID or hash in place of a stated experimental condition.';
const estimateTokens = value => Math.ceil(Buffer.byteLength(value) / 3);
const extractionLimits = new Set(['RUN_CANCELLED', 'FINALIZATION_LIMIT', 'REQUEST_LIMIT', 'CONTEXT_UNPAIRED_TOOLS',
  'CONTEXT_WINDOW_LIMIT', 'INPUT_LIMIT', 'SPEND_LIMIT', 'PROVIDER_LIMIT_VIOLATION', 'MEMORY_EXTRACTION_NOT_STOPPED']);
const extractionDeadlines = new Set(['PHASE_TIME_LIMIT', 'MEMORY_EXTRACTION_TIMEOUT']);
const extractionBudgetLimits = new Set(['OUTPUT_LIMIT', 'DELIVERY_REQUEST_LIMIT', 'INPUT_LIMIT_EXCEEDED']);
const extractionEnvelopes = new Set(['INVALID_RESPONSE', 'INVALID_TOOL_CALLS', 'INVALID_TOOL_CALL', 'INVALID_TOOL_ARGUMENTS', 'TOOL_NOT_ALLOWED']);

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

function observedSources(files, events, allowed) {
  const sources = new Map();
  // 绑定真实 read_file 回执。脚本输出或模型声称读过的文件不能证明读取与版本。
  for (const event of [...events].reverse()) {
    const path = event.args?.path;
    if (event.name !== 'read_file' || event.ok !== true || !validName(path) || allowed && !allowed(path, event.value, event.receipt)
      || !Object.hasOwn(files, path) || event.value !== files[path]
      || typeof event.value !== 'string' || !event.value.trim()) continue;
    const id = 'file:' + path;
    if (sources.has(id)) continue;
    const text = allowed ? event.value : Buffer.from(event.value).subarray(0, sourceExcerptBytes).toString('utf8');
    sources.set(id, { id, version: digest(event.value), text, tool: 'read_file' });
    if (sources.size === sourceLimit) break;
  }
  return [...sources.values()];
}

function currentReadReceipt(path, text, receipt, context) {
  const file = context?.snapshots.find(snapshot => snapshot.path === path);
  return !!file && file.input && file.content === text && file.sha256 === digest(text)
    && receipt?.phaseId === context.phaseId && receipt.operation === 'read' && receipt.outcome === 'success'
    && context.committed.has(receipt.id) && receipt.file?.path === path
    && receipt.file.sha256 === file.sha256 && receipt.file.revision === file.revision;
}

function coverageRead(events, context) {
  return (path, version) => events.some(({ name, args, ok, value, receipt }) =>
    name === 'read_file' && args?.path === path && ok === true && typeof value === 'string'
    && receipt?.file?.sha256 === version && currentReadReceipt(path, value, receipt, context));
}

function changedSource(files, source) {
  const path = source.id.slice('file:'.length);
  return !Object.hasOwn(files, path) || digest(files[path]) !== source.version;
}

function trustedFragments(backend, files, sources, readOnly, independentJsonFields, governed) {
  const trusted = new Set(readOnly);
  const fragments = [];
  for (const source of sources) {
    const path = source.id.slice('file:'.length);
    const format = /\.(json|csv)$/u.exec(path)?.[1];
    // Only the host's provided inputs can supply narrow excerpts. Artifacts written
    // by the model and arbitrary pointers in its response never authorize them.
    if (!format || !trusted.has(path) || governed && source.text !== files[path]) continue;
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

const legacyRetentionHint = 'At phase close, decide whether there is durable research material worth retaining. '
  + 'If so, add one line starting with MEMORY: followed by the claim and why it is useful. '
  + 'If you considered retention and decline, use MEMORY: DECLINE. The host governs any proposal.';
const optionalRetentionHint = legacyRetentionHint
  + ' Prefer a reusable method, measurement convention, condition, or tentative hypothesis. Include the source and preserve qualifications. '
  + 'For example, MEMORY: Reuse the calibration procedure from the protocol when the instrument is unchanged. '
  + 'For restart state alone, use the checkpoint and omit the proposal or write MEMORY: DECLINE. Keep supporting evidence in the report.';

function retentionDecision(governed, backend, enabled = false, enforceRead = false, {
  skipTerminalExtraction = false, retentionPrompt = false, evidence, precise,
} = {}) {
  const authorized = new WeakMap();
  return {
    opportunity: governed ? ({ phase, files, hasNextPhase, canRead, temporaryScope }) => {
      if (phase === undefined || !files || typeof files !== 'object') return;
      const suppression = enforceRead && (typeof canRead === 'function' ? canRead() : canRead) !== true ? 'no-authorized-read'
        : enabled && temporaryScope === true && hasNextPhase === false ? 'temporary-scope-without-follow-up' : undefined;
      const skip = skipTerminalExtraction && temporaryScope === true && hasNextPhase === false;
      const opportunity = Object.freeze({
        hint: suppression ? undefined : enabled || retentionPrompt ? optionalRetentionHint : legacyRetentionHint,
        ...(enabled && { observation: Object.freeze({ offered: !suppression, hasNextPhase: typeof hasNextPhase === 'boolean' ? hasNextPhase : null,
          temporaryScope: temporaryScope === true, ...(suppression && { reason: suppression }) }) }),
      });
      authorized.set(opportunity, { phase, files, hasNextPhase: hasNextPhase === true, suppression, skip,
        evidenceTicket: !suppression && !skip ? evidence?.issue() : undefined });
      return opportunity;
    } : undefined,
    decide({ files, phase, answer, events, opportunity, verified, readContext }) {
      const instruction = proposal(answer);
      if (!governed) return { instruction, whole: instruction ? observedSources(files, events) : [], decisions: [] };
      const valid = authorized.get(opportunity);
      const grant = valid?.phase === phase && valid?.files === files ? valid : undefined;
      if (grant) authorized.delete(opportunity);
      const whole = grant && !grant.suppression && !grant.skip && instruction && instruction !== 'DECLINE'
        ? observedSources(files, events, evidence && ((path, text, receipt) => typeof text === 'string'
          && evidence.acceptsRead(grant.evidenceTicket, path)
          && (!precise || currentReadReceipt(path, text, receipt, readContext)))) : [];
      const hasMarker = typeof answer === 'string' && answer.split(/\r?\n/u).some(line => line.startsWith('MEMORY:'));
      const decision = !grant ? 'no-opportunity' : grant.suppression === 'no-authorized-read' ? 'not-authorized'
        : grant.suppression || grant.skip ? 'skipped' : instruction === 'DECLINE' ? 'declined'
        : !instruction ? hasMarker ? 'invalid-proposal' : 'not-proposed' : !whole.length ? 'not-authorized' : 'proposed';
      const reason = grant?.suppression || (grant?.skip && 'temporary-scope-without-follow-up') || {
        'no-opportunity': 'no-authorized-host-event',
        'declined': 'main-model-declined',
        'not-proposed': 'main-model-did-not-propose',
        'invalid-proposal': 'invalid-main-model-proposal',
        'not-authorized': 'no-observed-current-source',
        'proposed': 'main-model-proposed',
      }[decision];
      return { instruction: decision === 'proposed' ? instruction : undefined, whole, evidenceTicket: grant?.evidenceTicket,
        coverageEligible: grant?.hasNextPhase === true && verified === true, decisions: [{
        name: 'memory.opportunity', phase, backend, hasNextPhase: grant?.hasNextPhase === true,
        kinds: grant ? ['phase-close', ...(grant.hasNextPhase ? ['follow-up-phase'] : []),
          ...(verified === true ? ['verified-delivery'] : [])] : [],
        decision, reason,
        ...(enabled && { offered: Boolean(grant && !grant.suppression),
          proposal: instruction === 'DECLINE' ? 'declined' : instruction ? 'proposed' : hasMarker ? 'invalid' : 'absent' }),
      }] };
    },
  };
}

function directIdentity(entry) {
  const entryDigest = digest(JSON.stringify([entry.text, entry.phase, entry.sources]));
  return { ...entry, id: digest('direct:' + entryDigest), digest: entryDigest };
}

function directPaths(entry, files) {
  if (!entry.sources.length || entry.sources.some(source => !source.id.startsWith('file:')
    || !validName(documentPath(source)) || changedSource(files, source))) return;
  return new Set(entry.sources.map(documentPath));
}

function valueStats(value, mode) {
  const offers = value.offers();
  return { mode, offers, presentationOmitted: value.omitted(), bodiesInitiallyInjected: offers.filter(offer => offer.route === 'direct').length };
}

function directMemory(path, governed, mode, citationReview) {
  const { opportunity: issueOpportunity, decide } = retentionDecision(governed, 'direct');
  const citations = phaseCitations(citationReview, directPaths);
  let value;
  return {
    opportunity: issueOpportunity,
    async recall({ files, phase, ...presentation }) {
      const started = performance.now();
      const entries = await readDirect(path);
      if (citations && presentation.canRead !== true) {
        value = undefined;
        citations.issue(phase, [], [], false);
        return { text: '', events: [{ name: 'memory.recall', phase, backend: 'direct', projected: 0, entries: [],
          reason: 'no-authorized-read', ms: performance.now() - started }] };
      }
      if (mode) {
        value = valueProjection({ mode, files, budget: valueBudget, ...presentation });
        const current = new Map();
        const blocked = [];
        for (const item of entries) {
          const entry = directIdentity(item);
          const paths = directPaths(entry, files);
          if (paths) current.set(entry.id, { entry, paths });
          else blocked.push({ id: entry.id, digest: entry.digest, reason: 'evidence-not-current' });
        }
        for (const { entry, paths } of current.values()) value.add(entry, '- ' + entry.text, paths);
        citations?.issue(phase, value.referenceEntries(), value.offers(), presentation.canRead);
        const text = value.text();
        const stats = valueStats(value, mode);
        return { text, events: [{ name: 'memory.recall', phase, backend: 'direct',
          entries: value.referenceEntries().map(({ id, digest, sources }) => ({ id, digest, sources })),
          candidates: current.size + blocked.length, projected: stats.offers.length, eligible: current.size,
          omitted: blocked, stale: 0, ...stats, estimatedTokens: estimateTokens(text), ms: performance.now() - started }] };
      }
      citations?.issue(phase, [], [], presentation.canRead);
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
        ...(governed && { eligible: entries.length, reason: blocks.length ? 'projected' : entries.length ? 'not-injected' : 'no-candidates' }),
        ms: performance.now() - started }] };
    },
    ...(mode && {
      current: files => value?.fresh(entry => directPaths(entry, files)) ?? true,
      retrieve: (path, files) => value?.retrieve(path, entry => directPaths(entry, files)),
      ...(!citationReview && { async feedback({ files, phase, acceptedReport, events = [] }) {
        const accepted = writtenReport(files, events, acceptedReport);
        if (!accepted || !value) return { events: [] };
        const items = feedbackItems({ projected: value.referenceEntries(), report: accepted.report, files,
          events: accepted.beforeWrite, currentPaths: entry => directPaths(entry, files) });
        return feedbackEvent(phase, 'direct', items);
      } }),
    }),
    ...(citations && {
      inspectCitations: citations.inspect,
      async feedback(input) {
        const review = citations.inspect(input);
        return review ? feedbackEvent(input.phase, 'direct', review.entries, undefined, review.path) : { events: [] };
      },
    }),
    async retain({ files, phase, answer, events = [], opportunity, verified }) {
      const { instruction: text, whole, decisions } = decide({ files, phase, answer, events, opportunity, verified });
      if (!text) return { events: decisions };
      const started = performance.now();
      const sources = whole.map(({ id, version }) => ({ id, version }));
      const entries = await readDirect(path);
      const entry = { text, phase, sources };
      await writeDirect(path, [entry, ...entries]);
      const { id, digest } = mode ? directIdentity(entry) : {};
      return { events: [...decisions, { name: 'memory.retain', phase, backend: 'direct', decision: 'committed', sources,
        ...(mode && { candidates: 1, extractionCalls: 0, receipts: [{ entryId: id, digest, decision: 'committed' }] }),
        ms: performance.now() - started }] };
    },
    async close() {},
  };
}

function extractionModel(complete, clarifyFormat, diagnostics, deadline) {
  return {
    async complete({ messages, signal }) {
      const converted = messages.map(({ role, content }) => ({ role, content: content.map(part => part.text).join('\n') }));
      if (clarifyFormat && !diagnostics) converted[0].content += atomicFormatHint;
      const outcome = await complete(converted, [], { signal, purpose: 'memory-extraction', ...(diagnostics && { deadline }) });
      if (diagnostics && outcome?.extractionFailure) return outcome;
      const answer = outcome?.message ?? outcome;
      const finish = outcome?.finish ?? (outcome?.message === undefined ? 'stop' : undefined);
      if (diagnostics && signal.aborted) return { finishReason: 'cancelled' };
      if (diagnostics) {
        if (!['stop', 'length', 'tool_calls', 'cancelled', 'error'].includes(finish)) return { extractionFailure: 'response-format' };
        return { finishReason: finish === 'tool_calls' ? 'tool-calls' : finish, text: answer?.content, calls: answer?.tool_calls };
      }
      return { text: answer?.content, calls: answer?.tool_calls, finishReason: signal.aborted ? 'cancelled'
        : finish === 'length' || finish === 'tool_calls' ? finish
          : finish === 'stop' && typeof answer?.content === 'string' ? 'stop' : 'error' };
    },
  };
}

function updatedSourceEvents(store, files, phase, ablation, governed) {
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
      operation, requestId: 'phase:' + phase, actor: principal, scope, document, replacement, granularity, ...(governed && { classify: true }),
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
      if (!validName(path) || !Object.hasOwn(files, path) || !backend.systemBSourceCurrent(source, files[path])) return;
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

function citationGuidance(entries, store, backend, files, budget) {
  let text = citationInstruction;
  const available = new Set();
  const grants = [];
  for (const entry of entries) {
    const paths = entryEvidence(entry, store, backend, files);
    if (!paths?.size) continue;
    const key = entry.id + '@' + entry.digest;
    const line = '\n- ' + key + ': ' + JSON.stringify([...paths].sort());
    if (estimateTokens(text + line) > budget) continue;
    text += line;
    available.add(key);
    grants.push({ reference: key, sourcePaths: [...paths].sort() });
  }
  return { text, available, grants };
}

function phaseCitations(enabled, currentPaths) {
  if (!enabled) return;
  let issued;
  return {
    issue(phase, entries, offers, canRead) {
      const paths = new Map(offers.map(offer => [offer.reference, offer.sourcePaths]));
      issued = { phase, canRead: canRead === true, entries: new Map(entries.map(entry => [citationKey(entry), entry])),
        grants: new Map(entries.map(entry => [citationKey(entry), paths.get(citationKey(entry))])) };
    },
    inspect(input) {
      if (issued?.phase !== input.phase) return;
      const report = citationReport(input);
      if (!report) return;
      const currentSources = (key, paths) => {
        if (paths.some(path => !Object.hasOwn(input.files, path))) return { reason: 'source-unavailable' };
        const current = currentPaths(issued.entries.get(key), input.files);
        if (!current?.size || paths.length !== current.size || paths.some(path => !current.has(path))) {
          return { reason: 'version-changed' };
        }
        return { paths };
      };
      const cited = inspectMemoryCitations({ ...report, currentSources, canRead: issued.canRead, grants: issued.grants });
      const rechecked = [...issued.grants].flatMap(([key, paths]) => {
        if (!issued.canRead || !paths?.length || !currentSources(key, paths).paths
          || !paths.every(path => report.observedReads.has(path))) return [];
        const { id, digest } = issued.entries.get(key);
        return [{ id, digest, activity: 'rechecked', outcome: 'current' }];
      });
      return { path: report.path, entries: [...cited, ...rechecked].map(item =>
        issued.entries.get(citationKey(item))?.recheckFragment ? { ...item, evidenceKind: 'recheck-fragment' } : item) };
    },
  };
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

function feedbackItems({ projected, report, files, events, currentPaths, citable }) {
  const observedReads = new Set(events.filter(event => event.name === 'read_file' && event.ok === true
    && validName(event.args?.path) && Object.hasOwn(files, event.args.path) && event.value === files[event.args.path])
    .map(event => event.args.path));
  const citedPaths = new Set(Array.isArray(report?.sources) ? report.sources : []);
  const verify = (entry, listed = false) => {
    const paths = currentPaths(entry);
    if (!paths) return 'stale';
    const hasGuidance = !listed || citable === undefined || citable.has(entry.id + '@' + entry.digest);
    return hasGuidance && paths.size && [...paths].every(path => observedReads.has(path) && (!listed || citedPaths.has(path)))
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

function feedbackEvent(phase, backend, entries, ablation, path) {
  const cited = entries.filter(item => item.activity === 'cited');
  return { events: [{ name: 'memory.feedback', phase, backend, ablation, cited: cited.length,
    valid: cited.filter(item => item.outcome === 'current').length,
    rechecked: entries.filter(item => item.activity === 'rechecked' && item.outcome === 'current').length, entries,
    ...(path && { path }) }] };
}

async function systemMemory(directory, ablation, complete, independentJsonFields, governed, mode, citationReview, memoryRetention,
  extractionValidation, independentMethodPaths, { memoryEvidence, skipTerminalExtraction, retentionPrompt }) {
  const backend = await memoryBackend(ablation);
  const coverage = memoryEvidence === 'coverage';
  const precise = memoryEvidence === 'precise' || coverage;
  const evidence = memoryEvidence ? evidenceAuthorization(backend, precise, coverage) : undefined;
  let store;
  try {
    const project = await isolatedDirectory(directory, 'project');
    store = new backend.SystemBStore({ directory: join(directory, 'store'), principal, project,
      ...(evidence && { evidencePolicy: { isCurrent: evidence.isCurrent,
        ...(coverage && { coverage: evidence.coveragePolicy }) } }) });
  } catch (error) {
    await backend.dispose();
    throw error;
  }

  let projected = [];
  let citable;
  let value;
  let recheck;
  let coverageView;
  const withRecheck = text => {
    if (!evidence) return text;
    recheck = evidence.recheckLocations(store.audit(scope), id => id && store.get(scope, id), text, projectionBudget);
    return text + recheck.text;
  };
  const livePaths = (entry, files) => {
    const current = store.get(scope, entry.id);
    if (current?.digest === entry.digest) return entryEvidence(current, store, backend, files);
  };
  const citations = phaseCitations(citationReview, livePaths);
  const guideCitations = governed;
  const enforceRead = Boolean(memoryRetention || extractionValidation || independentMethodPaths || evidence);
  const { opportunity: issueOpportunity, decide } = retentionDecision(governed, 'system-b', memoryRetention, enforceRead,
    { skipTerminalExtraction, retentionPrompt, evidence, precise });
  return {
    opportunity: issueOpportunity,
    async recall({ files, phase, query, readOnly, canReadNow, grant, originalInputs, study, readEvidence, ...presentation }) {
      const started = performance.now();
      coverageView = coverage && originalInputs !== undefined && typeof study === 'string' && study && typeof readEvidence === 'function'
        ? { study, phase, stage: phase + 1, readEvidence } : undefined;
      evidence?.setView({ files, readOnly, canRead: canReadNow ?? presentation.canRead, grant, originalInputs, independentJsonFields,
        ...(coverageView && { ...coverageView, prompt: presentation.prompt, requiredSources: presentation.requiredSources,
          wasRead: (path, version) => {
            const observed = readEvidence();
            return !!observed && coverageRead(observed.events, observed.context)(path, version);
          } }) });
      recheck = undefined;
      if (enforceRead && presentation.canRead !== true) {
        projected = [];
        value = undefined;
        citable = undefined;
        citations?.issue(phase, [], [], false);
        return { text: '', events: [{ name: 'memory.recall', phase, backend: 'system-b', ablation,
          projected: 0, entries: [], reason: 'no-authorized-read', ms: performance.now() - started }] };
      }
      const events = updatedSourceEvents(store, files, phase, ablation, governed);
      if (citations && presentation.canRead !== true) {
        projected = [];
        value = undefined;
        citations.issue(phase, [], [], false);
        return { text: '', events: [...events, { name: 'memory.recall', phase, backend: 'system-b', ablation,
          projected: 0, entries: [], reason: 'no-authorized-read', ms: performance.now() - started }] };
      }
      if (mode) {
        value = valueProjection({ mode, files, budget: valueBudget, ...presentation });
        const paths = new Map();
        const projection = store.project({ scopes: [scope], query, budget: valueBudget, ranking: 'hybrid',
          eligible: entry => {
            const current = entryEvidence(entry, store, backend, files);
            if (current?.size) paths.set(entry.id, current);
            return paths.has(entry.id);
          },
          render: (entry, block) => value.add(entry, block, paths.get(entry.id)),
        });
        projected = projection.entries;
        citations?.issue(phase, value.referenceEntries(), value.offers(), presentation.canRead);
        const stats = valueStats(value, mode);
        const text = withRecheck(value.text());
        events.push({ name: 'memory.recall', phase, backend: 'system-b',
          projected: projected.length, eligible: projection.eligible, omitted: projection.omitted, degraded: projection.degraded,
          candidates: projection.eligible + projection.omitted.filter(item =>
            ['verification-state', 'evidence-not-current'].includes(item.reason)).length,
          entries: projected.map(({ id, digest, type, verification, sources, upstream }) => ({ id, digest, type, verification, sources, upstream })),
          ...stats, stale: projection.degraded.length ? null : 0, estimatedTokens: estimateTokens(text), ms: performance.now() - started });
        return { text, events };
      }
      const referenceTokens = estimateTokens(referenceInstruction);
      const reserved = guideCitations ? citationBudget : 0;
      const projection = store.project({ scopes: [scope], query, budget: projectionBudget - referenceTokens - reserved, references: true,
        ...(governed && { ranking: ablation === 'no-ranking' ? undefined : 'hybrid',
          eligible: entry => ablation === 'no-invalidation' || Boolean(entryEvidence(entry, store, backend, files)) }) });
      projected = projection.entries;
      const guidance = guideCitations ? citationGuidance(projected, store, backend, files, reserved) : undefined;
      citable = guidance?.available;
      citations?.issue(phase, projected, guidance?.grants ?? [], presentation.canRead);
      const text = withRecheck(projection.text && projection.text + referenceInstruction + (guidance?.text ?? ''));
      const items = projected.map(({ id, digest }) => ({ id, digest, activity: 'projected', outcome: 'observed' }));
      if (items.length) store.recordFeedback({ operation: 'project:' + digest(JSON.stringify([phase, items])),
        requestId: 'phase:' + phase, actor: principal, scope, items });
      events.push({ name: 'memory.recall', phase, backend: 'system-b', ablation, projected: projection.entries.length,
        ...(governed && { eligible: projection.eligible, reason: projected.length ? 'projected'
          : projection.eligible ? 'not-injected' : projection.omitted.length || events.some(event => event.affected)
            ? 'no-current-memory' : projection.degraded.length ? 'backend-degraded' : 'no-candidates' }),
        omitted: projection.omitted, degraded: projection.degraded,
        estimatedTokens: projection.estimatedTokens + (projection.text ? referenceTokens + estimateTokens(guidance?.text ?? '') : 0)
          + estimateTokens(recheck?.text ?? ''),
        stale: projection.entries.filter(entry => !entryEvidence(entry, store, backend, files)).length,
        entries: projection.entries.map(({ id, digest, type, verification, sources, upstream, recheckFragment }) =>
          ({ id, digest, type, verification, sources, upstream, ...(recheckFragment && { recheckFragment }) })),
        ms: performance.now() - started });
      return { text, events };
    },
    ...(coverage && { coverage(text) {
      if (!coverageView) return '';
      const { study, stage, readEvidence } = coverageView;
      const comparison = store.compareEvidenceCoverage({ scope, study, stage, sources: evidence.publicSources() });
      if (!comparison.length) return '';
      const observed = readEvidence();
      return coverageReminder(comparison, observed && coverageRead(observed.events, observed.context), text, projectionBudget);
    } }),
    ...(mode && {
      current: files => (value?.fresh(entry => livePaths(entry, files)) ?? true) && (recheck?.current() ?? true),
      retrieve: (path, files) => value?.retrieve(path, entry => livePaths(entry, files)),
    }),
    ...(!mode && enforceRead && { current: files => projected.every(entry => livePaths(entry, files)) && (recheck?.current() ?? true) }),
    ...(citations && { inspectCitations: citations.inspect }),
    async feedback(input) {
      const { files, phase, acceptedReport, events = [] } = input;
      if (citations) {
        const review = citations.inspect(input);
        if (!review) return { events: [] };
        const items = review.entries;
        const receipt = items.length ? store.recordFeedback({ operation: 'feedback:' + digest(JSON.stringify([phase, items])),
          requestId: 'phase:' + phase, actor: principal, scope, items }) : undefined;
        const scored = items.map((item, index) => {
          const outcome = receipt.feedback[index].outcome;
          return outcome === item.outcome ? item : { id: item.id, digest: item.digest, activity: item.activity,
            ...(item.evidenceKind && { evidenceKind: item.evidenceKind }),
            outcome, reason: outcome === 'stale' ? 'version-changed' : 'unknown-reference' };
        });
        return feedbackEvent(phase, 'system-b', scored, ablation, review.path);
      }
      const accepted = writtenReport(files, events, acceptedReport);
      if (!accepted) return { events: [] };
      const items = feedbackItems({ projected, report: accepted.report, files, events: accepted.beforeWrite, citable,
        currentPaths: entry => mode || evidence ? livePaths(entry, files) : entryEvidence(entry, store, backend, files) });
      const receipt = items.length ? store.recordFeedback({ operation: 'feedback:' + digest(JSON.stringify([phase, items])),
        requestId: 'phase:' + phase, actor: principal, scope, items }) : undefined;
      return feedbackEvent(phase, 'system-b', receipt?.feedback ?? [], ablation);
    },
    async retain({ files, phase, answer, events = [], readOnly = [], opportunity, verified, signal, readContext }) {
      const { instruction, whole, decisions, evidenceTicket, coverageEligible } =
        decide({ files, phase, answer, events, opportunity, verified, readContext });
      if (!instruction) return { events: decisions };
      const started = performance.now();
      const authorization = evidence?.prepare(evidenceTicket, whole);
      const fragments = evidence ? [] : trustedFragments(backend, files, whole, readOnly, independentJsonFields, governed);
      const sources = authorization?.sources ?? [...whole, ...fragments];
      const independentMethodSources = independentMethodPaths ? whole.filter(source => {
        const path = documentPath(source);
        return independentMethodPaths.has(path) && readOnly.includes(path) && source.text === files[path];
      }).map(source => source.id) : [];
      const requestId = 'retain:phase:' + phase;
      const shown = value ? value.visibleEntries() : projected;
      const upstream = (value || evidence ? shown.filter(entry => !entry.recheckFragment && livePaths(entry, files)) : shown)
        .slice(0, 16).map(({ id, digest }) => ({ id, digest }));
      let extraction;
      let extractionCalls = 0;
      let extractionBlocked;
      if (!sources.length || authorization?.status) {
        extraction = { status: 'invalid', receipts: [], error: 'no observed current source files',
          ...((extractionValidation || evidence) && { diagnostics: { reasons: [authorization?.status ?? 'source-unauthorized'] } }) };
      } else if (ablation === 'no-extraction') {
        // 只替换候选提取，仍经真实 System B 的来源、文本、冲突及去重治理。
        const sourceIds = whole.map(source => source.id);
        const receipt = store.record({ operation: requestId, requestId, actor: principal, scope, sources,
          candidate: { text: instruction, type: 'finding', confidence: 'inferred', sourceIds, evidenceIds: sourceIds,
            ...(governed && upstream.length && { upstream }) } });
        extraction = { status: 'completed', receipts: [receipt] };
      } else {
        const deadline = Date.now() + 120_000;
        const model = extractionModel(async (...args) => {
          extractionCalls++;
          if (typeof complete !== 'function') throw new Error('extraction model unavailable');
          try { return await complete(...args); }
          catch (error) {
            const code = error?.code;
            if (extractionLimits.has(code)) extractionBlocked = code;
            if (extractionValidation) {
              if (extractionEnvelopes.has(code)) return { extractionFailure: 'response-format' };
              if (extractionDeadlines.has(code) || extractionBudgetLimits.has(code)) extractionBlocked = code;
              if (code === 'RUN_CANCELLED') return { extractionFailure: 'cancelled' };
              if (extractionDeadlines.has(code)) return { extractionFailure: 'timed-out' };
              if (extractionBlocked) return { extractionFailure: 'request-blocked' };
              if (code === 'PROVIDER_ERROR' || code === 'USAGE_MISSING') return { extractionFailure: 'model-error' };
            }
            throw error;
          }
        }, guideCitations, extractionValidation, deadline);
        extraction = await backend.extractSystemBMemory({ store, model,
          ...((extractionValidation || memoryRetention || independentMethodPaths || evidence) && { signal }),
          ...(extractionValidation && { validation: extractionValidation }),
          request: { id: requestId, purpose: 'retain', instruction, scope, sources,
            ...(authorization ? { evidence: { purpose: authorization.purpose, options: authorization.options } }
              : { requiredWholeSources: whole.map(source => source.id), ...(governed && { dependencyMode: 'atomic' }) }),
            ...(coverageEligible && coverageView?.phase === phase &&
              { coverage: { study: coverageView.study, stage: coverageView.stage } }),
            ...(independentMethodSources.length && { independentMethodSources }),
            upstream, deadline },
          revalidate: () => {
            if (authorization) return authorization.current();
            if (independentMethodSources.some(id => !readOnly.includes(documentPath({ id })))) return false;
            if (whole.every(source => !changedSource(files, source))) return true;
            return extractionValidation ? 'version-changed' : false;
          } });
      }
      return { events: [...decisions, { name: 'memory.retain', phase, backend: 'system-b', ablation, status: extraction.status,
        error: extraction.error, ...(extraction.diagnostics && { diagnostics: extraction.diagnostics }),
        ...(mode && { candidates: extraction.status === 'completed' || extraction.status === 'empty'
          ? extraction.receipts.length : null }), ...(extractionBlocked && { extractionBlocked }), extractionCalls,
        sources: sources.map(({ id, version }) => ({ id, version })),
        receipts: extraction.receipts, ms: performance.now() - started }] };
    },
    async close() {
      try { store.close(); } finally { await backend.dispose(); }
    },
  };
}

export async function openMemory({ arm, directory, ablation, complete, independentJsonFields = {}, governed = false, memoryValue,
  citationReview = false, memoryRetention = false, extractionValidation = false, independentMemoryEvidence = false,
  independentMethodPaths = [], memoryEvidence = false, skipTerminalExtraction = false, retentionPrompt = false }) {
  if (!['A', 'B', 'C', 'D'].includes(arm)) throw new Error('Unknown evaluation arm');
  if (ablation !== undefined && (arm !== 'D' || !memoryAblations.includes(ablation))) {
    throw new Error('Unknown or incompatible System B evaluation ablation');
  }
  if (extractionValidation && (arm !== 'D' || !governed || ablation === 'no-extraction')) {
    throw new Error('Extraction validation requires System B extraction');
  }
  if ((memoryEvidence || skipTerminalExtraction || retentionPrompt) && (arm !== 'D' || !governed || ablation)) {
    throw new Error('Memory experiment options require the fixed System B governance configuration');
  }
  if (arm === 'A' || arm === 'B') {
    return { async recall() { return { text: '', events: [] }; }, async retain() { return { events: [] }; }, async close() {} };
  }
  const mode = memoryValueMode(memoryEvidence === 'on-demand' ? 'on-demand' : memoryValue);
  if (mode && (!governed || ablation)) throw new Error('Memory value mode requires the fixed governance configuration');
  if ((memoryRetention || independentMemoryEvidence) && (arm !== 'D' || !governed || ablation)) {
    throw new Error('Memory options require the fixed System B governance configuration');
  }
  if (independentMemoryEvidence && (!Array.isArray(independentMethodPaths) || independentMethodPaths.length > sourceLimit
    || !Array.from(independentMethodPaths).every(validName))) {
    throw new Error('Invalid host-declared method documents');
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const root = await isolatedDirectory(await realpath(directory), 'rsh-e2e-memory');
  const isolated = await isolatedDirectory(root, arm === 'C' ? 'direct' : ablation ?? 'system-b');
  return arm === 'C' ? directMemory(join(isolated, 'entries.json'), governed, mode, citationReview)
    : systemMemory(isolated, ablation, complete, independentJsonFields, governed, mode, citationReview, memoryRetention,
      extractionValidation === true || memoryEvidence && !extractionValidation ? {} : extractionValidation,
      independentMemoryEvidence ? new Set(independentMethodPaths) : undefined, { memoryEvidence, skipTerminalExtraction, retentionPrompt });
}
