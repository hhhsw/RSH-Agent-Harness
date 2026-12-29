import { WorkspaceError } from './errors';

export const permissionModes = Object.freeze(['manual', 'acceptEdits', 'plan', 'auto'] as const);
export type PermissionMode = typeof permissionModes[number];

/** 权限模式只存在于运行时。切换模式会撤销旧许可。 */
export class PermissionModeState {
  #mode: PermissionMode;
  #revision = new AbortController();
  #activity = new Set<symbol>();
  #planListeners = new Set<() => void>();
  #changeListeners = new Set<(mode: PermissionMode) => void>();
  #transitioning = false;

  constructor(mode: PermissionMode = 'manual') {
    if (!permissionModes.includes(mode)) throw new TypeError('Invalid permission mode');
    this.#mode = mode;
  }

  get mode(): PermissionMode { return this.#mode; }
  get signal(): AbortSignal { return this.#revision.signal; }

  acquire(): () => void {
    const activity = Symbol();
    this.#activity.add(activity);
    return () => this.#activity.delete(activity);
  }

  onEnterPlan(listener: () => void): () => void {
    this.#planListeners.add(listener);
    return () => this.#planListeners.delete(listener);
  }

  onChange(listener: (mode: PermissionMode) => void): () => void {
    this.#changeListeners.add(listener);
    return () => this.#changeListeners.delete(listener);
  }

  cycle(): PermissionMode {
    if (this.#activity.size || this.#transitioning) {
      throw new WorkspaceError('PERMISSION_MODE_BUSY', 'Wait for the active operation to finish.');
    }
    this.#transitioning = true;
    // 先发布新模式及信号，再通知旧信号和监听器。切换期间拒绝重入。
    const previous = this.#revision;
    this.#mode = permissionModes[(permissionModes.indexOf(this.#mode) + 1) % permissionModes.length]!;
    this.#revision = new AbortController();
    try {
      previous.abort();
      if (this.#mode === 'plan') {
        for (const listener of this.#planListeners) listener();
      }
    } finally {
      for (const listener of [...this.#changeListeners]) {
        try { listener(this.#mode); }
        catch { /* An observer cannot change a completed mode transition. */ }
      }
      this.#transitioning = false;
    }
    return this.#mode;
  }
}
