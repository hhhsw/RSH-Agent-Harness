import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { inspectResearchTask } from '../../packages/agent/dist/index.js';
import { validName, validScriptArguments } from './sandbox.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const fileVersion = (path, content, revision) => ({ path, sha256: hash(content), revision });
const operations = new Map([['read_file', 'read'], ['write_file', 'write'], ['run_js', 'run']]);

// Rebuild proof from the ordered lab journal. The worker's acceptance object is not evidence.
export function inspectDeliveryContract({ contract, events, startedFiles, files, inputs, phaseId, artifactVersions, priorReports }) {
  if (!phaseId || !Array.isArray(artifactVersions)) return { status: 'unsupported' };
  const versions = new Map(Object.entries(startedFiles).map(([path, content]) => [path, fileVersion(path, content, 0)]));
  const startedVersions = [...versions.values()];
  const receipts = [];
  const runFiles = new Map();
  const ids = new Set();
  const workspace = Object.assign(Object.create(null), startedFiles);
  let faultIndex = -1;

  for (const [index, event] of events.entries()) {
    if (event?.name === 'run_js' && event.ok === false && event.error === 'injected transient script failure') faultIndex = index;
    if (event?.ok !== true || event.name === 'list_files') continue;
    const operation = operations.get(event.name);
    const path = event.args?.path;
    const receipt = event.receipt;
    if (!operation || !validName(path) || receipt?.version !== 2 || receipt.phaseId !== phaseId ||
        receipt.operation !== operation || receipt.outcome !== 'success' || receipt.id !== phaseId + ':' + (index + 1) ||
        ids.has(receipt.id)) return { status: 'unsupported' };
    ids.add(receipt.id);
    if (operation === 'write') {
      const content = event.args.content;
      if (Object.hasOwn(inputs, path) || typeof content !== 'string' || event.value?.path !== path ||
          event.value.bytes !== Buffer.byteLength(content)) return { status: 'unsupported' };
      workspace[path] = content;
      versions.set(path, fileVersion(path, content, (versions.get(path)?.revision ?? 0) + 1));
    }
    if (!isDeepStrictEqual(receipt.file, versions.get(path)) || !Object.hasOwn(workspace, path)) return { status: 'unsupported' };
    if (operation === 'read' && event.value !== workspace[path]) return { status: 'unsupported' };
    if (operation === 'run') {
      const args = Object.hasOwn(event.args, 'arguments') ? event.args.arguments : [];
      const stdout = event.value?.stdout;
      if (!/\.(?:js|mjs|cjs)$/u.test(path) || !validScriptArguments(args) || !isDeepStrictEqual(receipt.arguments, args) ||
          typeof stdout !== 'string' || receipt.stdout !== stdout || receipt.stdoutSha256 !== hash(stdout) ||
          !Array.isArray(receipt.inputs) || receipt.inputs.length !== versions.size ||
          new Set(receipt.inputs.map(file => file?.path)).size !== versions.size ||
          !receipt.inputs.every(file => file && versions.has(file.path) && isDeepStrictEqual(file, versions.get(file.path)))) return { status: 'unsupported' };
      runFiles.set(receipt.id, { path, event, files: { ...workspace }, arguments: args, faultRecovered: faultIndex >= 0 });
    }
    receipts.push(receipt);
  }
  if (!isDeepStrictEqual({ ...workspace }, { ...files }) || artifactVersions.length !== versions.size ||
      new Set(artifactVersions.map(file => file?.path)).size !== versions.size ||
      !artifactVersions.every(file => file && versions.has(file.path) && isDeepStrictEqual(file, versions.get(file.path)))) return { status: 'unsupported' };

  const acceptance = inspectResearchTask({ contract, phaseId, startedFiles: startedVersions, receipts, priorReports,
    files: [...versions.values()].map(file => ({ ...file, input: Object.hasOwn(inputs, file.path), content: files[file.path] })) });
  const run = runFiles.get(acceptance.execution?.receiptId);
  return { acceptance, run, status: acceptance.issues.length ? 'incorrect' : 'correct' };
}
