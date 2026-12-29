import { performance } from 'node:perf_hooks';
import { checkFiles, checkScript, runIsolated, validName } from './sandbox.mjs';

export { runIsolated };

const pathProperty = { type: 'string', description: 'Simple filename in the current lab workspace' };
const tools = [
  ['list_files', 'List workspace filenames.', {}],
  ['read_file', 'Read a UTF-8 workspace file.', { path: pathProperty }],
  ['write_file', 'Create or replace a UTF-8 artifact. Inputs are read-only.', {
    path: pathProperty, content: { type: 'string', description: 'Complete file contents' },
  }],
  ['run_js', 'Run a .js, .mjs or .cjs file with Node. The isolated filesystem is read-only and has no external network access.',
    { path: pathProperty }],
].map(([name, description, properties]) => ({
  type: 'function',
  function: { name, description, parameters: {
    type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
  } },
}));

export function createLab({ files: input, fault = false, readOnly = Object.keys(input ?? {}) }) {
  const invalid = checkFiles(input);
  if (invalid) throw new Error(invalid);
  if (!Array.isArray(readOnly) || readOnly.some(name => !Object.hasOwn(input, name))) {
    throw new Error('invalid read-only source file');
  }
  const protectedNames = new Set(readOnly);
  const files = Object.assign(Object.create(null), input);
  const events = [];
  let pendingFault = fault === true;

  async function execute(name, args) {
    if (!tools.some(tool => tool.function.name === name)) return { ok: false, error: 'unknown lab tool' };
    if (!args || typeof args !== 'object' || Array.isArray(args)) return { ok: false, error: 'invalid tool arguments' };
    const keys = Object.keys(args);
    if (name === 'list_files') {
      return keys.length ? { ok: false, error: 'invalid tool arguments' } : { ok: true, value: Object.keys(files).sort() };
    }
    if (!validName(args.path) || !Object.hasOwn(args, 'path')) return { ok: false, error: 'invalid filename' };
    if (name === 'write_file') {
      if (keys.length !== 2 || !Object.hasOwn(args, 'content')) return { ok: false, error: 'invalid write arguments' };
      if (protectedNames.has(args.path)) return { ok: false, error: 'input file is read-only' };
      const invalid = checkFiles({ ...files, [args.path]: args.content });
      if (invalid) return { ok: false, error: invalid };
      files[args.path] = args.content;
      return { ok: true, value: { path: args.path, bytes: Buffer.byteLength(args.content) } };
    }
    if (keys.length !== 1) return { ok: false, error: 'invalid tool arguments' };
    if (name === 'read_file') {
      if (!Object.hasOwn(files, args.path)) return { ok: false, error: 'file not found' };
      return { ok: true, value: files[args.path] };
    }
    const invalid = checkScript(files, args.path);
    if (invalid) return { ok: false, error: invalid };
    if (pendingFault) {
      pendingFault = false;
      return { ok: false, error: 'injected transient script failure' };
    }
    return runIsolated({ ...files }, args.path);
  }

  async function call(name, args = {}) {
    const started = performance.now();
    // 执行开始前预留记录位置，保留并行调用与重复尝试的实际次序。
    const event = { name, args: structuredClone(args) };
    events.push(event);
    const result = await execute(name, event.args);
    Object.assign(event, structuredClone(result), { ms: performance.now() - started });
    return result;
  }

  return { tools: structuredClone(tools), call, files, events };
}
