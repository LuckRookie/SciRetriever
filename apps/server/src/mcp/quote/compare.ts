import { plainText } from "../../retrieval/readable-text.js";
import { textOf, type TextUnit } from "../read/passages.js";

/** A paragraph or block, and the bytes it stands in. */
export interface QuoteUnit extends TextUnit {
  readonly source: Uint8Array;
}
export interface Comparison {
  /** Nothing but a few ways of writing differs, and nothing was cut off. */
  readonly exact: boolean;
  /** The quote is there, but it stops short of what belongs to it. */
  readonly cut: boolean;
  /** From 0 to 1, for choosing among passages. */
  readonly score: number;
  readonly units: readonly QuoteUnit[];
  /** The whole sentences the passage is in, as the source writes them. */
  readonly sentence: string;
  /** Words the quote has more often than these sentences. */
  readonly added: readonly string[];
  /** Words the passage has more often than the quote. */
  readonly missing: readonly string[];
  /** Both have the same words, each as often. */
  readonly same: boolean;
}

/** Below this share of common letters it is another sentence. */
const NEAR = 0.5;
const GRAM = 3;
const SENTENCE_MAX = 600;
/** How much around a quote is looked at. */
const BESIDE = 24;

/** Stands for the end of a line inside a word, as in "recon-/structed". */
const BREAK = "\uE000";
const LINE_END = /(?<=\p{Ll}-)[ \t]*\n[ \t]*(?=\p{Ll})/gu;
/** What such a break may have been: nothing, a hyphen, or what stands there. */
const BREAKS = ["", "-", "- "] as const;

/**
 * Everything that may differ in an exact quote: the style of quotation marks,
 * dashes that look the same, ligatures, signs that cannot be seen, breaks of
 * a line. Formulas are not read: 10³ is not `$10^{3}$`. When in doubt, a
 * difference counts, because the reader is shown the original anyway.
 */
function alike(sign: string): string {
  if (sign < "\u0080") return sign;
  if (/[‘’‚‛]/u.test(sign)) return "'";
  if (/[“”„‟]/u.test(sign)) return '"';
  if (/[‐‑‒–−]/u.test(sign)) return "-";
  if (/[\uFB00-\uFB06]/u.test(sign)) return sign.normalize("NFKC");
  return /[\u00AD\u200B-\u200D\u2060\uFEFF]/u.test(sign) ? "" : sign;
}
/** On one line, its breaks inside words marked. */
const line = (markdown: string) =>
  plainText(
    markdown
      .replaceAll(BREAK, "\uFFFD")
      .replace(/\u00AD\s*\n\s*/gu, "")
      .replace(LINE_END, BREAK),
  ).text;
/** The text in one way of writing, and where each of its characters was. */
function levelled(text: string, broken: (typeof BREAKS)[number]) {
  let out = "",
    spaced = false;
  const at: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let sign = alike(text[i]!);
    if (text[i] === "-" && text[i + 1] === BREAK) sign = broken;
    else if (text[i] === BREAK) continue;
    if (!sign || (sign === " " && spaced)) continue;
    spaced = sign.endsWith(" ");
    out += sign;
    while (at.length < out.length) at.push(i);
  }
  return { out, at };
}

const HAN = String.raw`\p{sc=Han}`;
const WORD = /[\p{L}\p{N}]/u;
/** What a point or a bracket may stand in the middle of. */
const JOINED = new RegExp(`(?!${HAN})[\\p{L}\\p{N}]`, "u");
const PAUSE = /[\s.,;:!?…—'"()[\]{}。，、；：！？（）《》「」【】]/u;
/** What changes the words after it, even across a space. */
const LEADS =
  /(?:[+±∓<>≤≥≪≫≈~∼≃]|\\[a-z]+|(?<!\p{L})(?:not|no|non|never|without|cannot)|n't|[不未无非没]|没有)$/iu;
const FOLLOWS = /^(?:[±×%°^_]|\\[a-z]+)/iu;
/**
 * Whether the quote stops short of something next to it: the rest of a word or
 * number, a sign, a denial. The two texts are what is before and after it.
 */
function cutOff(before: string, quote: string, after: string): boolean {
  const beside = (near = "", next = "", edge = "") =>
      // A point or a bracket is an end, but not in 5.2, 1.23(4) or author's.
      near !== "" &&
      (!PAUSE.test(near) ||
        (!/\s/u.test(near) && JOINED.test(next) && JOINED.test(edge))),
    // What is next to it but for spaces and the marks around a formula.
    near = before.replace(/[\s$*]+$/u, ""),
    next = after.replace(/^[\s$*]+/u, "");
  return (
    beside(before.at(-1), before.at(-2), quote[0]) ||
    beside(after[0], after[1], quote.at(-1)) ||
    LEADS.test(near) ||
    FOLLOWS.test(next) ||
    (/^\d/u.test(quote) && (/[\d-]$/u.test(near) || /[.,]$/u.test(before))) ||
    (/\d$/u.test(quote) && /^\d/u.test(next)) ||
    // A word broken over two lines, before the quote or after it.
    /[\p{L}\p{N}]-\s$/u.test(before) ||
    (quote.endsWith("-") && /^\s\p{L}/u.test(after))
  );
}

type Span = readonly [number, number];
/** Letters and digits alone, and where each of them was. */
function letters(text: string) {
  let out = "";
  const at: number[] = [],
    plain = text.replace(/\\[a-z]+/giu, (all) => " ".repeat(all.length));
  for (const { 0: run, index } of plain.matchAll(/[\p{L}\p{N}]+/gu))
    for (let i = 0; i < run.length; i++) {
      const sign = run[i]!;
      // Sign by sign, because some are longer in lower case.
      out += (sign < "\u0080" ? sign : sign.normalize("NFKC")).toLowerCase();
      while (at.length < out.length) at.push(index + i);
    }
  return { out, at };
}
/** The stretch that has the most of the quote's groups of three letters. */
function nearest(quote: string, text: string): [Span, number] | null {
  const q = letters(quote).out,
    { out, at } = letters(text),
    size = Math.min(GRAM, q.length),
    wide = q.length - size + 1,
    grams = new Set(
      Array.from({ length: wide }, (_, i) => q.slice(i, i + size)),
    );
  let held = 0,
    most = 0,
    best = 0;
  const has = (i: number) => (grams.has(out.slice(i, i + size)) ? 1 : 0);
  for (let i = 0; i + size <= out.length; i++) {
    held += has(i) - (i >= wide ? has(i - wide) : 0);
    if (held > most) [most, best] = [held, i];
  }
  if (!size || most / wide < NEAR) return null;
  let from = Math.max(0, best - wide + 1);
  while (!has(from)) from++;
  // As long as the quote at least: what differs may be at its ends.
  const to = Math.min(out.length, Math.max(best + size, from + q.length));
  from = Math.max(0, Math.min(from, to - q.length));
  // Never as good as the quote found sign by sign.
  return [[at[from]!, at[to - 1]! + 1], (0.99 * most) / wide];
}

// "Fig. 3" does not end a sentence.
const ENDS =
  /(?<!\b(?:Figs?|Eqs?|Refs?|Tab|al|e\.g|i\.e|vs|ca|cf|No|approx|resp))[.!?]["”’)\]]*(?=\s+["“([*$]*[\p{Lu}\d])|[。！？]/gu;
function sentenceAt(text: string, [a, b]: Span, [start, end]: Span): string {
  const ends = [...text.slice(start, end).matchAll(ENDS)].map(
      ({ 0: all, index }) => start + index + all.length,
    ),
    left = Math.max(start, ...ends.filter((e) => e <= a)),
    right = Math.min(end, ...ends.filter((e) => e >= b)),
    from = Math.max(left, a - SENTENCE_MAX),
    to = Math.min(right, b + SENTENCE_MAX);
  return `${from > left ? "…" : ""}${text.slice(from, to).trim()}${to < right ? "…" : ""}`;
}
const WORDS = new RegExp(`${HAN}|(?:(?!${HAN})\\S)+`, "gu");
const EDGES = /^["'([]{1,9}|[.,;:!?"')\]。，；：！？]{1,9}$/gu;
/** Words between spaces, or single characters of Chinese, those in the span. */
const wordsOf = (text: string, [from, to]: Span = [0, text.length]) =>
  [...text.matchAll(WORDS)]
    .filter(({ 0: all, index }) => index < to && index + all.length > from)
    .map(({ 0: all }) => levelled(all, "").out.replace(EDGES, ""))
    // Marks of a formula alone are no word.
    .filter((word) => /[^${}^_\\]/u.test(word));
/** The words one text has more often than another. */
function excess(words: readonly string[], others: readonly string[]) {
  const left = new Map<string, number>();
  for (const word of others) left.set(word, (left.get(word) ?? 0) + 1);
  return words.filter((word) => {
    const n = left.get(word) ?? 0;
    left.set(word, n - 1);
    return n <= 0;
  });
}

/**
 * The quote in these units of one source: as it is, or the nearest there is.
 * What is exact lies within the units from `inner` up to `outer`; those around
 * them only show what comes before and after.
 */
export function compareQuote(
  value: string,
  units: readonly QuoteUnit[],
  [inner, outer]: Span = [0, units.length],
): Comparison | null {
  const quote = line(value),
    texts = units.map((unit) => line(textOf(unit.source, unit))),
    // A word may go on in the next block or on the next page.
    text = texts.join("\n").replace(LINE_END, BREAK).replaceAll("\n", " "),
    bounds: Span[] = [];
  for (const { length } of texts) {
    const start = bounds.length ? bounds.at(-1)![1] + 1 : 0;
    bounds.push([start, start + length]);
  }
  let span: Span | null = null,
    exact = false;
  for (const broken of text.includes(BREAK) || quote.includes(BREAK)
    ? BREAKS
    : BREAKS.slice(0, 1)) {
    const { out: wanted } = levelled(quote, broken),
      { out, at } = levelled(text, broken);
    if (!WORD.test(wanted)) return null;
    for (
      let from = out.indexOf(wanted);
      from >= 0 && !exact;
      from = out.indexOf(wanted, from + 1)
    ) {
      const to = from + wanted.length,
        found: Span = [at[from]!, at[to - 1]! + 1];
      if (found[0] < (bounds[inner]?.[0] ?? Infinity)) continue;
      if (found[1] > (bounds[outer - 1]?.[1] ?? -1)) break;
      exact = !cutOff(
        out.slice(Math.max(0, from - BESIDE), from),
        wanted,
        out.slice(to, to + BESIDE),
      );
      if (exact || !span) span = found;
    }
    if (exact) break;
  }
  const cut = !!span && !exact,
    [at, score] = span ? [span, 1] : (nearest(quote, text) ?? [null, 0]);
  if (!at) return null;
  const unitAt = (place: number) => bounds.findIndex(([, end]) => place <= end),
    begin = unitAt(at[0]),
    end = unitAt(at[1] - 1),
    // What it was cut off from may be in the paragraph next to it.
    first = cut && begin > 0 && at[0] === bounds[begin]![0] ? begin - 1 : begin,
    last = cut && at[1] === bounds[end]![1] && bounds[end + 1] ? end + 1 : end,
    around: Span = [bounds[first]![0], bounds[last]![1]],
    sentence = sentenceAt(text, at, around),
    said = wordsOf(quote),
    there = wordsOf(text.slice(0, around[1]), at),
    missing = excess(there, said);
  return {
    ...{ exact, cut, score },
    units: units.slice(first, last + 1),
    sentence: sentence.replaceAll(BREAK, " "),
    added: [...new Set(excess(said, wordsOf(sentence)))],
    missing: [...new Set(missing)],
    same: !missing.length && !excess(said, there).length,
  };
}
