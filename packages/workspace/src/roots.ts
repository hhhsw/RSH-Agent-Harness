import type { BigIntStats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, posix, relative, sep, win32 } from 'node:path';
import { WorkspaceError } from './errors';

// 所有路径分量统一排除凭据、宿主状态和发布暂存文件，读写共用这条边界。
const protectedNames = new Set([
  '.git', '.coding-agent', '.research-agent', '.ssh', '.gnupg', '.aws', '.netrc', '.npmrc', '.pypirc', '.envrc',
  'credentials.json', 'secrets.json',
]);

export function isProtectedName(name: string): boolean {
  const lower = name.toLowerCase();
  return protectedNames.has(lower) || lower.startsWith('.ah-stage-') || /^\.env(?:[.-]|$)/.test(lower) || /\.(?:pem|key|p12|pfx)$/.test(lower);
}

function validateComponent(component: string): void {
  if (/[\x00-\x1f<>:"|?*]/u.test(component) || /[ .]$/u.test(component) ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(component)) {
    throw new WorkspaceError('PATH_UNSAFE', 'Path contains an unsupported component');
  }
  if (isProtectedName(component)) throw new WorkspaceError('PATH_PROTECTED', 'Path is protected');
}

export function identity(stats: BigIntStats): string {
  return `${stats.dev}:${stats.ino}`;
}

export function fileVersion(stats: BigIntStats): string {
  return `${identity(stats)}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

export interface WorkspacePath {
  readonly relative: string;
  readonly absolute: string;
  readonly kind: 'file' | 'directory' | 'missing';
  readonly lineage: readonly string[];
  readonly version?: string;
}

export interface WorkspaceRoots {
  readonly root: string;
  resolve(input: string, signal: AbortSignal, allowMissing?: boolean): Promise<WorkspacePath>;
}

/** Convert a native absolute read path for use by the normal workspace resolver. */
export function workspaceReadPath(root: string, input: string): string {
  if (!isAbsolute(input)) return input;
  const path = sep === '\\' ? input.replaceAll('\\', '/') : input;
  if (path.split('/').includes('..')) {
    throw new WorkspaceError('PATH_OUTSIDE_ROOT', 'Parent path segments are forbidden');
  }
  if (input.length > 4096 || path.includes('\\') || path.startsWith('//') ||
    sep === '\\' && !/^[a-z]:\//iu.test(path)) {
    throw new WorkspaceError('PATH_OUTSIDE_ROOT', 'Use an absolute path within the current workspace or a workspace-relative path');
  }
  const within = relative(root, path);
  if (within === '..' || within.startsWith('..' + sep) || isAbsolute(within)) {
    throw new WorkspaceError('PATH_OUTSIDE_ROOT', 'Absolute path is outside the current workspace');
  }
  return within.split(sep).join('/') || '.';
}

export async function createWorkspaceRoots(input: string): Promise<WorkspaceRoots> {
  const root = await realpath(input);
  const rootStats = await lstat(root, { bigint: true });
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
    throw new WorkspaceError('PATH_TYPE_UNSUPPORTED', 'Workspace root must be a directory');
  }
  const rootIdentity = identity(rootStats);

  return {
    root,
    async resolve(input, signal, allowMissing = false) {
      signal.throwIfAborted();
      if (!input || input.length > 4096 || isAbsolute(input) || win32.isAbsolute(input) || /^[a-z]:/iu.test(input)) {
        throw new WorkspaceError('PATH_OUTSIDE_ROOT', 'Use a workspace-relative path');
      }
      if (input.includes('\\')) {
        throw new WorkspaceError('PATH_UNSAFE', 'Use forward slashes in workspace paths');
      }
      const parts = input.split('/').filter(component => component !== '' && component !== '.');
      if (parts.includes('..')) throw new WorkspaceError('PATH_OUTSIDE_ROOT', 'Parent path segments are forbidden');
      for (const part of parts) validateComponent(part);

      const liveRoot = await lstat(root, { bigint: true }).catch(() => undefined);
      if (!liveRoot?.isDirectory() || liveRoot.isSymbolicLink() || identity(liveRoot) !== rootIdentity ||
        await realpath(root).catch(() => undefined) !== root) {
        throw new WorkspaceError('WORKSPACE_CHANGED', 'Workspace root changed');
      }
      // 记录各级目录的设备号和 inode，调用者据此识别解析之后的目录替换。
      const lineage = [rootIdentity];
      let absolute = root;
      const relative = parts.length ? posix.join(...parts) : '.';

      for (const [index, component] of parts.entries()) {
        signal.throwIfAborted();
        absolute = join(absolute, component);
        const last = index === parts.length - 1;
        let stats: BigIntStats;
        try {
          stats = await lstat(absolute, { bigint: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          signal.throwIfAborted();
          if (last && allowMissing) return { relative, absolute, kind: 'missing', lineage };
          throw new WorkspaceError('PATH_NOT_FOUND', 'Workspace path does not exist');
        }
        if (stats.isSymbolicLink()) throw new WorkspaceError('PATH_UNSAFE', 'Symbolic links are forbidden');
        if (stats.isDirectory()) {
          lineage.push(identity(stats));
          continue;
        }
        if (last && stats.isFile() && stats.nlink === 1n) {
          signal.throwIfAborted();
          return { relative, absolute, kind: 'file', lineage, version: fileVersion(stats) };
        }
        if (stats.isFile() && stats.nlink !== 1n) {
          throw new WorkspaceError('PATH_UNSAFE', 'Files with multiple hard links are forbidden');
        }
        throw new WorkspaceError('PATH_TYPE_UNSUPPORTED', 'Only ordinary workspace files and directories are supported');
      }
      signal.throwIfAborted();
      return { relative, absolute, kind: 'directory', lineage };
    },
  };
}
