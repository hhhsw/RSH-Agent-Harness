import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ToolExecutionError } from '@ah/core';
import type { ResearchFileVersion, ResearchTaskReceipt } from '../tasks/research-contract-types';
import type { ResearchDependencyNode } from './task-dependencies';

type Receipt<Operation extends ResearchTaskReceipt['operation']> = ResearchTaskReceipt & { readonly operation: Operation };

export interface ResearchPhaseExecution {
  readonly id: string;
  readonly phaseId: string;
  readonly contractId: string;
  readonly contractVersion: number;
  readonly report: { readonly content: string; readonly receipt: Receipt<'write'> };
  readonly sources: readonly { readonly versionId: string; readonly receipt: Receipt<'read'> }[];
  readonly execution?: { readonly script: string; readonly receipt: Receipt<'run'> };
  readonly dependencies?: readonly ResearchDependencyNode[];
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

function fileValid(file: ResearchFileVersion) {
  return !!file.path && /^[0-9a-f]{64}$/u.test(file.sha256) && Number.isSafeInteger(file.revision) && file.revision >= 0;
}

/** Checks that the selected execution and report refer to the exact recorded source and script versions. */
export function validatePhaseExecution(record: ResearchPhaseExecution): void {
  const receiptVersion = record.contractVersion >= 3 ? 2 : 1;
  const valid = (receipt: ResearchTaskReceipt) => receipt.version === receiptVersion && receipt.phaseId === record.phaseId &&
    !!receipt.id && receipt.outcome === 'success' && fileValid(receipt.file);
  if (!record.id || !record.phaseId || !record.contractId || !Number.isSafeInteger(record.contractVersion) || record.contractVersion < 1 ||
      !valid(record.report.receipt) || record.report.receipt.operation !== 'write' ||
      digest(record.report.content) !== record.report.receipt.file.sha256 ||
      record.sources.some(({ receipt, versionId }) => !versionId || !valid(receipt) || receipt.operation !== 'read') ||
      new Set(record.sources.map(({ receipt }) => receipt.file.path)).size !== record.sources.length) {
    throw new ToolExecutionError('RESEARCH_INVALID_EXECUTION', 'The phase evidence does not resolve to verified versions');
  }
  if (!record.execution) return;
  const { script, receipt } = record.execution;
  const inputs = new Map(receipt.inputs.map(file => [file.path, file]));
  const report = JSON.parse(record.report.content) as { findings: unknown; program?: { path?: string; arguments?: readonly string[] } };
  if (!valid(receipt) || receipt.operation !== 'run' || digest(script) !== receipt.file.sha256 ||
      digest(receipt.stdout) !== receipt.stdoutSha256 || inputs.size !== receipt.inputs.length ||
      receipt.inputs.some(file => !fileValid(file)) || !isDeepStrictEqual(inputs.get(receipt.file.path), receipt.file) ||
      !isDeepStrictEqual(JSON.parse(receipt.stdout), report.findings) || receiptVersion === 2 &&
        (report.program?.path !== receipt.file.path || !isDeepStrictEqual(report.program.arguments, receipt.arguments)) ||
      record.sources.some(({ receipt: read }) => !isDeepStrictEqual(inputs.get(read.file.path), read.file))) {
    throw new ToolExecutionError('RESEARCH_INVALID_EXECUTION', 'The successful run does not bind the cited data and script versions');
  }
}
