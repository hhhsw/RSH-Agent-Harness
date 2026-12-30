import type { SystemBGroupedComparisonMapping } from './evidence-comparison';

export const SYSTEM_B_TYPES = [
  'architecture', 'convention', 'decision', 'error-solution', 'pattern', 'pitfall', 'preference',
  'hypothesis', 'method', 'experiment', 'finding', 'limitation', 'observation', 'progress',
] as const;
export type SystemBType = typeof SYSTEM_B_TYPES[number];
export type SystemBScope = 'user' | 'project' | 'session';
// 置信度描述候选的陈述性质，验证状态反映后续证据检查，生命周期另行记录。
export type SystemBConfidence = 'fact' | 'inferred' | 'experimental';
export type SystemBState = 'active' | 'disabled' | 'superseded' | 'invalidated' | 'deleted';
export type SystemBVerification = 'unverified' | 'supported' | 'conflicted' | 'refuted' | 'needs-review';

export type SystemBLocator =
  | { kind: 'json-pointer'; pointer: string; independent?: true }
  | { kind: 'csv-cell'; row: string; column: string };

export interface SystemBFragment {
  locator: SystemBLocator;
  documentId: string;
  documentVersion: string;
  digest: string;
}

export interface SystemBEntryRef {
  id: string;
  digest: string;
}

export interface SystemBSourceRef {
  id: string;
  version: string;
  session?: string;
  branch?: string;
  task?: string;
  tool?: string;
  fragment?: SystemBFragment;
}
export interface SystemBSource extends SystemBSourceRef {
  text: string;
}

/** Explicit experimental dimensions. Missing dimensions remain unknown. */
export interface SystemBResearchConditions {
  subject: string;
  metric: string;
  dataset: string;
  datasetVersion: string;
  split: string;
  model?: string;
  modelVersion?: string;
  method?: string;
  setting?: string;
  batchSize?: string;
  environment?: string;
  unit?: string;
}

export interface SystemBCandidate {
  text: string;
  type: SystemBType;
  confidence: SystemBConfidence;
  sourceIds: readonly string[];
  tags?: readonly string[];
  evidenceIds?: readonly string[];
  corrects?: SystemBEntryRef;
  conditions?: readonly string[];
  research?: SystemBResearchConditions;
  upstream?: readonly SystemBEntryRef[];
}

export interface SystemBOptions {
  directory: string;
  principal: string;
  project?: string;
  session?: string;
  branch?: string;
  /** Opt in to evidence-bound publication. The trusted host must check live authorization and versions. */
  evidencePolicy?: SystemBEvidencePolicy;
}

export type SystemBEvidenceOffer =
  | { id: string; kind: 'rule'; sourceId: string; sourceVersion: string }
  | { id: string; kind: 'recheck'; sourceId: string }
  /** A host-read JSON fragment and the exact version of its containing document. */
  | { id: string; kind: 'recheck-fragment'; sourceId: string; sourceVersion: string }
  | { id: string; kind: 'grouped-comparison'; role: 'current' | 'historical'; mapping: SystemBGroupedComparisonMapping };

export interface SystemBRecheckFragmentLocation {
  path: string;
  pointer: string;
  version: string;
}

export interface SystemBEvidenceGrant {
  purpose: 'method' | 'result' | 'review';
  options: readonly SystemBEvidenceOffer[];
}

export interface SystemBEvidencePolicy {
  isCurrent(input: { scope: SystemBScope; sources: readonly SystemBSourceRef[]; offer: SystemBEvidenceOffer }):
    boolean | 'version-changed';
  coverage?: SystemBEvidenceCoveragePolicy;
}

/** Stable host study identity and ordinal within the bound project. */
export interface SystemBEvidenceCoverageContext {
  study: string;
  stage: number;
}

export type SystemBEvidenceCoverageDocument = Pick<SystemBSourceRef, 'id' | 'version'>;

export interface SystemBEvidenceCoveragePolicy {
  /** Host confirms this document version has a successful read receipt in this stage's retention opportunity. */
  wasRead(input: SystemBEvidenceCoverageContext & { source: SystemBEvidenceCoverageDocument }): boolean;
  /** Host confirms the original document is still available under its live read authorization. */
  isReadable(input: SystemBEvidenceCoverageContext & { id: string }): boolean;
  /** Host confirms the current document metadata is explicitly public and readable in this stage. */
  isPublic(input: SystemBEvidenceCoverageContext & { source: SystemBEvidenceCoverageDocument }): boolean;
}

export interface SystemBEvidenceCoverageItem extends SystemBEvidenceCoverageDocument {
  status: 'unchanged' | 'version-changed' | 'outside-prior-coverage';
}

/** Trusted SDK caller selects from the same finite grant used by model extraction. */
export interface SystemBEvidenceRecord extends Omit<SystemBRecord, 'candidate'> {
  evidence: SystemBEvidenceGrant;
  optionId: string;
  upstream?: readonly SystemBEntryRef[];
}

export interface SystemBEntry {
  id: string;
  scope: SystemBScope;
  type: SystemBType;
  text: string;
  tags: string[];
  sources: SystemBSourceRef[];
  evidenceIds: string[];
  conditions?: string[];
  research?: SystemBResearchConditions;
  upstream?: SystemBEntryRef[];
  evidenceAction?: SystemBEvidenceAction;
  /** Location for a fresh authorized read. This does not certify a claim. */
  recheckFragment?: SystemBRecheckFragmentLocation;
  confidence: SystemBConfidence;
  verification: SystemBVerification;
  state: SystemBState;
  digest: string;
  createdAt: number;
  updatedAt: number;
  previousId?: string;
  nextId?: string;
  accesses: number;
}

export interface SystemBReceipt {
  operation: string;
  requestId: string;
  actor: string;
  scope: SystemBScope;
  candidateId: string;
  decision: 'committed' | 'rejected' | 'duplicate' | 'pending' | 'transitioned' | 'observed';
  reason: string;
  sources: SystemBSourceRef[];
  entryId?: string;
  digest?: string;
  affectedIds?: string[];
  retainedIds?: string[];
  evidenceKind?: 'recheck-fragment';
  evidenceActions?: { id: string; action: SystemBEvidenceAction | 'retain' }[];
  upstream?: SystemBEntryRef[];
  feedback?: SystemBFeedbackItem[];
  checkId?: string;
  reviewedOperation?: string;
  at: number;
}

// 治理审计可以保留待审候选。常规写入回执只返回决定和相关元数据。
export interface SystemBAuditRecord extends SystemBReceipt {
  pending?: Pick<SystemBCandidate, 'text' | 'type' | 'confidence' | 'tags' | 'evidenceIds' | 'corrects' | 'conditions' | 'research' | 'upstream'>;
}

export interface SystemBRecord {
  operation: string;
  requestId: string;
  actor: string;
  scope: SystemBScope;
  candidate: SystemBCandidate;
  sources: readonly SystemBSource[];
  signal?: AbortSignal;
}

export interface SystemBTransition {
  operation: string;
  requestId: string;
  actor: string;
  scope: SystemBScope;
  id: string;
  expectedDigest: string;
  state: 'disabled' | 'invalidated' | 'deleted';
  signal?: AbortSignal;
}

export interface SystemBEvidenceInvalidation {
  operation: string;
  requestId: string;
  actor: string;
  scope: SystemBScope;
  evidenceId: string;
  /** Omit to retire this evidence ID for every version in the selected scope. */
  version?: string;
  signal?: AbortSignal;
}

/** Trusted snapshot of a previously observed document and its current replacement, if present. */
export interface SystemBEvidenceRefresh {
  operation: string;
  requestId: string;
  actor: string;
  scope: SystemBScope;
  document: { id: string; version: string };
  replacement?: string;
  granularity?: 'fragment' | 'file';
  /** Persist the appropriate research follow-up for retired entries. */
  classify?: boolean;
  signal?: AbortSignal;
}

export type SystemBEvidenceAction = 'invalidate' | 'recompute' | 'recheck' | 'suspend';

export interface SystemBFeedbackItem extends SystemBEntryRef {
  activity: 'projected' | 'cited' | 'rechecked';
  outcome: 'observed' | 'current' | 'stale' | 'unverified' | 'unknown';
}

export interface SystemBFeedback {
  operation: string;
  requestId: string;
  actor: string;
  scope: SystemBScope;
  items: readonly SystemBFeedbackItem[];
  signal?: AbortSignal;
}

export interface SystemBProjection {
  text: string;
  entries: SystemBEntry[];
  omitted: { id: string; reason: 'category-limit' | 'token-budget' | 'verification-state' | 'evidence-not-current' }[];
  eligible?: number;
  estimatedTokens: number;
  degraded: string[];
}

export interface SystemBReconciliation {
  entries: number;
  indexed: number;
  repairedOrphans: string[];
  degraded: string[];
}

export interface SystemBExtractionRequest {
  id: string;
  purpose: 'remember' | 'correct' | 'retain';
  instruction: string;
  scope: SystemBScope;
  deadline: number;
  sources: readonly SystemBSource[];
  /** Host-authorized entry and version for an explicit correction. */
  corrects?: SystemBCandidate['corrects'];
  /** Host-authorized versions of prior claims that the extractor can cite. Same scope only. */
  upstream?: readonly SystemBEntryRef[];
  /** Host-observed whole documents required for candidates without an exact narrow source. */
  requiredWholeSources?: readonly string[];
  /** Only independently authorized exact evidence may omit conservative dependencies. */
  dependencyMode?: 'atomic';
  /** Host-declared complete method documents. Only exact standalone quotations may use one independently. */
  independentMethodSources?: readonly string[];
  /** Host-authorized purposes and evidence selections. Required for evidence-bound stores. */
  evidence?: SystemBEvidenceGrant;
  /** Host context for an authorized, successful research phase. Only for project evidence retention. */
  coverage?: SystemBEvidenceCoverageContext;
}

export interface SystemBExtractionResult {
  status: 'completed' | 'empty' | 'cancelled' | 'timed-out' | 'invalid' | 'failed';
  requestId: string;
  receipts: SystemBReceipt[];
  error?: string;
  diagnostics?: SystemBExtractionDiagnostics;
}

export type SystemBExtractionReason = 'truncated' | 'response-format' | 'response-too-large' | 'field-type'
  | 'candidate-limit' | 'source-unauthorized' | 'version-changed' | 'dependency-invalid' | 'internal-error' | 'model-error'
  | 'request-blocked' | 'evidence-insufficient' | 'research-fields-missing' | 'purpose-unauthorized';

/** Fixed categories from a trusted extraction adapter after request admission and metering. */
export type SystemBExtractionModelFailure = 'response-format' | 'request-blocked' | 'timed-out' | 'cancelled' | 'model-error';

export interface SystemBExtractionIssue {
  /** Zero-based position in a parsed batch. */
  candidate: number;
  field: 'option' | 'candidate' | 'sourceIds' | 'evidenceIds' | 'corrects' | 'upstream' | 'research'
    | `research.${'subject' | 'metric' | 'dataset' | 'datasetVersion' | 'split'}`;
  reason: SystemBExtractionReason;
}

export interface SystemBExtractionDiagnostics {
  reasons: readonly SystemBExtractionReason[];
  formatCorrection?: 'unwrapped-json' | 'model-resubmission';
  issues?: readonly SystemBExtractionIssue[];
  candidates?: number;
}

export interface SystemBExtractionValidation {
  /** Admit at most one format-only resubmission using the same model, budget and ledger. */
  admitFormatRetry?: (input: { signal: AbortSignal; deadline: number }) => boolean | Promise<boolean>;
}

/** From the trusted host after a check has verified this exact evidence version. */
export interface SystemBPendingReview {
  operation: string;
  requestId: string;
  actor: string;
  scope: SystemBScope;
  pendingOperation: string;
  checkId: string;
  decision: 'approve' | 'reject';
  evidence?: readonly Pick<SystemBSourceRef, 'id' | 'version'>[];
  supersedes?: NonNullable<SystemBCandidate['corrects']>;
  signal?: AbortSignal;
}

export interface SystemBVerificationCheck {
  operation: string;
  requestId: string;
  actor: string;
  scope: SystemBScope;
  id: string;
  expectedDigest: string;
  checkId: string;
  evidence: readonly Pick<SystemBSourceRef, 'id' | 'version'>[];
  outcome: 'supported' | 'conflicted' | 'refuted';
  signal?: AbortSignal;
}
