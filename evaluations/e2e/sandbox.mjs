import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

export const limits = Object.freeze({
  files: 64,
  fileBytes: 2 * 1024 * 1024,
  workspaceBytes: 8 * 1024 * 1024,
  outputBytes: 64 * 1024,
  scriptSeconds: 8,
});

// 固定 Node 官方镜像版本并禁止自动拉取。镜像由实验宿主预先安装。
const image = 'node@sha256:929c026d5a4e4a59685b3c1dbc1a8c3eb090aa95373d3a4fd668daa2493c8331';
const imageEnvironment = ['PATH', 'NODE_VERSION', 'YARN_VERSION', 'HOME', 'HOSTNAME'];

export function validName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u.test(name);
}

export function checkFiles(files) {
  if (!files || typeof files !== 'object' || Array.isArray(files)) return 'invalid workspace file map';
  const entries = Object.entries(files);
  if (entries.length > limits.files) return 'workspace file count exceeded';
  const names = new Set();
  let bytes = 0;
  for (const [name, content] of entries) {
    if (!validName(name) || names.has(name.toLowerCase())) return 'invalid or colliding filename';
    names.add(name.toLowerCase());
    if (typeof content !== 'string') return 'file content must be UTF-8 text';
    const size = Buffer.byteLength(content);
    if (size > limits.fileBytes) return 'file size limit exceeded';
    bytes += size;
  }
  if (bytes > limits.workspaceBytes) return 'workspace size limit exceeded';
}

export function checkScript(files, path) {
  if (!validName(path) || !/\.(?:js|mjs|cjs)$/u.test(path)) return 'expected a JavaScript filename';
  if (!Object.hasOwn(files, path)) return 'script file not found';
}

export function validScriptArguments(args) {
  return Array.isArray(args) && args.length <= 16 && args.every(arg =>
    typeof arg === 'string' && Buffer.byteLength(arg) <= 256 && !arg.includes('\0'));
}

async function localSocket() {
  const paths = ['/var/run/docker.sock', join(homedir(), '.docker/run/docker.sock'),
    join(homedir(), '.docker/desktop/docker.sock')];
  for (const path of paths) {
    try {
      if ((await stat(path)).isSocket()) return path;
    } catch {
      // 继续检查本机套接字，不使用远程 Docker 上下文。
    }
  }
}

async function docker(args, { config, socket }, { time, output }) {
  return new Promise(resolve => {
    const child = spawn('docker', ['--config', config, '--host', 'unix://' + socket, ...args], {
      // CLI 既不继承 API 密钥和代理，也不加载用户的 Docker 配置。
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const buffers = { stdout: [], stderr: [] };
    let bytes = 0;
    let problem;
    const stop = reason => {
      problem ??= reason;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => stop('timeout'), time);
    for (const stream of ['stdout', 'stderr']) {
      child[stream].on('data', chunk => {
        if (problem) return;
        const available = output - bytes;
        const kept = chunk.subarray(0, available);
        buffers[stream].push(kept);
        bytes += kept.length;
        if (chunk.length > available) stop('output limit');
      });
    }
    child.on('error', () => { problem ??= 'Docker CLI unavailable'; });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, problem, stdout: Buffer.concat(buffers.stdout).toString('utf8'),
        stderr: Buffer.concat(buffers.stderr).toString('utf8') });
    });
  });
}

export async function runIsolated(files, path, args = []) {
  const error = checkFiles(files) ?? checkScript(files, path);
  if (error) return { ok: false, error };
  if (!validScriptArguments(args)) return { ok: false, error: 'invalid script arguments' };
  const socket = await localSocket();
  if (!socket) return { ok: false, error: 'sandbox unavailable: no local Docker socket' };
  let root;
  try {
    // 秘密及仓库从未被挂载，只把经过白名单检查的内存快照写到独立目录。
    root = await mkdtemp(join(await realpath(tmpdir()), 'rsh-e2e-js-'));
    const config = join(root, 'docker');
    const workspace = join(root, 'workspace');
    await mkdir(config, { mode: 0o700 });
    await mkdir(workspace, { mode: 0o700 });
    for (const [name, content] of Object.entries(files)) {
      const destination = join(workspace, name);
      await writeFile(destination, content, { flag: 'wx', mode: 0o400 });
      await chmod(destination, 0o444);
    }
    await chmod(workspace, 0o755);
    const settings = { config, socket };
    const controlLimits = { time: 4_000, output: 16_384 };
    // 用固定摘要定位本机镜像。拒绝带默认卷或额外环境的镜像。
    const inspected = await docker(['image', 'inspect', '--format', '{{json .}}', image], settings, controlLimits);
    if (inspected.problem || inspected.code !== 0) {
      return { ok: false, error: 'sandbox unavailable: local Docker or Node 24.12.0 Bookworm image missing' };
    }
    const installed = JSON.parse(inspected.stdout);
    if (!/^sha256:[a-f0-9]{64}$/u.test(installed.Id) || installed.Os !== 'linux'
      || !installed.Config.Env?.some(value => value === 'NODE_VERSION=24.12.0')
      || installed.Config.Env.some(value => !imageEnvironment.includes(value.split('=', 1)[0]))
      || Object.keys(installed.Config.Volumes ?? {}).length) {
      return { ok: false, error: 'sandbox unavailable: unexpected image metadata' };
    }
    const name = 'rsh-e2e-js-' + randomUUID();
    let result;
    let removed;
    try {
      result = await docker([
        'run', '--rm', '--name', name, '--pull', 'never', '--log-driver', 'none', '--no-healthcheck',
        '--network', 'none', '--ipc', 'none', '--read-only', '--user', '65534:65534',
        '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true', '--cpus', '0.5',
        '--memory', '128m', '--memory-swap', '128m', '--pids-limit', '32',
        '--ulimit', 'nofile=64:64', '--ulimit', 'core=0:0', '--ulimit', 'fsize=1048576:1048576',
        '--mount', 'type=bind,src=' + workspace + ',dst=/lab,readonly,bind-propagation=rprivate',
        '--workdir', '/lab', '--hostname', 'rsh-e2e', '--entrypoint', '/usr/bin/timeout', installed.Id,
        '--signal=KILL', String(limits.scriptSeconds), '/usr/local/bin/node', '/lab/' + path, ...args,
      ], settings, { time: 12_000, output: limits.outputBytes });
    } finally {
      // 宿主超时和输出超限时，Docker 客户端退出不代表容器已退出。
      removed = await docker(['container', 'rm', '--force', name], settings, controlLimits);
    }
    const value = { stdout: result.stdout, stderr: result.stderr };
    if (removed.code !== 0 && !removed.stderr.includes('No such container')) {
      return { ok: false, value, error: 'sandbox cleanup failed' };
    }
    if (result.problem) return { ok: false, value, error: 'sandbox ' + result.problem };
    if (result.code === 0) return { ok: true, value };
    if (result.code === 125 || result.code === 126 || result.code === 127) {
      return { ok: false, error: 'sandbox unavailable: Docker could not execute Node' };
    }
    if (result.code === 137 || result.signal) return { ok: false, value, error: 'script killed by sandbox' };
    return { ok: false, value, error: 'script exited with code ' + result.code };
  } catch {
    return { ok: false, error: 'sandbox unavailable: could not isolate workspace' };
  } finally {
    if (root) await rm(root, { recursive: true, force: true });
  }
}
