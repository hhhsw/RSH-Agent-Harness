import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdtemp, open, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { ToolExecutionError } from '@ah/core';
import type { ToolExecutionContext } from '@ah/core';
import { fileVersion, workspaceReadPath } from '@ah/workspace';
import type { WorkspacePolicy } from '@ah/workspace';
import { controlledTool } from './controlled-tool';
import { assertSamePath, boundedInteger, MAX_OUTPUT_BYTES, readSnapshot, sha256, textPreview } from './filesystem';
import { MAX_CAPTURE_BYTES, runTrustedCommand } from './process-runner';
import type { ProcessCapture, ProcessResult, TrustedCommand } from './process-runner';
import type { ToolSource } from './registry';

const SOURCE = 'local.execution';
const PREVIEW_BYTES = 8 * 1024;
const MAX_RUNS = 12;
const CHANNELS = ['stdout', 'stderr'] as const;
type Channel = typeof CHANNELS[number];
const string = { type: 'string' };
const integer = { type: 'integer' };

export interface ExecutionToolOptions {
  /** Host-curated, trusted programs with fixed arguments. Programs must not daemonize. */
  readonly commands?: Readonly<Record<string, TrustedCommand>>;
}

export interface ExecutionToolSource extends ToolSource {
  readonly unavailable: Readonly<Record<string, string>>;
  testResult(command: string): TrustedCommand['testResult'];
  inspectCommand(command: string, cwd: string, signal: AbortSignal): Promise<CommandBinding>;
}

export interface CommandBinding {
  readonly cwd: string;
  readonly commandIdentity: string;
  readonly directoryIdentity: string;
}

interface OutputPreview {
  readonly text: string;
  readonly bytes: number;
  readonly truncated: boolean;
  readonly captureTruncated: boolean;
  readonly outputRef: { id: string; channel: Channel } | null;
}

interface ProcessReceipt extends CommandBinding {
  readonly id: string;
  readonly command: string;
  readonly status: ProcessResult['status'];
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: OutputPreview;
  readonly stderr: OutputPreview;
}

function actor(context: ToolExecutionContext): string {
  return JSON.stringify([context.principal, context.scopeId, context.sessionId]);
}

async function inspectExecutable(path: string): Promise<{ path: string; version: string }> {
  try {
    const canonical = await realpath(path);
    await access(canonical, constants.X_OK);
    const info = await stat(canonical, { bigint: true });
    if (info.isFile()) return { path: canonical, version: fileVersion(info) };
  } catch {
    // Diagnostics should not reveal unrelated filesystem locations.
  }
  throw new ToolExecutionError('COMMAND_UNAVAILABLE', 'The registered executable is unavailable');
}

function outputPreview(capture: ProcessCapture, id: string, channel: Channel): OutputPreview {
  const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(capture.bytes, { stream: capture.truncated });
  const preview = textPreview(text, PREVIEW_BYTES);
  return {
    text: preview,
    bytes: capture.bytes.length,
    truncated: preview !== text || capture.truncated,
    captureTruncated: capture.truncated,
    outputRef: preview === text ? null : { id, channel },
  };
}

async function diffText(policy: WorkspacePolicy, before: string, after: string, signal: AbortSignal) {
  const left = await readSnapshot(policy, workspaceReadPath(policy.root, before), signal);
  const right = await readSnapshot(policy, workspaceReadPath(policy.root, after), signal);
  if (left.digest === right.digest) return { before: left.path.relative, after: right.path.relative, changed: false };
  const oldLines = left.text!.split('\n');
  const newLines = right.text!.split('\n');
  let first = 0;
  while (first < Math.min(oldLines.length, newLines.length) && oldLines[first] === newLines[first]) first += 1;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > first && newEnd > first && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  const diff = [
    `--- ${left.path.relative}`,
    `+++ ${right.path.relative}`,
    `@@ -${first + 1},${oldEnd - first} +${first + 1},${newEnd - first} @@`,
    ...oldLines.slice(first, oldEnd).map(line => '-' + line),
    ...newLines.slice(first, newEnd).map(line => '+' + line),
  ].join('\n');
  const preview = textPreview(diff, MAX_OUTPUT_BYTES);
  return {
    before: left.path.relative,
    after: right.path.relative,
    changed: true,
    beforeSha256: left.digest,
    afterSha256: right.digest,
    diff: preview,
    truncated: preview !== diff,
  };
}

export function createExecutionToolSource(policy: WorkspacePolicy, options: ExecutionToolOptions = {}): ExecutionToolSource {
  const commands = new Map(Object.entries(options.commands ?? {}).map(([id, command]) => {
    if (!/^[a-zA-Z0-9_-]{1,64}$/u.test(id) || !isAbsolute(command.executable)) {
      throw new TypeError('Trusted commands require an identifier and an absolute executable path');
    }
    if (command.testResult !== undefined && command.testResult !== 'node-test' && command.testResult !== 'exit-code') {
      throw new TypeError('Unsupported result mode for trusted test command');
    }
    const args = Object.freeze([...(command.args ?? [])]);
    const testResult = command.testResult ??
      (command.executable === process.execPath && args.includes('--test') ? 'node-test' : undefined);
    return [id, Object.freeze({ executable: command.executable, args, testResult })];
  }));
  const unsupported = process.platform !== 'linux' && process.platform !== 'darwin';
  const disabled = unsupported ? 'Process groups are unavailable on this platform'
    : commands.size === 0 ? 'No trusted commands were configured' : undefined;
  const aliases = [...commands.keys()].sort().map(alias => JSON.stringify(alias)).join(', ');
  const commandInput = `Use one exact registered alias as command. The executable and arguments are fixed by its registration. Registered aliases: ${aliases}.`;
  const lifetime = new AbortController();
  const saved = new Map<string, { owner: string; receipt: ProcessReceipt }>();
  let directory: Promise<string> | undefined;
  let running: Promise<ProcessReceipt> | undefined;
  let disposal: Promise<void> | undefined;
  let unresolvedCleanup = false;

  const resolveCommand = async (command: string, relativeCwd: string, signal: AbortSignal) => {
    const definition = commands.get(command);
    if (disabled || !definition) throw new ToolExecutionError('COMMAND_UNAVAILABLE', disabled ?? commandInput);
    const cwd = await policy.resolve(relativeCwd, signal);
    if (cwd.kind !== 'directory') throw new ToolExecutionError('PATH_TYPE_UNSUPPORTED', 'Command working directory must be a directory');
    const executable = await inspectExecutable(definition.executable);
    signal.throwIfAborted();
    const binding: CommandBinding = {
      cwd: cwd.relative,
      commandIdentity: sha256(JSON.stringify([command, executable.path, executable.version, definition.args, definition.testResult])),
      directoryIdentity: sha256(JSON.stringify([cwd.absolute, cwd.lineage])),
    };
    return { definition, executable, cwd, binding };
  };

  // 若上一进程组的清理未获确认，阻止这个工具源再启动命令。
  const verifyCleanup = () => {
    if (unresolvedCleanup) {
      throw new ToolExecutionError('PROCESS_CLEANUP_FAILED', 'A previous process group cleanup could not be confirmed', { outcomeUnknown: true });
    }
  };

  const persist = async (id: string, command: string, binding: CommandBinding, owner: string, result: ProcessResult) => {
    const receipt: ProcessReceipt = {
      id, command, ...binding,
      status: result.status, exitCode: result.exitCode, signal: result.signal,
      stdout: outputPreview(result.stdout, id, 'stdout'),
      stderr: outputPreview(result.stderr, id, 'stderr'),
    };
    try {
      const base = await (directory ??= mkdtemp(join(tmpdir(), 'agentharness-tool-output-')));
      if (saved.size >= MAX_RUNS) {
        const oldest = saved.keys().next().value as string;
        saved.delete(oldest);
        await Promise.all(CHANNELS.map(channel => rm(join(base, `${oldest}.${channel}`), { force: true })));
      }
      await Promise.all(CHANNELS.map(channel => writeFile(join(base, `${id}.${channel}`), result[channel].bytes, { mode: 0o600, flag: 'wx' })));
      saved.set(id, { owner, receipt });
      return receipt;
    } catch {
      // The command has already completed. Preserve its exit status even when output storage fails.
      return { ...receipt, stdout: { ...receipt.stdout, outputRef: null }, stderr: { ...receipt.stderr, outputRef: null } };
    }
  };

  const diff = controlledTool(
    'diff', 'Compare two authorized workspace text files without modifying them.',
    { before: string, after: string }, ['before', 'after'],
    async ({ before, after }: { before: string; after: string }, context) =>
      diffText(policy, before, after, AbortSignal.any([context.signal, lifetime.signal])),
  );
  const shell = controlledTool(
    'shell', `Run one trusted command after explicit approval. ${commandInput}`,
    { command: { ...string, description: commandInput }, cwd: string, timeoutMs: integer }, ['command'],
    async (args: { command: string; cwd?: string; timeoutMs?: number }, context) => {
      verifyCleanup();
      if (running) throw new ToolExecutionError('PROCESS_BUSY', 'A trusted command is already running');
      const signal = AbortSignal.any([context.signal, lifetime.signal]);
      const { definition, executable, cwd, binding } = await resolveCommand(args.command, args.cwd ?? '.', signal);
      const timeout = boundedInteger(args.timeoutMs, 30_000, 120_000, 'timeoutMs');
      const action = {
        tool: 'shell', source: SOURCE, targets: [cwd.relative],
        summary: [
          `Run registered command ${JSON.stringify(args.command)} (timeout ${timeout} ms)`,
          `Program: ${JSON.stringify(executable.path)}`,
          `Fixed arguments: ${JSON.stringify(definition.args)}`,
          `Working directory: ${JSON.stringify(cwd.absolute)}`,
          'The program and any project code it loads run with your OS file and network permissions.',
        ].join('\n'),
        operationDigest: sha256(JSON.stringify([binding.commandIdentity, binding.directoryIdentity, timeout])),
      };
      // 让用户审批固定命令、目录和时限，并在启动前重新校验可执行文件与路径身份。
      const permit = await policy.approve(action, context, signal);
      assertSamePath(cwd, await policy.resolve(cwd.relative, signal));
      const current = await inspectExecutable(definition.executable);
      if (current.path !== executable.path || current.version !== executable.version) {
        throw new ToolExecutionError('COMMAND_CHANGED', 'The registered executable changed after approval');
      }
      verifyCleanup();
      if (running) throw new ToolExecutionError('PROCESS_BUSY', 'A trusted command is already running');
      permit.consume(action, context);
      const id = randomUUID();
      running = runTrustedCommand({ executable: executable.path, args: definition.args }, cwd.absolute, timeout, signal)
        .then(result => persist(id, args.command, binding, actor(context), result));
      try {
        return await running;
      } catch (error) {
        if (error instanceof ToolExecutionError && error.code === 'PROCESS_CLEANUP_FAILED') unresolvedCleanup = true;
        throw error;
      } finally {
        running = undefined;
      }
    },
  );
  const processOutput = controlledTool(
    'process', 'Use the execution id from shell to read its receipt or page stdout or stderr using nextOffset. dataBase64 contains the exact window bytes. Text omits partial UTF-8 characters at page edges.',
    { id: string, channel: string, offset: integer, limit: integer }, ['id'],
    async (args: { id: string; channel?: Channel; offset?: number; limit?: number }, context) => {
      const signal = AbortSignal.any([context.signal, lifetime.signal]);
      signal.throwIfAborted();
      const found = saved.get(args.id);
      if (!found || found.owner !== actor(context) || !directory) {
        throw new ToolExecutionError('PROCESS_NOT_FOUND', 'Command output is unavailable in this session');
      }
      if (args.channel === undefined) return found.receipt;
      if (!CHANNELS.includes(args.channel)) throw new ToolExecutionError('INVALID_ARGUMENTS', 'Invalid process output channel');
      const offset = args.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_CAPTURE_BYTES) {
        throw new ToolExecutionError('INVALID_ARGUMENTS', 'Invalid process output byte offset');
      }
      const limit = boundedInteger(args.limit, PREVIEW_BYTES, PREVIEW_BYTES, 'limit');
      const file = await open(join(await directory, `${args.id}.${args.channel}`), 'r').catch(() => {
        throw new ToolExecutionError('PROCESS_NOT_FOUND', 'Command output is unavailable in this session');
      });
      try {
        signal.throwIfAborted();
        const bytes = Buffer.alloc(limit);
        const { bytesRead } = await file.read(bytes, 0, limit, offset);
        signal.throwIfAborted();
        const length = found.receipt[args.channel].bytes;
        const chunk = bytes.subarray(0, bytesRead);
        const channel = found.receipt[args.channel];
        const hasMore = offset + bytesRead < length;
        let first = 0;
        while (offset > 0 && first < Math.min(chunk.length, 3) && (chunk[first] & 0xc0) === 0x80) first++;
        return {
          id: args.id, channel: args.channel, offset,
          text: textPreview(new TextDecoder('utf-8', { ignoreBOM: true }).decode(
            chunk.subarray(first), { stream: hasMore || channel.captureTruncated },
          ), PREVIEW_BYTES),
          dataBase64: chunk.toString('base64'),
          nextOffset: hasMore ? offset + bytesRead : null,
          capturedBytes: length,
          captureTruncated: channel.captureTruncated,
        };
      } finally {
        await file.close();
      }
    },
  );

  return {
    id: SOURCE,
    version: '0.4.0',
    permission: tool => tool === 'shell' ? 'managed' : 'read-only',
    unavailable: Object.freeze<Record<string, string>>(disabled ? { shell: disabled, process: disabled } : {}),
    testResult: command => commands.get(command)?.testResult,
    async inspectCommand(command, cwd, signal) {
      return (await resolveCommand(command, cwd, signal)).binding;
    },
    async list(signal) {
      signal.throwIfAborted();
      lifetime.signal.throwIfAborted();
      return disabled ? [diff] : [diff, shell, processOutput];
    },
    dispose() {
      lifetime.abort();
      return (disposal ??= (async () => {
        await running?.catch(() => undefined);
        const base = await directory?.catch(() => undefined);
        if (base) await rm(base, { recursive: true, force: true });
        saved.clear();
      })());
    },
  };
}
