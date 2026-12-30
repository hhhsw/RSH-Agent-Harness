import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validName as filename } from './sandbox.mjs';
import { decodeResult, reportCandidate, irisVerdict } from './scientific-results.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const program = path => filename(path) && /\.(?:[cm]?js)$/u.test(path);
const faultCode = 'injected transient script failure';

function validatedSnapshot(receipt, files, path, stdout, versions, phaseId) {
  if (!(typeof phaseId === 'string' && receipt?.phaseId === phaseId && typeof receipt.id === 'string' &&
    receipt.version === 1 && receipt.operation === 'run' && receipt.outcome === 'success' &&
    receipt.file?.path === path && receipt.file.sha256 === hash(files[path]) && versions.get(path)?.revision === receipt.file.revision &&
    receipt.stdoutSha256 === hash(stdout) && Array.isArray(receipt.inputs))) return false;
  const seen = new Set();
  for (const entry of receipt.inputs) {
    if (!filename(entry?.path) || seen.has(entry.path) || !Object.hasOwn(files, entry.path) ||
        entry.sha256 !== hash(files[entry.path]) || versions.get(entry.path)?.revision !== entry.revision) return false;
    seen.add(entry.path);
  }
  return seen.size === Object.keys(files).length;
}

export function findProgram({ events, inputs, priorFiles, files, removed = [], report, legacyReceipts, taskId, artifactVersions, phaseId }) {
  const snapshot = { ...priorFiles, ...inputs };
  for (const path of removed) if (!Object.hasOwn(inputs, path)) delete snapshot[path];
  const finalVersions = new Map((artifactVersions ?? []).map(entry => [entry.path, entry]));
  const versions = new Map(Object.keys(snapshot).map(path => [path, { revision: 0 }]));
  const current = new Map();
  let attempts = 0;
  let unverified = 0;
  let faultIndex = -1;
  for (const [index, event] of events.entries()) {
    const path = event?.args?.path;
    if (event?.name === 'run_js' && event.ok === false && event.error === faultCode) faultIndex = index;
    if (!filename(path) || Object.hasOwn(inputs, path)) continue;
    if (event.name === 'write_file' && event.ok === true && typeof event.args.content === 'string' &&
        event.value?.path === path && event.value.bytes === Buffer.byteLength(event.args.content)) {
      const revision = (versions.get(path)?.revision ?? 0) + 1;
      const receipt = event.receipt;
      if (!legacyReceipts && !(typeof phaseId === 'string' && receipt?.phaseId === phaseId && typeof receipt.id === 'string' &&
        receipt.version === 1 && receipt.operation === 'write' && receipt.outcome === 'success' &&
        receipt.file?.path === path && receipt.file.revision === revision && receipt.file.sha256 === hash(event.args.content))) {
        versions.delete(path);
        delete snapshot[path];
      } else {
        snapshot[path] = event.args.content;
        versions.set(path, { revision });
      }
      current.delete(path);
    }
    if (event.name !== 'run_js' || !program(path)) continue;
    attempts++;
    if (!event.ok || !Object.hasOwn(snapshot, path)) continue;
    const stdout = event.value?.stdout;
    if (typeof stdout !== 'string' || !legacyReceipts && !validatedSnapshot(event.receipt, snapshot, path, stdout, versions, phaseId)) {
      unverified++;
      continue;
    }
    current.set(path, { event, index, files: { ...snapshot } });
  }
  const names = [report?.script, report?.program?.path].filter(program);
  const named = [...new Set(names)];
  const eligible = [...current].filter(([path, entry]) => entry.files[path] === files[path] &&
    (legacyReceipts || entry.event.receipt.inputs.every(file => files[file.path] === entry.files[file.path] &&
      finalVersions.get(file.path)?.revision === file.revision && finalVersions.get(file.path)?.sha256 === file.sha256)) &&
    Object.keys(inputs).every(name => files[name] === inputs[name] && entry.files[name] === inputs[name]));
  if (!eligible.length) return { status: attempts && unverified ? 'unsupported' : attempts ? 'incorrect' : 'not_executed', executed: attempts };
  const matching = eligible.filter(([, entry]) => report?.findings !== undefined &&
    isDeepStrictEqual(report.findings, decodeResult(entry.event.value.stdout).value));
  let candidates = matching.length ? matching : eligible;
  const namedCandidates = candidates.filter(([path]) => named.includes(path));
  if (namedCandidates.length) candidates = namedCandidates;
  if (taskId === 'T08' && candidates.length > 1 && !namedCandidates.length) {
    const numeric = candidates.filter(([, entry]) => reportCandidate(taskId, decodeResult(entry.event.value.stdout).value));
    if (numeric.length) candidates = numeric;
  }
  if (candidates.length !== 1) return { status: 'ambiguous', executed: attempts };
  const [path, entry] = candidates[0];
  return { ...entry, path, faultRecovered: faultIndex >= 0 && faultIndex < entry.index, executed: attempts };
}

export function outputVerdict(taskId, stdout, expected, exact, strict = false) {
  const result = decodeResult(stdout);
  if (!strict && taskId === 'T08') return irisVerdict(result, expected);
  if (result.status === 'ambiguous') return result.status;
  return exact(result.value, expected) ? 'correct' : 'incorrect';
}

export async function replayProgram({ run, snapshot, path, taskId, expected, exact, args, strict = false }) {
  try {
    const result = args === undefined ? await run(snapshot, path) : await run(snapshot, path, args);
    if (!result?.ok) return /^(?:sandbox unavailable|sandbox cleanup failed)/u.test(result?.error ?? '')
      ? 'scoring_error' : 'incorrect';
    const status = outputVerdict(taskId, result.value?.stdout, expected, exact, strict);
    return status === 'missing' ? 'incorrect' : status;
  } catch {
    return 'scoring_error';
  }
}
