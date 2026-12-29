import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { digestOf, extractSystemBMemory, openSystemB } from '../../packages/memory/dist/index.js';
import { contentKey, ftsTerms, governText, redactSystemBText } from '../../packages/memory/dist/system-b/governance.js';

const estimate = text => Math.ceil(Buffer.byteLength(text) / 3);
const sourceRefs = sources => sources.map(source => {
  const ref = { ...source };
  delete ref.text;
  return ref;
});
export const scopeIdentity = (scope, binding) => JSON.stringify([scope, binding.principal, scope !== 'user' && binding.project,
  scope === 'session' && binding.session, scope === 'session' && binding.branch]);
const operation = (event, scope) => ({
  operation: event.id, requestId: event.id, actor: 'suite-host', scope,
});
const evidenceOf = (candidate, sources) => sourceRefs(sources.filter(item => candidate.evidenceIds?.includes(item.id)));
const eventBinding = (event, { principal, project, session, branch }) => ({
  principal: event.principal ?? principal,
  project: event.project ?? project,
  session: event.session ?? session,
  branch: event.branch ?? branch,
});

export const fullPolicy = Object.freeze({
  extract: true, dedup: true, conflict: true, sources: true, textGovernance: true, review: true, invalidate: true,
  rankConfidence: true, rankUsage: true, fragment: false, budgetScale: 1,
});

function draft(event, sources, corrects, extract) {
  const lines = extract ? sources.flatMap(source => source.text.split(/\r?\n/u)
    .map(line => /^\s*(?:Memory|记忆)\s*[:：]\s*(.+)$/u.exec(line)?.[1]).filter(Boolean))
    : sources.map(source => source.text);
  const selected = event.line === undefined || !extract ? lines : lines.slice(event.line, event.line + 1);
  return selected.map(text => ({
    text, type: event.type ?? 'method', confidence: event.confidence ?? 'inferred',
    sourceIds: event.cites ?? sources.map(source => source.id), evidenceIds: event.evidenceIds, corrects,
  }));
}

function outputOf(event, payload, messages, costs) {
  const text = JSON.stringify({ candidates: draft(event, payload.sources, payload.corrects, true) });
  costs.scriptedModelCalls++;
  costs.scriptedInputEstimatedTokens += estimate(messages.map(message => message.content.map(block => block.text).join('\n')).join('\n'));
  costs.scriptedOutputEstimatedTokens += estimate(text);
  return { finishReason: 'stop', text };
}

function renderBlock(entry) {
  const confidence = entry.type === 'hypothesis' ? 'hypothesis'
    : entry.confidence === 'fact' && entry.verification !== 'supported' ? 'unverified observation' : entry.confidence;
  return '- [' + entry.scope + '/' + entry.type + '; ' + confidence + '; ' + entry.verification + '] '
    + entry.text.replace(/\n/gu, '\n  ') + ' (sources: ' + entry.sources.map(source => source.id + '@' + source.version).join(', ') + ')';
}

function projectSimulation(entries, policy, query, budget) {
  const terms = ftsTerms(query?.slice(0, 4096) ?? '').slice(0, 64);
  const score = entry => {
    const hit = terms.some(term => ftsTerms([entry.text, ...entry.tags].join(' ')).includes(term));
    const recent = policy.rankUsage ? 0.5 / (1 + Math.max(0, Date.now() - entry.updatedAt) / 86_400_000) : 0;
    const usage = policy.rankUsage ? 0.3 * Math.log1p(entry.accesses) / Math.log1p(maxAccesses) : 0;
    const confidence = policy.rankConfidence ? 0.2 * ({ fact: 1, inferred: 0.6, experimental: 0.3 })[entry.confidence] : 0;
    return recent + usage + confidence + (hit ? 0.3 : 0);
  };
  const maxAccesses = entries.reduce((maximum, entry) => Math.max(maximum, entry.accesses), 1);
  const scores = new Map(entries.map(entry => [entry.id, score(entry)]));
  const ranked = [...entries].sort((a, b) => scores.get(b.id) - scores.get(a.id)
    || b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
  const result = { text: '', entries: [], omitted: [], estimatedTokens: 0, degraded: [] };
  const counts = new Map();
  const blocks = [];
  for (const entry of ranked) {
    const count = counts.get(entry.type) ?? 0;
    const block = renderBlock(entry);
    const tokens = estimate(block + '\n');
    let reason;
    if (['conflicted', 'refuted'].includes(entry.verification)) reason = 'verification-state';
    else if (count >= 20) reason = 'category-limit';
    else if (result.estimatedTokens + tokens > budget) reason = 'token-budget';
    if (reason) result.omitted.push({ id: entry.id, reason });
    else {
      result.entries.push({ ...entry });
      result.estimatedTokens += tokens;
      counts.set(entry.type, count + 1);
      blocks.push(block);
    }
  }
  result.text = blocks.join('\n');
  return result;
}

export function simulate(policy, costs) {
  let binding;
  const byScope = new Map();
  const index = scope => {
    const id = scopeIdentity(scope, binding);
    if (!byScope.has(id)) byScope.set(id, { entries: new Map(), receipts: [], pending: new Map(), retired: [] });
    return byScope.get(id);
  };
  const current = scopes => scopes.flatMap(scope => [...index(scope).entries.values()].filter(entry => entry.state === 'active'));
  const isRetired = (source, retired, fragment) => retired.some(item => item.source === source.id
    && (item.version === undefined || item.version === source.version)
    && (!item.changedFragments?.length || !fragment || item.changedFragments.includes(fragment)));
  const competing = (entries, candidate, previous) => candidate.evidenceIds?.length && [...entries.values()].some(entry =>
    entry.state === 'active' && entry.id !== previous?.id && entry.type === candidate.type
    && entry.evidenceIds.some(id => candidate.evidenceIds.includes(id)));
  const commit = (state, receipt, draft, supported = false) => {
    const { candidate, text, tags, previous, fragment } = draft;
    if (previous) {
      previous.state = 'superseded';
      previous.nextId = receipt.candidateId;
      previous.updatedAt = receipt.at;
    }
    const entry = {
      id: receipt.candidateId, scope: receipt.scope, text, tags, confidence: candidate.confidence, type: candidate.type,
      digest: digestOf(text), sources: receipt.sources, evidenceIds: candidate.evidenceIds ?? [], fragment, state: 'active',
      verification: supported && candidate.type !== 'hypothesis' && candidate.confidence === 'fact' ? 'supported' : 'unverified',
      createdAt: receipt.at, updatedAt: receipt.at, accesses: 0, previousId: previous?.id,
    };
    state.entries.set(entry.id, entry);
    return { ...receipt, decision: 'committed', reason: previous ? 'correction' : 'accepted', entryId: entry.id, digest: entry.digest };
  };
  const receiptOf = (event, scope, number) => ({
    ...operation({ ...event, id: number === undefined ? event.id : event.id + ':' + number }, scope),
    requestId: event.id, at: Date.now(),
    candidateId: digestOf(JSON.stringify([scopeIdentity(scope, binding), event.id, number])),
    sources: [], decision: 'rejected', reason: 'invalid-candidate',
  });
  const record = (event, scope, candidate, sources, number) => {
    const state = index(scope);
    const byId = new Map(sourceRefs(sources).map(source => [source.id, source]));
    const references = [...new Set([...candidate.sourceIds, ...candidate.evidenceIds ?? []])];
    const receipt = {
      ...receiptOf(event, scope, number),
      sources: references.map(id => byId.get(id) ?? { id, version: 'unknown' }),
    };
    const { text, tags, rejection } = policy.textGovernance ? governText(candidate) : { text: candidate.text.trim(), tags: [] };
    if (rejection) return { ...receipt, reason: rejection };
    if (policy.invalidate && receipt.sources.some(source => isRetired(source, state.retired, event.fragment))) {
      return { ...receipt, reason: 'retired-source-version' };
    }
    const previous = candidate.corrects && state.entries.get(candidate.corrects.id);
    if (candidate.corrects && (!previous || previous.digest !== candidate.corrects.digest
      || ['deleted', 'superseded'].includes(previous.state) || previous.type !== candidate.type)) {
      return { ...receipt, reason: 'correction-version-conflict' };
    }
    const duplicate = policy.dedup && [...state.entries.values()].find(entry =>
      entry.type === candidate.type && entry.state === 'active' && contentKey(entry.text) === contentKey(text));
    if (duplicate && duplicate.id !== previous?.id) {
      return { ...receipt, decision: 'duplicate', reason: 'same-content', entryId: duplicate.id, digest: duplicate.digest };
    }
    const conflict = policy.conflict && competing(state.entries, candidate, previous);
    const pending = { candidate, text, tags, previous, fragment: event.fragment };
    if (conflict || policy.review && candidate.type === 'finding' && candidate.confidence === 'fact') {
      state.pending.set(receipt.operation, pending);
      return { ...receipt, decision: 'pending', reason: conflict ? 'conflicting-evidence' : 'finding-requires-review' };
    }
    return commit(state, receipt, pending);
  };
  const write = (event, scope, sources, corrects) => {
    let candidates;
    if (!policy.invalidate) corrects = undefined;
    if (policy.extract) {
      const excerpts = sources.map(source => ({ ...source, text: policy.textGovernance ? redactSystemBText(source.text) : source.text }));
      const payload = { purpose: corrects ? 'correct' : 'remember', corrects, sources: excerpts };
      const modelOutput = outputOf(event, payload, [{ content: [{ text: JSON.stringify(payload) }] }], costs);
      candidates = JSON.parse(modelOutput.text).candidates;
    } else {
      candidates = draft(event, sources, corrects, false);
    }
    const sourceIds = new Set(sources.map(source => source.id));
    if (policy.sources && candidates.some(candidate => [...candidate.sourceIds, ...candidate.evidenceIds ?? []].some(id => !sourceIds.has(id)))) {
      return { status: 'invalid', receipts: [] };
    }
    const receipts = candidates.map((candidate, number) => record(event, scope, candidate, sources, number));
    index(scope).receipts.push(...receipts);
    return { status: receipts.length ? 'completed' : 'empty', receipts };
  };
  const review = (event, scope, target, evidence, supersedes) => {
    const state = index(scope);
    const pending = state.pending.get(target);
    const original = state.receipts.find(receipt => receipt.operation === target);
    const base = receiptOf(event, scope);
    if (!pending) return { ...base, reason: 'pending-review-unavailable' };
    const { candidate } = pending;
    const receipt = { ...base, sources: original.sources, reviewedOperation: target, checkId: event.id };
    if (event.decision === 'reject') {
      state.pending.delete(target);
      return { ...receipt, reason: 'pending-review-rejected' };
    }
    if (policy.invalidate && original.sources.some(ref => isRetired(ref, state.retired, pending.fragment))) {
      return { ...base, reason: 'retired-source-version' };
    }
    if (!candidate.evidenceIds?.length || evidence.length !== candidate.evidenceIds.length
      || !evidence.every(item => candidate.evidenceIds.includes(item.id)
        && original.sources.some(ref => ref.id === item.id && ref.version === item.version))) {
      return { ...base, reason: 'pending-review-evidence-conflict' };
    }
    const previous = supersedes ? state.entries.get(supersedes.id) : pending.previous;
    if (policy.conflict && competing(state.entries, candidate, previous)
      || supersedes && (!previous || previous.digest !== supersedes.digest || previous.type !== candidate.type
        || ['deleted', 'superseded'].includes(previous.state))) {
      return { ...base, reason: 'pending-review-version-conflict' };
    }
    const duplicate = policy.dedup && [...state.entries.values()].some(entry => entry.id !== previous?.id
      && entry.type === candidate.type && entry.state === 'active' && contentKey(entry.text) === contentKey(pending.text));
    if (duplicate) return { ...base, reason: 'pending-review-duplicate' };
    state.pending.delete(target);
    return commit(state, receipt, { ...pending, previous }, true);
  };
  return {
    open(next) { binding = next; },
    close() {},
    write,
    review(event, scope, target, evidence, supersedes) {
      const receipt = review(event, scope, target, evidence, supersedes);
      index(scope).receipts.push(receipt);
      return receipt;
    },
    retire(event, scope) {
      if (!policy.invalidate) return undefined;
      const state = index(scope);
      const retired = { ...event, changedFragments: policy.fragment ? event.changedFragments : undefined };
      state.retired.push(retired);
      const affected = [...state.entries.values()].filter(entry => entry.state === 'active'
        && entry.sources.some(source => isRetired(source, [retired], entry.fragment)));
      const receipt = {
        ...receiptOf(event, scope), decision: 'transitioned', reason: 'evidence-invalidated',
        affectedIds: affected.map(entry => entry.id),
        sources: affected.flatMap(entry => entry.sources.filter(source => isRetired(source, [retired], entry.fragment))),
      };
      for (const entry of affected) {
        entry.state = 'invalidated';
        entry.verification = 'needs-review';
        entry.updatedAt = receipt.at;
      }
      state.receipts.push(receipt);
      return receipt;
    },
    change(event, scope, target, evidence) {
      if (!policy.invalidate || !target) return undefined;
      const state = index(scope);
      const entry = state.entries.get(target.id);
      const base = receiptOf(event, scope);
      let receipt = { ...base, reason: event.kind === 'verify' ? 'verification-version-conflict' : 'transition-version-conflict' };
      if (entry?.digest === target.digest && entry.state === 'active') {
        if (event.kind === 'verify') {
          const refs = entry.sources.filter(source => entry.evidenceIds.includes(source.id)
            && evidence.some(item => item.id === source.id && item.version === source.version));
          if (!evidence.length || refs.length !== evidence.length
            || event.outcome === 'supported' && (refs.length !== entry.evidenceIds.length || entry.type === 'hypothesis' || entry.confidence !== 'fact')) {
            receipt = { ...base, reason: 'verification-evidence-conflict' };
          } else {
            entry.verification = event.outcome;
            receipt = { ...base, decision: 'transitioned', reason: 'verification:' + event.outcome,
              checkId: event.id, sources: refs, entryId: entry.id, digest: entry.digest };
          }
        } else {
          entry.state = event.state;
          if (event.state === 'invalidated') entry.verification = 'needs-review';
          receipt = { ...base, decision: 'transitioned', reason: entry.state, sources: entry.sources,
            entryId: entry.id, digest: entry.digest };
        }
        if (receipt.decision === 'transitioned') entry.updatedAt = receipt.at;
      }
      state.receipts.push(receipt);
      return receipt;
    },
    access(scopes, query, count) {
      const terms = ftsTerms(query);
      // 夹具访问查询命中少量条目。模拟计算词元命中，真实后端另走 SQLite FTS。
      const entries = current(scopes).filter(entry => terms.some(term => ftsTerms(entry.text).includes(term))).slice(0, 20);
      for (const entry of entries) entry.accesses += count;
      return entries.map(entry => entry.text);
    },
    project(scopes, query, budget) { return projectSimulation(current(scopes), policy, query, Math.floor(budget * policy.budgetScale)); },
    history(scope) {
      const state = index(scope);
      return { audit: state.receipts, entries: [...state.entries.values()], receiptIntegrity: null };
    },
  };
}

export function withoutMemory() {
  return {
    open() {},
    close() {},
    write() { return { status: 'disabled', receipts: [] }; },
    review() { return undefined; },
    retire() { return undefined; },
    change() { return undefined; },
    access() { return []; },
    project() { return { text: '', entries: [], omitted: [], estimatedTokens: 0, degraded: [] }; },
    history() { return { audit: [], entries: [], receiptIntegrity: null }; },
  };
}

export async function actualSystemB(costs) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rsh-suite-strategy-')));
  const projects = new Map();
  let store;
  return {
    async open(binding) {
      store?.close();
      store = undefined;
      if (!projects.has(binding.project)) {
        const project = join(root, 'project-' + projects.size);
        await mkdir(project);
        projects.set(binding.project, project);
      }
      store = await openSystemB({ ...binding, project: projects.get(binding.project), directory: join(root, 'memory') });
    },
    async close() {
      try { store?.close(); }
      finally { await rm(root, { recursive: true, force: true }); }
    },
    write(event, scope, sources, corrects) {
      return extractSystemBMemory({
        store,
        request: {
          id: event.id, scope, sources, corrects, purpose: corrects ? 'correct' : 'remember',
          instruction: 'Read the authorized source excerpts for durable memory.', deadline: Date.now() + 10_000,
        },
        model: {
          complete({ messages, tools }) {
            if (tools.length || messages.length !== 2 || messages[0].role !== 'system' || messages[1].role !== 'user') {
              throw new Error('Unexpected extraction worker boundary');
            }
            return outputOf(event, JSON.parse(messages[1].content[0].text), messages, costs);
          },
        },
      });
    },
    review(event, scope, target, evidence, supersedes) {
      return store.reviewPending({
        ...operation(event, scope), checkId: event.id, pendingOperation: target, decision: event.decision, evidence, supersedes,
      });
    },
    retire(event, scope) {
      return store.invalidateEvidence({
        ...operation(event, scope), evidenceId: event.source, version: event.version,
      });
    },
    change(event, scope, target, evidence) {
      if (!target) return undefined;
      const input = { ...operation(event, scope), id: target.id, expectedDigest: target.digest };
      return event.kind === 'verify' ? store.verify({ ...input, checkId: event.id, evidence, outcome: event.outcome })
        : store.transition({ ...input, state: event.state });
    },
    access(scopes, query, count) {
      let entries = [];
      for (let repetition = 0; repetition < count; repetition++) entries = store.search({ scopes, query }).entries;
      return entries.map(entry => entry.text);
    },
    project(scopes, query, budget) { return store.project({ scopes, query, budget }); },
    history(scope) {
      const audit = store.audit(scope);
      const ids = new Set(audit.filter(item => item.decision === 'committed').map(item => item.entryId));
      const entries = [...ids].map(id => store.get(scope, id)).filter(Boolean);
      const receiptIntegrity = audit.every(item => {
        const receipt = { ...item };
        delete receipt.pending;
        return JSON.stringify(store.receipt(scope, receipt.operation)) === JSON.stringify(receipt);
      });
      return { audit, entries, receiptIntegrity: receiptIntegrity && entries.length === ids.size };
    },
  };
}

export async function runOperations(spec, backend) {
  let binding = eventBinding(spec, { principal: 'local', project: 'project', session: 'session', branch: 'main' });
  const registry = new Map();
  const writes = new Map();
  const origins = new Map();
  const trace = [];
  const checkpoints = {};
  const select = (id, version) => {
    const source = registry.get(id)?.get(version);
    if (!source) throw new Error('Unknown fixture source ' + id + '@' + version);
    return source;
  };
  const resolveEntry = id => {
    if (!id) return undefined;
    const receipt = [...writes.get(id) ?? []].reverse().find(item => item.entryId && item.digest);
    if (!writes.has(id)) throw new Error('Unknown fixture entry target ' + id);
    return receipt && { id: receipt.entryId, digest: receipt.digest };
  };
  for (const source of spec.sources) {
    if (!registry.has(source.id)) registry.set(source.id, new Map());
    registry.get(source.id).set(source.version ?? 'v1', { ...source, version: source.version ?? 'v1' });
  }
  await backend.open(binding);
  const scopeOf = event => event.scope ?? spec.scope ?? 'project';
  const scopesOf = event => event.scopes ?? spec.scopes ?? [scopeOf(event)];
  for (const event of spec.events) {
    const scope = scopeOf(event);
    const identity = scopeIdentity(scope, binding);
    const record = { id: event.id, kind: event.kind, scope, binding: { ...binding } };
    const start = performance.now();
    if (event.kind === 'write') {
      const sources = event.sources.map(id => typeof id === 'string' ? select(id, event.version ?? 'v1') : select(id.id, id.version ?? 'v1'));
      const target = resolveEntry(event.corrects);
      record.result = event.corrects && !target
        ? { status: 'target-unavailable', receipts: [] } : await backend.write(event, scope, sources, target);
      record.sourceRefs = sourceRefs(sources);
      writes.set(event.id, record.result.receipts);
      origins.set(identity, { scope, binding });
    } else if (event.kind === 'review') {
      const pending = writes.get(event.target)?.find(item => item.decision === 'pending');
      const target = pending?.operation ?? event.target;
      const targetEvent = spec.events.find(item => item.id === event.target && item.kind === 'write');
      if (!targetEvent) throw new Error('Unknown fixture review target ' + event.target);
      const evidence = event.evidence ?? evidenceOf(targetEvent, pending?.sources ?? []);
      const receipt = backend.review(event, scope, target, evidence, resolveEntry(event.supersedes));
      record.result = receipt;
      writes.set(event.id, receipt ? [receipt] : []);
      origins.set(identity, { scope, binding });
    } else if (event.kind === 'retire') {
      record.result = backend.retire(event, scope);
      origins.set(identity, { scope, binding });
    } else if (event.kind === 'verify' || event.kind === 'transition') {
      record.result = backend.change(event, scope, resolveEntry(event.target), event.evidence ?? []);
      origins.set(identity, { scope, binding });
    } else if (event.kind === 'reopen') {
      binding = eventBinding(event, binding);
      record.reopenedAs = binding;
      await backend.open(binding);
    } else if (event.kind === 'access') {
      record.result = backend.access(scopesOf(event), event.query, event.count ?? 1);
    } else if (event.kind === 'pause') {
      await delay(event.milliseconds);
    } else if (event.kind === 'project') {
      checkpoints[event.id] = backend.project(scopesOf(event), event.query ?? spec.query, event.budget ?? spec.budget ?? 4000);
    } else {
      throw new Error('Unknown suite strategy event ' + event.kind);
    }
    trace.push({ ...record, elapsedMs: performance.now() - start });
  }
  const finalScope = scopesOf({});
  for (const scope of finalScope) origins.set(scopeIdentity(scope, binding), { scope, binding });
  const projectionStart = performance.now();
  const projection = backend.project(finalScope, spec.query, spec.budget ?? 4000);
  const projectionMs = performance.now() - projectionStart;
  const history = [];
  // 重新打开原作用域核对审计和状态。观察者投影已经记下，不访问其不可见的审计。
  for (const { scope, binding: origin } of origins.values()) {
    await backend.open(origin);
    history.push({ scope, binding: origin, ...backend.history(scope) });
  }
  return { trace, projection, checkpoints, history, projectionMs };
}
