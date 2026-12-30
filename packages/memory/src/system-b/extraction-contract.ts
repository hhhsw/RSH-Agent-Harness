import type { ModelOutput } from '@ah/core';
import { bindCandidate, candidateConfidences, candidateFieldLimits, candidateFields, validCandidate, validCorrection } from './governance';
import { optionalResearchFields, requiredResearchFields } from './research';
import { SYSTEM_B_TYPES } from './types';
import type { SystemBCandidate, SystemBExtractionIssue, SystemBExtractionReason, SystemBExtractionRequest, SystemBSource } from './types';

export const extractionCandidateLimit = 16;
const maxBytes = 140_000;
const researchFields = Object.fromEntries(requiredResearchFields.map(field => [field, '<exact stated ' + field + '>']));

export const extractionContract = [
  'Return exactly one JSON object with only the key "candidates", an array of at most ' + extractionCandidateLimit + ' objects.',
  'Use only these candidate fields. Required: ' + candidateFields.required.join(', ') + '. Optional: ' + candidateFields.optional.join(', ') + '.',
  '"text" is a nonempty supported claim of at most ' + candidateFieldLimits.textBytes + ' UTF-8 bytes. Preserve its qualifiers and omit claims you cannot ground.',
  'Types: ' + SYSTEM_B_TYPES.join(', ') + '. Confidence: ' + candidateConfidences.join(', ') + '.',
  '"sourceIds", "evidenceIds", and "tags" are arrays of up to ' + candidateFieldLimits.ids
    + ' distinct identifier strings. sourceIds is nonempty. Both sourceIds and evidenceIds use complete supplied source IDs.',
  'Optional "conditions" contains up to ' + candidateFieldLimits.conditions + ' nonempty strings of at most '
    + candidateFieldLimits.conditionBytes + ' UTF-8 bytes each, one explicitly stated condition per string.',
  'Optional "upstream" is an array of up to ' + candidateFieldLimits.upstream
    + ' authorized {"id","digest"} pairs. Optional "corrects" is one explicitly authorized {"id","digest"} pair.',
  'Optional "research" requires all of ' + requiredResearchFields.join(', ') + ' as explicitly supported strings.',
  'Optional research fields: ' + optionalResearchFields.join(', ') + '. Omit all of "research" if even one required field is unavailable.',
  'Examples show format only; use supplied material and exact authorized IDs.',
  JSON.stringify({ candidates: [] }),
  JSON.stringify({ candidates: [{ text: '<exact standalone method fragment>', type: 'method', confidence: 'inferred',
    sourceIds: ['<supplied fragment ID>'] }] }),
  JSON.stringify({ candidates: [{ text: '<grounded observation with qualifiers>', type: 'observation', confidence: 'inferred',
    sourceIds: ['<supplied whole-document ID>'], research: researchFields }] }),
].join('\n');

type Parsed = { candidates?: SystemBCandidate[]; reasons: SystemBExtractionReason[];
  wrapper?: 'fence' | 'array'; count?: number; issues?: SystemBExtractionIssue[] };
type ParsedOptions = Omit<Parsed, 'candidates'> & { candidates?: string[] };

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function missingResearch(value: unknown, candidate: number): SystemBExtractionIssue[] {
  if (!object(value)) return [];
  return requiredResearchFields.flatMap(field => typeof value[field] === 'string' && value[field].trim().length
    ? [] : [{ candidate, field: `research.${field}` as const, reason: 'research-fields-missing' as const }]);
}

// JSON.parse has already checked the grammar. Track object keys separately so
// escape-equivalent duplicate keys cannot mask a reference or an entire batch.
function uniqueObjectKeys(json: string): boolean {
  const scopes: (Set<string> | undefined)[] = [];
  for (const [token, key] of json.matchAll(/("(?:[^"\\]|\\[\s\S])*")\s*:|"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/gu)) {
    if (key !== undefined) {
      const name: string = JSON.parse(key);
      const scope = scopes.at(-1);
      if (!scope || scope.has(name)) return false;
      scope.add(name);
    } else if (token === '{' || token === '[') {
      scopes.push(token === '{' ? new Set() : undefined);
    } else if (token === '}' || token === ']') {
      scopes.pop();
    }
  }
  return true;
}

function extractionCandidates(output: ModelOutput, acceptWrapper: boolean):
  Omit<Parsed, 'candidates'> & { candidates?: unknown[] } {
  if (output.finishReason === 'length') return { reasons: ['truncated'] };
  if (output.finishReason !== 'stop' || output.calls !== undefined && (!Array.isArray(output.calls) || output.calls.length)
    || typeof output.text !== 'string') {
    return { reasons: ['response-format'] };
  }
  if (Buffer.byteLength(output.text) > maxBytes) return { reasons: ['response-too-large'] };
  const fence = acceptWrapper
    ? /^\s*\x60{3}json[ \t]*\r?\n([\s\S]*?)\r?\n\x60{3}[ \t]*\s*$/iu.exec(output.text) : undefined;
  const json = fence?.[1] ?? output.text;
  let value: unknown;
  try { value = JSON.parse(json); } catch { return { reasons: ['response-format'] }; }
  if (!uniqueObjectKeys(json)) return { reasons: ['response-format'] };
  const array = acceptWrapper && !fence && Array.isArray(value);
  const candidates: unknown = array ? value
    : object(value) && Object.keys(value).length === 1 && Object.hasOwn(value, 'candidates') ? value.candidates : undefined;
  if (!Array.isArray(candidates)) return { reasons: ['response-format'] };
  if (candidates.length > extractionCandidateLimit) return { reasons: ['candidate-limit'] };
  return { candidates, reasons: [], wrapper: fence ? 'fence' : array ? 'array' : undefined };
}

export function validateEvidenceSelection(output: ModelOutput, options: ReadonlySet<string>, acceptWrapper: boolean): ParsedOptions {
  const parsed = extractionCandidates(output, acceptWrapper);
  if (!parsed.candidates) return { reasons: parsed.reasons };
  const selected = new Set<string>();
  const issues: NonNullable<ParsedOptions['issues']> = [];
  for (const [candidate, value] of parsed.candidates.entries()) {
    if (!object(value)) {
      issues.push({ candidate, field: 'candidate', reason: 'field-type' });
      continue;
    }
    if (Object.keys(value).length !== 1 || typeof value.option !== 'string' || selected.has(value.option)) {
      issues.push({ candidate, field: 'option', reason: 'field-type' });
    }
    issues.push(...missingResearch(value.research, candidate));
    if (typeof value.option === 'string') {
      if (!options.has(value.option)) issues.push({ candidate, field: 'option', reason: 'source-unauthorized' });
      selected.add(value.option);
    }
  }
  const count = parsed.candidates.length;
  if (issues.length) return { reasons: [...new Set(issues.map(issue => issue.reason))], issues, count };
  return { candidates: [...selected], reasons: [], wrapper: parsed.wrapper, count };
}

export function validateExtractionOutput(output: ModelOutput, request: SystemBExtractionRequest,
  sources: ReadonlyMap<string, SystemBSource>, acceptWrapper: boolean): Parsed {
  const parsed = extractionCandidates(output, acceptWrapper);
  const candidates = parsed.candidates;
  if (!candidates) return { reasons: parsed.reasons };
  const reasons = new Set<SystemBExtractionReason>();
  const issues: SystemBExtractionIssue[] = [];
  for (const [index, candidate] of candidates.entries()) {
    const valid = validCandidate(candidate);
    if (!valid) {
      reasons.add('field-type');
      const missing = object(candidate) ? missingResearch(candidate.research, index) : [];
      issues.push(...(missing.length ? missing : [{ candidate: index, field: 'candidate', reason: 'field-type' } as const]));
    }
    if (!object(candidate)) continue;
    for (const field of ['sourceIds', 'evidenceIds'] as const) {
      const list = candidate[field];
      if (Array.isArray(list) && list.some(id => typeof id === 'string' && !sources.has(id))) {
        reasons.add('source-unauthorized');
        issues.push({ candidate: index, field, reason: 'source-unauthorized' });
      }
    }
    if (validCorrection(candidate.corrects)
      && (candidate.corrects.id !== request.corrects?.id || candidate.corrects.digest !== request.corrects.digest)) {
      reasons.add('source-unauthorized');
      issues.push({ candidate: index, field: 'corrects', reason: 'source-unauthorized' });
    }
    if (Array.isArray(candidate.upstream) && candidate.upstream.some(ref => validCorrection(ref)
      && !request.upstream?.some(allowed => allowed.id === ref.id && allowed.digest === ref.digest))) {
      reasons.add('source-unauthorized');
      issues.push({ candidate: index, field: 'upstream', reason: 'source-unauthorized' });
    }
    if (!valid) continue;
    try { bindCandidate(candidate, sources); }
    catch {
      reasons.add('source-unauthorized');
      if (!issues.some(issue => issue.candidate === index && issue.reason === 'source-unauthorized')) {
        issues.push({ candidate: index, field: 'sourceIds', reason: 'source-unauthorized' });
      }
    }
  }
  if (reasons.size) return { reasons: [...reasons], count: candidates.length, issues };
  return { candidates: candidates as SystemBCandidate[], reasons: [], wrapper: parsed.wrapper };
}
