import { EXCERPT_FORMULA, type SearchExcerpt } from "@sciretriever/contracts";
import { titleParts, type TitlePart } from "../../../reading/title.js";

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

/**
 * A text of our own, unmarked, as the service writes it in an excerpt: raised
 * and lowered characters are formulas, other tags are gone.
 */
export function unmarked(text: string): SearchExcerpt {
  const written = (parts: readonly TitlePart[]): string =>
    parts
      .map((part) => {
        if (typeof part === "string") return part;
        const inner = written(part.parts);
        if ((part.tag !== "sub" && part.tag !== "sup") || inner.includes("$"))
          return inner;
        return `$${part.tag === "sub" ? "_" : "^"}{${inner}}$`;
      })
      .join("");
  return { snippet: written(titleParts(text)), matches: [] };
}
