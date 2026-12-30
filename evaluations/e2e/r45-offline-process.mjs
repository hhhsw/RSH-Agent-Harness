import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

const entryPoint = fileURLToPath(import.meta.url);
const allowed = ['PATH', 'TMPDIR', 'TMP', 'TEMP'];

const bootstrap = `
  import { pathToFileURL } from 'node:url';
  try {
    const [helper, entry, ...args] = process.argv.splice(1);
    const { assertR45Offline } = await import(pathToFileURL(helper));
    await assertR45Offline();
    globalThis.fetch = () => { throw new Error('R45_NETWORK_DISABLED'); };
    const { runR45Sandboxed } = await import(pathToFileURL(entry));
    process.exitCode = await runR45Sandboxed(args);
  } catch (error) {
    process.stderr.write(error.message + '\\n');
    process.exitCode = 1;
  }
`;

export async function assertR45Offline() {
  if (process.platform !== 'darwin' || Object.keys(process.env).some(key => !allowed.includes(key) && key !== '__CF_USER_TEXT_ENCODING')) {
    throw new Error('R45_OFFLINE_ENVIRONMENT_REQUIRED');
  }
  // This probes loopback bind only. A working IP listener means the offline policy was not applied.
  const server = createServer();
  const denied = await new Promise(resolveDenied => {
    server.once('error', error => resolveDenied(['EPERM', 'EACCES'].includes(error.code)));
    server.listen(0, '127.0.0.1', () => server.close(() => resolveDenied(false)));
  });
  if (!denied) throw new Error('R45_OFFLINE_NETWORK_POLICY_REQUIRED');
}

// A direct CLI invocation always enters Seatbelt. No inherited marker can select the child entry point.
export function runR45Offline(entry, args, readOnlyRoots) {
  if (process.platform !== 'darwin') throw new Error('R45_MACOS_OFFLINE_SANDBOX_REQUIRED');
  const mounts = readOnlyRoots.map((_path, index) => '(subpath (param "R45_READ_ONLY_' + index + '"))');
  const profile = [
    '(version 1)',
    '(allow default)',
    '(deny network-outbound (remote ip))',
    '(deny network-inbound (local ip))',
    ...(mounts.length ? ['(deny file-write* ' + mounts.join(' ') + ')'] : []),
    '(deny file-read-data (regex #"/\\.env($|[./])") (regex #"/\\.docker/(config\\.json|contexts)(/|$)"))',
  ].join('\n');
  const env = Object.fromEntries(allowed.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  return new Promise((resolveExit, reject) => {
    const child = spawn('/usr/bin/sandbox-exec', [
      ...readOnlyRoots.flatMap((root, index) => ['-D', 'R45_READ_ONLY_' + index + '=' + root]),
      '-p', profile, process.execPath, '--input-type=module', '-e', bootstrap, '--', entryPoint, entry, ...args,
    ], { env, stdio: 'inherit' });
    const interrupt = () => child.kill('SIGINT');
    const terminate = () => child.kill('SIGTERM');
    const cleanup = () => {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
    };
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    child.once('error', error => { cleanup(); reject(error); });
    child.once('exit', (code, signal) => { cleanup(); resolveExit(code ?? (signal === 'SIGINT' ? 130 : 1)); });
  });
}
