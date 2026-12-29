import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, opendir, realpath } from 'node:fs/promises';
import { posix } from 'node:path';
import { createWorkspacePolicy, fileVersion, WorkspaceError, type WorkspacePolicy } from '@ah/workspace';
import { parseDocument } from 'yaml';

export interface SkillRoot {
  readonly id: string;
  readonly path: string;
  readonly trusted: boolean;
  /** Optional host decision binding a trusted source to its reviewed content. */
  readonly confirmRevision?: (pin: SkillPin, signal: AbortSignal) => boolean | Promise<boolean>;
}

export interface SkillDescriptor {
  readonly id: string;
  readonly name: string;
  readonly source: string;
  readonly description: string;
  readonly version: string;
  readonly digest: string;
  readonly trusted: boolean;
  readonly requiredTools: readonly string[];
  readonly optionalTools: readonly string[];
  readonly checks: readonly string[];
  readonly outputSchema?: string;
}

export interface SkillPin {
  readonly id: string;
  readonly version: string;
  readonly digest: string;
}

export interface LoadedSkill {
  readonly skill: SkillDescriptor;
  readonly pin: SkillPin;
  readonly body: string;
  readonly missingOptionalTools: readonly string[];
}

export interface SkillDiagnostic { readonly source: string; readonly code: string; readonly skill?: string }

export interface SkillCatalog {
  list(): readonly SkillDescriptor[];
  diagnostics(): readonly SkillDiagnostic[];
  resolve(reference: string): SkillDescriptor;
  load(reference: string, options: { tools: ReadonlySet<string>; signal: AbortSignal; expectedDigest?: string }): Promise<LoadedSkill>;
  resource(pin: SkillPin, path: string, signal: AbortSignal): Promise<{ path: string; text: string; sha256: string }>;
  promptIndex(tools?: ReadonlySet<string>, selected?: ReadonlySet<string>): string;
}

export class SkillError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'SkillError';
  }
}

interface Entry {
  readonly skill: SkillDescriptor;
  readonly policy: WorkspacePolicy;
  readonly directory: string;
  readonly hashes: ReadonlyMap<string, string>;
}

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const LABEL = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;
const TEXT_RESOURCE = /\.(?:md|txt|json|ya?ml|csv|tsv)$/iu;
const MAX_FILE_BYTES = 48 * 1024;
const MAX_DISCOVERY_ITEMS = 128;
const MAX_DISCOVERY_BYTES = 8 * 1024 * 1024;
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function tag(name: string): string {
  if (name.length > 64 || !NAME.test(name)) throw new SkillError('SKILL_INVALID', 'Invalid skill name');
  return name;
}

async function readText(policy: WorkspacePolicy, path: string, signal: AbortSignal, charge?: (bytes: number) => void): Promise<{ text: string; sha256: string }> {
  const checked = await policy.resolve(path, signal);
  if (checked.kind !== 'file') throw new SkillError('SKILL_RESOURCE_INVALID', 'Expected a skill text file');
  const file = await open(checked.absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || fileVersion(stat) !== checked.version) {
      throw new SkillError('SKILL_CHANGED', 'Skill file changed');
    }
    if (stat.size > BigInt(MAX_FILE_BYTES)) throw new SkillError('SKILL_LIMIT', 'Skill file exceeds the reading limit');
    charge?.(Number(stat.size));
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    let position = 0;
    while (position < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(bytes, position, bytes.length - position, position);
      if (!bytesRead) break;
      position += bytesRead;
    }
    const after = await policy.resolve(path, signal);
    if (position !== Number(stat.size) || fileVersion(await file.stat({ bigint: true })) !== checked.version ||
        after.version !== checked.version || after.lineage.join('/') !== checked.lineage.join('/')) {
      throw new SkillError('SKILL_CHANGED', 'Skill file changed while reading');
    }
    const data = bytes.subarray(0, position);
    if (data.includes(0)) throw new SkillError('SKILL_RESOURCE_INVALID', 'Expected UTF-8 skill text');
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(data), sha256: digest(data) };
  } catch (error) {
    if (error instanceof TypeError) throw new SkillError('SKILL_RESOURCE_INVALID', 'Expected UTF-8 skill text');
    throw error;
  } finally {
    await file.close();
  }
}

function parseSkill(text: string): { name: string; description: string; body: string } {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text);
  if (!frontmatter || frontmatter[1].length > 6000) throw new SkillError('SKILL_INVALID', 'SKILL.md requires bounded YAML frontmatter');
  const doc = parseDocument(frontmatter[1], { merge: false, uniqueKeys: true, schema: 'core' });
  if (doc.errors.length || doc.warnings.length) throw new SkillError('SKILL_INVALID', 'Invalid skill frontmatter');
  const fields = doc.toJS({ maxAliasCount: 0 });
  const body = text.slice(frontmatter[0].length).trim();
  if (typeof fields?.name !== 'string' || typeof fields.description !== 'string' || !fields.description.trim() ||
      fields.description.length > 1024 || !body) {
    throw new SkillError('SKILL_INVALID', 'Skill requires a name, description and body');
  }
  return { name: tag(fields.name), description: fields.description.trim(), body };
}

function parseMetadata(text: string | undefined): Pick<SkillDescriptor, 'version' | 'requiredTools' | 'optionalTools' | 'checks' | 'outputSchema'> {
  const metadata = text === undefined ? {} : JSON.parse(text);
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new SkillError('SKILL_INVALID', 'Invalid skill.json');
  const list = (key: string): readonly string[] => {
    const values = metadata[key] ?? [];
    if (!Array.isArray(values) || values.length > 32 || values.some(value => typeof value !== 'string' || !LABEL.test(value))) {
      throw new SkillError('SKILL_INVALID', 'Invalid skill tool or check declarations');
    }
    return Object.freeze([...new Set<string>(values)]);
  };
  const version = metadata.version ?? 'unversioned';
  if (typeof version !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/u.test(version)) {
    throw new SkillError('SKILL_INVALID', 'Invalid skill version');
  }
  if (metadata.outputSchema !== undefined && (typeof metadata.outputSchema !== 'string' || !metadata.outputSchema.endsWith('.json'))) {
    throw new SkillError('SKILL_INVALID', 'Invalid skill output schema path');
  }
  return { version, requiredTools: list('requiredTools'), optionalTools: list('optionalTools'), checks: list('checks'), outputSchema: metadata.outputSchema };
}

async function readHashes(policy: WorkspacePolicy, directory: string, initial: Map<string, string>, signal: AbortSignal, charge: (bytes: number) => void): Promise<void> {
  let visited = 0;
  const visit = async (relative: string, depth: number): Promise<void> => {
    const resolved = await policy.resolve(posix.join(directory, relative), signal, true);
    if (resolved.kind === 'missing') return;
    if (resolved.kind !== 'directory' || depth > 4) throw new SkillError('SKILL_LIMIT', 'Skill resource directory exceeds its supported depth');
    const entries = await opendir(resolved.absolute);
    for await (const entry of entries) {
      signal.throwIfAborted();
      if (++visited > 128) throw new SkillError('SKILL_LIMIT', 'Skill has too many resources');
      if (entry.name.startsWith('.')) continue;
      const child = posix.join(relative, entry.name);
      if (entry.isDirectory()) await visit(child, depth + 1);
      if (entry.isSymbolicLink() && TEXT_RESOURCE.test(entry.name)) throw new SkillError('SKILL_RESOURCE_INVALID', 'Linked skill resource');
      if (entry.isFile() && TEXT_RESOURCE.test(entry.name)) {
        const file = await readText(policy, posix.join(directory, child), signal, charge);
        initial.set(child, file.sha256);
      }
    }
  };
  for (const folder of ['references', 'assets']) await visit(folder, 1);
}

export async function createSkillCatalog(options: { roots: readonly SkillRoot[]; signal: AbortSignal }): Promise<SkillCatalog> {
  const { signal } = options;
  const entries = new Map<string, Entry>();
  const errors: SkillDiagnostic[] = [];
  const sourceIds = new Set<string>();
  let remaining = MAX_DISCOVERY_BYTES;
  const charge = (bytes: number) => {
    if (bytes > remaining) {
      remaining = 0;
      throw new SkillError('SKILL_LIMIT', 'Skill discovery exceeds its total byte limit');
    }
    remaining -= bytes;
  };
  if (options.roots.length > 16) throw new SkillError('SKILL_LIMIT', 'Too many skill sources');
  for (const root of options.roots) {
    signal.throwIfAborted();
    if (!LABEL.test(root.id) || sourceIds.has(root.id)) throw new SkillError('SKILL_SOURCE_INVALID', 'Invalid or duplicate skill source ID');
    sourceIds.add(root.id);
    try {
      const policy = await createWorkspacePolicy({ root: root.path });
      const canonicalRoot = await realpath(policy.root);
      const scan = await opendir(canonicalRoot);
      let examined = 0;
      for await (const item of scan) {
        signal.throwIfAborted();
        if (++examined > MAX_DISCOVERY_ITEMS || remaining === 0) {
          errors.push({ source: root.id, code: 'SKILL_LIMIT' });
          break;
        }
        if (!item.isDirectory() || !NAME.test(item.name) || item.name.length > 64) continue;
        try {
          const path = posix.join(item.name, 'SKILL.md');
          const file = await readText(policy, path, signal, charge);
          const { name, description } = parseSkill(file.text);
          if (name !== item.name) throw new SkillError('SKILL_INVALID', 'Skill name must match its directory');
          const json = await readText(policy, posix.join(item.name, 'skill.json'), signal, charge).catch(error => {
            if (error instanceof WorkspaceError && error.code === 'PATH_NOT_FOUND') return undefined;
            throw error;
          });
          const meta = parseMetadata(json?.text);
          const hashes = new Map([['SKILL.md', file.sha256]]);
          if (json) hashes.set('skill.json', json.sha256);
          await readHashes(policy, item.name, hashes, signal, charge);
          if (meta.outputSchema && !hashes.has(meta.outputSchema)) throw new SkillError('SKILL_RESOURCE_MISSING', 'Skill output schema does not exist');
          const id = `${root.id}:${name}`;
          // 按相对路径排序后的文件摘要共同固定版本。宿主可以据此批准已审阅的内容。
          const pin = Object.freeze({
            id, version: meta.version,
            digest: digest(JSON.stringify([...hashes].sort(([left], [right]) => left < right ? -1 : Number(left !== right)))),
          });
          let trusted = root.trusted === true;
          if (trusted && root.confirmRevision) {
            try {
              trusted = await root.confirmRevision(pin, signal) === true;
              if (!trusted) errors.push({ source: root.id, skill: name, code: 'SKILL_REVISION_UNCONFIRMED' });
            } catch {
              signal.throwIfAborted();
              trusted = false;
              errors.push({ source: root.id, skill: name, code: 'SKILL_TRUST_UNAVAILABLE' });
            }
          }
          signal.throwIfAborted();
          const skill = Object.freeze({
            ...pin, name, source: root.id, description, ...meta, trusted,
          });
          entries.set(id, { skill, policy, directory: name, hashes });
        } catch (error) {
          signal.throwIfAborted();
          errors.push({ source: root.id, skill: item.name, code: error instanceof SkillError ? error.code : 'SKILL_INVALID' });
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      errors.push({ source: root.id, code: error instanceof SkillError ? error.code : 'SKILL_SOURCE_UNAVAILABLE' });
    }
  }
  const list = Object.freeze([...entries.values()].map(entry => entry.skill).sort((a, b) => a.id.localeCompare(b.id)));
  function resolve(reference: string): Entry {
    const candidates = reference.includes(':') ? [entries.get(reference)].filter(Boolean) : [...entries.values()].filter(entry => entry.skill.name === reference);
    if (candidates.length !== 1) throw new SkillError(candidates.length > 1 ? 'SKILL_AMBIGUOUS' : 'SKILL_NOT_FOUND',
      candidates.length > 1 ? 'Select a source-qualified skill ID' : 'Unknown skill');
    return candidates[0]!;
  }
  // 发现和使用之间文件可能变化，读取时逐个校验已固定的摘要。
  async function pinnedRead(entry: Entry, path: string, signal: AbortSignal) {
    try {
      const file = await readText(entry.policy, posix.join(entry.directory, path), signal);
      if (entry.hashes.get(path) !== file.sha256) throw new SkillError('SKILL_CHANGED', 'Pinned skill content changed. Rediscover it before using a new revision');
      return file;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof WorkspaceError) throw new SkillError('SKILL_CHANGED', 'Pinned skill path is no longer available');
      throw error;
    }
  }
  return {
    list: () => list,
    diagnostics: () => Object.freeze(errors.map(error => Object.freeze({ ...error }))),
    resolve: reference => resolve(reference).skill,
    async load(reference, { tools, signal, expectedDigest }) {
      signal.throwIfAborted();
      const entry = resolve(reference);
      const { skill } = entry;
      if (!skill.trusted) throw new SkillError('SKILL_UNTRUSTED', 'Skill source is not approved for loading');
      if (expectedDigest !== undefined && skill.digest !== expectedDigest) throw new SkillError('SKILL_CHANGED', 'Requested skill revision differs');
      const missing = skill.requiredTools.filter(tool => !tools.has(tool));
      if (missing.length) throw new SkillError('SKILL_BLOCKED', `Required tools unavailable: ${missing.join(', ')}`);
      const { text } = await pinnedRead(entry, 'SKILL.md', signal);
      if (entry.hashes.has('skill.json')) await pinnedRead(entry, 'skill.json', signal);
      return {
        skill, pin: Object.freeze({ id: skill.id, version: skill.version, digest: skill.digest }),
        body: parseSkill(text).body, missingOptionalTools: skill.optionalTools.filter(tool => !tools.has(tool)),
      };
    },
    async resource(pin, path, signal) {
      signal.throwIfAborted();
      const entry = resolve(pin.id);
      if (!entry.skill.trusted || pin.version !== entry.skill.version || pin.digest !== entry.skill.digest) {
        throw new SkillError('SKILL_CHANGED', 'Skill resource requires the current trusted revision');
      }
      if (!/^(?:references|assets)\//u.test(path) || !TEXT_RESOURCE.test(path) || !entry.hashes.has(path)) {
        throw new SkillError('SKILL_RESOURCE_DENIED', 'Resource is outside the approved text resources of the skill');
      }
      return { path, ...await pinnedRead(entry, path, signal) };
    },
    promptIndex(tools, selected) {
      const available = list.filter(skill => skill.trusted && (!selected || selected.has(skill.id)) &&
        (!tools || skill.requiredTools.every(tool => tools.has(tool))));
      if (!available.length) return '';
      const summarized = available.slice(0, 32).map(({ id, description, version }) => ({ id, description: description.slice(0, 300), version }));
      return 'Available local skill metadata. Use load_skill to inspect a relevant method. Follow workspace policy and user instructions.\n' +
        JSON.stringify(summarized);
    },
  };
}
