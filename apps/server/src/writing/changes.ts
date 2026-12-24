import type { WritingChange } from "@sciretriever/contracts";

/**
 * What became of a text from one moment to a later one, as one run from its
 * start to its end: kept, inserted, deleted. Between two kept pieces the
 * deletions stand before the insertions, so that a run has one form only.
 */
export type Run = readonly WritingChange[];

/**
 * The same by lengths alone, without the text it began from; what is left out
 * at the end is kept.
 */
export type Steps = readonly Step[];
export type Step =
  | { readonly kind: "keep"; readonly length: number }
  | {
      readonly kind: "insert";
      readonly text: string;
      readonly by: string | null;
    }
  | {
      readonly kind: "delete";
      readonly length: number;
      readonly by: string | null;
    };

/** Puts pieces in the one form, by how two of a kind become one. */
class Joined<T extends Step | WritingChange> {
  private readonly done: T[] = [];
  private deletes: T[] = [];
  private inserts: T[] = [];

  constructor(private readonly join: (a: T, b: T) => T | null) {}

  add(piece: T): void {
    if (piece.kind === "delete") this.push(this.deletes, piece);
    else if (piece.kind === "insert") this.push(this.inserts, piece);
    else {
      this.flush();
      this.push(this.done, piece);
    }
  }

  private push(pieces: T[], piece: T): void {
    const last = pieces.at(-1);
    const one = last?.kind === piece.kind ? this.join(last, piece) : null;
    if (one) pieces[pieces.length - 1] = one;
    else pieces.push(piece);
  }

  private flush(): void {
    this.done.push(...this.deletes, ...this.inserts);
    this.deletes = [];
    this.inserts = [];
  }

  all(): readonly T[] {
    this.flush();
    return this.done;
  }
}

const joinSteps = (a: Step, b: Step): Step | null => {
  if (a.kind === "keep")
    return b.kind === "keep" ? { ...a, length: a.length + b.length } : null;
  if (b.kind === "keep" || a.by !== b.by) return null;
  return a.kind === "insert"
    ? b.kind === "insert"
      ? { ...a, text: a.text + b.text }
      : null
    : b.kind === "delete"
      ? { ...a, length: a.length + b.length }
      : null;
};

/** `first`, which tells of its whole text, then `next`. What was inserted and deleted again leaves no trace. */
export function compose(first: Steps, next: Steps): Steps {
  const out = new Joined<Step>(joinSteps);
  let at = 0;
  let used = 0;
  /** Passes on up to `most` characters of what stands after `first`. */
  const take = (most: number, step: Step | null): number => {
    const piece = first[at];
    if (!piece) throw new Error("change does not fit its text");
    if (piece.kind === "delete") {
      out.add(piece);
      at++;
      return 0;
    }
    const size = piece.kind === "insert" ? piece.text.length : piece.length;
    const length = Math.min(size - used, most);
    if (step?.kind !== "delete")
      out.add(
        piece.kind === "insert"
          ? { ...piece, text: piece.text.slice(used, used + length) }
          : { kind: "keep", length },
      );
    else if (piece.kind === "keep")
      out.add({ kind: "delete", length, by: step.by });
    used += length;
    if (used === size) {
      at++;
      used = 0;
    }
    return length;
  };
  for (const step of next) {
    if (step.kind === "insert") {
      if (step.text) out.add(step);
    } else for (let left = step.length; left > 0; ) left -= take(left, step);
  }
  while (at < first.length) take(Infinity, null);
  return out.all();
}

/**
 * Many as one. Neighbours first, so that each is gone over a few times and
 * not once for every one after it. It can stop after each two.
 */
export function* composeAll(all: readonly Steps[]): Generator<void, Steps> {
  let left = all;
  while (left.length > 1) {
    const pairs: Steps[] = [];
    for (let i = 0; i < left.length; i += 2) {
      const next = left[i + 1];
      pairs.push(next ? compose(left[i]!, next) : left[i]!);
      yield;
    }
    left = pairs;
  }
  return left[0] ?? [];
}

const joinChanges = (a: WritingChange, b: WritingChange) =>
  a.by === b.by ? { ...a, text: a.text + b.text } : null;

/** Steps with the text they began from. */
export function runOf(text: string, steps: Steps): Run {
  const run: WritingChange[] = [];
  let at = 0;
  for (const step of steps) {
    if (step.kind === "insert") {
      run.push(step);
      continue;
    }
    run.push({
      kind: step.kind,
      text: text.slice(at, (at += step.length)),
      by: step.kind === "keep" ? null : step.by,
    });
  }
  if (at < text.length)
    run.push({ kind: "keep", text: text.slice(at), by: null });
  return run;
}

/** A run without its kept and deleted text. */
export const stepsOf = (run: Run): Steps =>
  run.map((piece) =>
    piece.kind === "insert"
      ? { kind: "insert", text: piece.text, by: piece.by }
      : piece.kind === "delete"
        ? { kind: "delete", length: piece.text.length, by: piece.by }
        : { kind: "keep", length: piece.text.length },
  );

export const lengthAfter = (steps: Steps): number =>
  steps.reduce(
    (sum, step) =>
      sum +
      (step.kind === "insert"
        ? step.text.length
        : step.kind === "keep"
          ? step.length
          : 0),
    0,
  );

export const isChanged = (run: Run): boolean =>
  run.some((piece) => piece.kind !== "keep");

const length = (run: Run, kind: WritingChange["kind"]): number =>
  run.reduce((sum, p) => sum + (p.kind === kind ? p.text.length : 0), 0);
export const inserted = (run: Run): number => length(run, "insert");
export const deleted = (run: Run): number => length(run, "delete");

/** The changes around `index` up to the kept text on either side: one place. */
function placeAround(run: Run, index: number): readonly [number, number] {
  let first = index;
  while (first > 0 && run[first - 1]!.kind !== "keep") first--;
  let end = index;
  while (end < run.length && run[end]!.kind !== "keep") end++;
  return [first, end];
}

const textOf = (run: Run, kind: WritingChange["kind"]): string =>
  run
    .filter((piece) => piece.kind === kind)
    .map((piece) => piece.text)
    .join("");

/** What was deleted and put back as it was, by undoing or restoring, counts as kept. */
export function settled(run: Run): Run {
  const out = new Joined<WritingChange>(joinChanges);
  for (let i = 0; i < run.length; ) {
    if (run[i]!.kind === "keep") {
      out.add(run[i++]!);
      continue;
    }
    const [, end] = placeAround(run, i);
    const place = run.slice(i, end);
    const text = textOf(place, "insert");
    if (text === textOf(place, "delete"))
      out.add({ kind: "keep", text, by: null });
    else for (const piece of place) out.add(piece);
    i = end;
  }
  return out.all();
}

/** One place of a run: where it is in the text after it, what stands there and what stood. */
export function placeAt(
  run: Run,
  index: number,
): { readonly at: number; readonly now: string; readonly was: string } | null {
  if (!run[index] || run[index].kind === "keep") return null;
  const [first, end] = placeAround(run, index);
  const place = run.slice(first, end);
  return {
    at: lengthAfter(stepsOf(run.slice(0, first))),
    now: textOf(place, "insert"),
    was: textOf(place, "delete"),
  };
}

/** Where `size` characters at `at` are after `later`; null when a change in it met them. */
export function placeAfter(
  later: Run,
  at: number,
  size: number,
): number | null {
  if (!later.length) return at;
  let before = 0;
  let after = 0;
  for (const [i, { kind, text }] of later.entries()) {
    if (kind !== "insert") {
      const end = before + text.length;
      if (kind === "keep" && before <= at && at + size <= end)
        return (before < at || i === 0) &&
          (at + size < end || i === later.length - 1)
          ? after + at - before
          : null;
      before = end;
    }
    if (kind !== "delete") after += text.length;
  }
  return null;
}
