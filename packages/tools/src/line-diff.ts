// Bound the search for unchanged lines in a large replacement. An unresolved middle is one hunk.
const MAX_EDIT_STEPS = 64;

function lines(text: string | null): string[] {
  return text?.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
}

interface Hunk {
  readonly oldStart: number;
  readonly newStart: number;
  readonly oldEnd: number;
  readonly newEnd: number;
}

function matchingLines(before: string[], after: string[], start: number, oldEnd: number, newEnd: number) {
  if (start === Math.min(oldEnd, newEnd) || Math.abs(oldEnd - newEnd) > MAX_EDIT_STEPS) return [];
  const frontiers: Map<number, number>[] = [];
  let frontier = new Map([[1, start]]);
  for (let step = 0; step <= MAX_EDIT_STEPS; step++) {
    frontiers.push(frontier);
    const next = new Map<number, number>();
    for (let diagonal = -step; diagonal <= step; diagonal += 2) {
      const prior = previousDiagonal(frontier, diagonal, step);
      let oldIndex = frontier.get(prior)! + Number(prior < diagonal);
      let newIndex = oldIndex - diagonal;
      while (oldIndex < oldEnd && newIndex < newEnd && before[oldIndex] === after[newIndex]) {
        oldIndex++;
        newIndex++;
      }
      next.set(diagonal, oldIndex);
      if (oldIndex >= oldEnd && newIndex >= newEnd) {
        const matches: { oldIndex: number; newIndex: number }[] = [];
        for (let index = step; index > 0; index--) {
          const row = frontiers[index];
          const prior = previousDiagonal(row, oldIndex - newIndex, index);
          const previousOld = row.get(prior)!;
          const previousNew = previousOld - prior;
          while (oldIndex > previousOld && newIndex > previousNew) {
            matches.push({ oldIndex: --oldIndex, newIndex: --newIndex });
          }
          oldIndex = previousOld;
          newIndex = previousNew;
        }
        return matches.reverse();
      }
    }
    frontier = next;
  }
  return [];
}

function previousDiagonal(frontier: Map<number, number>, diagonal: number, step: number): number {
  return diagonal === -step || diagonal !== step &&
    frontier.get(diagonal - 1)! < frontier.get(diagonal + 1)! ? diagonal + 1 : diagonal - 1;
}

function changedHunks(before: string[], after: string[]): Hunk[] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let oldEnd = before.length;
  let newEnd = after.length;
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const hunks: Hunk[] = [];
  let oldStart = start;
  let newStart = start;
  for (const match of [...matchingLines(before, after, start, oldEnd, newEnd), { oldIndex: oldEnd, newIndex: newEnd }]) {
    if (oldStart < match.oldIndex || newStart < match.newIndex) {
      hunks.push({ oldStart, newStart, oldEnd: match.oldIndex, newEnd: match.newIndex });
    }
    oldStart = match.oldIndex + 1;
    newStart = match.newIndex + 1;
  }
  return hunks;
}

export function publicationDiff(path: string, before: string | null, after: string | null): string {
  const oldLines = lines(before);
  const newLines = lines(after);
  const kind = before === null ? 'Create' : after === null ? 'Delete' : 'Update';
  const diff = [`${kind} ${JSON.stringify(path)}`];
  for (const { oldStart, newStart, oldEnd, newEnd } of changedHunks(oldLines, newLines)) {
    diff.push(`@@ -${oldStart + 1},${oldEnd - oldStart} +${newStart + 1},${newEnd - newStart} @@`);
    for (let index = oldStart; index < oldEnd; index++) diff.push('- ' + JSON.stringify(oldLines[index]));
    for (let index = newStart; index < newEnd; index++) diff.push('+ ' + JSON.stringify(newLines[index]));
  }
  return diff.join('\n');
}
