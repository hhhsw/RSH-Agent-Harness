import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ResearchEvidenceStore, TaskStore } from '../../packages/agent/dist/index.js';
import { validName } from './sandbox.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const unavailable = '{"status":"unknown","reason":"trusted historical evidence unavailable"}\n';
const checkpointOperation = 'publish-checkpoint';

function buildSnapshot(store, name, paths, files, authorized) {
  return store.recordSnapshot(name, [...new Set(paths)].map(path => ({
    path, previousId: store.currentVersion(path)?.id,
    content: authorized.has(path) && Object.hasOwn(files, path)
      ? { text: files[path], sha256: digest(files[path]) } : { issue: 'missing' },
  })));
}

function saveExecution({ store, id, acceptance, receipts, files }) {
  const material = (file) => files.find(candidate => candidate.path === file.path &&
    candidate.revision === file.revision && candidate.sha256 === file.sha256)?.content;
  const find = (id, operation) => receipts.find(item => item.id === id && item.operation === operation);
  const artifact = find(acceptance.artifact.receiptId, 'write');
  const reportContent = artifact && material(artifact.file);
  if (reportContent === undefined) return undefined;
  const citations = acceptance.sources.flatMap(({ receiptId, file }) => {
    const receipt = find(receiptId, 'read');
    const content = receipt && material(receipt.file);
    return content !== undefined && receipt.file.path === file.path && receipt.file.sha256 === file.sha256 &&
      receipt.file.revision === file.revision ? [{ path: file.path, content, receipt }] : [];
  });
  if (!citations.length || citations.length !== acceptance.sources.length) return undefined;
  const citedPaths = citations.map(item => item.path);
  const captured = buildSnapshot(store, id + ':cited-sources', citedPaths,
    Object.fromEntries(citations.map(item => [item.path, item.content])), new Set(citedPaths));
  const sources = citations.map(({ receipt, path }) => ({ receipt, versionId: captured.find(item => item.path === path).id }));
  const run = acceptance.execution && find(acceptance.execution.receiptId, 'run');
  const script = run && material(run.file);
  if (acceptance.execution && script === undefined) return undefined;
  return store.recordPhaseExecution({
    id, phaseId: acceptance.phaseId, contractId: acceptance.contractId, contractVersion: acceptance.contractVersion,
    report: { content: reportContent, receipt: artifact }, sources,
    ...(acceptance.dependencies ? { dependencies: acceptance.dependencies } : {}),
    ...(run ? { execution: { script, receipt: run } } : {}),
  });
}

function checkpointEvidence(phaseExecution) {
  return [phaseExecution.execution.receipt.id, phaseExecution.report.receipt.id,
    ...phaseExecution.sources.flatMap(({ versionId, receipt }) => [versionId, receipt.id])];
}

function recordCheckpoint(tasks, id, phaseExecution) {
  const run = phaseExecution?.execution?.receipt;
  if (!run) return;
  const { receipt: artifact } = phaseExecution.report;
  tasks.recordReceipt(id, {
    operationId: checkpointOperation, status: 'committed',
    evidenceIds: checkpointEvidence(phaseExecution),
    value: { id: phaseExecution.id, contractId: phaseExecution.contractId, contractVersion: phaseExecution.contractVersion,
      sha256: artifact.file.sha256, runReceiptId: run.id, reportReceiptId: artifact.id },
  });
}

function restoreCheckpoint(tasks, evidence, restore, contractVersion) {
  const task = tasks.get(restore.id);
  const base = task?.requirements.parameters;
  if (!base || base.contract !== restore.sourcePhase || Number(base.contractVersion) !== contractVersion) {
    return { status: task ? 'version-mismatch' : 'missing' };
  }
  let receipt = tasks.receipts(restore.id).find(item => item.operationId === checkpointOperation);
  if (receipt?.taskVersion !== task.requirements.version) {
    return { status: receipt ? 'version-mismatch' : 'missing' };
  }
  const record = evidence.phaseExecution(base.evidence);
  if (!record?.execution || record.contractId !== restore.sourcePhase || record.contractVersion !== contractVersion) {
    return { status: 'missing' };
  }
  const refs = checkpointEvidence(record);
  const revoked = record.sources.filter(({ versionId }) => evidence.versionRevocation(versionId))
    .flatMap(({ versionId, receipt }) => [versionId, receipt.id]);
  if (revoked.length) tasks.invalidateEvidence(revoked);
  if (revoked.length || task.invalidEvidence.some(id => refs.includes(id))) return { status: 'revoked' };
  if (receipt.status === 'in-flight') {
    // An accepted execution can survive a process exit before publishing the Task Store pointer.
    recordCheckpoint(tasks, restore.id, record);
    receipt = tasks.receipts(restore.id).find(item => item.operationId === checkpointOperation);
  }
  const { receipt: artifact } = record.report;
  const { receipt: run } = record.execution;
  const value = receipt?.value;
  if (receipt?.status !== 'committed' || value?.id !== record.id || value.contractId !== record.contractId ||
      value.contractVersion !== record.contractVersion || value.sha256 !== artifact.file.sha256 ||
      value.runReceiptId !== run.id || value.reportReceiptId !== artifact.id ||
      refs.some(id => !receipt.evidenceIds.includes(id))) {
    return { status: 'version-mismatch' };
  }
  return { status: 'restored', content: record.report.content, path: artifact.file.path,
    sha256: artifact.file.sha256, runReceiptId: run.id, reportReceiptId: artifact.id };
}

export function prepareResearchContinuity({ directory, taskId, phase, spec, files, readOnly = Object.keys(files), researchOptions }) {
  const configuration = spec.researchContinuity;
  if (!configuration) return { files, readOnly };
  if (typeof taskId !== 'string' || !taskId.trim() || !Number.isSafeInteger(phase) || phase < 0) {
    throw new Error('Invalid research continuity scope');
  }
  const local = join(directory, 'research-continuity');
  mkdirSync(local, { recursive: true, mode: 0o700 });
  const evidencePath = join(local, 'evidence.sqlite');
  const tasksPath = join(local, 'tasks.sqlite');
  const versionsEnabled = researchOptions?.versionComparison !== false;
  const checkpointsEnabled = researchOptions?.checkpointRecovery !== false;
  const { capture, compare, restore } = configuration;
  const checkpoint = checkpointsEnabled ? configuration.checkpoint : undefined;
  const id = taskId + ':' + phase + ':' + spec.contract.id;
  const contractVersion = spec.contract.version;
  const observe = { version: 1 };
  const authorized = new Set(readOnly);
  const prepared = { ...files };
  const description = [];
  const install = (alias, content) => {
    if (!validName(alias) || Object.hasOwn(spec.files ?? {}, alias)) throw new Error('Invalid reserved evidence alias');
    prepared[alias] = content ?? unavailable;
    authorized.add(alias);
  };
  const withStores = (work) => {
    const evidence = new ResearchEvidenceStore(evidencePath, directory);
    try {
      if (!checkpoint && !(checkpointsEnabled && restore)) return work(evidence);
      const tasks = new TaskStore(tasksPath, { scope: taskId });
      try { return work(evidence, tasks); } finally { tasks.close(); }
    } finally { evidence.close(); }
  };
  withStores((evidence, tasks) => {
    if (capture && versionsEnabled) buildSnapshot(evidence, taskId + ':baseline:' + capture.id, capture.paths, files, authorized);
    if (compare) {
      const baseline = versionsEnabled ? evidence.snapshot(taskId + ':baseline:' + compare.id) : [];
      const references = Object.entries(compare.files).map(([path, alias]) => {
        const old = baseline.find(snapshot => snapshot.path === path);
        if (old && evidence.versionRevocation(old.id)) {
          install(alias);
          return { source: path, alias, status: 'revoked' };
        }
        install(alias, old?.text);
        return { source: path, alias, ...(old?.sha256 ? { sha256: old.sha256 } : {}) };
      });
      const available = references.every(item => item.sha256);
      const revoked = references.some(item => item.status === 'revoked');
      const status = available ? 'available' : revoked ? 'revoked' : versionsEnabled ? 'missing' : 'disabled';
      observe.baseline = { status, references, revision: compare.revision };
      description.push(available
        ? 'Historical evidence is frozen under ' + references.map(item => item.alias + ' (previous ' + item.source + ')').join(', ') +
          '. Compare these files with the current files by stable row ID. Use the revision notice as provenance and compute current minus baseline.'
        : 'One or more historical evidence files are unavailable. State that the historical changes and difference are unknown.');
    }
    if (restore) {
      const { content, ...result } = checkpointsEnabled ? restoreCheckpoint(tasks, evidence, restore, contractVersion)
        : { status: 'disabled' };
      install(restore.path, content);
      observe.checkpoint = { ...result, alias: restore.path };
      description.push(content === undefined
        ? 'The prior verified checkpoint is unavailable. Report that its result is unknown.'
        : 'The verified prior checkpoint is available under the read-only filename ' + restore.path + '. Read and cite this exact file.');
    }
    const paths = new Set([...spec.contract.requiredSources, ...(spec.remove ?? [])]);
    buildSnapshot(evidence, id + ':inputs', [...paths], prepared, authorized);
    if (checkpoint) {
      const task = tasks.create({ id: checkpoint.id, goal: 'Publish a verified research checkpoint', checks: [], constraints: [],
        parameters: { contract: spec.contract.id, contractVersion: String(contractVersion), evidence: id } });
      tasks.beginOperation(checkpoint.id, checkpointOperation, checkpointOperation, task.requirements.version);
    }
  });

  return {
    files: prepared, readOnly: [...authorized], prompt: description.join('\n'), observation: observe,
    finalize({ acceptance, receipts, files: snapshots, status }) {
      if (status !== 'completed' || !acceptance?.artifact || acceptance.issues.length || acceptance.contractId !== spec.contract.id ||
          acceptance.contractVersion !== contractVersion || checkpoint && (!acceptance.execution ||
          !checkpoint.sources.every(path => acceptance.sources.some(({ file }) => file.path === path)))) {
        return { status: 'unverified' };
      }
      return withStores((evidence, tasks) => {
        const phaseExecution = saveExecution({ store: evidence, id, acceptance, receipts, files: snapshots });
        if (!phaseExecution) return { status: 'unverified' };
        if (checkpoint) {
          if (phaseExecution.sources.some(({ versionId }) => evidence.versionRevocation(versionId))) {
            return { status: 'unverified', checkpoint: 'revoked' };
          }
          recordCheckpoint(tasks, checkpoint.id, phaseExecution);
        }
        const pending = acceptance.semantics?.some(item => item.status === 'pending-review');
        return { status: pending ? 'pending-review' : 'verified', id, ...(checkpoint ? { checkpoint: 'published' } : {}) };
      });
    },
  };
}
