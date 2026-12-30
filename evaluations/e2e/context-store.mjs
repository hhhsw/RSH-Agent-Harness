import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { validName } from './sandbox.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const digestPattern = /^[a-f0-9]{64}$/u;

function readVersion(receipt) {
  const { phaseId, operation, outcome, file } = receipt ?? {};
  if (operation !== 'read' || outcome !== 'success' || typeof phaseId !== 'string' || !phaseId ||
      !file || !validName(file.path) || !digestPattern.test(file.sha256) ||
      !Number.isSafeInteger(file.revision) || file.revision < 0) throw new Error('INVALID_CONTEXT_RECEIPT');
  return { phaseId, path: file.path, sha256: file.sha256, revision: file.revision };
}

function matchesResult(content, version) {
  const result = JSON.parse(content);
  return result?.ok === true && typeof result.value === 'string' && sha256(result.value) === version.sha256;
}

// This private host cache has no model-facing read endpoint. The normal read_file tool
// still checks the active lab's permission and returns the current authorized version.
export function createContextStore(directory, scope) {
  const root = resolve(directory);
  let canonical;
  const rootReady = async () => {
    const actual = await realpath(root);
    const rootInfo = await lstat(root);
    if (!rootInfo.isDirectory() || rootInfo.mode & 0o022 || canonical && canonical !== actual) {
      throw new Error('INVALID_CONTEXT_DIRECTORY');
    }
    canonical = actual;
    const path = join(canonical, 'context-results');
    await mkdir(path, { mode: 0o700, recursive: true });
    const info = await lstat(path);
    if (!info.isDirectory() || info.mode & 0o077 || await realpath(path) !== path) throw new Error('INVALID_CONTEXT_DIRECTORY');
    return path;
  };
  const identity = (version, resultSha256) => sha256(JSON.stringify([scope, version, resultSha256]));
  async function read(path, id) {
    const fd = await open(join(path, id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await fd.stat();
      if (!info.isFile() || info.mode & 0o077 || info.nlink !== 1) throw new Error('INVALID_CONTEXT_BLOB');
      return await fd.readFile('utf8');
    } finally { await fd.close(); }
  }
  return {
    async preserve(content, receipt) {
      const version = readVersion(receipt);
      if (!matchesResult(content, version)) throw new Error('CONTEXT_RECEIPT_MISMATCH');
      const resultSha256 = sha256(content);
      const id = identity(version, resultSha256);
      const path = await rootReady();
      let fd;
      try {
        fd = await open(join(path, id), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        // A partial or mismatching blob cannot be used as a recovery reference.
        if (await read(path, id) !== content) throw new Error('INVALID_CONTEXT_BLOB');
      }
      if (fd) {
        try { await fd.writeFile(content); await fd.sync(); }
        finally { await fd.close(); }
        const directoryFd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try { await directoryFd.sync(); } finally { await directoryFd.close(); }
      }
      return { id, ...version, resultSha256 };
    },
    async recover(reference, authorizedReceipt) {
      const version = readVersion(authorizedReceipt);
      const { id, resultSha256 } = reference ?? {};
      if (!digestPattern.test(resultSha256) || id !== identity(version, resultSha256) ||
          Object.entries(version).some(([key, value]) => reference[key] !== value)) throw new Error('CONTEXT_REFERENCE_NOT_AUTHORIZED');
      const path = await rootReady();
      const content = await read(path, id);
      if (sha256(content) !== resultSha256 || !matchesResult(content, version)) throw new Error('INVALID_CONTEXT_BLOB');
      return content;
    },
  };
}
