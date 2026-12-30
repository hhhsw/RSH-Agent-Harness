import { lstatSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { digestOf, MemoryConflictError } from '../provider';
import { evidenceCandidate, recheckFragmentLocation, ruleMatchesSource, validateEvidenceGrant } from './evidence';
import { coverageDocument, coverageDocuments, validCoverageContext } from './evidence-coverage';
import type { CoverageAudit } from './evidence-coverage';
import { systemBSourceCurrent } from './fragments';
import { bindCandidate, contentKey, ftsTerms, governText, redactSystemBText, validCandidate, validCorrection, validDigest, validId, validUpstream, validateSources } from './governance';
import { missing, storageDirectory, SystemBRepository } from './repository';
import { normalizeResearchValue, researchComparability, researchConcepts, researchKey, validResearch } from './research';
import type { EntryMatch, StoredEntry } from './repository';
import type {
  SystemBAuditRecord, SystemBCandidate, SystemBEntry, SystemBEntryRef, SystemBEvidenceInvalidation, SystemBEvidenceRefresh, SystemBFeedback, SystemBOptions, SystemBPendingReview, SystemBProjection,
  SystemBEvidenceAction, SystemBEvidenceCoverageContext, SystemBEvidenceCoverageDocument, SystemBEvidenceCoverageItem,
  SystemBEvidenceGrant, SystemBEvidenceOffer, SystemBEvidencePolicy, SystemBEvidenceRecord, SystemBExtractionReason,
  SystemBReceipt, SystemBRecord, SystemBReconciliation, SystemBResearchConditions, SystemBScope, SystemBSource, SystemBSourceRef, SystemBTransition,
  SystemBVerificationCheck,
} from './types';

type Operation = Pick<SystemBRecord, 'operation' | 'requestId' | 'actor' | 'scope' | 'signal'>;
type OpenScope = { identity: string; repository?: SystemBRepository; recovery?: SystemBReconciliation };
type ScopeSelection = { scopes: readonly SystemBScope[] };
type Draft = { candidate: SystemBCandidate; rejection?: string };
type EvidenceFailure = { reason: SystemBExtractionReason; candidate?: number };
type EvidenceInput = Omit<SystemBRecord, 'candidate'> & {
  evidence: SystemBEvidenceGrant;
  upstream?: readonly SystemBEntryRef[];
  coverage?: SystemBEvidenceCoverageContext;
};
const hiddenVerification = new Set<SystemBEntry['verification']>(['conflicted', 'refuted', 'needs-review']);
class EvidenceInterrupted extends Error {
  constructor(readonly failure: EvidenceFailure) { super(failure.reason); }
}

function receiptOf(audit: CoverageAudit): SystemBReceipt {
  const receipt = { ...audit };
  delete receipt.pending;
  delete receipt.coverage;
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
  if (entry.recheckFragment) return '- [' + entry.scope + '/recheck-fragment] ' + entry.text;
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
    + (entry.research ? ' (research: ' + JSON.stringify(entry.research) + ')' : '')
    + (references ? ' (memory reference: ' + entry.id + '@' + entry.digest + ')' : '');
}

function claimKey(text: string, candidate: Pick<SystemBCandidate, 'conditions' | 'research' | 'upstream'>, sources: SystemBSourceRef[]): string {
  const research = candidate.research;
  const normalized = research && researchComparability(research, research) === 'comparable' ? normalizeResearchValue(text, research) : undefined;
  const key = contentKey(normalized ?? text);
  const fragments = sources.flatMap(source => source.fragment ? [[source.id, source.fragment.digest]] : []);
  if (!fragments.length && !candidate.conditions?.length && !candidate.upstream?.length && !research) return key;
  return digestOf(JSON.stringify([key, [...candidate.conditions ?? []].sort(),
    (candidate.upstream ?? []).map(ref => [ref.id, ref.digest]).sort(), fragments.sort(),
    sources.filter(source => !source.fragment).map(source => [source.id, source.version]).sort(),
    ...(research ? [researchKey(research), normalized === undefined ? research.unit : null] : [])]));
}

function evidenceAction(entry: StoredEntry, upstreamOnly: boolean): SystemBEvidenceAction {
  if (entry.type === 'decision') return 'suspend';
  if (entry.type === 'experiment') return 'recompute';
  if (!upstreamOnly && entry.type === 'observation') return 'invalidate';
  return 'recheck';
}

function notRecheckFragment(entry: StoredEntry): boolean {
  return entry.publication?.offer.kind !== 'recheck-fragment';
}

function sameMeasuredClaim(repository: SystemBRepository, entry: StoredEntry,
  candidate: Pick<SystemBCandidate, 'conditions' | 'research'>, text: string): boolean {
  if (!entry.research || !candidate.research || researchComparability(entry.research, candidate.research) !== 'comparable'
    || JSON.stringify([...entry.conditions ?? []].sort()) !== JSON.stringify([...candidate.conditions ?? []].sort())) return false;
  try {
    const previousValue = normalizeResearchValue(repository.read(entry).text, entry.research);
    return previousValue !== undefined && previousValue === normalizeResearchValue(text, candidate.research);
  } catch { return false; }
}

function estimatedTokens(text: string): number {
  // UTF-8 byte estimate keeps the approximation conservative for Han text.
  return Math.ceil(Buffer.byteLength(text) / 3);
}

type ResearchQuery = { research?: SystemBResearchConditions; ranking?: 'hybrid' };

function relevance(input: ResearchQuery & { query?: string }, lexical: readonly EntryMatch[]) {
  const identities = new Map(lexical.map(({ entry, rank }) => [entry.scope + '@' + entry.id, Math.max(0, -rank)]));
  let strongest = 0.000001;
  for (const rank of identities.values()) strongest = Math.max(strongest, rank);
  const concepts = researchConcepts(ftsTerms(input.query?.slice(0, 4096) ?? ''));
  const scores = new Map<SystemBEntry, number>();
  return (entry: SystemBEntry): number => {
    const saved = scores.get(entry);
    if (saved !== undefined) return saved;
    const rank = identities.get(entry.scope + '@' + entry.id);
    const entryConcepts = concepts.size ? researchConcepts(ftsTerms([entry.text, ...entry.tags].join(' '))) : [];
    const overlap = [...entryConcepts].filter(concept => concepts.has(concept)).length;
    const conditions = researchComparability(entry.research, input.research);
    const score = (rank === undefined ? 0 : 0.3 + 0.3 * rank / strongest)
      + 0.3 * overlap / Math.max(1, concepts.size) + (conditions === 'comparable' ? 0.5 : conditions === 'different' ? -0.5 : 0);
    scores.set(entry, score);
    return score;
  };
}

export async function openSystemB(options: SystemBOptions): Promise<SystemBStore> {
  return new SystemBStore(options);
}

export class SystemBStore {
  readonly id = 'system-b';
  readonly capabilities = Object.freeze(['record', 'search', 'reconcile', 'projection', 'audit', 'verification'] as const);
  readonly binding: Readonly<SystemBOptions>;
  readonly #evidencePolicy?: SystemBEvidencePolicy;
  readonly #scopes = new Map<SystemBScope, OpenScope>();
  #closed = false;

  constructor(options: SystemBOptions) {
    if (redactSystemBText(options.directory) !== options.directory
      || options.project !== undefined && redactSystemBText(options.project) !== options.project
      || !validId(options.principal) || options.session !== undefined && !validId(options.session)
      || options.branch !== undefined && (!validId(options.branch) || options.session === undefined)
      || options.evidencePolicy !== undefined && typeof options.evidencePolicy?.isCurrent !== 'function') {
      throw new Error('Invalid System B principal, session or branch');
    }
    const project = options.project === undefined ? undefined : storageDirectory(options.project, false);
    const directory = storageDirectory(resolveSystemBDirectory(options.directory, project), true);
    this.binding = Object.freeze({ directory, principal: options.principal, project, session: options.session, branch: options.branch });
    this.#evidencePolicy = options.evidencePolicy;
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

  usesEvidencePolicy(): boolean { return this.#evidencePolicy !== undefined; }

  #checkEvidence(scope: SystemBScope, sources: readonly SystemBSourceRef[], offer: SystemBEvidenceOffer) {
    try {
      const status = this.#evidencePolicy?.isCurrent({ scope, sources: structuredClone(sources), offer: structuredClone(offer) });
      return status === true ? undefined : status === 'version-changed' ? status : 'source-unauthorized';
    } catch { return 'source-unauthorized'; }
  }

  #publicationAllowed = (entry: StoredEntry): boolean => {
    if (entry.publication?.version !== 1) return false;
    const { offer } = entry.publication;
    if (offer.kind === 'rule' && (entry.sources.length !== 1 || !ruleMatchesSource(offer, entry.sources[0]))) return false;
    if (offer.kind === 'recheck-fragment' && !recheckFragmentLocation(offer, entry.sources)) return false;
    return !this.#checkEvidence(entry.scope, entry.sources, offer);
  };

  #upstreamAllowed = (entry: StoredEntry): boolean =>
    notRecheckFragment(entry) && (!this.#evidencePolicy || this.#publicationAllowed(entry));

  validateExtractionDependencies(scope: SystemBScope, refs: readonly SystemBEntryRef[]): boolean {
    const repository = this.#repository(scope);
    return repository.validDependencies(refs, undefined, this.#upstreamAllowed);
  }

  validateExtractionSources(scope: SystemBScope, refs: readonly SystemBSourceRef[]): boolean {
    const repository = this.#repository(scope);
    return refs.every(ref => !repository.isReferenceRetired(ref));
  }

  #repository(scope: SystemBScope): SystemBRepository {
    const selected = this.#scope(scope);
    if (!selected.repository) {
      const repository = new SystemBRepository(this.binding.directory, selected.identity);
      try {
        selected.recovery = repository.reconcile();
        if (this.#evidencePolicy) repository.clearProjection(true);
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
    if (!this.#evidencePolicy) {
      const entry = repository.metadata(id);
      return entry && notRecheckFragment(entry) ? repository.read(entry) : undefined;
    }
    return repository.transaction(() => {
      const entry = repository.metadata(id);
      return entry && repository.validDependencies([entry], undefined, this.#publicationAllowed)
        ? repository.read(entry) : undefined;
    });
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
    input.signal?.throwIfAborted();
    const repository = this.#repository(input.scope);
    return repository.transaction(() => this.#writeReceipt(repository, input, fingerprint, write));
  }

  #writeReceipt(repository: SystemBRepository, input: Operation, fingerprint: string,
    write: (repository: SystemBRepository, base: SystemBReceipt) => CoverageAudit): SystemBReceipt {
    if (!validId(input.operation) || !validId(input.actor) || !validId(input.requestId)) {
      throw new Error('Invalid System B operation, request or actor identity');
    }
    const { identity } = this.#scope(input.scope);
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
    if (result.decision === 'committed' || result.decision === 'transitioned') repository.clearProjection(Boolean(this.#evidencePolicy));
    repository.append(fingerprint, result);
    return receiptOf(result);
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
      prepared?.rejection, ...(this.#evidencePolicy ? ['evidence-policy'] : []),
    ]));
    return this.#write(input, fingerprint, (repository, base) => {
      if (!validCandidate(candidate)) return base;
      let sources: SystemBSourceRef[];
      try { sources = bindCandidate(candidate, byId); }
      catch { return { ...base, reason: 'unauthorized-source' }; }
      if (this.#evidencePolicy) {
        const reason = sources.some(source => repository.isReferenceRetired(source)) ? 'retired-source-version' : 'evidence-proof-required';
        return { ...base, decision: reason === 'evidence-proof-required' ? 'pending' : 'rejected', reason };
      }
      const governed = governText(candidate, sources.map(source => byId.get(source.id)!));
      const audit = { ...base, sources, ...(candidate.upstream?.length && { upstream: [...candidate.upstream] }) };
      const rejection = governed.rejection ?? prepared?.rejection;
      if (rejection) return { ...audit, reason: rejection };
      if (sources.some(source => repository.isReferenceRetired(source))) {
        return { ...audit, reason: 'retired-source-version' };
      }
      if (!repository.validDependencies(candidate.upstream, candidate.corrects?.id, this.#upstreamAllowed)) {
        return { ...audit, reason: 'invalid-upstream-dependency' };
      }
      const governedCandidate = { ...candidate, conditions: governed.conditions, research: governed.research };
      const key = claimKey(governed.text, governedCandidate, sources);
      const previous = candidate.corrects && repository.metadata(candidate.corrects.id);
      if (candidate.corrects && (!previous || !notRecheckFragment(previous) || previous.digest !== candidate.corrects.digest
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
        && researchComparability(entry.research, governed.research) !== 'different'
        && !sameMeasuredClaim(repository, entry, governedCandidate, governed.text)
        && entry.evidenceIds.some(id => candidateIds.has(id) && candidate.evidenceIds?.includes(id)));
      const comparable = governed.research && repository.allMetadata().some(entry => entry.state === 'active'
        && entry.type === candidate.type && entry.id !== previous?.id
        && researchComparability(entry.research, governed.research) === 'comparable'
        && !sameMeasuredClaim(repository, entry, governedCandidate, governed.text));
      if (competing || comparable || candidate.type === 'finding' && candidate.confidence === 'fact') {
        return {
          ...audit, decision: 'pending', reason: competing || comparable ? 'conflicting-evidence' : 'finding-requires-review',
          pending: { text: governed.text, tags: governed.tags, type: candidate.type, confidence: candidate.confidence,
            evidenceIds: candidate.evidenceIds, corrects: candidate.corrects,
            conditions: governed.conditions, ...(governed.research && { research: governed.research }), upstream: candidate.upstream },
        };
      }
      return this.#publishCandidate(repository, audit, governedCandidate, governed.text, governed.tags, previous);
    });
  }

  #publishCandidate(repository: SystemBRepository, audit: SystemBReceipt,
    candidate: Pick<SystemBCandidate, 'type' | 'confidence' | 'evidenceIds' | 'conditions' | 'research' | 'upstream'>,
    text: string, tags: string[], previous?: StoredEntry, verification: SystemBEntry['verification'] = 'unverified',
    publication?: StoredEntry['publication']): SystemBReceipt {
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
      previousId: previous?.id, accesses: 0, key: this.#publicationKey(text, candidate, audit.sources, publication),
      ...(publication && { publication }),
      ...(candidate.conditions?.length && { conditions: [...candidate.conditions] }),
      ...(candidate.research && { research: candidate.research }),
      ...(candidate.upstream?.length && { upstream: [...candidate.upstream] }),
    }, text);
    repository.index(entry, text);
    return { ...audit, decision: 'committed', reason: previous ? 'correction' : 'accepted', entryId: entry.id, digest: entry.digest,
      ...(affectedIds?.length && { affectedIds }) };
  }

  #publicationKey(text: string, candidate: Pick<SystemBCandidate, 'conditions' | 'research' | 'upstream'>,
    sources: SystemBSourceRef[], publication?: StoredEntry['publication']): string {
    const key = claimKey(text, candidate, sources);
    return publication ? digestOf(JSON.stringify([publication, key, sources])) : key;
  }

  #prepareEvidence(repository: SystemBRepository, scope: SystemBScope, offer: SystemBEvidenceOffer,
    sources: ReadonlyMap<string, SystemBSource>, upstream?: readonly SystemBEntryRef[]) {
    const prepared = evidenceCandidate(offer, sources, upstream);
    if (typeof prepared === 'string') return prepared;
    if (prepared.sources.some(source => repository.isReferenceRetired(source))) return 'version-changed';
    const denied = this.#checkEvidence(scope, prepared.sources, offer);
    if (denied) return denied;
    if (!repository.validDependencies(prepared.candidate.upstream, undefined, this.#upstreamAllowed)) return 'dependency-invalid';
    return prepared;
  }

  checkEvidenceOptions(scope: SystemBScope, options: readonly SystemBEvidenceOffer[], sources: ReadonlyMap<string, SystemBSource>,
    upstream?: readonly SystemBEntryRef[]): EvidenceFailure | undefined {
    const repository = this.#repository(scope);
    return repository.transaction(() => {
      for (const [candidate, offer] of options.entries()) {
        const prepared = this.#prepareEvidence(repository, scope, offer, sources, upstream);
        if (typeof prepared === 'string') return { reason: prepared, candidate };
      }
    });
  }

  recordEvidence(input: SystemBEvidenceRecord): SystemBReceipt | EvidenceFailure {
    const result = this.commitEvidenceBatch(input, [input.optionId], () => input.operation);
    return 'receipts' in result ? result.receipts[0] : result;
  }

  #coverageChecked(context: SystemBEvidenceCoverageContext, offer: SystemBEvidenceOffer, sources: SystemBSourceRef[]): boolean {
    if (offer.kind === 'grouped-comparison') return false;
    const documents = coverageDocuments(sources);
    if (!documents) return false;
    try {
      return [...documents].every(([id, version]) =>
        this.#evidencePolicy?.coverage?.wasRead({ ...context, source: { id, version } }) === true);
    } catch { return false; }
  }

  /** Compare current public metadata with the latest provable selection from this project study. */
  compareEvidenceCoverage(input: SystemBEvidenceCoverageContext & {
    scope: SystemBScope;
    sources: readonly SystemBEvidenceCoverageDocument[];
  }): SystemBEvidenceCoverageItem[] {
    const policy = this.#evidencePolicy?.coverage;
    if (!policy || input.scope !== 'project' || !this.binding.project || !validCoverageContext(input)
      || !Array.isArray(input.sources) || !input.sources.length || input.sources.length > 128
      || !input.sources.every(coverageDocument) || new Set(input.sources.map(source => source.id)).size !== input.sources.length) return [];
    const context = { study: input.study, stage: input.stage };
    const current = input.sources.map(({ id, version }) => ({ id, version }));
    const repository = this.#repository(input.scope);
    return repository.transaction(() => {
      const previous = new Map<string, string>();
      const batch = repository.latestCoverage(context.study);
      if (!batch.length) return [];
      try {
        for (const audit of batch) {
          if (!audit.coverage?.checked || audit.coverage.stage >= context.stage
            || !['committed', 'duplicate'].includes(audit.decision) || !audit.entryId) return [];
          const entry = repository.metadata(audit.entryId);
          if (!entry || entry.digest !== audit.digest || entry.publication?.version !== 1
            || !['active', 'invalidated'].includes(entry.state)) return [];
          if (audit.sources.some(source => repository.isReferenceRevoked(source))) return [];
          const authorization = this.#checkEvidence(input.scope, audit.sources, entry.publication.offer);
          if (authorization && authorization !== 'version-changed') return [];
          // An explicit invalidation stays withdrawn even if the original document is subsequently refreshed.
          if (entry.state === 'invalidated' && (authorization !== 'version-changed'
            || repository.hasManualInvalidation(entry.id)
            || !audit.sources.some(source => repository.isReferenceRetired(source)))) return [];
          const documents = coverageDocuments(audit.sources);
          if (!documents) return [];
          for (const [id, version] of documents) {
            const earlier = previous.get(id);
            if (earlier && earlier !== version
              || authorization === 'version-changed' && current.some(source => source.id === id && source.version === version)
              || policy.isReadable({ ...context, id }) !== true) return [];
            previous.set(id, version);
          }
        }
        if (!current.some(source => previous.has(source.id)) || current.some(source =>
          repository.isReferenceRetired(source) || policy.isReadable({ ...context, id: source.id }) !== true
            || policy.isPublic({ ...context, source: { ...source } }) !== true)) return [];
      } catch { return []; }
      const items = current.map((source): SystemBEvidenceCoverageItem => ({
        ...source,
        status: !previous.has(source.id) ? 'outside-prior-coverage'
          : previous.get(source.id) === source.version ? 'unchanged' : 'version-changed',
      }));
      return items.some(item => item.status !== 'unchanged') ? items : [];
    });
  }

  commitEvidenceBatch(input: EvidenceInput, selected: readonly string[], operation: (index: number) => string):
    { receipts: SystemBReceipt[] } | EvidenceFailure {
    if (!this.#evidencePolicy) return { reason: 'purpose-unauthorized' };
    const grant = validateEvidenceGrant(input.evidence);
    if (typeof grant === 'string') return { reason: grant };
    if (input.upstream !== undefined && !validUpstream(input.upstream)
      || !Array.isArray(selected) || selected.length > 16 || new Set(selected).size !== selected.length) {
      return { reason: 'field-type' };
    }
    const context = input.coverage && { study: input.coverage.study, stage: input.coverage.stage };
    if (input.coverage !== undefined && (!validCoverageContext(context)
      || input.scope !== 'project' || !this.#evidencePolicy.coverage)) return { reason: 'purpose-unauthorized' };
    const byId = validateSources(input.sources, this.binding);
    const repository = this.#repository(input.scope);
    try {
      return repository.transaction(() => {
        input.signal?.throwIfAborted();
        const options = new Map(grant.options.map(offer => [offer.id, offer]));
        const chosen = selected.map((id, candidate) => {
          const offer = options.get(id);
          if (!offer) throw new EvidenceInterrupted({ reason: 'source-unauthorized', candidate });
          const prepared = this.#prepareEvidence(repository, input.scope, offer, byId, input.upstream);
          if (typeof prepared === 'string') throw new EvidenceInterrupted({ reason: prepared, candidate });
          return { ...prepared, offer };
        });
        const operations = chosen.map((_, index) => operation(index));
        const batch = context && digestOf(JSON.stringify([context, input.requestId, input.actor, operations, selected]));
        const checks = context && chosen.map(({ offer, sources }) => this.#coverageChecked(context, offer, sources));
        const receipts = chosen.map(({ candidate, sources, offer }, index) => {
          const publication = { version: 1, offer } as const;
          const fingerprint = digestOf(JSON.stringify(['evidence-record', input.requestId, input.actor, publication, candidate, sources,
            ...(batch ? [batch] : [])]));
          return this.#writeReceipt(repository, { ...input, operation: operations[index] }, fingerprint, (_repository, base) => {
            const audit = { ...base, sources, ...(candidate.upstream?.length && { upstream: [...candidate.upstream] }),
              ...(offer.kind === 'recheck-fragment' && { evidenceKind: offer.kind }) };
            const coverage = context && batch && checks && { ...context, batch, checked: checks[index] };
            const key = this.#publicationKey(candidate.text, candidate, sources, publication);
            const duplicate = repository.duplicate(candidate.type, key);
            if (duplicate) {
              if (repository.validDependencies([duplicate], undefined, this.#publicationAllowed)) {
                return { ...audit, decision: 'duplicate', reason: 'same-content', entryId: duplicate.id, digest: duplicate.digest,
                  ...(coverage && { coverage }) };
              }
              return { ...audit, reason: 'duplicate-requires-reconciliation' };
            }
            const receipt = this.#publishCandidate(repository, audit, candidate, candidate.text, [], undefined,
              offer.kind === 'recheck' || offer.kind === 'recheck-fragment' ? 'unverified' : 'supported', publication);
            return { ...receipt, ...(coverage && receipt.decision === 'committed' && { coverage }) };
          });
        });
        // A late revocation aborts the entire batch before the governance journal is written.
        for (const [candidate, publication] of chosen.entries()) {
          const reason = this.#checkEvidence(input.scope, publication.sources, publication.offer);
          if (reason) throw new EvidenceInterrupted({ reason, candidate });
          if (context && checks?.[candidate] && !this.#coverageChecked(context, publication.offer, publication.sources)) {
            throw new EvidenceInterrupted({ reason: 'source-unauthorized', candidate });
          }
        }
        input.signal?.throwIfAborted();
        return { receipts };
      });
    } catch (error) {
      if (error instanceof EvidenceInterrupted) return error.failure;
      throw error;
    }
  }

  #invalidateDependents(repository: SystemBRepository, roots: readonly string[], at: number, classify = false): string[] {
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
        const revised = { ...entry, state: 'invalidated' as const, verification: 'needs-review' as const, updatedAt: at,
          ...(classify && { evidenceAction: evidenceAction(entry, true) }) };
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
      if (this.#evidencePolicy) return { ...audit, reason: 'evidence-proof-required' };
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
      if (!repository.validDependencies(candidate.upstream, target?.id, this.#upstreamAllowed)) {
        return { ...base, reason: 'invalid-upstream-dependency' };
      }
      const previous = target && repository.metadata(target.id);
      const conflict = repository.allMetadata().some(entry => {
        if (entry.id === previous?.id || entry.state !== 'active' || entry.type !== candidate.type) return false;
        const conditions = researchComparability(entry.research, candidate.research);
        return conditions === 'comparable' && !sameMeasuredClaim(repository, entry, candidate, candidate.text)
          || conditions === 'unknown' && entry.evidenceIds.some(id => evidence.has(id));
      });
      if (conflict || target && (!previous || !notRecheckFragment(previous) || previous.digest !== target.digest || previous.type !== candidate.type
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
      || replacement !== undefined && typeof replacement !== 'string' || !['file', 'fragment'].includes(granularity)
      || input.classify !== undefined && typeof input.classify !== 'boolean') {
      throw new Error('Invalid System B evidence snapshot');
    }
    const replacementVersion = replacement === undefined ? undefined : digestOf(replacement);
    const fingerprint = digestOf(JSON.stringify(['evidence-refresh', input.requestId, input.actor, document.id,
      document.version, replacementVersion, granularity, ...(input.classify ? ['classify'] : [])]));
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
      const result = this.#invalidateEntries(repository, base, input.classify);
      const retainedIds = repository.allMetadata().filter(entry => entry.state === 'active' && entry.sources.some(source =>
        source.fragment?.documentId === document.id && source.fragment.documentVersion === document.version
          && exceptions.has(source.id + '@' + source.version))).map(entry => entry.id);
      const evidenceActions = input.classify ? [
        ...retainedIds.map(id => ({ id, action: 'retain' as const })),
        ...result.affectedIds?.map(id => ({ id, action: repository.metadata(id)!.evidenceAction! })) ?? [],
      ] : undefined;
      return { ...result, retainedIds, ...(evidenceActions && { evidenceActions }) };
    });
  }

  #invalidateEntries(repository: SystemBRepository, base: SystemBReceipt, classify = false): SystemBReceipt {
    const sources: SystemBSourceRef[] = [];
    const affectedIds: string[] = [];
    for (const entry of repository.allMetadata()) {
      if (entry.state !== 'active') continue;
      const source = entry.sources.find(ref => repository.isReferenceRetired(ref));
      if (!source) continue;
      const revised = { ...entry, state: 'invalidated' as const, verification: 'needs-review' as const, updatedAt: base.at,
        ...(classify && { evidenceAction: evidenceAction(entry, false) }) };
      repository.update(revised);
      repository.index(revised);
      sources.push(source);
      affectedIds.push(entry.id);
    }
    affectedIds.push(...this.#invalidateDependents(repository, affectedIds, base.at, classify));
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
          || meta.sources.some(source => repository.isReferenceRetired(source))
          || (this.#evidencePolicy || !notRecheckFragment(meta)) && !this.#publicationAllowed(meta)
          || !repository.validDependencies(meta.upstream, meta.id, this.#upstreamAllowed))) {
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
      if (!notRecheckFragment(entry) || this.#evidencePolicy && !this.#publicationAllowed(entry)) {
        return { ...base, reason: 'evidence-proof-required' };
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
    if (this.#evidencePolicy) throw new Error('Evidence-bound stores require option-only extraction');
    const saved = this.#extractionPlan(scope, requestId, fingerprint);
    return saved === undefined ? undefined : JSON.parse(saved);
  }

  #extractionPlan(scope: SystemBScope, requestId: string, fingerprint: string): string | undefined {
    if (!validId(requestId) || !/^[a-f0-9]{64}$/u.test(fingerprint)) throw new Error('Invalid extraction identity');
    const saved = this.#repository(scope).extraction(requestId);
    if (!saved) return;
    if (saved.fingerprint !== fingerprint) throw new MemoryConflictError('System B extraction request is already bound to another payload');
    return saved.plan;
  }

  recoverEvidenceExtraction(scope: SystemBScope, requestId: string, fingerprint: string): string[] | undefined {
    if (!this.#evidencePolicy) throw new Error('Evidence authorization is unavailable');
    const plan = this.#extractionPlan(scope, requestId, fingerprint);
    if (plan === undefined) return;
    const selected: unknown = JSON.parse(plan);
    if (!Array.isArray(selected) || selected.length > 16 || !selected.every(validId) || new Set(selected).size !== selected.length) {
      throw new Error('Invalid option-only extraction plan');
    }
    return selected;
  }

  stageEvidenceExtraction(scope: SystemBScope, requestId: string, fingerprint: string, selected: readonly string[],
    signal: AbortSignal): string[] {
    const repository = this.#repository(scope);
    return repository.transaction(() => {
      signal.throwIfAborted();
      const saved = this.recoverEvidenceExtraction(scope, requestId, fingerprint);
      if (saved) return saved;
      if (!Array.isArray(selected) || selected.length > 16 || !selected.every(validId) || new Set(selected).size !== selected.length) {
        throw new Error('Invalid option-only extraction plan');
      }
      repository.stageExtraction(requestId, fingerprint, JSON.stringify(selected));
      return [...selected];
    });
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
          conditions: governed.conditions, research: governed.research },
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
        if (!this.#evidencePolicy) matched.push(...repository.find(query, issues).filter(({ entry }) => !entry.recheckFragment));
        else {
          const authorized = repository.find(undefined, issues, this.#publicationAllowed);
          if (query === undefined) matched.push(...authorized);
          else {
            // The legacy FTS corpus can include old, unproven entries. Score only the authorized set.
            const terms = new Set(ftsTerms(query).slice(0, 64));
            for (const match of authorized) {
              const words = new Set(ftsTerms([match.entry.text, ...match.entry.tags].join(' ')));
              const overlap = [...terms].filter(term => words.has(term)).length;
              if (overlap > 0) matched.push({ entry: match.entry, rank: -overlap });
            }
          }
        }
        const persistent = this.#scope(scope).recovery?.degraded.filter(issue => issue !== 'fts-unavailable') ?? [];
        degraded.push(...new Set([...persistent, ...issues].map(issue => scope + ':' + issue)));
      } catch { degraded.push(scope + ':unavailable'); }
    }
    return { matches: matched, degraded };
  }

  search(input: ScopeSelection & ResearchQuery & { query: string; limit?: number }): { entries: SystemBEntry[]; degraded: string[] } {
    const { matches, degraded } = this.#find(input.scopes, input.query.slice(0, 4096));
    const limit = input.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 0 || input.research && !validResearch(input.research)) {
      throw new Error('Invalid System B search limit or research conditions');
    }
    let candidates = matches.filter(({ entry }) => !hiddenVerification.has(entry.verification));
    const order = (a: EntryMatch, b: EntryMatch) => a.rank - b.rank || b.entry.updatedAt - a.entry.updatedAt
      || b.entry.id.localeCompare(a.entry.id);
    if (input.ranking === 'hybrid' || input.research) {
      const base = this.#find(input.scopes);
      degraded.push(...base.degraded);
      const score = relevance(input, candidates);
      candidates = base.matches.filter(({ entry }) => !hiddenVerification.has(entry.verification) && score(entry) > 0)
        .sort((a, b) => score(b.entry) - score(a.entry) || order(a, b));
    } else candidates.sort(order);
    const entries = candidates.map(match => match.entry)
      .filter(entry => !this.#evidencePolicy || this.get(entry.scope, entry.id)?.digest === entry.digest)
      .slice(0, Math.min(limit, 100));
    for (const entry of entries) {
      try { this.#repository(entry.scope).access(entry.id); entry.accesses++; }
      catch { degraded.push(entry.scope + ':access-count'); }
    }
    return { entries, degraded: [...new Set(degraded)] };
  }

  project(input: ScopeSelection & ResearchQuery & {
    query?: string; budget?: number; references?: boolean;
    /** Live host evidence check. Filtering precedes ranking and budgeting. */
    eligible?: (entry: SystemBEntry) => boolean;
    /** Optional host presentation after verification and ranking. */
    render?: (entry: SystemBEntry, block: string) => string | undefined;
  }): SystemBProjection {
    const budget = input.budget ?? 4000;
    if (!Number.isSafeInteger(budget) || budget < 0 || input.research && !validResearch(input.research)) {
      throw new Error('Invalid System B projection budget or research conditions');
    }
    const base = this.#find(input.scopes);
    const relevant = input.query ? this.#find(input.scopes, input.query.slice(0, 4096)) : undefined;
    const matchIds = new Set(relevant?.matches.map(match => match.entry.id));
    const now = Date.now();
    // 验证状态先决定参与排序的集合，停用内容不影响活动条目的得分。
    const rejected = new Set(base.matches.filter(({ entry }) => hiddenVerification.has(entry.verification)));
    const stale = new Set<EntryMatch>();
    base.matches = base.matches.filter(match => {
      if (rejected.has(match)) return false;
      if (!input.eligible || input.eligible(this.#evidencePolicy ? structuredClone(match.entry) : match.entry)) return true;
      stale.add(match);
      return false;
    });
    const eligibleKeys = new Set(base.matches.map(({ entry }) => entry.scope + '@' + entry.id));
    const rank = input.ranking === 'hybrid' || input.research
      ? relevance(input, relevant?.matches.filter(({ entry }) => eligibleKeys.has(entry.scope + '@' + entry.id)) ?? []) : undefined;
    const maxAccesses = base.matches.reduce((maximum, match) => Math.max(maximum, match.entry.accesses), 1);
    const score = ({ entry }: EntryMatch): number => {
      const recent = 1 / (1 + Math.max(0, now - entry.updatedAt) / 86_400_000);
      const access = Math.log1p(entry.accesses) / Math.log1p(maxAccesses);
      const confidence = entry.confidence === 'fact' ? 1 : entry.confidence === 'inferred' ? 0.6 : 0.3;
      return 0.5 * recent + 0.3 * access + 0.2 * confidence
        + (rank ? rank(entry) + (entry.verification === 'supported' ? 0.2 : 0) : matchIds.has(entry.id) ? 0.3 : 0);
    };
    const sorted = base.matches.sort((a, b) => score(b) - score(a) || b.entry.updatedAt - a.entry.updatedAt || b.entry.id.localeCompare(a.entry.id));
    const result: SystemBProjection = { text: '', entries: [],
      omitted: [...rejected].map(({ entry }) => ({ id: entry.id, reason: 'verification-state' })), estimatedTokens: 0,
      degraded: [...new Set([...base.degraded, ...relevant?.degraded ?? []])] };
    if (input.eligible) {
      result.eligible = base.matches.length;
      result.omitted.push(...[...stale].map(({ entry }) => ({ id: entry.id, reason: 'evidence-not-current' as const })));
    }
    const blocks: string[] = [];
    const counts = new Map<string, number>();
    for (const { entry } of sorted) {
      const count = counts.get(entry.type) ?? 0;
      if (count >= 20) {
        result.omitted.push({ id: entry.id, reason: 'category-limit' });
        continue;
      }
      const rendered = projectionBlock(entry, input.references);
      const block = input.render ? input.render(this.#evidencePolicy ? structuredClone(entry) : entry, rendered) : rendered;
      if (block === undefined) continue;
      if (this.#evidencePolicy && this.get(entry.scope, entry.id)?.digest !== entry.digest) {
        result.omitted.push({ id: entry.id, reason: 'evidence-not-current' });
        continue;
      }
      const tokens = estimatedTokens(block + '\n');
      if (result.estimatedTokens + tokens > budget) result.omitted.push({ id: entry.id, reason: 'token-budget' });
      else {
        counts.set(entry.type, count + 1);
        result.entries.push(entry);
        result.estimatedTokens += tokens;
        blocks.push(block);
      }
    }
    if (this.#evidencePolicy) {
      const retainedBlocks: string[] = [];
      result.entries = result.entries.filter((entry, index) => {
        if (this.get(entry.scope, entry.id)?.digest !== entry.digest) {
          result.omitted.push({ id: entry.id, reason: 'evidence-not-current' });
          return false;
        }
        retainedBlocks.push(blocks[index]);
        return true;
      });
      result.estimatedTokens = retainedBlocks.reduce((sum, block) => sum + estimatedTokens(block + '\n'), 0);
      result.text = retainedBlocks.join('\n');
    } else result.text = blocks.join('\n');
    return result;
  }

  materialize(scope: SystemBScope, budget?: number): SystemBProjection {
    const repository = this.#repository(scope);
    if (this.#evidencePolicy) {
      // A live revocation cannot invalidate every copy of a persisted projection.
      repository.clearProjection(true);
      return this.project({ scopes: [scope], budget });
    }
    return repository.transaction(() => {
      const result = this.project({ scopes: [scope], budget });
      repository.project(result.text);
      return result;
    });
  }
}
