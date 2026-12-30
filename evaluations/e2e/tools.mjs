import { performance } from 'node:perf_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { checkFiles, checkScript, runIsolated, validName, validScriptArguments } from './sandbox.mjs';

export { runIsolated };

const digest = text => createHash('sha256').update(text).digest('hex');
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

export function createLab({ files: input, fault = false, readOnly = Object.keys(input ?? {}), receiptVersion = 1 }, run = runIsolated) {
  const invalid = checkFiles(input);
  if (invalid) throw new Error(invalid);
  if (!Array.isArray(readOnly) || readOnly.some(name => !Object.hasOwn(input, name))) {
    throw new Error('invalid read-only source file');
  }
  const protectedNames = new Set(readOnly);
  const files = Object.assign(Object.create(null), input);
  const events = [];
  const phaseId = randomUUID();
  const versions = new Map(Object.entries(files).map(([path, content]) =>
    [path, { path, sha256: digest(content), revision: 0 }]));
  const startedVersions = [...versions.values()];
  const labTools = structuredClone(tools);
  if (receiptVersion === 2) {
    const schema = labTools.find(tool => tool.function.name === 'run_js').function.parameters;
    schema.properties.arguments = { type: 'array', items: { type: 'string' },
      description: 'Ordered script arguments, default []. Each string may have up to 256 UTF-8 bytes and cannot contain NUL.' };
  }
  let pendingFault = fault === true;

  async function execute(name, args, commit) {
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
      const file = { path: args.path, sha256: digest(args.content), revision: (versions.get(args.path)?.revision ?? 0) + 1 };
      versions.set(args.path, file);
      commit({ operation: 'write', file });
      return { ok: true, value: { path: args.path, bytes: Buffer.byteLength(args.content) } };
    }
    if (name === 'read_file') {
      if (keys.length !== 1) return { ok: false, error: 'invalid tool arguments' };
      if (!Object.hasOwn(files, args.path)) return { ok: false, error: 'file not found' };
      commit({ operation: 'read', file: versions.get(args.path) });
      return { ok: true, value: files[args.path] };
    }
    const argsProvided = receiptVersion === 2 && Object.hasOwn(args, 'arguments');
    const argv = argsProvided ? args.arguments : [];
    if (keys.length !== (argsProvided ? 2 : 1) || !validScriptArguments(argv)) return { ok: false, error: 'invalid tool arguments' };
    const invalid = checkScript(files, args.path);
    if (invalid) return { ok: false, error: invalid };
    if (pendingFault) {
      pendingFault = false;
      return { ok: false, error: 'injected transient script failure' };
    }
    const snapshot = { ...files };
    const inputs = [...versions.values()];
    const file = versions.get(args.path);
    const result = receiptVersion === 2 ? await run(snapshot, args.path, argv) : await run(snapshot, args.path);
    if (result.ok) commit({ operation: 'run', file, inputs, stdoutSha256: digest(result.value.stdout), stdout: result.value.stdout,
      ...(receiptVersion === 2 ? { arguments: argv } : {}) });
    return result;
  }

  async function callWithEvent(name, args = {}) {
    const started = performance.now();
    // 执行开始前预留记录位置，保留并行调用与重复尝试的实际次序。
    const event = { name, args: structuredClone(args) };
    events.push(event);
    const id = phaseId + ':' + events.length;
    const result = await execute(name, event.args, receipt => {
      event.receipt = structuredClone({ version: receiptVersion, phaseId, id, outcome: 'success', ...receipt });
    });
    Object.assign(event, structuredClone(result), { ms: performance.now() - started });
    return { result, event };
  }

  return { tools: labTools, phaseId,
    call: async (name, args) => (await callWithEvent(name, args)).result,
    callWithEvent, files, events, startedVersions: structuredClone(startedVersions),
    snapshot: () => [...versions.values()].map(file => ({ ...file, content: files[file.path], input: protectedNames.has(file.path) })),
  };
}
