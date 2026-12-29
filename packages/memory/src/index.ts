// 公开 System B 和旧版 Markdown 提供方的接口，试迁移入口独立于运行时装配。
export {
  MEMORY_DOCUMENT_TITLE,
  MEMORY_KEY_PATTERN,
  MEMORY_MAX_BYTES,
  MemoryCapacityError,
  MemoryConflictError,
  MemoryOwnershipError,
  digestOf,
  emptyDocument,
  memoryScopeKey,
  parseDocument,
  renderDocument,
  validateDocument,
} from './provider';
export type {
  MemoryAudience,
  MemoryChange,
  MemoryDocument,
  MemoryEntry,
  MemoryOperationRow,
  MemoryProvider,
  MemoryReceipt,
  MemoryReceiptStore,
  MemoryScopeRef,
  ScopedMemory,
  MemoryWriteTransaction,
} from './provider';
export { InMemoryMemoryReceiptStore } from './receipt-stores';
export {
  InMemoryDocumentBackend,
  MarkdownDocumentBackend,
  MarkdownMemoryProvider,
} from './markdown-provider';
export type {
  MarkdownMemoryProviderOptions,
  MemoryDocumentBackend,
  MemoryGovernance,
} from './markdown-provider';
export { memoryTools } from './memory-tools';
export type { MemoryToolsOptions } from './memory-tools';
export { openWorkspaceMemory } from './local-memory';
export type { LocalMemoryChange, LocalMemoryKind } from './local-memory';
export { openSystemB, resolveSystemBDirectory, SystemBStore } from './system-b/store';
export { extractSystemBMemory } from './system-b/extraction';
export { listSystemBLocators, makeSystemBFragmentSource, systemBSourceCurrent } from './system-b/fragments';
export { SYSTEM_B_TYPES } from './system-b/types';
export type {
  SystemBAuditRecord, SystemBCandidate, SystemBConfidence, SystemBEntry, SystemBEntryRef, SystemBEvidenceInvalidation,
  SystemBEvidenceRefresh, SystemBFeedback, SystemBFeedbackItem, SystemBFragment,
  SystemBExtractionRequest, SystemBExtractionResult, SystemBOptions, SystemBPendingReview, SystemBProjection, SystemBReceipt,
  SystemBLocator, SystemBReconciliation, SystemBRecord, SystemBScope, SystemBSource, SystemBSourceRef, SystemBState,
  SystemBTransition, SystemBType, SystemBVerification, SystemBVerificationCheck,
} from './system-b/types';
export { trialMigrateSystemB } from './system-b/migration';
export type { SystemBMigrationOptions } from './system-b/migration';
