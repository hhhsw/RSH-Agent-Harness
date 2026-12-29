import { ToolExecutionError } from '@ah/core';

interface HunkLine {
  readonly kind: ' ' | '+' | '-';
  readonly body: string;
}

interface PatchHunk {
  readonly oldLines: readonly string[];
  readonly body: readonly HunkLine[];
}

export type PatchOperation =
  | { readonly kind: 'add'; readonly path: string; readonly content: string }
  | { readonly kind: 'delete'; readonly path: string }
  | { readonly kind: 'update'; readonly path: string; readonly hunks: readonly PatchHunk[] };

function invalidPatch(message: string): never {
  throw new ToolExecutionError('INVALID_PATCH', message);
}

export function parsePatch(patch: string): PatchOperation[] {
  const lines = patch.replace(/\r\n/g, '\n').replace(/\n$/u, '').split('\n');
  if (lines[0] !== '*** Begin Patch' || lines.at(-1) !== '*** End Patch') {
    invalidPatch('Patch requires Begin Patch and End Patch markers');
  }
  const operations: PatchOperation[] = [];
  let index = 1;
  while (index < lines.length - 1) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/u.exec(lines[index++]);
    if (!header) invalidPatch('Expected Add, Update or Delete File header');
    const [, kind, path] = header;
    const body: string[] = [];
    while (index < lines.length - 1 && !lines[index].startsWith('*** ')) body.push(lines[index++]);
    if (kind === 'Delete') {
      if (body.length) invalidPatch('Delete File does not accept hunk lines');
      operations.push({ kind: 'delete', path });
    } else if (kind === 'Add') {
      if (body.some(line => !line.startsWith('+'))) invalidPatch('Add File lines must begin with +');
      operations.push({ kind: 'add', path, content: body.map(line => line.slice(1) + '\n').join('') });
    } else {
      const hunks: { oldLines: string[]; body: HunkLine[] }[] = [];
      for (const line of body) {
        if (line === '@@') {
          hunks.push({ oldLines: [], body: [] });
          continue;
        }
        const hunk = hunks.at(-1);
        const kind = line[0];
        if (!hunk || kind !== ' ' && kind !== '+' && kind !== '-') {
          invalidPatch('Expected an @@ marker and patch lines starting with space, + or -');
        }
        const content = line.slice(1);
        if (kind !== '+') hunk.oldLines.push(content);
        hunk.body.push({ kind, body: content });
      }
      if (!hunks.length || hunks.some(hunk => !hunk.oldLines.length)) {
        invalidPatch('Each update hunk needs at least one original or context line');
      }
      operations.push({ kind: 'update', path, hunks });
    }
  }
  if (!operations.length || operations.length > 16) invalidPatch('Patch must change between 1 and 16 files');
  return operations;
}

interface TextLine {
  readonly body: string;
  readonly full: string;
}

function textLines(content: string): TextLine[] {
  return (content.match(/[^\n]*\n|[^\n]+$/gu) ?? []).map(full => ({
    body: full.replace(/\r?\n$/u, ''),
    full,
  }));
}

// 用前缀表扫描旧行序列，同时拒绝零个和多个匹配，避免补丁落到歧义位置。
function exactMatchIndex(lines: readonly TextLine[], pattern: readonly string[]): number {
  const prefix = new Array<number>(pattern.length).fill(0);
  for (let index = 1, matched = 0; index < pattern.length; index++) {
    while (matched && pattern[index] !== pattern[matched]) matched = prefix[matched - 1];
    if (pattern[index] === pattern[matched]) matched++;
    prefix[index] = matched;
  }
  let start = -1;
  for (let index = 0, matched = 0; index < lines.length; index++) {
    while (matched && lines[index].body !== pattern[matched]) matched = prefix[matched - 1];
    if (lines[index].body === pattern[matched]) matched++;
    if (matched === pattern.length) {
      if (start !== -1) invalidPatch('Update hunk matches more than one region');
      start = index + 1 - matched;
      matched = prefix[matched - 1];
    }
  }
  if (start === -1) invalidPatch('Update hunk does not match the original text');
  return start;
}

export function applyHunks(content: string, hunks: readonly PatchHunk[]): string {
  if (hunks.length > 64) invalidPatch('Too many update hunks for one file');
  const bom = content.startsWith('\uFEFF') ? '\uFEFF' : '';
  const lines = textLines(content.slice(bom.length));
  const eol = lines.find(line => line.full.endsWith('\n'))?.full.endsWith('\r\n') ? '\r\n' : '\n';
  // 以原文定位所有差异块，随后按位置应用。复制原始上下文行并沿用邻近行的换行形式。
  const replacements = hunks.map(hunk => ({
    ...hunk,
    start: exactMatchIndex(lines, hunk.oldLines),
  })).sort((left, right) => left.start - right.start);
  let cursor = 0;
  let result = bom;
  for (const hunk of replacements) {
    if (hunk.start < cursor) invalidPatch('Update hunks overlap');
    const end = hunk.start + hunk.oldLines.length;
    const endsWithoutNewline = end === lines.length && !content.endsWith('\n');
    result += lines.slice(cursor, hunk.start).map(line => line.full).join('');
    let source = hunk.start;
    const replacements: (TextLine & { added?: true })[] = [];
    for (const entry of hunk.body) {
      if (entry.kind === ' ') replacements.push(lines[source]);
      if (entry.kind === '+') {
        const neighboring = lines[source] ?? lines[source - 1];
        const newline = neighboring?.full.endsWith('\r\n') ? '\r\n'
          : neighboring?.full.endsWith('\n') ? '\n' : eol;
        replacements.push({ body: entry.body, full: entry.body + newline, added: true });
      } else {
        source++;
      }
    }
    for (const [index, replacement] of replacements.entries()) {
      const last = index === replacements.length - 1;
      if (last && endsWithoutNewline) result += replacement.added ? replacement.body : replacement.full;
      else result += replacement.full.endsWith('\n') ? replacement.full : replacement.full + eol;
    }
    cursor = end;
  }
  result += lines.slice(cursor).map(line => line.full).join('');
  return result;
}
