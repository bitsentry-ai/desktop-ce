export interface LineRun {
  kind: "same" | "removed" | "added";
  lines: string[];
}

/** Above this many line pairs the changed part shows as one removed and one added block, so that a huge text stays quick. */
const MAX_COMPARED_PAIRS = 1_000_000;

function commonLengths(old: string[], next: string[]): number[][] {
  const lengths = Array.from({ length: old.length + 1 }, () => new Array<number>(next.length + 1).fill(0));
  for (let i = old.length - 1; i >= 0; i -= 1) {
    for (let j = next.length - 1; j >= 0; j -= 1) {
      lengths[i][j] = old[i] === next[j] ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    }
  }
  return lengths;
}

function compareMiddle(old: string[], next: string[]): LineRun[] {
  if (old.length * next.length > MAX_COMPARED_PAIRS) return [{ kind: "removed", lines: old }, { kind: "added", lines: next }];
  const lengths = commonLengths(old, next);
  const runs: LineRun[] = [];
  let i = 0;
  let j = 0;
  while (i < old.length || j < next.length) {
    const removed: string[] = [];
    const added: string[] = [];
    const same: string[] = [];
    while ((i < old.length || j < next.length) && (i === old.length || j === next.length || old[i] !== next[j])) {
      if (j === next.length || (i < old.length && lengths[i + 1][j] >= lengths[i][j + 1])) {
        removed.push(old[i]);
        i += 1;
      } else {
        added.push(next[j]);
        j += 1;
      }
    }
    while (i < old.length && j < next.length && old[i] === next[j]) {
      same.push(old[i]);
      i += 1;
      j += 1;
    }
    runs.push({ kind: "removed", lines: removed }, { kind: "added", lines: added }, { kind: "same", lines: same });
  }
  return runs;
}

/** Two lists of lines as runs of shared, removed and added lines, in reading order. */
export function diffLines(before: string[], after: string[]): LineRun[] {
  const shortest = Math.min(before.length, after.length);
  let head = 0;
  while (head < shortest && before[head] === after[head]) head += 1;
  let tail = 0;
  while (tail < shortest - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  const runs: LineRun[] = [
    { kind: "same", lines: before.slice(0, head) },
    ...compareMiddle(before.slice(head, before.length - tail), after.slice(head, after.length - tail)),
    { kind: "same", lines: before.slice(before.length - tail) },
  ];
  return runs.filter((run) => run.lines.length > 0);
}
