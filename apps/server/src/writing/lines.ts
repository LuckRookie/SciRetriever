/**
 * The line of `to` that a line of `from` has become (both from 1). Inside a
 * passage that was rewritten it is the nearest line there.
 */
export function mapLine(from: string, to: string, line: number): number {
  const a = from.split("\n");
  const b = to.split("\n");
  const at = Math.min(Math.max(line, 1), a.length) - 1;
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  if (at < head) return at + 1;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail++;
  if (at >= a.length - tail) return at + b.length - a.length + 1;

  // Between them, lines that stand once on either side hold the two together.
  let before: Pair = [head - 1, head - 1];
  let after: Pair = [a.length - tail, b.length - tail];
  for (const pair of inOrder(onceInBoth(a, b, head, tail))) {
    if (pair[0] <= at) before = pair;
    else {
      after = pair;
      break;
    }
  }
  const gap = [after[0] - before[0], after[1] - before[1]] as const;
  const inside = Math.min(...gap);
  let same = 0;
  while (++same < inside && a[before[0] + same] === b[before[1] + same]);
  if (at < before[0] + same) return before[1] + at - before[0] + 1;
  let ending = 0;
  while (
    ++ending < inside - same + 1 &&
    a[after[0] - ending] === b[after[1] - ending]
  );
  if (at > after[0] - ending) return after[1] - (after[0] - at) + 1;
  const near = Math.min(before[1] + at - before[0], after[1] - 1);
  return Math.min(Math.max(near, 0), b.length - 1) + 1;
}

type Pair = readonly [number, number];

function onceInBoth(
  a: readonly string[],
  b: readonly string[],
  head: number,
  tail: number,
): readonly Pair[] {
  const once = (lines: readonly string[]) => {
    const found = new Map<string, number>();
    for (let i = head; i < lines.length - tail; i++)
      found.set(lines[i]!, found.has(lines[i]!) ? -1 : i);
    return found;
  };
  const other = once(b);
  return [...once(a)]
    .map(([line, i]): Pair => [i, other.get(line) ?? -1])
    .filter(([i, j]) => i >= 0 && j >= 0)
    .sort((x, y) => x[0] - y[0]);
}

/** The longest run of pairs that goes forward on both sides. */
function inOrder(pairs: readonly Pair[]): readonly Pair[] {
  const ends: number[] = [];
  const previous = new Array<number>(pairs.length).fill(-1);
  pairs.forEach(([, j], n) => {
    let low = 0;
    let high = ends.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (pairs[ends[middle]!]![1] < j) low = middle + 1;
      else high = middle;
    }
    if (low) previous[n] = ends[low - 1]!;
    ends[low] = n;
  });
  const run: Pair[] = [];
  for (let n = ends.at(-1) ?? -1; n >= 0; n = previous[n]!) run.push(pairs[n]!);
  return run.reverse();
}
