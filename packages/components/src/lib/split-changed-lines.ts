/** Two texts split into the lines they share at the start and at the end, and the lines between, which differ. */
export function splitChangedLines(before: string, after: string) {
  const old = before.split("\n");
  const next = after.split("\n");
  const shortest = Math.min(old.length, next.length);
  let head = 0;
  while (head < shortest && old[head] === next[head]) head += 1;
  let tail = 0;
  while (tail < shortest - head && old[old.length - 1 - tail] === next[next.length - 1 - tail]) tail += 1;
  const lines = {
    head: old.slice(0, head),
    before: old.slice(head, old.length - tail),
    after: next.slice(head, next.length - tail),
    tail: old.slice(old.length - tail),
  };
  return {
    head: lines.head.join("\n"),
    before: lines.before.join("\n"),
    after: lines.after.join("\n"),
    tail: lines.tail.join("\n"),
    lines,
  };
}
