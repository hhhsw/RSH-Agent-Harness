import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 消融在实验进程的临时副本中加载构建产物。源码匹配失败就停止，避免标错变体。
const edits = {
  'no-conflict': {
    'system-b/store.js': [
      ['const competing = candidate.evidenceIds?.length', 'const competing = false && candidate.evidenceIds?.length'],
      ['const comparable = governed.research', 'const comparable = false && governed.research'],
      ['const conflict = repository.allMetadata().some', 'const conflict = false && repository.allMetadata().some'],
    ],
  },
  'no-ranking': {
    'system-b/store.js': [[
      'const sorted = base.matches.sort((a, b) => score(b) - score(a) || b.entry.updatedAt - a.entry.updatedAt || b.entry.id.localeCompare(a.entry.id));',
      'const sorted = base.matches;',
    ]],
    'system-b/repository.js': [[
      "SELECT metadata, accesses, 0 AS rank FROM entries WHERE state = 'active'",
      "SELECT metadata, accesses, 0 AS rank FROM entries WHERE state = 'active' ORDER BY rowid",
    ]],
  },
  'no-dedup': {
    'system-b/repository.js': [
      ['CREATE UNIQUE INDEX IF NOT EXISTS active_exact', 'CREATE INDEX IF NOT EXISTS active_exact'],
      ["WHERE type = ? AND exact_key = ? AND state = 'active'",
        "WHERE type = ? AND exact_key = ? AND state = 'active' AND 0"],
    ],
  },
};

export async function memoryBackend(ablation) {
  if (!Object.hasOwn(edits, ablation)) {
    return { ...(await import('@ah/memory')), dispose: async () => {} };
  }
  const root = await mkdtemp(join(tmpdir(), 'rsh-e2e-system-b-'));
  const dispose = async () => rm(root, { recursive: true, force: true });
  try {
    const build = fileURLToPath(new URL('../../packages/memory/dist/', import.meta.url));
    await cp(join(build, 'system-b'), join(root, 'system-b'), { recursive: true });
    await cp(join(build, 'provider.js'), join(root, 'provider.js'));
    for (const [file, replacements] of Object.entries(edits[ablation])) {
      const path = join(root, file);
      let body = await readFile(path, 'utf8');
      for (const [original, replacement] of replacements) {
        if (body.indexOf(original) < 0 || body.indexOf(original) !== body.lastIndexOf(original)) {
          throw new Error('Cannot apply ' + ablation + ' to current System B build: ' + file);
        }
        body = body.replace(original, replacement);
      }
      await writeFile(path, body);
    }
    const store = await import(pathToFileURL(join(root, 'system-b/store.js')).href);
    const extraction = await import(pathToFileURL(join(root, 'system-b/extraction.js')).href);
    const fragments = await import(pathToFileURL(join(root, 'system-b/fragments.js')).href);
    return { ...store, ...extraction, ...fragments, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
