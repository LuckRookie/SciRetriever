import type { WritingChange } from "@sciretriever/contracts";

/**
 * What became of a text from one moment to a later one, as one run from its
 * start to its end: kept, inserted, deleted. Between two kept pieces the
 * deletions stand before the insertions, so that a run has one form only.
 */
export type Run = readonly WritingChange[];

/** One further change of a text, by lengths alone; what it leaves out at the end is kept. */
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

class RunBuilder {
  private readonly done: WritingChange[] = [];
  private deletes: WritingChange[] = [];
  private inserts: WritingChange[] = [];

  add(piece: WritingChange): void {
    if (!piece.text) return;
    if (piece.kind === "delete") join(this.deletes, piece);
    else if (piece.kind === "insert") join(this.inserts, piece);
    else {
      this.flush();
      join(this.done, piece);
    }
  }

  private flush(): void {
    this.done.push(...this.deletes, ...this.inserts);
    this.deletes = [];
    this.inserts = [];
  }

  run(): Run {
    this.flush();
    return this.done;
  }
}

function join(pieces: WritingChange[], piece: WritingChange): void {
  const last = pieces.at(-1);
  if (last?.kind === piece.kind && last.by === piece.by)
    pieces[pieces.length - 1] = { ...last, text: last.text + piece.text };
  else pieces.push(piece);
}

/** `run`, then `steps`, as one run. What was inserted and deleted again leaves no trace. */
export function compose(run: Run, steps: readonly Step[]): Run {
  const out = new RunBuilder();
  let at = 0;
  let used = 0;
  for (const step of steps) {
    if (step.kind === "insert") {
      out.add(step);
      continue;
    }
    for (let left = step.length; left > 0; ) {
      const piece = run[at];
      if (!piece) throw new Error("change does not fit its text");
      if (piece.kind === "delete") {
        out.add(piece);
        at++;
        continue;
      }
      const text = piece.text.slice(used, used + left);
      if (step.kind === "keep") out.add({ ...piece, text });
      else if (piece.kind === "keep")
        out.add({ kind: "delete", text, by: step.by });
      left -= text.length;
      used += text.length;
      if (used === piece.text.length) {
        at++;
        used = 0;
      }
    }
  }
  for (; at < run.length; at++, used = 0)
    out.add({ ...run[at]!, text: run[at]!.text.slice(used) });
  return out.run();
}

/** A run without its kept and deleted text, which the text before it has. */
export const stepsOf = (run: Run): readonly Step[] =>
  run.map((piece) =>
    piece.kind === "insert"
      ? { kind: "insert", text: piece.text, by: piece.by }
      : piece.kind === "delete"
        ? { kind: "delete", length: piece.text.length, by: piece.by }
        : { kind: "keep", length: piece.text.length },
  );

export const isChanged = (run: Run): boolean =>
  run.some((piece) => piece.kind !== "keep");

const length = (run: Run, kind: WritingChange["kind"]): number =>
  run.reduce((sum, p) => sum + (p.kind === kind ? p.text.length : 0), 0);
export const inserted = (run: Run): number => length(run, "insert");
export const deleted = (run: Run): number => length(run, "delete");
export const lengthAfter = (run: Run): number =>
  length(run, "keep") + inserted(run);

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
  const out = new RunBuilder();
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
  return out.run();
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
    at: lengthAfter(run.slice(0, first)),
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
