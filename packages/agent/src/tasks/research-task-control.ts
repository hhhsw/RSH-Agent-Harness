import { createHash } from 'node:crypto';
import type { CompletionDecision } from '@ah/core';
import type { ToolEvidence } from '../planning/types';
import type { ResearchAcceptance, ResearchFileSnapshot, ResearchFileVersion, ResearchTaskContract, ResearchTaskReceipt } from './research-contract-types';
import { inspectResearchTask, reportInstructions } from './research-contract';

export type ResearchTaskNotice =
  | { type: 'research_progress'; acceptance: ResearchAcceptance; round: number; unchangedBatches: number;
    remaining: { rounds: number; tools: number }; guidance?: string }
  | { type: 'research_review'; acceptance: ResearchAcceptance; round: number; repair: boolean;
    status: 'ready' | 'partial' | 'blocked' };

export interface ResearchTaskInputs {
  readonly contract: ResearchTaskContract;
  readonly phaseId: string;
  readonly startedFiles: readonly ResearchFileVersion[];
  files(): readonly ResearchFileSnapshot[];
  receipts(evidence: readonly ToolEvidence[]): readonly ResearchTaskReceipt[];
  canRepair?(): boolean;
  candidateText?(text: string): string;
  notify?(event: ResearchTaskNotice): void;
}

function signature(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : item);
  return createHash('sha256').update(canonical ?? 'null').digest('hex');
}

export class ResearchTaskControl {
  #seen = new Set<string>();
  #unchangedBatches = 0;
  #repaired = false;
  #guidance?: string;
  #latest?: ResearchAcceptance;

  constructor(private readonly inputs: ResearchTaskInputs) {}

  get id(): string { return this.inputs.contract.id; }

  guidance(): string | undefined {
    return this.#guidance;
  }

  acceptance(): ResearchAcceptance | undefined {
    return this.#latest && structuredClone(this.#latest);
  }

  #inspect(evidence: readonly ToolEvidence[]): ResearchAcceptance {
    const { contract, phaseId, startedFiles, files, receipts } = this.inputs;
    const result = inspectResearchTask({ contract, phaseId, startedFiles, files: files(), receipts: receipts(evidence) });
    this.#latest = result;
    return result;
  }

  committed(evidence: readonly ToolEvidence[], newEvidence: readonly ToolEvidence[],
    round: number, remaining: { rounds: number; tools: number }): void {
    const acceptance = this.#inspect(evidence);
    const versions = this.inputs.files().map(({ path, sha256 }) => [path, sha256]).sort(([a], [b]) => a.localeCompare(b));
    let progressed = false;
    for (const { call, result } of newEvidence) {
      // Ignore receipt IDs and timing. The same operation on the same content can still recover if it succeeds.
      const key = signature([versions, call.name, call.arguments, result.ok ? result.value : false]);
      if (result.ok && !this.#seen.has(key)) progressed = true;
      this.#seen.add(key);
    }
    this.#unchangedBatches = progressed ? 0 : this.#unchangedBatches + 1;
    const open = acceptance.issues.slice(0, 6).map(({ field, message }) => field + ' ' + message).join('; ');
    if (!acceptance.issues.length) {
      this.#guidance = 'The current artifacts meet the public checks. Finish with a concise final answer identifying the deliverable and any limitations.';
    } else if (remaining.rounds <= 2 || remaining.tools <= 2) {
      this.#guidance = 'A final response opportunity is approaching. Prioritize the remaining public checks and report any open work. ' + open;
    } else if (this.#unchangedBatches >= 2) {
      this.#guidance = 'Recent tool batches did not add verification progress. Replan using the current evidence or repair the operation before retrying. ' + open;
    } else {
      this.#guidance = undefined;
    }
    this.inputs.notify?.({ type: 'research_progress', acceptance, round, remaining,
      unchangedBatches: this.#unchangedBatches, ...(this.#guidance ? { guidance: this.#guidance } : {}) });
  }

  review(evidence: readonly ToolEvidence[], round: number, candidateText: string, canRevise: boolean): CompletionDecision {
    const acceptance = this.#inspect(evidence);
    const normal = !!(this.inputs.candidateText?.(candidateText) ?? candidateText).trim();
    const ready = normal && !acceptance.issues.length;
    const partial = !!(acceptance.artifact || acceptance.execution || acceptance.sources.length);
    const repair = !ready && canRevise && !this.#repaired && this.inputs.canRepair?.() !== false;
    this.inputs.notify?.({ type: 'research_review', acceptance, round, repair, status: ready ? 'ready' : partial ? 'partial' : 'blocked' });
    if (ready) return { action: 'accept' };
    const feedback = [
      ...acceptance.issues.map(({ field, message }) => field + ' ' + message),
      ...(!normal ? ['A nonempty final answer is required.'] : []),
    ].join('\n').slice(0, 2800);
    if (repair) {
      this.#repaired = true;
      return { action: 'revise', feedback: '请在终答前修正以下公开验收问题。\n' + feedback
        + '\n\n' + reportInstructions(this.inputs.contract) };
    }
    return { action: 'reject', error: { code: partial ? 'RESEARCH_TASK_PARTIAL' : 'RESEARCH_TASK_BLOCKED', message: feedback } };
  }
}
