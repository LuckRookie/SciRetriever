import { plainText } from "../../retrieval/readable-text.js";
import { textOf, type TextUnit } from "../../proofread/pdf-page-text.js";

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
/** A blank line or the end of a heading, where no sentence goes on. */
const PARAGRAPH = /\n(?:[ \t]*\n\s*|(?<=^ {0,3}#{1,6}[ \t][^\n]*\n))/gmu;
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
function nearest(quote: string, text: string, bounds: readonly Span[]) {
  const q = letters(quote).out,
    { out, at } = letters(text),
    size = Math.min(GRAM, q.length),
    wide = q.length - size + 1,
    groups = (of: string) => Array.from(of, (_, i) => of.slice(i, i + size)),
    tail = q.slice(-2 * GRAM),
    grams = new Set(groups(q));
  let held = 0,
    most = 0,
    best = 0;
  const has = (i: number) => (grams.has(out.slice(i, i + size)) ? 1 : 0);
  for (let i = 0; i + size <= out.length; i++) {
    held += has(i) - (i >= wide ? has(i - wide) : 0);
    if (held > most) [most, best] = [held, i];
  }
  if (!size || most / wide < NEAR) return null;
  // As long as the quote, because what differs may be at its ends. It moves
  // on by no more than that: to look at all of a text takes too long.
  let from = Math.max(0, best + size - q.length),
    to = Math.min(out.length, from + q.length);
  const [base, low] = [from, Math.max(0, at[from]! - BESIDE)],
    near = groups(out.slice(from, to + q.length)).map((g) => grams.has(g) && g),
    holds = (...[a, b]: Span) => new Set(near.slice(a - base, b - base)).size,
    far = at[Math.min(out.length, to + q.length) - 1]! + BESIDE,
    starts = bounds.map(([start]) => start);
  for (const { 0: end, index } of text.slice(low, far).matchAll(ENDS))
    starts.push(low + index + end.length);
  // A heading or a sentence before may repeat its words: the stretch begins
  // or ends with a sentence where that leaves out next to nothing.
  for (const start of starts) {
    if (start <= at[from]! || start > Math.min(far, at[to - 1]!)) continue;
    let k = from;
    while (at[k]! < start) k++;
    const all = holds(from, to) - GRAM,
      // Where the quote ends, if it does, else where it would.
      last = out.lastIndexOf(tail, k + q.length),
      end = last > k ? last + tail.length : Math.min(out.length, k + q.length);
    if (holds(k, end) > all) [from, to] = [k, end];
    else if (holds(from, k) > all) to = k;
  }
  const found: Span = [at[from]!, at[to - 1]! + 1];
  // Never as good as the quote found sign by sign.
  return [found, (0.99 * most) / wide] as const;
}

// "Fig. 3" does not end a sentence.
const ENDS =
  /(?<!\b(?:Figs?|Eqs?|Refs?|Tab|al|e\.g|i\.e|vs|ca|cf|No|approx|resp))[.!?]["”’)\]]*(?=\s+["“([*$]*[\p{Lu}\d])|[。！？]/gu;
/** Where sentences end in a stretch of the text, in order. */
export const sentenceEnds = (
  text: string,
  [start, end]: Span,
): readonly number[] =>
  [...text.slice(start, end).matchAll(ENDS)].map(
    ({ 0: all, index }) => start + index + all.length,
  );
export function sentenceAt(
  text: string,
  [a, b]: Span,
  [start, end]: Span,
  ends = sentenceEnds(text, [start, end]),
): string {
  let [low, high] = [0, ends.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (ends[middle]! <= a) low = middle + 1;
    else high = middle;
  }
  const left = ends[low - 1] ?? start;
  while (low < ends.length && ends[low]! < b) low++;
  const right = ends[low] ?? end,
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

/** Where a quote stands sign by sign in a text, and whether nothing was cut off. */
function* standing(quote: string, text: string) {
  for (const broken of text.includes(BREAK) || quote.includes(BREAK)
    ? BREAKS
    : BREAKS.slice(0, 1)) {
    const { out: wanted } = levelled(quote, broken),
      { out, at } = levelled(text, broken);
    for (
      let from = out.indexOf(wanted);
      wanted && from >= 0;
      from = out.indexOf(wanted, from + 1)
    ) {
      const to = from + wanted.length,
        span: Span = [at[from]!, at[to - 1]! + 1];
      yield {
        span,
        whole: !cutOff(
          out.slice(Math.max(0, from - BESIDE), from),
          wanted,
          out.slice(to, to + BESIDE),
        ),
      };
    }
  }
}
/** Every place an exact quote has in a text, as characters of that text. */
export function placesOf(quote: string, text: string): readonly Span[] {
  const found = new Map<number, Span>(),
    // Sign for sign as long as before, so that places need no translation.
    even = text
      .replace(LINE_END, (all) => BREAK.repeat(all.length))
      .replace(/\s/gu, " ");
  for (const { span, whole } of standing(line(quote), even))
    if (whole) found.set(span[0], span);
  return [...found.values()].sort(([a], [b]) => a - b);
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
    // The unit each paragraph is in.
    unitOf: number[] = [],
    texts = units.flatMap((unit, i) =>
      textOf(unit.source, unit)
        .split(PARAGRAPH)
        .map((part) => (unitOf.push(i), line(part))),
    ),
    // A word may go on in the next block or on the next page.
    text = texts.join("\n").replace(LINE_END, BREAK).replaceAll("\n", " "),
    bounds: Span[] = [];
  for (const { length } of texts) {
    const start = bounds.length ? bounds.at(-1)![1] + 1 : 0;
    bounds.push([start, start + length]);
  }
  let span: Span | null = null,
    exact = false;
  if (!WORD.test(levelled(quote, "").out)) return null;
  for (const hit of standing(quote, text)) {
    const [from, to] = hit.span;
    if (from < (bounds[unitOf.indexOf(inner)]?.[0] ?? Infinity)) continue;
    if (to > (bounds[unitOf.lastIndexOf(outer - 1)]?.[1] ?? -1)) continue;
    if (hit.whole || !span) span = hit.span;
    exact = hit.whole;
    if (exact) break;
  }
  const cut = !!span && !exact,
    near = span ? ([span, 1] as const) : nearest(quote, text, bounds);
  if (!near) return null;
  const [at, score] = near,
    unitAt = (place: number) => bounds.findIndex(([, end]) => place <= end),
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
    units: units.slice(unitOf[first], unitOf[last]! + 1),
    sentence: sentence.replaceAll(BREAK, " "),
    added: [...new Set(excess(said, wordsOf(sentence)))],
    missing: [...new Set(missing)],
    same: !missing.length && !excess(said, there).length,
  };
}
