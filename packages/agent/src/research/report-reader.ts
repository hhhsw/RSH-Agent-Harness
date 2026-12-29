import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { posix } from 'node:path';
import { ToolExecutionError } from '@ah/core';
import { fileVersion, workspaceReadPath, WorkspaceError, type WorkspacePolicy } from '@ah/workspace';
import type { ResearchSourceObservation } from './evidence-types';

const maxReportBytes = 512 * 1024;

export function reportPath(policy: WorkspacePolicy, input: string): string {
  if (input.length > 4096) throw new ToolExecutionError('RESEARCH_REPORT_PATH', 'The report path is too long');
  const relative = workspaceReadPath(policy.root, input);
  if (relative.split('/').includes('..') || relative.startsWith('/') || relative.includes('\\') || !/\.(?:md|txt)$/iu.test(relative)) {
    throw new ToolExecutionError('RESEARCH_REPORT_PATH', 'Provide a workspace Markdown or text report path');
  }
  return posix.normalize(relative);
}

// 用工作区策略解析报告，并核对读取前后的文件身份与元数据；检测到竞争时以来源问题登记。
export async function observeReport(
  policy: WorkspacePolicy, path: string, previousId: string | undefined, signal: AbortSignal,
): Promise<ResearchSourceObservation> {
  try {
    const candidate = await policy.resolve(path, signal);
    if (candidate.kind !== 'file') {
      return { path, previousId, content: { issue: 'unreadable' } };
    }
    const handle = await open(candidate.absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const inspected = await handle.stat({ bigint: true });
      if (!inspected.isFile() || inspected.nlink !== 1n || fileVersion(inspected) !== candidate.version) {
        return { path, previousId, content: { issue: 'changed-during-read' } };
      }
      if (inspected.size > BigInt(maxReportBytes)) {
        return { path, previousId, content: { issue: 'unreadable' } };
      }
      const data = Buffer.alloc(Number(inspected.size) + 1);
      let position = 0;
      while (position < data.length) {
        signal.throwIfAborted();
        const { bytesRead } = await handle.read(data, position, Math.min(65_536, data.length - position), position);
        if (!bytesRead) break;
        position += bytesRead;
      }
      const after = await policy.resolve(path, signal);
      if (position !== Number(inspected.size) || fileVersion(await handle.stat({ bigint: true })) !== candidate.version
        || after.version !== candidate.version || after.lineage.join('/') !== candidate.lineage.join('/')) {
        return { path, previousId, content: { issue: 'changed-during-read' } };
      }
      const bytes = data.subarray(0, position);
      try {
        if (bytes.includes(0)) return { path, previousId, content: { issue: 'unreadable' } };
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        return { path, previousId, content: { sha256: createHash('sha256').update(bytes).digest('hex'), text } };
      } catch {
        return { path, previousId, content: { issue: 'unreadable' } };
      }
    } finally {
      await handle.close();
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof WorkspaceError) {
      if (error.code === 'PATH_NOT_FOUND') return { path, previousId, content: { issue: 'missing' } };
      if (error.code === 'WORKSPACE_CHANGED') return { path, previousId, content: { issue: 'changed-during-read' } };
      if (error.code === 'PATH_TYPE_UNSUPPORTED' || (previousId && error.code === 'PATH_UNSAFE')) {
        return { path, previousId, content: { issue: 'unreadable' } };
      }
      throw new ToolExecutionError(error.code, error.message);
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { path, previousId, content: { issue: 'changed-during-read' } };
    if (code === 'EACCES' || code === 'EPERM' || code === 'EIO' || code === 'ELOOP') {
      return { path, previousId, content: { issue: 'unreadable' } };
    }
    throw error;
  }
}
