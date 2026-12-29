import { lstatSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { digestOf, MemoryConflictError } from '../provider';
import { systemBSourceCurrent } from './fragments';
import { bindCandidate, contentKey, governText, redactSystemBText, validCandidate, validCorrection, validDigest, validId, validateSources } from './governance';
import { missing, storageDirectory, SystemBRepository } from './repository';
import type { EntryMatch, StoredEntry } from './repository';
import type {
  SystemBAuditRecord, SystemBCandidate, SystemBEntry, SystemBEvidenceInvalidation, SystemBEvidenceRefresh, SystemBFeedback, SystemBOptions, SystemBPendingReview, SystemBProjection,
  SystemBReceipt, SystemBRecord, SystemBReconciliation, SystemBScope, SystemBSourceRef, SystemBTransition,
  SystemBVerificationCheck,
} from './types';

type Operation = Pick<SystemBRecord, 'operation' | 'requestId' | 'actor' | 'scope' | 'signal'>;
type OpenScope = { identity: string; repository?: SystemBRepository; recovery?: SystemBReconciliation };
type ScopeSelection = { scopes: readonly SystemBScope[] };
type Draft = { candidate: SystemBCandidate; rejection?: string };
const hiddenVerification = new Set<SystemBEntry['verification']>(['conflicted', 'refuted', 'needs-review']);

function receiptOf(audit: SystemBAuditRecord): SystemBReceipt {
  const receipt = { ...audit };
  delete receipt.pending;
  return receipt;
}

function collision(a: string, b: string): boolean {
  const distance = relative(a, b);
  return !distance || distance !== '..' && !distance.startsWith('../') && !distance.startsWith('..\\') && !isAbsolute(distance);
}

/** Verify the storage root without creating it, including every existing ancestor. */
export function resolveSystemBDirectory(directory: string, project?: string): string {
  if (typeof directory !== 'string' || !directory.trim()) throw new Error('Invalid System B directory');
  const absolute = resolve(directory);
  const workspace = project === undefined ? undefined : storageDirectory(project, false);
  if (workspace && (collision(absolute, workspace) || collision(workspace, absolute))) {
    throw new Error('System B storage cannot contain or be contained in the project directory');
  }
  let existing = absolute;
  for (;;) {
    try { lstatSync(existing); }
    catch (error) {
      if (!missing(error) || dirname(existing) === existing) throw error;
      existing = dirname(existing);
      continue;
    }
    storageDirectory(existing, false);
    return absolute;
  }
}

function projectionBlock(entry: SystemBEntry, references?: boolean): string {
  const confidence = entry.type === 'hypothesis' ? 'hypothesis'
    : entry.confidence === 'fact' && entry.verification !== 'supported' ? 'unverified observation'
      : entry.confidence;
  const sources = entry.sources.map(source => {
    const fragment = source.fragment;
    return fragment ? fragment.documentId + '@' + fragment.documentVersion + ' ' + JSON.stringify(fragment.locator)
      : source.id + '@' + source.version;
  }).join(', ');
  return '- [' + entry.scope + '/' + entry.type + '; ' + confidence + '; ' + entry.verification + '] '
    + entry.text.replace(/\n/gu, '\n  ') + ' (sources: ' + sources + ')'
    + (entry.conditions?.length ? ' (conditions: ' + JSON.stringify(entry.conditions) + ')' : '')
    + (references ? ' (memory reference: ' + entry.id + '@' + entry.digest + ')' : '');
}

function claimKey(text: string, candidate: Pick<SystemBCandidate, 'conditions' | 'upstream'>, sources: SystemBSourceRef[]): string {
  const key = contentKey(text);
  const fragments = sources.flatMap(source => source.fragment ? [[source.id, source.fragment.digest]] : []);
  if (!fragments.length && !candidate.conditions?.length && !candidate.upstream?.length) return key;
  return digestOf(JSON.stringify([key, [...candidate.conditions ?? []].sort(),
    (candidate.upstream ?? []).map(ref => [ref.id, ref.digest]).sort(), fragments.sort(),
    sources.filter(source => !source.fragment).map(source => [source.id, source.version]).sort()]));
}

function estimatedTokens(text: string): number {
  // UTF-8 byte estimate keeps the approximation conservative for Han text.
  return Math.ceil(Buffer.byteLength(text) / 3);
}

export async function openSystemB(options: SystemBOptions): Promise<SystemBStore> {
  return new SystemBStore(options);
}

export class SystemBStore {
  readonly id = 'system-b';
  readonly capabilities = Object.freeze(['record', 'search', 'reconcile', 'projection', 'audit', 'verification'] as const);
  readonly binding: Readonly<SystemBOptions>;
  readonly #scopes = new Map<SystemBScope, OpenScope>();
  #closed = false;

  constructor(options: SystemBOptions) {
    if (redactSystemBText(options.directory) !== options.directory
      || options.project !== undefined && redactSystemBText(options.project) !== options.project
      || !validId(options.principal) || options.session !== undefined && !validId(options.session)
      || options.branch !== undefined && (!validId(options.branch) || options.session === undefined)) {
      throw new Error('Invalid System B principal, session or branch');
    }
    const project = options.project === undefined ? undefined : storageDirectory(options.project, false);
    const directory = storageDirectory(resolveSystemBDirectory(options.directory, project), true);
    this.binding = Object.freeze({ directory, principal: options.principal, project, session: options.session, branch: options.branch });
    // 作用域身份由宿主的主体、项目和会话绑定生成，调用只可选择已建立的作用域。
    this.#scopes.set('user', { identity: JSON.stringify([this.id, 'user', options.principal]) });
    if (project) this.#scopes.set('project', { identity: JSON.stringify([this.id, 'project', options.principal, project]) });
    if (options.session) this.#scopes.set('session', {
      identity: JSON.stringify([this.id, 'session', options.principal, project, options.session, options.branch]),
    });
  }

  #scope(scope: SystemBScope): OpenScope {
    if (this.#closed) throw new Error('System B store is closed');
    const selected = this.#scopes.get(scope);
    if (!selected) throw new Error('System B scope is not authorized by this binding');
    return selected;
  }

  authorizeScope(scope: SystemBScope): void { this.#scope(scope); }

  #repository(scope: SystemBScope): SystemBRepository {
    const selected = this.#scope(scope);
    if (!selected.repository) {
      const repository = new SystemBRepository(this.binding.directory, selected.identity);
      try {
        selected.recovery = repository.reconcile();
        selected.repository = repository;
      } catch (error) {
        repository.close();
        throw error;
      }
    }
    return selected.repository;
  }

  close(): void {
    for (const scope of this.#scopes.values()) scope.repository?.close();
    this.#closed = true;
  }

  receipt(scope: SystemBScope, operation: string): SystemBReceipt | undefined {
    const result = this.#repository(scope).receipt(operation);
    return result && receiptOf(result.audit);
  }

  audit(scope: SystemBScope): SystemBAuditRecord[] {
    return this.#repository(scope).audit();
  }

  get(scope: SystemBScope, id: string): SystemBEntry | undefined {
    const repository = this.#repository(scope);
    const entry = repository.metadata(id);
    return entry && repository.read(entry);
  }

  reconcile(scope: SystemBScope): SystemBReconciliation {
    const repository = this.#repository(scope);
    const selected = this.#scope(scope);
    const result = repository.reconcile();
    result.repairedOrphans = [...new Set([...(selected.recovery?.repairedOrphans ?? []), ...result.repairedOrphans])];
    selected.recovery = { ...result, repairedOrphans: [] };
    return result;
  }

  #write(input: Operation, fingerprint: string, write: (repository: SystemBRepository, base: SystemBReceipt) => SystemBAuditRecord): SystemBReceipt {
    if (!validId(input.operation) || !validId(input.actor) || !validId(input.requestId)) {
      throw new Error('Invalid System B operation, request or actor identity');
    }
    input.signal?.throwIfAborted();
    const repository = this.#repository(input.scope);
    const { identity } = this.#scope(input.scope);
    return repository.transaction(() => {
      input.signal?.throwIfAborted();
      // 同一操作 ID 与同一载荷重复提交时返回已有回执，载荷不同则拒绝重用。
      const existing = repository.receipt(input.operation);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new MemoryConflictError('System B operation is already bound to another payload');
        return receiptOf(existing.audit);
      }
      const base: SystemBReceipt = {
        operation: input.operation, requestId: input.requestId, actor: input.actor,
        scope: input.scope, sources: [], at: Date.now(), candidateId: digestOf(JSON.stringify([identity, input.operation])),
        decision: 'rejected', reason: 'invalid-candidate',
      };
      const result = write(repository, base);
      input.signal?.throwIfAborted();
      if (result.decision === 'committed' || result.decision === 'transitioned') repository.clearProjection();
      repository.append(fingerprint, result);
      return receiptOf(result);
    });
  }

  record(input: SystemBRecord): SystemBReceipt {
    return this.#record(input);
  }

  #record(input: SystemBRecord, prepared?: Draft): SystemBReceipt {
    const byId = validateSources(input.sources, this.binding);
    const candidate = input.candidate;
    const fingerprint = digestOf(JSON.stringify([
      'record', input.requestId, input.actor, candidate, [...byId.values()].map(source => [source.id, source.version,
        source.session, source.branch, source.task, source.tool, digestOf(source.text), ...(source.fragment ? [source.fragment] : [])]),
      prepared?.rejection,
    ]));
    return this.#write(input, fingerprint, (repository, base) => {
      if (!validCandidate(candidate)) return base;
      let sources: SystemBSourceRef[];
      try { sources = bindCandidate(candidate, byId); }
      catch { return { ...base, reason: 'unauthorized-source' }; }
      const governed = governText(candidate);
      const audit = { ...base, sources, ...(candidate.upstream?.length && { upstream: [...candidate.upstream] }) };
      const rejection = governed.rejection ?? prepared?.rejection;
      if (rejection) return { ...audit, reason: rejection };
      if (sources.some(source => repository.isReferenceRetired(source))) {
        return { ...audit, reason: 'retired-source-version' };
      }
      if (!repository.validDependencies(candidate.upstream, candidate.corrects?.id)) {
        return { ...audit, reason: 'invalid-upstream-dependency' };
      }
      const governedCandidate = { ...candidate, conditions: governed.conditions };
      const key = claimKey(governed.text, governedCandidate, sources);
      const previous = candidate.corrects && repository.metadata(candidate.corrects.id);
      if (candidate.corrects && (!previous || previous.digest !== candidate.corrects.digest
        || previous.state === 'deleted' || previous.state === 'superseded' || previous.type !== candidate.type)) {
        return { ...audit, reason: 'correction-version-conflict' };
      }
      const duplicate = repository.duplicate(candidate.type, key);
      if (duplicate && (!previous || duplicate.id !== previous.id)) {
        try { repository.read(duplicate); }
        catch { return { ...audit, reason: 'duplicate-requires-reconciliation' }; }
        return { ...audit, decision: 'duplicate', reason: 'same-content', entryId: duplicate.id, digest: duplicate.digest };
      }
      // 同类活动条目的证据冲突或事实性发现进入待审流程，暂不参与检索。
      const candidateIds = new Set(sources.map(source => source.id));
      const competing = candidate.evidenceIds?.length && repository.allMetadata().some(entry =>
        entry.state === 'active' && entry.type === candidate.type && entry.id !== previous?.id
        && entry.evidenceIds.some(id => candidateIds.has(id) && candidate.evidenceIds?.includes(id)));
      if (competing || candidate.type === 'finding' && candidate.confidence === 'fact') {
        return {
          ...audit, decision: 'pending', reason: competing ? 'conflicting-evidence' : 'finding-requires-review',
          pending: { text: governed.text, tags: governed.tags, type: candidate.type, confidence: candidate.confidence,
            evidenceIds: candidate.evidenceIds, corrects: candidate.corrects,
            conditions: governed.conditions, upstream: candidate.upstream },
        };
      }
      return this.#publishCandidate(repository, audit, governedCandidate, governed.text, governed.tags, previous);
    });
  }

  #publishCandidate(repository: SystemBRepository, audit: SystemBReceipt,
    candidate: Pick<SystemBCandidate, 'type' | 'confidence' | 'evidenceIds' | 'conditions' | 'upstream'>,
    text: string, tags: string[], previous?: StoredEntry, verification: SystemBEntry['verification'] = 'unverified'): SystemBReceipt {
    let affectedIds: string[] | undefined;
    if (previous) {
      try { repository.read(previous); }
      catch { return { ...audit, reason: 'correction-requires-reconciliation' }; }
      const archive = { ...previous, state: 'superseded' as const, updatedAt: audit.at, nextId: audit.candidateId };
      repository.update(archive);
      repository.index(archive);
      affectedIds = this.#invalidateDependents(repository, [archive.id], audit.at);
    }
    const entry = repository.put({
      id: audit.candidateId, scope: audit.scope, type: candidate.type, confidence: candidate.confidence,
      verification, state: 'active', tags, sources: audit.sources,
      evidenceIds: [...candidate.evidenceIds ?? []], createdAt: audit.at, updatedAt: audit.at,
      previousId: previous?.id, accesses: 0, key: claimKey(text, candidate, audit.sources),
      ...(candidate.conditions?.length && { conditions: [...candidate.conditions] }),
      ...(candidate.upstream?.length && { upstream: [...candidate.upstream] }),
    }, text);
    repository.index(entry, text);
    return { ...audit, decision: 'committed', reason: previous ? 'correction' : 'accepted', entryId: entry.id, digest: entry.digest,
      ...(affectedIds?.length && { affectedIds }) };
  }

  #invalidateDependents(repository: SystemBRepository, roots: readonly string[], at: number): string[] {
    if (!roots.length) return [];
    const downstream = new Map<string, StoredEntry[]>();
    for (const entry of repository.allMetadata()) {
      if (entry.state !== 'active') continue;
      for (const upstream of entry.upstream ?? []) {
        const siblings = downstream.get(upstream.id) ?? [];
        siblings.push(entry);
        downstream.set(upstream.id, siblings);
      }
    }
    const seen = new Set(roots);
    const affected: string[] = [];
    const queue = [...roots];
    for (let index = 0; index < queue.length; index++) {
      for (const entry of downstream.get(queue[index]) ?? []) {
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
        queue.push(entry.id);
        affected.push(entry.id);
        const revised = { ...entry, state: 'invalidated' as const, verification: 'needs-review' as const, updatedAt: at };
        repository.update(revised);
        repository.index(revised);
      }
    }
    return affected;
  }

  reviewPending(input: SystemBPendingReview): SystemBReceipt {
    if (!validId(input.pendingOperation) || !validId(input.checkId) || !['approve', 'reject'].includes(input.decision)
      || input.supersedes !== undefined && !validCorrection(input.supersedes)
      || input.evidence !== undefined && !input.evidence.every(item => item && validId(item.id) && validId(item.version))) {
      throw new Error('Invalid System B pending review');
    }
    const fingerprint = digestOf(JSON.stringify(['review', input.requestId, input.actor, input.pendingOperation,
      input.checkId, input.decision, input.evidence, input.supersedes]));
    return this.#write(input, fingerprint, (repository, base) => {
      const saved = repository.receipt(input.pendingOperation)?.audit;
      const audit = { ...base, checkId: input.checkId, reviewedOperation: input.pendingOperation };
      if (!saved?.pending || repository.hasReview(input.pendingOperation)) {
        return { ...base, reason: 'pending-review-unavailable' };
      }
      const candidate = saved.pending;
      if (input.decision === 'reject') return { ...audit, sources: saved.sources, reason: 'pending-review-rejected' };
      if (saved.sources.some(source => repository.isReferenceRetired(source))) {
        return { ...base, reason: 'retired-source-version' };
      }
      const evidence = new Map(input.evidence?.map(item => [item.id, item.version]));
      const sources = saved.sources.filter(source => candidate.evidenceIds?.includes(source.id) && evidence.get(source.id) === source.version);
      if (!candidate.evidenceIds?.length || sources.length !== candidate.evidenceIds.length
        || sources.length !== input.evidence?.length) {
        return { ...base, reason: 'pending-review-evidence-conflict' };
      }
      const target = input.supersedes ?? candidate.corrects;
      if (!repository.validDependencies(candidate.upstream, target?.id)) {
        return { ...base, reason: 'invalid-upstream-dependency' };
      }
      const previous = target && repository.metadata(target.id);
      const conflict = repository.allMetadata().some(entry => entry.id !== previous?.id && entry.state === 'active'
        && entry.type === candidate.type && entry.evidenceIds.some(id => evidence.has(id)));
      if (conflict || target && (!previous || previous.digest !== target.digest || previous.type !== candidate.type
        || previous.state === 'deleted' || previous.state === 'superseded')) {
        return { ...base, reason: 'pending-review-version-conflict' };
      }
      const duplicate = repository.duplicate(candidate.type, claimKey(candidate.text, candidate, saved.sources));
      if (duplicate && duplicate.id !== previous?.id) return { ...base, reason: 'pending-review-duplicate' };
      const verification = candidate.type !== 'hypothesis' && candidate.confidence === 'fact'
        && candidate.upstream?.every(ref => repository.metadata(ref.id)?.verification === 'supported') !== false
        ? 'supported' : 'unverified';
      return this.#publishCandidate(repository, { ...audit, sources: saved.sources, ...(saved.upstream && { upstream: saved.upstream }) }, candidate, candidate.text,
        [...candidate.tags ?? []], previous, verification);
    });
  }

  transition(input: SystemBTransition): SystemBReceipt {
    const fingerprint = digestOf(JSON.stringify(['transition', input.requestId, input.actor, input.id, input.expectedDigest, input.state]));
    return this.#write(input, fingerprint, (repository, base) => {
      const previous = repository.metadata(input.id);
      if (!previous || previous.digest !== input.expectedDigest || previous.state === 'deleted'
        || previous.state === 'superseded' || !['disabled', 'invalidated', 'deleted'].includes(input.state)) {
        return { ...base, reason: 'transition-version-conflict' };
      }
      const verification = input.state === 'invalidated' ? 'needs-review' : previous.verification;
      const entry = { ...previous, state: input.state, verification, updatedAt: base.at } satisfies StoredEntry;
      repository.update(entry);
      repository.index(entry);
      const affectedIds = this.#invalidateDependents(repository, [entry.id], base.at);
      return { ...base, sources: entry.sources, decision: 'transitioned', reason: entry.state, entryId: entry.id, digest: entry.digest,
        ...(affectedIds.length && { affectedIds }) };
    });
  }

  invalidateEvidence(input: SystemBEvidenceInvalidation): SystemBReceipt {
    if (!validId(input.evidenceId) || input.version !== undefined && !validId(input.version)) {
      throw new Error('Invalid System B evidence identity');
    }
    const fingerprint = digestOf(JSON.stringify(['evidence-invalidated', input.requestId, input.actor, input.evidenceId, input.version]));
    return this.#write(input, fingerprint, (repository, base) => {
      repository.retireSource(input.evidenceId, input.version);
      return this.#invalidateEntries(repository, base);
    });
  }

  refreshEvidence(input: SystemBEvidenceRefresh): SystemBReceipt {
    const { document, replacement } = input;
    const granularity = input.granularity ?? 'fragment';
    if (!document || !validId(document.id) || !validDigest(document.version)
      || replacement !== undefined && typeof replacement !== 'string' || !['file', 'fragment'].includes(granularity)) {
      throw new Error('Invalid System B evidence snapshot');
    }
    const replacementVersion = replacement === undefined ? undefined : digestOf(replacement);
    const fingerprint = digestOf(JSON.stringify(['evidence-refresh', input.requestId, input.actor, document.id,
      document.version, replacementVersion, granularity]));
    return this.#write(input, fingerprint, (repository, base) => {
      if (document.version === replacementVersion) return { ...base, decision: 'observed', reason: 'same-document' };
      const exceptions = new Set<string>();
      const examined = new Set<string>();
      let hasEligibleFragment = false;
      for (const record of repository.audit()) {
        if (!['committed', 'pending', 'duplicate'].includes(record.decision)) continue;
        for (const source of record.sources) {
          const fragment = source.fragment;
          if (!fragment || fragment.documentId !== document.id || fragment.documentVersion !== document.version) continue;
          const key = source.id + '@' + source.version;
          if (examined.has(key)) continue;
          examined.add(key);
          if (repository.isReferenceRetired(source)) continue;
          hasEligibleFragment = true;
          if (systemBSourceCurrent(source, replacement, granularity === 'file')) exceptions.add(key);
        }
      }
      if (!hasEligibleFragment && repository.isReferenceRetired({ id: document.id, version: document.version })) {
        return { ...base, decision: 'observed', reason: 'document-already-retired' };
      }
      repository.refreshDocument(document.id, document.version, [...exceptions]);
      const result = this.#invalidateEntries(repository, base);
      const retainedIds = repository.allMetadata().filter(entry => entry.state === 'active' && entry.sources.some(source =>
        source.fragment?.documentId === document.id && source.fragment.documentVersion === document.version
          && exceptions.has(source.id + '@' + source.version))).map(entry => entry.id);
      return { ...result, retainedIds };
    });
  }

  #invalidateEntries(repository: SystemBRepository, base: SystemBReceipt): SystemBReceipt {
    const sources: SystemBSourceRef[] = [];
    const affectedIds: string[] = [];
    for (const entry of repository.allMetadata()) {
      if (entry.state !== 'active') continue;
      const source = entry.sources.find(ref => repository.isReferenceRetired(ref));
      if (!source) continue;
      const revised = { ...entry, state: 'invalidated' as const, verification: 'needs-review' as const, updatedAt: base.at };
      repository.update(revised);
      repository.index(revised);
      sources.push(source);
      affectedIds.push(entry.id);
    }
    affectedIds.push(...this.#invalidateDependents(repository, affectedIds, base.at));
    return { ...base, decision: 'transitioned', reason: 'evidence-invalidated', sources, affectedIds };
  }

  recordFeedback(input: SystemBFeedback): SystemBReceipt {
    if (!Array.isArray(input.items) || input.items.length > 512 || !input.items.every(item => item && validDigest(item.id)
      && validDigest(item.digest) && ['projected', 'cited', 'rechecked'].includes(item.activity)
      && ['observed', 'current', 'stale', 'unverified', 'unknown'].includes(item.outcome))) {
      throw new Error('Invalid System B feedback');
    }
    const items = input.items.map(({ activity, id, digest, outcome }) => ({ activity, id, digest, outcome }));
    const fingerprint = digestOf(JSON.stringify(['feedback', input.requestId, input.actor, items]));
    return this.#write(input, fingerprint, (repository, base) => ({
      ...base, decision: 'observed', reason: 'feedback',
      feedback: items.map(item => {
        const meta = repository.metadata(item.id);
        if (!meta || meta.digest !== item.digest) return { ...item, outcome: 'unknown' };
        if (item.outcome === 'current' && (meta.state !== 'active' || hiddenVerification.has(meta.verification)
          || meta.sources.some(source => repository.isReferenceRetired(source)) || !repository.validDependencies(meta.upstream, meta.id))) {
          return { ...item, outcome: 'stale' };
        }
        return item;
      }),
    }));
  }

  verify(input: SystemBVerificationCheck): SystemBReceipt {
    if (!validId(input.checkId) || !Array.isArray(input.evidence) || input.evidence.length === 0
      || !input.evidence.every(item => item && validId(item.id) && validId(item.version))
      || !['supported', 'conflicted', 'refuted'].includes(input.outcome)) {
      throw new Error('Invalid System B verification check');
    }
    const fingerprint = digestOf(JSON.stringify(['verify', input.requestId, input.actor, input.id, input.expectedDigest,
      input.checkId, input.evidence, input.outcome]));
    return this.#write(input, fingerprint, (repository, base) => {
      const entry = repository.metadata(input.id);
      if (!entry || entry.digest !== input.expectedDigest || entry.state !== 'active') {
        return { ...base, reason: 'verification-version-conflict' };
      }
      if (entry.sources.some(source => repository.isReferenceRetired(source))) {
        return { ...base, reason: 'retired-source-version' };
      }
      if (!repository.validDependencies(entry.upstream, entry.id)) return { ...base, reason: 'invalid-upstream-dependency' };
      const evidence = new Map(input.evidence.map(item => [item.id, item.version]));
      const sources = entry.sources.filter(source => entry.evidenceIds.includes(source.id) && evidence.get(source.id) === source.version);
      if (sources.length !== input.evidence.length || input.outcome === 'supported'
        && (sources.length !== entry.evidenceIds.length || entry.type === 'hypothesis' || entry.confidence !== 'fact'
          || entry.upstream?.some(ref => repository.metadata(ref.id)?.verification !== 'supported'))) {
        return { ...base, reason: 'verification-evidence-conflict' };
      }
      repository.update({ ...entry, verification: input.outcome, updatedAt: base.at });
      const affectedIds = input.outcome === 'supported' ? [] : this.#invalidateDependents(repository, [entry.id], base.at);
      return { ...base, decision: 'transitioned', reason: 'verification:' + input.outcome, checkId: input.checkId,
        sources, entryId: entry.id, digest: entry.digest, ...(affectedIds.length && { affectedIds }) };
    });
  }

  recoverExtraction(scope: SystemBScope, requestId: string, fingerprint: string): Draft[] | undefined {
    if (!validId(requestId) || !/^[a-f0-9]{64}$/u.test(fingerprint)) throw new Error('Invalid extraction identity');
    const saved = this.#repository(scope).extraction(requestId);
    if (!saved) return;
    if (saved.fingerprint !== fingerprint) throw new MemoryConflictError('System B extraction request is already bound to another payload');
    return JSON.parse(saved.plan);
  }

  stageExtraction(scope: SystemBScope, requestId: string, fingerprint: string, candidates: readonly SystemBCandidate[],
    signal: AbortSignal): Draft[] {
    const repository = this.#repository(scope);
    return repository.transaction(() => {
      signal.throwIfAborted();
      const saved = this.recoverExtraction(scope, requestId, fingerprint);
      if (saved) return saved;
      if (!candidates.every(validCandidate)) throw new Error('Invalid extraction candidates');
      const plan = candidates.map(candidate => {
        const governed = governText(candidate);
        return { candidate: { ...candidate, text: governed.rejection ? '[withheld]' : governed.text, tags: governed.tags,
          conditions: governed.conditions },
          rejection: governed.rejection };
      });
      repository.stageExtraction(requestId, fingerprint, JSON.stringify(plan));
      return plan;
    });
  }

  deliverExtraction(input: Omit<SystemBRecord, 'candidate'>, draft: Draft): SystemBReceipt {
    return this.#record({ ...input, candidate: draft.candidate }, draft);
  }

  #find(scopes: readonly SystemBScope[], query?: string): { matches: EntryMatch[]; degraded: string[] } {
    const matched: EntryMatch[] = [];
    const degraded: string[] = [];
    const unique = [...new Set(scopes)];
    for (const scope of unique) this.#scope(scope);
    for (const scope of unique) {
      try {
        const repository = this.#repository(scope);
        const issues: string[] = [];
        matched.push(...repository.find(query, issues));
        const persistent = this.#scope(scope).recovery?.degraded.filter(issue => issue !== 'fts-unavailable') ?? [];
        degraded.push(...new Set([...persistent, ...issues].map(issue => scope + ':' + issue)));
      } catch { degraded.push(scope + ':unavailable'); }
    }
    return { matches: matched, degraded };
  }

  search(input: ScopeSelection & { query: string; limit?: number }): { entries: SystemBEntry[]; degraded: string[] } {
    const { matches, degraded } = this.#find(input.scopes, input.query.slice(0, 4096));
    const limit = input.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid System B search limit');
    const entries = matches.filter(({ entry }) => !hiddenVerification.has(entry.verification))
      .sort((a, b) => a.rank - b.rank || b.entry.updatedAt - a.entry.updatedAt
      || b.entry.id.localeCompare(a.entry.id)).slice(0, Math.min(limit, 100)).map(match => match.entry);
    for (const entry of entries) {
      try { this.#repository(entry.scope).access(entry.id); entry.accesses++; }
      catch { degraded.push(entry.scope + ':access-count'); }
    }
    return { entries, degraded: [...new Set(degraded)] };
  }

  project(input: ScopeSelection & { query?: string; budget?: number; references?: boolean }): SystemBProjection {
    const budget = input.budget ?? 4000;
    if (!Number.isSafeInteger(budget) || budget < 0) throw new Error('Invalid System B projection budget');
    const base = this.#find(input.scopes);
    const relevant = input.query ? this.#find(input.scopes, input.query.slice(0, 4096)) : undefined;
    const matchIds = new Set(relevant?.matches.map(match => match.entry.id));
    const now = Date.now();
    // 验证状态先决定参与排序的集合，停用内容不影响活动条目的得分。
    const rejected = new Set(base.matches.filter(({ entry }) => hiddenVerification.has(entry.verification)));
    base.matches = base.matches.filter(match => !rejected.has(match));
    const maxAccesses = base.matches.reduce((maximum, match) => Math.max(maximum, match.entry.accesses), 1);
    const score = ({ entry }: EntryMatch): number => {
      const recent = 1 / (1 + Math.max(0, now - entry.updatedAt) / 86_400_000);
      const access = Math.log1p(entry.accesses) / Math.log1p(maxAccesses);
      const confidence = entry.confidence === 'fact' ? 1 : entry.confidence === 'inferred' ? 0.6 : 0.3;
      return 0.5 * recent + 0.3 * access + 0.2 * confidence + (matchIds.has(entry.id) ? 0.3 : 0);
    };
    const sorted = base.matches.sort((a, b) => score(b) - score(a) || b.entry.updatedAt - a.entry.updatedAt || b.entry.id.localeCompare(a.entry.id));
    const result: SystemBProjection = { text: '', entries: [],
      omitted: [...rejected].map(({ entry }) => ({ id: entry.id, reason: 'verification-state' })), estimatedTokens: 0,
      degraded: [...new Set([...base.degraded, ...relevant?.degraded ?? []])] };
    const blocks: string[] = [];
    const counts = new Map<string, number>();
    for (const { entry } of sorted) {
      const count = counts.get(entry.type) ?? 0;
      const block = projectionBlock(entry, input.references);
      const tokens = estimatedTokens(block + '\n');
      if (count >= 20) result.omitted.push({ id: entry.id, reason: 'category-limit' });
      else if (result.estimatedTokens + tokens > budget) result.omitted.push({ id: entry.id, reason: 'token-budget' });
      else {
        counts.set(entry.type, count + 1);
        result.entries.push(entry);
        result.estimatedTokens += tokens;
        blocks.push(block);
      }
    }
    result.text = blocks.join('\n');
    return result;
  }

  materialize(scope: SystemBScope, budget?: number): SystemBProjection {
    const repository = this.#repository(scope);
    return repository.transaction(() => {
      const result = this.project({ scopes: [scope], budget });
      repository.project('# System B memory\n\n' + result.text + '\n');
      return result;
    });
  }
}
