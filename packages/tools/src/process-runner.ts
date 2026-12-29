import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import { ToolExecutionError } from '@ah/core';

const TERMINATION_GRACE_MS = 150;
export const MAX_CAPTURE_BYTES = 512 * 1024;

export interface TrustedCommand {
  readonly executable: string;
  readonly args?: readonly string[];
  /** Host assertion that this registration runs tests and how to interpret a successful exit. */
  readonly testResult?: 'node-test' | 'exit-code';
}

export interface ProcessCapture {
  readonly bytes: Buffer;
  readonly truncated: boolean;
}

export interface ProcessResult {
  readonly status: 'exited' | 'timed-out' | 'cancelled';
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: ProcessCapture;
  readonly stderr: ProcessCapture;
}

function capture(stream: Readable): () => ProcessCapture {
  const chunks: Buffer[] = [];
  let bytes = 0;
  let truncated = false;
  stream.on('data', (chunk: Buffer) => {
    const remaining = MAX_CAPTURE_BYTES - bytes;
    if (chunk.length > remaining) truncated = true;
    if (remaining > 0) {
      const saved = chunk.subarray(0, remaining);
      chunks.push(saved);
      bytes += saved.length;
    }
  });
  return () => ({ bytes: Buffer.concat(chunks, bytes), truncated });
}

function signalGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ESRCH') return false;
    throw error;
  }
}

export async function runTrustedCommand(
  command: TrustedCommand,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<ProcessResult> {
  signal.throwIfAborted();
  const child = spawn(command.executable, command.args ?? [], {
    cwd,
    shell: false,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
  });
  const stdout = capture(child.stdout);
  const stderr = capture(child.stderr);
  let status: ProcessResult['status'] = 'exited';
  let cleanup: Promise<void> | undefined;
  let killFailed = false;
  // 超时、取消和主进程正常退出走同一进程组清理流程，避免后代继续运行或占用输出管道。
  const stopGroup = () => {
    if (cleanup || child.pid === undefined) return;
    const pid = child.pid;
    try {
      if (!signalGroup(pid, 'SIGTERM')) return;
    } catch {
      killFailed = true;
    }
    cleanup = new Promise(resolve => {
      setTimeout(() => {
        try {
          signalGroup(pid, 'SIGKILL');
        } catch {
          killFailed = true;
          try { child.kill('SIGKILL'); }
          catch { /* The group remains unverified even if the child cannot be signalled. */ }
        } finally {
          // A trusted command must keep descendants in its process group.
          child.stdout.destroy();
          child.stderr.destroy();
          resolve();
        }
      }, TERMINATION_GRACE_MS);
    });
  };
  const interrupt = (reason: 'cancelled' | 'timed-out') => {
    if (status === 'exited') status = reason;
    stopGroup();
  };
  const abort = () => interrupt('cancelled');
  let stopped = false;
  let launchFailed = false;
  child.on('error', () => { launchFailed = true; });
  child.once('exit', () => {
    stopped = true;
    stopGroup();
  });
  const timer = setTimeout(() => {
    if (!stopped) interrupt('timed-out');
  }, timeoutMs);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try {
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
      child.once('close', (code, exitSignal) => resolve({ code, signal: exitSignal }));
    });
    await cleanup;
    if (killFailed) {
      throw new ToolExecutionError('PROCESS_CLEANUP_FAILED', 'Process group cleanup could not be confirmed', { outcomeUnknown: true });
    }
    if (launchFailed) throw new ToolExecutionError('PROCESS_START_FAILED', 'The registered command could not be started');
    return { status, exitCode: exit.code, signal: exit.signal, stdout: stdout(), stderr: stderr() };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}
