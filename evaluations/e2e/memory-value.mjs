import { createHash, randomUUID } from 'node:crypto';

const modes = new Set(['direct', 'reference', 'on-demand', 'auto']);
const estimateTokens = value => Math.ceil(Buffer.byteLength(value) / 3);
const key = ({ id, digest }) => id + '@' + digest;

export function memoryValueMode(value) {
  if (value === undefined || value === false) return undefined;
  if (!modes.has(value)) throw new Error('Invalid evaluation memory value mode');
  return value;
}

export function valueProjection({ mode, files, budget, canRead, requiredSources = [], prompt = '' }) {
  const issued = new Map();
  const materialized = new Map();
  const offers = [];
  const omitted = [];
  const nonce = randomUUID();
  const retrieved = new Set();
  let remaining = budget;

  function add(entry, block, paths) {
    const reference = key(entry);
    const sourcePaths = [...paths].sort();
    const verificationBytes = sourcePaths.reduce((sum, path) => sum + Buffer.byteLength(files[path]), 0);
    const bodyBytes = Buffer.byteLength(block);
    const required = sourcePaths.some(path => requiredSources.includes(path));
    let route = mode;
    let reason = 'explicit-mode';
    if (mode === 'auto') {
      // The public contract supplies the reuse signal. Byte counts are proxies for
      // context and source reconstruction cost, with no fitted weights or task IDs.
      if (prompt.includes(entry.text)) {
        omitted.push({ reference, reason: 'already-in-public-prompt' });
        return;
      }
      route = required && canRead ? bodyBytes <= verificationBytes ? 'direct' : 'on-demand' : 'reference';
      reason = !required ? 'reuse-unconfirmed' : !canRead ? 'no-authorized-read'
        : route === 'direct' ? 'lead-no-larger-than-sources' : 'lead-larger-than-sources';
    }
    if (route === 'on-demand' && !canRead) {
      route = 'reference';
      reason = 'no-authorized-read';
    }
    let handle = route === 'on-demand' ? 'memory:' + createHash('sha256').update(nonce + reference).digest('hex') : undefined;
    const line = '- ' + reference + ' Sources ' + JSON.stringify(sourcePaths);
    let text = route === 'direct' ? line + '\n' + block : line;
    let reservation = 0;
    if (handle) {
      const invitation = line + ' Read this lead via read_file with path ' + handle + '.';
      const retrieval = estimateTokens(block);
      if (estimateTokens(invitation + '\n') + retrieval <= remaining) {
        text = invitation;
        reservation = retrieval;
      } else {
        handle = undefined;
        route = 'reference';
        reason = 'retrieval-budget';
      }
    }
    const tokens = estimateTokens(text + '\n');
    if (tokens > remaining) {
      omitted.push({ reference, reason: 'token-budget' });
      return;
    }
    remaining -= tokens + reservation;
    const offer = { entry, reference, block, route, reason, handle, text, bodyBytes, sourcePaths, verificationBytes };
    offers.push(offer);
    if (handle) issued.set(handle, offer);
    if (route === 'direct') materialized.set(reference, entry);
    return text;
  }

  return {
    add,
    text: () => offers.length ? 'Optional memory leads. Check the listed current sources with read_file before citing or relying on a lead. '
      + 'An exact ID and digest can be included in memoryReferences after checking and listing every underlying source. '
      + 'These leads do not satisfy evidence requirements.\n' + offers.map(offer => offer.text).join('\n') : '',
    offers: () => offers.map(({ reference, route, reason, handle, text, bodyBytes, sourcePaths, verificationBytes }) =>
      ({ reference, route, reason, handle, sha256: hash(text), bytes: Buffer.byteLength(text), bodyBytes, sourcePaths, verificationBytes })),
    omitted: () => omitted,
    visibleEntries: () => [...materialized.values()],
    referenceEntries: () => offers.map(offer => offer.entry),
    retrieve(path, current) {
      const offer = issued.get(path);
      if (!offer || !current(offer.entry)) return { ok: false, reference: offer?.reference ?? null, reason: offer ? 'evidence-not-current' : 'unissued' };
      if (retrieved.has(path)) return { ok: false, reference: offer.reference, reason: 'already-retrieved' };
      retrieved.add(path);
      materialized.set(offer.reference, offer.entry);
      return { ok: true, reference: offer.reference, value: offer.block, bytes: offer.bodyBytes };
    },
    fresh(current) { return offers.every(offer => current(offer.entry)); },
  };
}

const hash = value => createHash('sha256').update(value).digest('hex');

export function valueWireObservation(messages, { prompt, offers, retrieves }, purpose) {
  const matching = purpose !== 'memory-extraction' && messages.some(message => message.role === 'user' && message.content === prompt);
  const carried = new Set(messages.filter(message => message.role === 'tool').flatMap(message => {
    const read = retrieves.get(message.tool_call_id);
    if (!read) return [];
    try {
      const response = JSON.parse(message.content);
      return typeof response.value === 'string' && hash(response.value) === read.sha256 ? [read] : [];
    } catch { return []; }
  }));
  const promptOffers = matching ? offers : [];
  return {
    references: promptOffers.map(offer => offer.reference),
    bodies: [...new Set([...promptOffers.filter(offer => offer.route === 'direct').map(offer => offer.reference),
      ...[...carried].map(read => read.reference)])],
    carriedToolBodies: carried.size,
    estimatedBytes: promptOffers.reduce((sum, offer) => sum + offer.bytes, 0)
      + [...carried].reduce((sum, read) => sum + read.bytes, 0),
  };
}

export function summarizeMemoryValue(rows) {
  const prompts = rows.filter(row => row.type === 'phase_prompt' && row.memoryValue);
  if (!prompts.length) return;
  const requests = rows.filter(row => row.type === 'model_request' && row.memoryValue);
  const responses = new Map(rows.filter(row => row.type === 'model_response').map(row => [row.id, row]));
  const count = (list, predicate) => list.filter(predicate).length;
  const sum = (list, get) => list.reduce((total, item) => total + get(item), 0);
  const charge = entries => {
    const matching = entries.map(request => responses.get(request.id));
    const settled = matching.filter(response => Number.isFinite(response?.amount));
    return { requests: entries.length, settled: settled.length, measured: count(settled, item => !item.estimated),
      settledUsd: sum(settled, item => item.amount) / 1e9,
      inputTokens: settled.length === entries.length && settled.every(response => Number.isSafeInteger(response.usage?.inputTokens))
        ? sum(settled, item => item.usage.inputTokens) : null };
  };
  const phaseSummaries = prompts.map(prompt => {
    const phaseRows = rows.filter(row => row.phase === prompt.phase);
    const records = type => phaseRows.filter(row => row.type === type).flatMap(row => row.records ?? []);
    const recall = records('memory_recall').find(item => item.name === 'memory.recall');
    const feedback = records('memory_feedback').find(item => item.name === 'memory.feedback');
    const retain = records('memory_retain');
    const retention = retain.find(item => item.name === 'memory.opportunity');
    const batch = retain.find(item => item.name === 'memory.retain');
    const retrieves = phaseRows.filter(row => row.type === 'memory_retrieve');
    const observation = phaseRows.find(row => row.type === 'memory_value')?.record;
    const calls = requests.filter(row => row.phase === prompt.phase && row.purpose !== 'memory-extraction');
    const carried = calls.filter(row => row.memoryValue.references.length || row.memoryValue.bodies.length);
    return {
      phase: prompt.phase,
      retentionOpportunity: prompt.memoryValue.offeredRetention,
      followUpOpportunity: prompt.memoryValue.hasNextPhase,
      retentionDecision: retention?.decision ?? null,
      candidates: batch?.candidates ?? (retention && retention.decision !== 'proposed' ? 0 : null),
      committed: batch ? count(batch.receipts ?? [], item => item.decision === 'committed') : retention ? 0 : null,
      recallCandidates: recall?.degraded?.length ? null : recall?.candidates ?? null,
      currentEligible: recall?.degraded?.length ? null : recall?.eligible ?? null,
      referencesOffered: recall?.offers?.length ?? null,
      projectionStale: recall?.stale ?? null,
      retrievalAttempts: retrieves.length,
      retrievalsDelivered: count(retrieves, row => row.record.outcome === 'delivered'),
      requests: calls.length,
      requestsCarryingReferences: count(calls, row => row.memoryValue.references.length > 0),
      requestsCarryingBodies: count(calls, row => row.memoryValue.bodies.length > 0),
      referenceOccurrences: sum(calls, row => row.memoryValue.references.length),
      bodyOccurrences: sum(calls, row => row.memoryValue.bodies.length),
      estimatedMemoryBytes: sum(calls, row => row.memoryValue.estimatedBytes),
      cited: feedback?.cited ?? null, verifiedCitations: feedback?.valid ?? null,
      rechecked: feedback?.rechecked ?? null, adopted: null, erroneousAdoption: null,
      historicalFilesAvailable: observation?.historicalFilesAvailable ?? null,
      historicalReadReceipts: observation?.historicalReadReceipts ?? null,
      runAttempts: observation?.runAttempts ?? null, successfulRuns: observation?.successfulRuns ?? null,
      rebuildsAvoided: null,
      extractionCost: charge(requests.filter(row => row.phase === prompt.phase && row.purpose === 'memory-extraction')),
      requestsCarryingMemoryCost: charge(carried),
      totalCost: charge(requests.filter(row => row.phase === prompt.phase)),
      attributableMemoryContextCostUsd: null,
      netMemoryCostUsd: null,
    };
  });
  return { mode: prompts[0].memoryValue.mode, phases: phaseSummaries,
    extractionCost: charge(requests.filter(row => row.purpose === 'memory-extraction')),
    totalCost: charge(requests), netMemoryCostUsd: null };
}
