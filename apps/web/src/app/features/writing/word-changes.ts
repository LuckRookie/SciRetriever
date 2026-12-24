import type { WritingNote } from "@sciretriever/contracts";
import { simpleDiffArray } from "lib0/diff";
import { diff } from "lib0/diff/patience";
import { CODE_COMMANDS } from "./latex.js";

/**
 * What a note changes, word by word (page specs “只标不同的词”): the words
 * that stay, those that go, and after them those that come, in the order of
 * the text. The text, a card, the list and the words being written all show
 * these.
 */
export interface WordRun {
  readonly kind: "keep" | "delete" | "insert";
  readonly text: string;
}
/** Some neighbouring words for others; `index` counts the words before. */
type Step = ReturnType<typeof diff>[number];

/** With less than this of the original left, what is left only gets in the way. */
const LEFT = 0.3;
/** As many pairs of words as are compared one by one: some milliseconds. */
const PAIRS = 250_000;

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
/** A command, and the arguments right behind it; or a sign such as `\%`. */
const COMMAND =
  /\\([A-Za-z@]+\*?)(?:\[[^\]]{0,300}\]|\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\})*|\\[^]/gu;

/** The words of either language, blanks and signs, each by itself; `\cite{…}` and its like are one. */
function wordsOf(text: string): string[] {
  const words: string[] = [];
  let at = 0;
  const plain = (to: number) => {
    // Each blank by itself: one more is only one that came.
    for (const { segment } of segmenter.segment(text.slice(at, to)))
      if (segment.trim()) words.push(segment);
      else words.push(...segment);
  };
  const command = new RegExp(COMMAND);
  for (let found; (found = command.exec(text)); command.lastIndex = at) {
    const [whole, name] = found,
      // What `\emph` is put around is words again.
      word =
        name === undefined || /cite/u.test(name) || CODE_COMMANDS.test(name)
          ? whole
          : `\\${name}`;
    plain(found.index);
    words.push(word);
    at = found.index + word.length;
  }
  plain(text.length);
  return words;
}

const inked = (text: string) => text.replace(/\s+/gu, "").length;

/** The changes that leave the most of the words as they are. */
function leastSteps(a: readonly string[], b: readonly string[]): Step[] {
  const width = b.length + 1,
    left = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    // A blank that stays is worth something, any word more.
    const worth = 1 + 4 * inked(a[i]!);
    for (let j = b.length - 1; j >= 0; j--)
      left[i * width + j] =
        a[i] === b[j]
          ? worth + left[(i + 1) * width + j + 1]!
          : Math.max(left[(i + 1) * width + j]!, left[i * width + j + 1]!);
  }
  const steps: Step[] = [];
  let i = 0,
    j = 0;
  while (i < a.length || j < b.length) {
    const fromA = i,
      fromB = j;
    while ((i < a.length || j < b.length) && !(i < a.length && a[i] === b[j]))
      if (
        j === b.length ||
        (i < a.length && left[(i + 1) * width + j]! >= left[i * width + j + 1]!)
      )
        i++;
      else j++;
    if (i > fromA || j > fromB)
      steps.push({
        index: fromA,
        remove: a.slice(fromA, i),
        insert: b.slice(fromB, j),
      });
    while (i < a.length && a[i] === b[j]) {
      i++;
      j++;
    }
  }
  return steps;
}

function stepsBetween(before: string[], after: string[]): Step[] {
  const { index: head, remove, insert: b } = simpleDiffArray(before, after),
    a = before.slice(head, head + remove);
  if (!a.length && !b.length) return [];
  const within = (steps: Step[], at: number) =>
    steps.map((step) => ({ ...step, index: step.index + at }));
  if (a.length * b.length <= PAIRS) return within(leastSteps(a, b), head);
  // Too many to compare each with each: words that stand once on either side part them first.
  const parts = diff(a, b);
  return within(
    parts.length === 1 && parts[0]!.remove.length === a.length
      ? parts
      : parts.flatMap((part) =>
          within(stepsBetween(part.remove, part.insert), part.index),
        ),
    head,
  );
}

/** Words replaced side by side are one phrase replaced, with the blanks between them. */
function phrases(words: readonly string[], steps: readonly Step[]): Step[] {
  const joined: Step[] = [];
  for (const step of steps) {
    const last = joined.at(-1),
      between =
        last && words.slice(last.index + last.remove.length, step.index);
    if (
      last?.remove.length &&
      last.insert.length &&
      step.remove.length &&
      step.insert.length &&
      /^[^\S\n]+$/u.test(between!.join(""))
    )
      joined[joined.length - 1] = {
        index: last.index,
        remove: [...last.remove, ...between!, ...step.remove],
        insert: [...last.insert, ...between!, ...step.insert],
      };
    else joined.push(step);
  }
  return joined;
}

export function wordRuns(before: string, after: string): readonly WordRun[] {
  const words = wordsOf(before),
    runs: WordRun[] = [];
  const add = (kind: WordRun["kind"], text: string) => {
    if (text) runs.push({ kind, text });
  };
  let at = 0,
    gone = 0,
    came = 0;
  for (const step of phrases(words, stepsBetween(words, wordsOf(after)))) {
    const remove = step.remove.join(""),
      insert = step.insert.join("");
    // The same words may be told apart otherwise beside others.
    if (remove === insert) continue;
    add("keep", words.slice(at, step.index).join(""));
    add("delete", remove);
    add("insert", insert);
    gone += inked(remove);
    came += inked(insert);
    at = step.index + step.remove.length;
  }
  add("keep", words.slice(at).join(""));
  const all = inked(before);
  return gone && came && all - gone < LEFT * all
    ? [
        { kind: "delete", text: before },
        { kind: "insert", text: after },
      ]
    : runs;
}

const known = new WeakMap<object, readonly WordRun[]>();
/** What a note proposes, worked out once: a note that changes is another object. */
export function proposedRuns(
  note: Pick<WritingNote, "quote" | "replacement">,
): readonly WordRun[] | null {
  if (note.replacement === null) return null;
  const runs = known.get(note) ?? wordRuns(note.quote, note.replacement);
  known.set(note, runs);
  return runs;
}

/** Words that go or come, to be seen: a line break alone would not be. */
export const seen = (text: string): string =>
  text.includes("\n") && !text.trim() ? `↵${text}` : text;

/** For one line: from a few words before the first change, and no more than `most` characters. */
export function excerpt(
  runs: readonly WordRun[],
  before: number,
  most: number,
): WordRun[] {
  const [first, ...rest] = runs,
    shown: WordRun[] = [];
  let left = most;
  for (const run of first?.kind === "keep" && rest.length
    ? [{ ...first, text: lastWords(first.text, before) }, ...rest]
    : runs) {
    if (left <= 0) break;
    shown.push({ ...run, text: run.text.slice(0, left) });
    left -= run.text.length;
  }
  return shown;
}
function lastWords(text: string, most: number): string {
  if (text.length <= most) return text;
  const words = wordsOf(text);
  let from = words.length,
    length = 0;
  while (from > 0 && (length += words[from - 1]!.length) <= most) from--;
  return `…${words
    .slice(from)
    .join("")
    .replace(/^[\s,.;:，。；：、]+/u, "")}`;
}
