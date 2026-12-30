import { createHash } from 'node:crypto';
import type { CompletionDecision } from '@ah/core';
import type { ToolEvidence } from '../planning/types';
import { inspectResearchDependencies, type ResearchDependencyNode } from '../research/task-dependencies';
import type { ResearchAcceptance, ResearchFileSnapshot, ResearchFileVersion, ResearchTaskContract, ResearchTaskReceipt } from './research-contract-types';
import { inspectResearchTask, reportInstructions } from './research-contract';

export type ResearchTaskNotice =
  | { type: 'research_progress'; acceptance: ResearchAcceptance; round: number; unchangedBatches: number;
    remaining: { rounds: number; tools: number }; guidance?: string }
  | { type: 'research_review'; acceptance: ResearchAcceptance; round: number; repair: boolean;
    status: 'ready' | 'partial' | 'blocked'; correction?: ResearchCorrection };

export interface ResearchCorrection {
  readonly state: 'not-needed' | 'unrepairable' | 'opportunity' | 'triggered' | 'rechecked';
  readonly condition: string;
  readonly fingerprints: readonly string[];
  readonly version: string;
  readonly resolved?: readonly string[];
  readonly introduced?: readonly string[];
  readonly sameCondition?: boolean;
  readonly outcome?: 'resolved' | 'progress' | 'no-progress' | 'regressed' | 'changed-condition';
}

export interface ResearchTaskInputs {
  readonly contract: ResearchTaskContract;
  readonly phaseId: string;
  readonly startedFiles: readonly ResearchFileVersion[];
  readonly priorPhaseDependencies?: readonly ResearchDependencyNode[];
  readonly priorReports?: readonly ResearchFileVersion[];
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
  #acceptedDependencies?: readonly ResearchDependencyNode[];
  #repairBaseline?: ResearchCorrection;
  #verifiedBeforeCorrection?: Set<string>;
  #publicState?: string;

  constructor(private readonly inputs: ResearchTaskInputs) {}

  get id(): string { return this.inputs.contract.id; }

  guidance(): string | undefined {
    return this.#guidance;
  }

  acceptance(): ResearchAcceptance | undefined {
    return this.#latest && structuredClone(this.#latest);
  }

  #inspect(evidence: readonly ToolEvidence[]): ResearchAcceptance {
    const { contract, phaseId, startedFiles, files, receipts, priorPhaseDependencies, priorReports } = this.inputs;
    const snapshot = files();
    const result = inspectResearchTask({ contract, phaseId, startedFiles, files: snapshot, receipts: receipts(evidence), priorPhaseDependencies, priorReports });
    const prior = this.#acceptedDependencies && inspectResearchDependencies(this.#acceptedDependencies, snapshot);
    if (!result.issues.length && result.dependencies) this.#acceptedDependencies = result.dependencies;
    this.#latest = prior ? { ...result, priorDependencyImpact: prior } : result;
    return this.#latest;
  }

  #fingerprints(acceptance: ResearchAcceptance): string[] {
    return [...new Set(acceptance.issues.flatMap(issue => issue.diagnostic ? [issue.diagnostic.fingerprint] : []))].sort();
  }

  #verified(acceptance: ResearchAcceptance): Set<string> {
    const concerns = acceptance.issues.filter(issue => issue.stage === 'report');
    return new Set([
      ...acceptance.sources.map(source => signature(['source', source.file])),
      ...(acceptance.execution?.verifiedFindings ? [signature(['execution', acceptance.execution.file,
        acceptance.execution.stdoutSha256])] : []),
      ...(acceptance.artifact && !concerns.length ? [signature(['report structure'])] : []),
    ]);
  }

  #format(acceptance: ResearchAcceptance): string[] {
    return acceptance.issues.map(({ field, message, diagnostic }) => diagnostic
      ? [diagnostic.code, diagnostic.artifact, JSON.stringify(diagnostic.pointer), 'Expected ' + diagnostic.expected,
        'Observed ' + diagnostic.observed, 'Next step ' + diagnostic.nextStep].join(' | ')
      : field + ' ' + message);
  }

  committed(evidence: readonly ToolEvidence[], newEvidence: readonly ToolEvidence[],
    round: number, remaining: { rounds: number; tools: number }): void {
    const acceptance = this.#inspect(evidence);
    const versions = this.inputs.files().map(({ path, sha256 }) => [path, sha256]).sort(([a], [b]) => a.localeCompare(b));
    let progressed = false;
    if (this.inputs.contract.version === 3) {
      const state = signature([this.#fingerprints(acceptance), acceptance.sources.map(source => source.file),
        acceptance.execution?.verifiedFindings === true, acceptance.binding?.script]);
      progressed = this.#publicState === undefined || this.#publicState !== state && !this.#seen.has(state);
      this.#publicState = state;
      this.#seen.add(state);
    } else for (const { call, result } of newEvidence) {
      // Ignore receipt IDs and timing. The same operation on the same content can still recover if it succeeds.
      const key = signature([versions, call.name, call.arguments, result.ok ? result.value : false]);
      if (result.ok && !this.#seen.has(key)) progressed = true;
      this.#seen.add(key);
    }
    this.#unchangedBatches = progressed ? 0 : this.#unchangedBatches + 1;
    const open = this.#format(acceptance).slice(0, 6).join('\n').slice(0, 2600);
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
    const bound = this.inputs.contract.version === 3;
    const blocked = bound && acceptance.issues.some(issue => issue.diagnostic?.disposition === 'blocked');
    const repair = !ready && !blocked && canRevise && !this.#repaired && this.inputs.canRepair?.() !== false;
    const correction = bound ? this.#correction(acceptance, normal, ready, blocked, repair) : undefined;
    this.inputs.notify?.({ type: 'research_review', acceptance, round, repair, status: ready ? 'ready' : partial ? 'partial' : 'blocked',
      ...(correction ? { correction } : {}) });
    if (ready) return { action: 'accept' };
    const feedback = [
      ...this.#format(acceptance),
      ...(!normal ? ['A nonempty final answer is required.'] : []),
    ].join('\n').slice(0, 2800);
    if (repair) {
      this.#repaired = true;
      return { action: 'revise', feedback: '请在终答前修正以下公开验收问题。\n' + feedback + '\n\n'
        + (bound ? '只修复以上问题并保留不受影响的已核验内容。本阶段仅请求此一次纠偏。' : reportInstructions(this.inputs.contract)) };
    }
    return { action: 'reject', error: { code: partial ? 'RESEARCH_TASK_PARTIAL' : 'RESEARCH_TASK_BLOCKED', message: feedback } };
  }

  #correction(acceptance: ResearchAcceptance, normal: boolean, ready: boolean, blocked: boolean, repair: boolean): ResearchCorrection {
    const fingerprints = this.#fingerprints(acceptance);
    if (!normal) fingerprints.push(signature(['FINAL_ANSWER_REQUIRED']));
    const files = this.inputs.files();
    const condition = signature([this.inputs.phaseId, this.inputs.contract, files.filter(file => file.input)
      .map(({ path, sha256, revision }) => [path, sha256, revision]).sort()]);
    const version = signature(files.map(({ path, sha256, revision }) => [path, sha256, revision]).sort());
    const baseline = this.#repairBaseline;
    const verified = this.#verified(acceptance);
    if (baseline) {
      const sameCondition = condition === baseline.condition;
      const resolved = baseline.fingerprints.filter(key => !fingerprints.includes(key));
      const introduced = fingerprints.filter(key => !baseline.fingerprints.includes(key));
      const lost = [...this.#verifiedBeforeCorrection ?? []].some(key => !verified.has(key));
      return { state: 'rechecked', condition, fingerprints, version, sameCondition, resolved, introduced,
        outcome: !sameCondition ? 'changed-condition' : ready ? 'resolved' :
          lost ? 'regressed' : resolved.length || [...verified].some(key => !this.#verifiedBeforeCorrection?.has(key)) ?
            'progress' : 'no-progress' };
    }
    const result: ResearchCorrection = { state: ready ? 'not-needed' : blocked ? 'unrepairable' : repair ? 'triggered' :
      'opportunity', condition, fingerprints, version };
    if (repair) {
      this.#repairBaseline = result;
      this.#verifiedBeforeCorrection = verified;
    }
    return result;
  }
}
