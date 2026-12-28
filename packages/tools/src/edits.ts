import { ToolExecutionError } from '@ah/core';
import { MAX_FILE_BYTES, requireText } from './filesystem';

export interface ExactEdit {
  readonly oldText: string;
  readonly newText: string;
}

function locate(original: string, pattern: string, label: string): number {
  const start = original.indexOf(pattern);
  if (!pattern || start < 0 || original.indexOf(pattern, start + 1) >= 0) {
    throw new ToolExecutionError('EDIT_CONFLICT', label + ' must match one unique, nonempty region');
  }
  return start;
}

export function replaceLiteral(original: string, edit: ExactEdit): string {
  requireText(edit.oldText);
  requireText(edit.newText);
  const start = locate(original, edit.oldText, 'oldText');
  return original.slice(0, start) + edit.newText + original.slice(start + edit.oldText.length);
}

export function replaceRegions(original: string, edits: readonly ExactEdit[]): string {
  if (edits.length < 1 || edits.length > 64) {
    throw new ToolExecutionError('INVALID_ARGUMENTS', 'Provide between 1 and 64 edits');
  }
  let inputBytes = 0;
  for (const { oldText, newText } of edits) {
    requireText(oldText);
    requireText(newText);
    inputBytes += Buffer.byteLength(oldText) + Buffer.byteLength(newText);
    if (inputBytes > 2 * MAX_FILE_BYTES) {
      throw new ToolExecutionError('FILE_TOO_LARGE', 'Combined edit text exceeds the input limit');
    }
  }

  // Map normalized offsets to the original UTF-16 offsets while keeping the BOM outside the editable text.
  const bom = Number(original.startsWith('\uFEFF'));
  const logical = original.slice(bom).replaceAll('\r\n', '\n');
  const boundaries = new Uint32Array(logical.length + 1);
  let offset = bom;
  for (let index = 0; index < logical.length; index++) {
    boundaries[index] = offset;
    offset += original.startsWith('\r\n', offset) ? 2 : 1;
  }
  boundaries[logical.length] = offset;

  const firstEol = /\r?\n/u.exec(original)?.[0] ?? '\n';
  const regions = edits.map(({ oldText, newText }, index) => {
    const pattern = oldText.replaceAll('\r\n', '\n');
    const match = locate(logical, pattern, `edits[${index}].oldText`);
    const start = boundaries[match];
    const end = boundaries[match + pattern.length];
    const originalEndings = original.slice(start, end).match(/\r?\n/gu) ?? [];
    const followingBreak = original.indexOf('\n', end);
    const localEnding = originalEndings.at(-1) ?? (followingBreak === -1 ? firstEol
      : original[followingBreak - 1] === '\r' ? '\r\n' : '\n');
    let newline = 0;
    const text = newText.replace(/\r?\n/gu, () => originalEndings[newline++] ?? localEnding);
    return { start, end, text };
  }).sort((left, right) => left.start - right.start);
  let cursor = 0;
  const pieces: string[] = [];
  for (const { start, end, text } of regions) {
    if (start < cursor) throw new ToolExecutionError('EDIT_CONFLICT', 'Edit regions overlap in the original file');
    pieces.push(original.slice(cursor, start), text);
    cursor = end;
  }
  pieces.push(original.slice(cursor));
  return pieces.join('');
}
