import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ExperimentError, limits } from './provider.mjs';
import { effectiveResearchOptions } from './research-options.mjs';

export const formal5RunId = 'formal-p5-20261229';
export const formal5OfflinePrefix = 'formal-p5-offline-';
export const formal5Endpoint = 'https://api.deepseek.com';
export const formal5LiveCap = 10_000_000_000;
export const formal5DefaultOptions = Object.freeze({
  ...effectiveResearchOptions(5),
  citationCorrection: true,
  earlyProgramHint: false,
  repairDeliveryPlan: false,
});

export function validateFormal5Config(config, options, jobs, phases, offline) {
  const id = config.runId ?? '';
  const validId = offline ? id.startsWith(formal5OfflinePrefix) && id.length > formal5OfflinePrefix.length &&
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/u.test(id) : id === formal5RunId;
  if (config.matrix !== 'formal' || config.protocolVersion !== 5 || config.model !== 'deepseek-flash' ||
      config.concurrency !== 1 || config.observeInterventions === false || !validId ||
      !Number.isSafeInteger(config.cap) || config.cap <= 0 || !offline && config.cap > formal5LiveCap ||
      !isDeepStrictEqual(options, effectiveResearchOptions(5)) ||
      jobs.length !== 216 || new Set(jobs.map(job => job.id)).size !== 216 || phases !== 372 ||
      jobs.some(job => job.model !== config.model || job.blocked || job.ablation) ||
      ['A', 'B', 'C', 'D'].some(arm => jobs.filter(job => job.arm === arm).length !== 54)) {
    throw new ExperimentError('FORMAL5_CONFIGURATION_MISMATCH');
  }
}

export function sealFormal5(manifest, jobs, cap, phases) {
  const { version, runId, matrix, modelIds, rates, thinking, contextCalibration, interventionObservation, researchOptions,
    protocol, formalExecution } = manifest;
  const basis = { version, runId, matrix, modelIds, rates, thinking, contextCalibration, interventionObservation, researchOptions,
    protocol, formalExecution, jobs, cap, phases, limits };
  return createHash('sha256').update(JSON.stringify(basis)).digest('hex');
}

const fatalCodes = /^(?:PROVIDER_|BUDGET_|WORKER|SQLITE_|ERR_SQLITE_|DUPLICATE_RESERVATION$|UNKNOWN_RESERVATION$|USAGE_MISSING$|INVALID_USAGE$|RUN_CANCELLED$|SPEND_LIMIT$|GRADER_ERROR$|MEMORY_CLOSE_FAILED$|EVIDENCE_PERSISTENCE_FAILED$|ENOSPC$|EIO$|EROFS$|EDQUOT$)/u;

export function formal5SandboxStop(error) {
  return /^(?:sandbox unavailable|sandbox cleanup failed|sandbox Docker CLI unavailable|sandbox timeout)/u.test(error ?? '')
    ? 'SANDBOX_INFRASTRUCTURE_FAILED' : undefined;
}

export function formal5StopCode(event) {
  if (event.type === 'tool_receipt' && event.event?.name === 'run_js' && !event.event.ok) return formal5SandboxStop(event.event.error);
  if (event.type === 'formal5_infrastructure_error') return event.error;
  if (event.type === 'grading_error') return 'GRADER_ERROR';
  if (event.type === 'trial_error') return event.error ?? 'TRIAL_ERROR';
  const code = event.type === 'model_blocked' ? event.code :
    event.type === 'phase_end' ? event.result?.error : event.type === 'model_response' ? event.error : undefined;
  if (fatalCodes.test(code ?? '')) return code;
  if (event.type === 'model_response' && !event.usage) return 'USAGE_MISSING';
  return undefined;
}

export function formal5ScoreStop(score) {
  const results = [...Object.values(score?.science ?? {}), ...Object.values(score?.execution ?? {})];
  return !score || results.includes('scoring_error') ? 'GRADER_ERROR' : undefined;
}

export function unresolvedRemoteCharge(event) {
  // Absence of usable metering after launching transport is unresolved even when
  // the native ledger has charged the full reservation as a conservative estimate.
  return event.type === 'model_response' && !event.usage && event.intervention?.transportStarted !== false;
}

export function canReserveFirstRequest(snapshot, rates) {
  const reserve = rates.context * rates.input + limits.output * rates.output;
  return !snapshot.halted && snapshot.spent + snapshot.reserved + reserve <= snapshot.cap;
}
