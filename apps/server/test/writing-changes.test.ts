import type { WritingChange } from "@sciretriever/contracts";
import { describe, expect, it } from "vitest";
import {
  compose,
  placeAfter,
  placeAt,
  settled,
  stepsOf,
  type Run,
  type Step,
} from "../src/writing/changes.js";

/** The same numbers every time. */
function dice(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor((state / 0x80000000) * below);
  };
}

/** A character with an identity: what a run should say can be read off without composing. */
interface Char {
  readonly id: number;
  readonly text: string;
  readonly by: string | null;
}
class Text {
  private next = 0;
  chars: Char[] = [];
  readonly deletedBy = new Map<number, string>();

  edit(roll: (below: number) => number): Step[] {
    const by = ["ann", "bob", "cy"][roll(3)]!;
    const at = roll(this.chars.length + 1);
    const cut = roll(3) ? 0 : roll(Math.min(6, this.chars.length - at + 1));
    for (const char of this.chars.splice(at, cut))
      this.deletedBy.set(char.id, by);
    const text = "abcdefghij".slice(0, roll(5));
    this.chars.splice(
      at,
      0,
      ...[...text].map((c) => ({ id: this.next++, text: c, by })),
    );
    return [
      { kind: "keep", length: at },
      { kind: "delete", length: cut, by },
      { kind: "insert", text, by },
    ];
  }

  /** From an earlier state of it to now, by the identities alone. */
  since(then: readonly Char[]): Run {
    const kept = new Set(this.chars.map((char) => char.id));
    const old = new Set(then.map((char) => char.id));
    const pieces: WritingChange[] = [];
    let i = 0;
    const gone = () => {
      for (; then[i] && !kept.has(then[i]!.id); i++)
        pieces.push({
          kind: "delete",
          text: then[i]!.text,
          by: this.deletedBy.get(then[i]!.id)!,
        });
    };
    let run = this.chars;
    while (run.length || i < then.length) {
      gone();
      const end = run.findIndex((char) => old.has(char.id));
      const added = end < 0 ? run : run.slice(0, end);
      for (const { text, by } of added)
        pieces.push({ kind: "insert", text, by });
      run = run.slice(added.length);
      if (run[0]) {
        pieces.push({ kind: "keep", text: run[0].text, by: null });
        run = run.slice(1);
        i++;
      }
    }
    return joined(pieces);
  }
}
const joined = (pieces: readonly WritingChange[]) =>
  pieces.reduce<WritingChange[]>((run, piece) => {
    const last = run.at(-1);
    if (last?.kind === piece.kind && last.by === piece.by)
      run[run.length - 1] = { ...last, text: last.text + piece.text };
    else run.push(piece);
    return run;
  }, []);
const show = (chars: readonly Char[]) => chars.map((c) => c.text).join("");
const all = (text: string): Run =>
  text ? [{ kind: "keep", text, by: null }] : [];
const side = (run: Run, not: WritingChange["kind"]) =>
  run
    .filter((piece) => piece.kind !== not)
    .map((piece) => piece.text)
    .join("");

describe("changes of a text put together", () => {
  it("say who wrote and deleted what, however they are grouped", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const roll = dice(seed);
      const text = new Text();
      for (let i = 0; i < 6; i++) text.edit(roll);
      const states = [text.chars.slice()];
      const versions: Run[] = [];
      for (let v = 0; v < 5; v++) {
        let run = all(show(text.chars));
        for (let i = roll(12); i >= 0; i--) run = compose(run, text.edit(roll));
        versions.push(run);
        states.push(text.chars.slice());
        // Made edit by edit, it is what the characters themselves say.
        expect(run).toEqual(text.since(states[v]!));
      }
      const last = states.at(-1)!;
      for (let from = 0; from < versions.length; from++) {
        const direct = text.since(states[from]!);
        const over = versions
          .slice(from)
          .reduce(
            (run, next) => compose(run, stepsOf(next)),
            all(show(states[from]!)),
          );
        expect(over).toEqual(direct);
        expect(side(over, "insert")).toBe(show(states[from]!));
        expect(side(over, "delete")).toBe(show(last));
        // Later ones first is the same.
        const rest = versions
          .slice(from + 1)
          .reduce(
            (run, next) => compose(run, stepsOf(next)),
            all(show(states[from + 1]!)),
          );
        expect(compose(versions[from]!, stepsOf(rest))).toEqual(direct);
      }
    }
  });

  it("take what was put back as it was for kept", () => {
    const run = compose(all("one two three"), [
      { kind: "keep", length: 4 },
      { kind: "delete", length: 4, by: "ann" },
      { kind: "insert", text: "two ", by: "ann" },
      { kind: "delete", length: 5, by: "bob" },
    ]);
    expect(settled(run)).toEqual([
      { kind: "keep", text: "one two three".slice(0, 4), by: null },
      { kind: "delete", text: "two ", by: "ann" },
      { kind: "delete", text: "three", by: "bob" },
      { kind: "insert", text: "two ", by: "ann" },
    ]);
    expect(
      settled(
        compose(all("one two"), [
          { kind: "delete", length: 4, by: "ann" },
          { kind: "insert", text: "one ", by: "bob" },
        ]),
      ),
    ).toEqual(all("one two"));
  });

  it("find a place again unless a later change met it", () => {
    const run = compose(all("The gap is wide."), [
      { kind: "keep", length: 11 },
      { kind: "delete", length: 4, by: "ann" },
      { kind: "insert", text: "4.2 eV", by: "bob" },
    ]);
    const place = placeAt(run, 2)!;
    expect(place).toEqual({ at: 11, now: "4.2 eV", was: "wide" });
    expect(placeAt(run, 1)).toEqual(place);
    expect(placeAt(run, 0)).toBeNull();
    expect(placeAt(run, 9)).toBeNull();
    const after = (...steps: Step[]) =>
      placeAfter(compose(all("The gap is 4.2 eV."), steps), 11, 6);
    const keep = (length: number): Step => ({ kind: "keep", length });
    const write: Step = { kind: "insert", text: "xy", by: "cy" };
    const cut: Step = { kind: "delete", length: 1, by: "cy" };
    expect(after()).toBe(11);
    expect(after(write)).toBe(13);
    expect(after(cut)).toBe(10);
    expect(after(keep(17), cut)).toBeNull();
    expect(after(keep(18), write)).toBe(11);
    expect(after(keep(11), write)).toBeNull();
    expect(after(keep(13), write)).toBeNull();
    expect(after(keep(12), cut)).toBeNull();
    expect(after(keep(17), write)).toBeNull();
    expect(placeAfter([], 0, 0)).toBe(0);
  });
});
