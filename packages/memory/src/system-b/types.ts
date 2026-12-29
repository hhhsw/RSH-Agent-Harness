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

export interface SystemBCandidate {
  text: string;
  type: SystemBType;
  confidence: SystemBConfidence;
  sourceIds: readonly string[];
  tags?: readonly string[];
  evidenceIds?: readonly string[];
  corrects?: SystemBEntryRef;
  conditions?: readonly string[];
  upstream?: readonly SystemBEntryRef[];
}

export interface SystemBOptions {
  directory: string;
  principal: string;
  project?: string;
  session?: string;
  branch?: string;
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
  upstream?: SystemBEntryRef[];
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
  upstream?: SystemBEntryRef[];
  feedback?: SystemBFeedbackItem[];
  checkId?: string;
  reviewedOperation?: string;
  at: number;
}

// 治理审计可以保留待审候选。常规写入回执只返回决定和相关元数据。
export interface SystemBAuditRecord extends SystemBReceipt {
  pending?: Pick<SystemBCandidate, 'text' | 'type' | 'confidence' | 'tags' | 'evidenceIds' | 'corrects' | 'conditions' | 'upstream'>;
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
  signal?: AbortSignal;
}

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
  omitted: { id: string; reason: 'category-limit' | 'token-budget' | 'verification-state' }[];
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
}

export interface SystemBExtractionResult {
  status: 'completed' | 'empty' | 'cancelled' | 'timed-out' | 'invalid' | 'failed';
  requestId: string;
  receipts: SystemBReceipt[];
  error?: string;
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
