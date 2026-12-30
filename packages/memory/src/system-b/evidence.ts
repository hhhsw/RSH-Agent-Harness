import { isDeepStrictEqual } from 'node:util';
import { digestOf } from '../provider';
import { validGroupedComparisonMapping, verifyGroupedComparison } from './evidence-comparison';
import { makeSystemBFragmentSource } from './fragments';
import { bindCandidate, governText, redactSystemBText, sourceReference, validCandidate, validDigest, validId,
  validSourceLocator } from './governance';
import type { SystemBCandidate, SystemBEntryRef, SystemBEvidenceGrant, SystemBEvidenceOffer, SystemBExtractionReason,
  SystemBRecheckFragmentLocation, SystemBSource, SystemBSourceRef } from './types';

export type EvidenceCandidate = { candidate: SystemBCandidate; sources: SystemBSourceRef[] };
export type EvidenceDecision = EvidenceCandidate | 'source-unauthorized' | 'version-changed'
  | 'evidence-insufficient' | 'research-fields-missing';

type RecheckFragmentOffer = Extract<SystemBEvidenceOffer, { kind: 'recheck-fragment' }>;
export function recheckFragmentText(location: SystemBRecheckFragmentLocation): string {
  return 'Read the file with the current phase’s authorized tool. Recheck this JSON Pointer in the source and confirm applicability before use: '
    + JSON.stringify(location);
}

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function validateEvidenceGrant(value: unknown): SystemBEvidenceGrant | SystemBExtractionReason {
  if (!object(value) || Object.keys(value).length !== 2 || typeof value.purpose !== 'string'
    || !['method', 'result', 'review'].includes(value.purpose) || !Array.isArray(value.options) || value.options.length > 16) {
    return 'field-type';
  }
  const ids = new Set<string>();
  for (const option of value.options) {
    if (!object(option) || !validId(option.id) || ids.has(option.id)) return 'field-type';
    ids.add(option.id);
    if (option.kind === 'grouped-comparison') {
      if (value.purpose !== 'result') return 'purpose-unauthorized';
      if (Object.keys(option).length !== 4 || option.role !== 'current' && option.role !== 'historical') return 'field-type';
      if (!validGroupedComparisonMapping(option.mapping)) return 'research-fields-missing';
    } else if (option.kind === 'rule') {
      if (value.purpose === 'review') return 'purpose-unauthorized';
      if (Object.keys(option).length !== 4 || !validId(option.sourceId) || !validDigest(option.sourceVersion)) return 'field-type';
    } else if (option.kind === 'recheck-fragment') {
      if (value.purpose !== 'method') return 'purpose-unauthorized';
      if (Object.keys(option).length !== 4 || !validId(option.sourceId) || !validDigest(option.sourceVersion)) return 'field-type';
    } else if (option.kind !== 'recheck' || Object.keys(option).length !== 3 || !validId(option.sourceId)) return 'field-type';
  }
  // Copy the trusted grant before any model call. Only the bounded option IDs go back to the extractor.
  return structuredClone(value) as unknown as SystemBEvidenceGrant;
}

export function evidenceSourceIds(offer: SystemBEvidenceOffer): string[] {
  if (offer.kind !== 'grouped-comparison') return [offer.sourceId];
  const { currentSourceId, historicalSourceId, policy } = offer.mapping;
  return offer.role === 'historical'
    ? [policy.sourceId, ...historicalSourceId ? [historicalSourceId] : []]
    : [policy.sourceId, currentSourceId, ...historicalSourceId ? [historicalSourceId] : []];
}

/** A complete rule is approved at one exact whole-file digest or independent fragment digest. */
export function ruleMatchesSource(offer: Extract<SystemBEvidenceOffer, { kind: 'rule' }>, source?: SystemBSourceRef): boolean {
  if (!source || source.id !== offer.sourceId || !validDigest(offer.sourceVersion)) return false;
  if (!source.fragment) return source.version === offer.sourceVersion;
  return source.fragment.locator.kind === 'json-pointer' && source.fragment.locator.independent === true
    && source.fragment.digest === offer.sourceVersion;
}

/** Validate the projection-safe location metadata of an observed read. The host still checks live authorization. */
export function recheckFragmentLocation(offer: RecheckFragmentOffer, sources: readonly SystemBSourceRef[]):
  SystemBRecheckFragmentLocation | undefined {
  const [source, parent] = sources;
  const fragment = source?.fragment;
  if (sources.length !== 2 || source?.id !== offer.sourceId || !fragment || !parent || parent.fragment
    || source.tool !== 'read_file' || parent.tool !== 'read_file'
    || !validId(source.id) || !validId(parent.id)
    || fragment.documentId !== parent.id || fragment.documentVersion !== parent.version
    || parent.version !== offer.sourceVersion || !validDigest(parent.version)
    || !validSourceLocator(fragment.locator) || fragment.locator.kind !== 'json-pointer' || fragment.locator.independent !== true
    || !/^file:[A-Za-z0-9][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.-]*)*$/u.test(parent.id)
    || !/^\/(?:[A-Za-z0-9_.-]|~[01])+$/u.test(fragment.locator.pointer)) return;
  return { path: parent.id.slice('file:'.length), pointer: fragment.locator.pointer, version: parent.version };
}

export function evidenceCandidate(offer: SystemBEvidenceOffer, byId: ReadonlyMap<string, SystemBSource>,
  upstream?: readonly SystemBEntryRef[]): EvidenceDecision {
  const requested = evidenceSourceIds(offer);
  const sources = requested.map(id => byId.get(id));
  if (sources.some(source => !source)) return 'source-unauthorized';
  if (offer.kind === 'recheck-fragment') {
    const source = sources[0]!;
    const parent = source.fragment && byId.get(source.fragment.documentId);
    if (!parent || !source.fragment || parent.fragment) return 'source-unauthorized';
    if (offer.sourceVersion !== parent.version) return 'version-changed';
    const refs = [sourceReference(source), sourceReference(parent)];
    const location = recheckFragmentLocation(offer, refs);
    if (!location) return 'source-unauthorized';
    if (!isDeepStrictEqual(makeSystemBFragmentSource(parent, source.fragment.locator), source)) return 'version-changed';
    // The full document reference makes replacement retire this location even when the original fragment is independently retained.
    const candidate: SystemBCandidate = { type: 'observation', confidence: 'inferred', text: recheckFragmentText(location),
      sourceIds: [source.id, parent.id] };
    return { candidate, sources: refs };
  }
  for (const source of sources as SystemBSource[]) {
    if (source.fragment) {
      if (offer.kind !== 'rule' || source.fragment.locator.kind !== 'json-pointer'
        || source.fragment.locator.independent !== true) return 'source-unauthorized';
      const parent = byId.get(source.fragment.documentId);
      if (!parent) return 'source-unauthorized';
      const rebuilt = makeSystemBFragmentSource(parent, source.fragment.locator);
      if (rebuilt?.version !== source.version || rebuilt.text !== source.text || rebuilt.id !== source.id) return 'version-changed';
    } else if (source.version !== digestOf(source.text)) return 'version-changed';
  }
  if (offer.kind === 'rule' && !ruleMatchesSource(offer, sources[0])) return 'version-changed';
  let candidate: SystemBCandidate;
  if (offer.kind === 'grouped-comparison') {
    const mapping = offer.mapping;
    if (!mapping.policy.version || offer.role === 'current' && !mapping.currentSourceVersion
      || offer.role === 'historical' && !mapping.historicalSourceId
      || mapping.historicalSourceId && !mapping.historicalSourceVersion) return 'research-fields-missing';
    if (byId.get(mapping.policy.sourceId)?.version !== mapping.policy.version
      || offer.role === 'current' && byId.get(mapping.currentSourceId)?.version !== mapping.currentSourceVersion
      || mapping.historicalSourceId && byId.get(mapping.historicalSourceId)?.version !== mapping.historicalSourceVersion) {
      return 'version-changed';
    }
    const result = verifyGroupedComparison(offer.mapping, byId, offer.role);
    if (!result) return 'evidence-insufficient';
    if (!result.sourceIds.length || result.sourceIds.some(id => !requested.includes(id))
      || requested.some(id => !result.sourceIds.includes(id))) return 'evidence-insufficient';
    candidate = { type: 'finding', confidence: 'inferred', text: result.text, research: result.research,
      sourceIds: result.sourceIds, evidenceIds: result.sourceIds, ...(upstream?.length && { upstream }) };
  } else {
    const source = sources[0]!;
    // Only the host can declare a complete standalone rule. The model cannot add or paraphrase any of its text.
    const text = offer.kind === 'rule' ? source.text.trim() : 'Recheck the cited source for current evidence.';
    candidate = { type: offer.kind === 'rule' ? 'method' : 'observation', confidence: 'inferred', text,
      sourceIds: [source.id], evidenceIds: [source.id] };
  }
  if (!validCandidate(candidate) || redactSystemBText(candidate.text) !== candidate.text
    || governText(candidate).rejection || candidate.research
    && Object.values(candidate.research).some(value => redactSystemBText(value) !== value)) return 'evidence-insufficient';
  return { candidate, sources: bindCandidate(candidate, byId) };
}
