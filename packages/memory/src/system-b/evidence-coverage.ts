import { validDigest, validId } from './governance';
import type {
  SystemBAuditRecord, SystemBEvidenceCoverageContext, SystemBEvidenceCoverageDocument, SystemBSourceRef,
} from './types';

export type CoverageAudit = SystemBAuditRecord & {
  coverage?: SystemBEvidenceCoverageContext & { batch: string; checked: boolean };
};

export function validCoverageContext(input: unknown): input is SystemBEvidenceCoverageContext {
  if (!input || typeof input !== 'object') return false;
  const { study, stage } = input as Partial<SystemBEvidenceCoverageContext>;
  return validId(study) && typeof stage === 'number' && Number.isSafeInteger(stage) && stage > 0;
}

export function coverageDocument(source?: SystemBEvidenceCoverageDocument): source is SystemBEvidenceCoverageDocument {
  return !!source && validId(source.id) && validDigest(source.version);
}

/** Canonicalize exact fragments to their bound original, without widening the stored evidence. */
export function coverageDocuments(sources: readonly SystemBSourceRef[]): Map<string, string> | undefined {
  const documents = new Map<string, string>();
  for (const source of sources) {
    const id = source.fragment?.documentId ?? source.id;
    const version = source.fragment?.documentVersion ?? source.version;
    const previous = documents.get(id);
    if (source.tool !== 'read_file' || !coverageDocument({ id, version }) || previous && previous !== version) return;
    documents.set(id, version);
  }
  return documents.size ? documents : undefined;
}
