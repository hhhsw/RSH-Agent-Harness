import type { ResearchDependencyImpact, ResearchDependencyNode } from '../research/task-dependencies';
import type { ResearchVersionSemanticRule } from '../research/version-semantics';

// A public schema carries structural constraints without the independent scorer's expected results.
export type ResearchField = { readonly nullable?: boolean } & (
  | { readonly type: 'string'; readonly enum?: readonly string[]; readonly pattern?: string; readonly minLength?: number }
  | { readonly type: 'boolean' }
  | { readonly type: 'number' | 'integer'; readonly min?: number; readonly max?: number; readonly unit?: string }
  | { readonly type: 'object'; readonly fields: Readonly<Record<string, ResearchField>> }
  | { readonly type: 'record'; readonly values: ResearchField; readonly minEntries?: number }
  | { readonly type: 'array'; readonly items: ResearchField; readonly length?: number; readonly maxLength?: number; readonly uniqueBy?: string;
    readonly requiredValues?: readonly string[] });

export interface ResearchTaskContract {
  readonly version: 1 | 2 | 3;
  readonly id: string;
  readonly goal: string;
  readonly requiredSources: readonly string[];
  readonly report: { readonly kind: string; readonly fields: Readonly<Record<string, ResearchField>> };
  readonly program?: { readonly freshScript?: boolean; readonly stdout?: ResearchField };
  readonly priorReport?: 'read-and-cite';
  readonly sourceChecks?: readonly ResearchSourceCheck[];
  readonly semantics?: readonly ResearchSemanticRule[];
  readonly constraints: readonly string[];
  readonly permissions: { readonly tools: readonly string[]; readonly inputs: 'read-only' };
  readonly budget: { readonly maxRounds: number; readonly maxToolCalls: number };
}

export type ResearchSemanticRule =
  | { readonly rule: 'paper-comparison'; readonly source: string; readonly pair: readonly [string, string] }
  | { readonly rule: 'iris-fraction'; readonly data: string; readonly originalProgram: string }
  | { readonly rule: 'adjudicated-accuracy'; readonly data: string; readonly method: string;
    readonly baseline?: string; readonly revision?: string; readonly includeScope?: boolean }
  | ResearchVersionSemanticRule;

export interface ResearchSemanticCheck {
  readonly field: string;
  readonly status: 'verified' | 'incorrect' | 'pending-review' | 'missing-evidence';
  readonly message: string;
}

export type ResearchSourceCheck =
  | { readonly rule: 'rows'; readonly source: string; readonly reportField: string;
    readonly key: string; readonly fields: readonly string[] }
  | { readonly rule: 'field'; readonly source: string; readonly sourceField: string; readonly reportField: string }
  | { readonly rule: 'text'; readonly source: string; readonly reportField: string };

export interface ResearchFileVersion {
  readonly path: string;
  readonly sha256: string;
  readonly revision: number;
}

export interface ResearchFileSnapshot extends ResearchFileVersion {
  readonly content: string;
  readonly input: boolean;
}

interface ReceiptIdentity {
  readonly version: 1 | 2;
  readonly phaseId: string;
  readonly id: string;
}

export type ResearchTaskReceipt = ReceiptIdentity & (
  | { readonly operation: 'read' | 'write'; readonly outcome: 'success'; readonly file: ResearchFileVersion }
  | { readonly operation: 'run'; readonly outcome: 'success'; readonly file: ResearchFileVersion;
    readonly inputs: readonly ResearchFileVersion[]; readonly stdoutSha256: string;
    readonly stdout: string; readonly arguments?: readonly string[] }
);

export interface ResearchDiagnostic {
  readonly code: string;
  readonly artifact: string;
  readonly pointer: string;
  readonly expected: string;
  readonly observed: string;
  readonly nextStep: string;
  readonly disposition: 'repairable' | 'blocked';
  readonly fingerprint: string;
}

export interface ResearchAcceptanceIssue {
  readonly stage: 'sources' | 'report' | 'execution';
  readonly field: string;
  readonly message: string;
  readonly diagnostic?: ResearchDiagnostic;
}

export interface ResearchDeclaration {
  readonly id: string;
  readonly artifactReceiptId: string;
  readonly artifact: ResearchFileVersion;
  readonly field: string;
  readonly sources: readonly { readonly receiptId: string; readonly file: ResearchFileVersion }[];
  readonly runReceiptId?: string;
}

export interface ResearchAcceptance {
  readonly contractId: string;
  readonly contractVersion: ResearchTaskContract['version'];
  readonly phaseId: string;
  readonly issues: readonly ResearchAcceptanceIssue[];
  readonly artifact?: { readonly file: ResearchFileVersion; readonly receiptId: string };
  readonly execution?: { readonly file: ResearchFileVersion; readonly receiptId: string; readonly stdoutSha256: string;
    readonly verifiedFindings?: boolean };
  readonly binding?: {
    readonly report: ResearchFileVersion;
    readonly reportReceiptId: string;
    readonly script: ResearchFileVersion;
    readonly runReceiptId: string;
    readonly arguments: readonly string[];
    readonly workspace: readonly ResearchFileVersion[];
    readonly workspaceSha256: string;
    readonly stdoutSha256: string;
  };
  readonly sources: readonly { readonly file: ResearchFileVersion; readonly receiptId: string }[];
  readonly declarations: readonly ResearchDeclaration[];
  readonly semantics?: readonly ResearchSemanticCheck[];
  readonly proseValidationVersion?: number;
  readonly rerun?: ResearchFileVersion;
  readonly dependencies?: readonly ResearchDependencyNode[];
  readonly priorDependencyImpact?: Readonly<Record<string, ResearchDependencyImpact>>;
  readonly priorPhaseDependencyImpact?: Readonly<Record<string, ResearchDependencyImpact>>;
}
