/** Correlates a host-owned memory extraction with the originating runtime operation. */
export interface MemoryExtractionOrigin {
  readonly id: string;
  readonly sessionId: string;
  readonly branchId: string;
  readonly turnId: string;
  readonly taskId?: string;
}

export interface MemoryExtractionSourceGrant {
  readonly id: string;
  readonly version: string;
}

export interface MemoryExtractionContext extends MemoryExtractionOrigin {
  /** Exact source versions the host may expose to the candidate-producing worker. */
  readonly allowedSources: readonly MemoryExtractionSourceGrant[];
  /** Absolute expiry, in Unix epoch milliseconds. */
  readonly deadline: number;
  /** The host aborts outstanding work on cancellation and ignores late replies. */
  readonly signal: AbortSignal;
}
