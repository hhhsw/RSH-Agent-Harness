import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validName } from './sandbox.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const validDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
export const citationKey = ({ id, digest }) => id + '@' + digest;

export function inspectMemoryCitations({ report, grants, currentSources, observedReads, canRead = true }) {
  const declared = new Set(Array.isArray(report?.sources) ? report.sources : []);
  const references = new Map();
  for (const item of Array.isArray(report?.memoryReferences) ? report.memoryReferences.slice(0, 128) : []) {
    if (validDigest(item?.id) && validDigest(item?.digest)) references.set(citationKey(item), item);
  }
  return [...references].map(([key, { id, digest }]) => {
    const item = { id, digest, activity: 'cited' };
    if (!grants.has(key)) return { ...item, outcome: 'unknown', reason: 'unknown-reference' };
    const issued = grants.get(key);
    if (!canRead || !issued?.length) return { ...item, outcome: 'unverified', reason: 'source-unavailable' };
    const current = currentSources(key, issued);
    if (current.reason) return { ...item, outcome: current.reason === 'version-changed' ? 'stale' : 'unverified',
      reason: current.reason };
    const required = current.paths;
    const unread = required.filter(path => !observedReads.has(path));
    const undeclared = required.filter(path => !declared.has(path));
    const facts = { required, unread, undeclared };
    if (unread.length) return { ...item, outcome: 'unverified', reason: 'unread-source', ...facts };
    if (undeclared.length) return { ...item, outcome: 'unverified', reason: 'missing-declaration', ...facts };
    return { ...item, outcome: 'current', reason: 'verified', ...facts };
  });
}

// The report write and source reads must be successful, in this phase, and match
// the current receipt versions. A second write of identical bytes is a new version.
export function citationReport({ events, files, acceptedReport, receiptId, snapshots, phaseId, committed }) {
  if (!validName(acceptedReport?.path) || !Object.hasOwn(files, acceptedReport.path)) return;
  const path = acceptedReport.path;
  const content = files[path];
  if (typeof content !== 'string' || digest(content) !== acceptedReport.sha256) return;
  const versions = new Map(snapshots.map(file => [file.path, file]));
  const current = (event, operation, path) => {
    const receipt = event.receipt;
    const file = versions.get(path);
    return event.ok === true && receipt?.phaseId === phaseId && receipt.outcome === 'success'
      && receipt.operation === operation && committed.has(receipt.id) && !!file
      && receipt.file?.path === path && receipt.file.sha256 === file.sha256 && receipt.file.revision === file.revision;
  };
  const written = events.findIndex(event => event.name === 'write_file' && event.args?.path === path
    && event.args.content === content && event.receipt?.id === receiptId && current(event, 'write', path));
  if (written < 0) return;
  try {
    const report = JSON.parse(content);
    const observedReads = new Set(events.slice(0, written).filter(event => event.name === 'read_file'
      && validName(event.args?.path) && event.value === files[event.args.path]
      && current(event, 'read', event.args.path)).map(event => event.args.path));
    return { path, report, observedReads };
  } catch { /* A non-JSON write cannot claim memory references. */ }
}

export function citationCorrection(path, citations) {
  const missing = [...new Set(citations.filter(item => item.reason === 'missing-declaration')
    .flatMap(item => item.undeclared))].sort();
  if (!missing.length) return;
  const prompt = 'Optional memory citation correction for ' + JSON.stringify(path) + '. ' +
    'These current sources were already read before the report write. Add the missing filenames to sources: ' +
    JSON.stringify(missing) + '. Use at most one write_file call. Keep the rest of the report and the verified results. No new reads or execution are needed.';
  return { missing, prompt };
}

export function citationRewrite(original, proposed, missing) {
  if (typeof proposed !== 'string') return false;
  try {
    const before = JSON.parse(original);
    const after = JSON.parse(proposed);
    if (!Array.isArray(after?.sources)) return false;
    const expected = [...before.sources, ...missing];
    return isDeepStrictEqual([...after.sources].sort(), expected.sort())
      && isDeepStrictEqual({ ...after, sources: before.sources }, before);
  } catch {
    return false;
  }
}
