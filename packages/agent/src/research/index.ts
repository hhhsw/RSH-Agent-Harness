// 公开科研工具、比较服务和可持久化证据的类型，供可信宿主装配。
export { ResearchEvidenceStore } from './evidence-store';
export { LocalResearchEvidence } from './comparison';
export { createResearchToolSource } from './tool-source';
export type {
  ResearchCheck, ResearchComparisonInput, ResearchComparisonOutcome, ResearchComparisonResult, ResearchSourceRefresh,
} from './comparison';
export type { ResearchMeasurement } from './report-table';
export type {
  ResearchCitation, ResearchCitationReference, ResearchClaim, ResearchClaimInput, ResearchClaimStatus,
  ResearchDependency, ResearchDependencyInput, ResearchDependencyKind, ResearchEvidenceRelation, ResearchLocation,
  ResearchSourceIssue, ResearchSourceObservation, ResearchSourceVersion,
} from './evidence-types';
export { inspectResearchDependencies } from './task-dependencies';
export type { ResearchDependencyNode, ResearchDependencyImpact } from './task-dependencies';
export { compareVersionedRows, type VersionedRows } from './version-comparison';
export type { ResearchVersionSemanticRule } from './version-semantics';
export type { ResearchPhaseExecution } from './phase-execution';
