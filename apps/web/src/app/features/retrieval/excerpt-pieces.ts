import { EXCERPT_FORMULA, type SearchExcerpt } from "@sciretriever/contracts";

/** A stretch of an excerpt: text as printed or a formula, matched or not. */
export interface ExcerptPiece {
  readonly text: string;
  readonly formula: boolean;
  readonly hit: boolean;
}

type Ranges = SearchExcerpt["matches"];
/** `text` from `from` to `to`, cut where its matches begin and end. */
function cutAtMatches(
  text: string,
  matches: Ranges,
  from = 0,
  to = text.length,
): ExcerptPiece[] {
  const pieces: ExcerptPiece[] = [];
  let at = from;
  const add = (end: number, hit: boolean) => {
    if (end <= at) return;
    pieces.push({ text: text.slice(at, end), formula: false, hit });
    at = end;
  };
  for (const [start, end] of matches) {
    if (end <= from || start >= to) continue;
    add(start, false);
    add(Math.min(end, to), true);
  }
  add(to, false);
  return pieces;
}
/** The excerpt in pieces; a formula with a match in it is marked whole. */
export function excerptPieces({
  snippet,
  matches,
}: SearchExcerpt): ExcerptPiece[] {
  const pieces: ExcerptPiece[] = [];
  let at = 0;
  for (const { 0: written, index } of snippet.matchAll(EXCERPT_FORMULA)) {
    const formula = written.startsWith("$"),
      end = index + written.length;
    // The other thing the rule finds is an escaped character; of those only
    // a dollar sign is written without its backslash.
    if (!formula && written !== "\\$") continue;
    pieces.push(...cutAtMatches(snippet, matches, at, index), {
      text: formula ? written.replace(/^\$\$?|\$\$?$/gu, "") : "$",
      formula,
      hit: matches.some(([start, stop]) => start < end && stop > index),
    });
    at = end;
  }
  return [...pieces, ...cutAtMatches(snippet, matches, at)];
}

const WIDE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;
/** Roughly how wide text is set, in Latin letters; a CJK character is two. */
const width = (text: string) =>
  [...text].reduce((sum, char) => sum + (WIDE.test(char) ? 2 : 1), 0);

/**
 * The pieces with no more than `lead` letters before the first match, so that
 * a line cut short at its end still shows it. Text is cut between words.
 */
export function startNearHit(
  pieces: readonly ExcerptPiece[],
  lead: number,
): readonly ExcerptPiece[] {
  const first = pieces.findIndex((piece) => piece.hit);
  const kept: ExcerptPiece[] = [];
  let room = lead;
  for (const piece of pieces.slice(0, Math.max(0, first)).reverse()) {
    const taken = width(piece.text);
    if (taken <= room) {
      kept.unshift(piece);
      room -= taken;
      continue;
    }
    const chars = piece.formula ? [] : [...piece.text];
    let from = chars.length;
    while (from > 0 && width(chars[from - 1]!) <= room)
      room -= width(chars[--from]!);
    const tail = chars.slice(from).join("");
    const word = tail.search(/\s/u);
    kept.unshift({
      text: `…${word < 0 && !WIDE.test(tail) ? "" : tail.slice(word + 1)}`,
      formula: false,
      hit: false,
    });
    return [...kept, ...pieces.slice(first)];
  }
  return pieces;
}

const CJK =
  "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]";
/** A run of CJK characters, or a word of any other script. */
const WORD = new RegExp(`${CJK}+|(?:(?!${CJK})[\\p{L}\\p{N}\\p{M}])+`, "gu");
const plain = (word: string) =>
  word.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/**
 * A text of our own marked by the search words, for an abstract shown whole:
 * the service marks only its excerpt. Words are compared as the index does,
 * without case and accents; CJK words stand anywhere in a run of characters.
 */
export function markWords(text: string, words: string): ExcerptPiece[] {
  const wanted = new Set((words.match(WORD) ?? []).map(plain));
  const matches: [number, number][] = [];
  for (const { 0: run, index } of text.matchAll(WORD))
    if (wanted.has(plain(run))) matches.push([index, index + run.length]);
    else if (WIDE.test(run))
      for (const word of wanted)
        for (
          let at = run.indexOf(word);
          at >= 0;
          at = run.indexOf(word, at + 1)
        )
          matches.push([index + at, index + at + word.length]);
  return cutAtMatches(
    text,
    matches.sort((a, b) => a[0] - b[0]),
  );
}
