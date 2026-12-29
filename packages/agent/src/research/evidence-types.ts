export type ResearchSourceIssue = 'missing' | 'unreadable' | 'changed-during-read';

export interface ResearchSourceVersion {
  readonly id: string;
  readonly path: string;
  readonly sha256: string | null;
  readonly issue: ResearchSourceIssue | null;
  readonly current: boolean;
}

export interface ResearchSourceObservation {
  readonly path: string;
  readonly previousId?: string;
  readonly content:
    | { readonly sha256: string; readonly text: string }
    | { readonly issue: ResearchSourceIssue };
}

// 行位置配合原文存储，允许复核引用是否精确匹配被冻结的来源版本。
export interface ResearchLocation {
  readonly headerLine: number;
  readonly headerQuote: string;
  readonly rowLine: number;
  readonly quote: string;
  readonly tableHeading?: string;
}

export interface ResearchCitation extends ResearchLocation {
  readonly id: string;
  readonly version: ResearchSourceVersion;
}

export interface ResearchCitationReference {
  readonly versionId: string;
  readonly location: ResearchLocation;
}

export type ResearchEvidenceRelation = 'supports' | 'contradicts';
export type ResearchClaimStatus = 'supported' | 'conflicted' | 'refuted' | 'pending-recheck';

export interface ResearchClaimInput {
  readonly text: string;
  readonly links: readonly {
    readonly relation: ResearchEvidenceRelation;
    readonly citation: ResearchCitationReference;
  }[];
}

export interface ResearchClaim {
  readonly id: string;
  readonly text: string;
  readonly status: ResearchClaimStatus;
  readonly links: readonly { readonly relation: ResearchEvidenceRelation; readonly citation: ResearchCitation }[];
}

export type ResearchDependencyKind = 'check' | 'memory';

export interface ResearchDependencyInput {
  readonly kind: ResearchDependencyKind;
  readonly id: string;
  readonly claimIds: readonly string[];
}

export interface ResearchDependency extends ResearchDependencyInput {
  readonly status: 'current' | 'pending-recheck';
  readonly affectedClaimIds: readonly string[];
}
