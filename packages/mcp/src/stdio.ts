import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { JSONRPCMessageSchema } from '@modelcontextprotocol/core';
import type { Transport } from '@modelcontextprotocol/client';

type JSONRPCMessage = Parameters<Transport['send']>[0];

const MAX_RPC_BYTES = 1024 * 1024;

// 管理单个 MCP 子进程与它的进程组。标准输出专供换行分隔的 JSON-RPC。
export class ManagedStdio implements Transport {
  onmessage?: (message: JSONRPCMessage) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  private process?: ChildProcessWithoutNullStreams;
  private done?: Promise<void>;
  private closing?: Promise<void>;
  private line: Buffer[] = [];
  private lineBytes = 0;

  constructor(private options: { command: string; args: readonly string[]; cwd: string; env: Record<string, string> }) {}

  async start(): Promise<void> {
    if (this.process || !isAbsolute(this.options.command) || process.platform === 'win32') {
      throw new Error('MCP requires an absolute executable and managed process groups');
    }
    const child = spawn(this.options.command, this.options.args, {
      cwd: this.options.cwd, env: this.options.env, stdio: 'pipe', shell: false, detached: true,
    });
    this.process = child;
    this.done = new Promise<void>(resolve => {
      child.once('exit', () => this.signalGroup('SIGKILL'));
      child.once('close', () => {
        resolve();
        this.onclose?.();
      });
    });
    child.stdout.on('data', (chunk: Buffer) => this.consume(chunk));
    child.stderr.resume();
    child.stdin.on('error', () => undefined);
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.on('error', error => { reject(error); this.onerror?.(error); });
    });
  }

  private signalGroup(signal: NodeJS.Signals): void {
    const pid = this.process?.pid;
    if (!pid) return;
    try {
      process.kill(-pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') this.onerror?.(new Error('MCP process group could not be signalled'));
    }
  }

  private consume(buffer: Buffer): void {
    // 一次读取可能跨多条消息，也可能只读到半条。按完整消息计量，超限或解析失败即关闭连接。
    for (let offset = 0; offset < buffer.length;) {
      const newline = buffer.indexOf(10, offset);
      const end = newline < 0 ? buffer.length : newline;
      this.lineBytes += end - offset;
      if (this.lineBytes > MAX_RPC_BYTES) {
        this.onerror?.(new Error('MCP STDIO message exceeds its size limit'));
        void this.close();
        return;
      }
      this.line.push(buffer.subarray(offset, end));
      if (newline < 0) break;
      offset = newline + 1;
      const raw = Buffer.concat(this.line, this.lineBytes);
      this.line = [];
      this.lineBytes = 0;
      try {
        const message = JSONRPCMessageSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)));
        this.onmessage?.(message);
      } catch {
        this.onerror?.(new Error('MCP STDIO returned malformed JSON-RPC'));
        void this.close();
        return;
      }
    }
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const input = this.process?.stdin;
    if (!input || input.destroyed) throw new Error('MCP STDIO is closed');
    const line = JSON.stringify(message) + '\n';
    if (Buffer.byteLength(line) > 128 * 1024) throw new Error('MCP STDIO request exceeds its size limit');
    await new Promise<void>((resolve, reject) => input.write(line, error => error ? reject(error) : resolve()));
  }

  close(): Promise<void> {
    return this.closing ??= this.stop();
  }

  private async stop(): Promise<void> {
    const done = this.done;
    if (!done) return;
    // 先通过关闭标准输入允许正常退出，随后分阶段终止整个进程组。
    this.process?.stdin.end();
    const wait = async (ms: number) => {
      let timer: NodeJS.Timeout | undefined;
      const stopped = await Promise.race([done.then(() => true), new Promise<false>(resolve => {
        timer = setTimeout(() => resolve(false), ms);
      })]);
      clearTimeout(timer);
      return stopped;
    };
    if (await wait(150)) return;
    this.signalGroup('SIGTERM');
    if (await wait(150)) return;
    this.signalGroup('SIGKILL');
    if (!await wait(1000)) throw new Error('MCP STDIO process did not close');
  }
}
