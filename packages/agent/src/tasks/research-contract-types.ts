// A public schema carries structural constraints without the independent scorer's expected results.
export type ResearchField =
  | { readonly type: 'string'; readonly enum?: readonly string[]; readonly pattern?: string; readonly minLength?: number }
  | { readonly type: 'boolean' }
  | { readonly type: 'number' | 'integer'; readonly min?: number; readonly max?: number; readonly unit?: string }
  | { readonly type: 'object'; readonly fields: Readonly<Record<string, ResearchField>> }
  | { readonly type: 'record'; readonly values: ResearchField; readonly minEntries?: number }
  | { readonly type: 'array'; readonly items: ResearchField; readonly length?: number; readonly uniqueBy?: string;
    readonly requiredValues?: readonly string[] };

export interface ResearchTaskContract {
  readonly version: 1;
  readonly id: string;
  readonly goal: string;
  readonly requiredSources: readonly string[];
  readonly report: { readonly kind: string; readonly fields: Readonly<Record<string, ResearchField>> };
  readonly program?: { readonly freshScript?: boolean };
  readonly sourceChecks?: readonly ResearchSourceCheck[];
  readonly constraints: readonly string[];
  readonly permissions: { readonly tools: readonly string[]; readonly inputs: 'read-only' };
  readonly budget: { readonly maxRounds: number; readonly maxToolCalls: number };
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
  readonly version: 1;
  readonly phaseId: string;
  readonly id: string;
}

export type ResearchTaskReceipt = ReceiptIdentity & (
  | { readonly operation: 'read' | 'write'; readonly outcome: 'success'; readonly file: ResearchFileVersion }
  | { readonly operation: 'run'; readonly outcome: 'success'; readonly file: ResearchFileVersion;
    readonly inputs: readonly ResearchFileVersion[]; readonly stdoutSha256: string;
    readonly stdout: string }
);

export interface ResearchAcceptanceIssue {
  readonly stage: 'sources' | 'report' | 'execution';
  readonly field: string;
  readonly message: string;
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
  readonly contractVersion: 1;
  readonly phaseId: string;
  readonly issues: readonly ResearchAcceptanceIssue[];
  readonly artifact?: { readonly file: ResearchFileVersion; readonly receiptId: string };
  readonly execution?: { readonly file: ResearchFileVersion; readonly receiptId: string; readonly stdoutSha256: string };
  readonly sources: readonly { readonly file: ResearchFileVersion; readonly receiptId: string }[];
  readonly declarations: readonly ResearchDeclaration[];
}
