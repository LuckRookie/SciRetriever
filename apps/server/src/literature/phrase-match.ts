import type { QueryWord } from "./query-words.js";

/** Where a phrase of the query was found; `at` counts characters. */
export interface PhraseHit {
  readonly at: number;
  readonly phrase: number | string;
}
/** Longest excerpt, and how much of it stands before the first match. */
export const EXCERPT_LENGTH = 300;
export const EXCERPT_LEAD = 90;

/**
 * A word as FTS5's unicode61 compares it. The tokenizer reads the index and
 * the query without diacritics, so "resume" finds "résumé"; kana and Greek
 * letters keep their marks.
 */
export function withoutDiacritics(text: string): string {
  if (!/\p{M}|[\u00c0-\u024f\u1e00-\u1eff]/u.test(text)) return text;
  return text
    .normalize("NFD")
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .normalize("NFC")
    .replace(/[\u0300-\u0331]/gu, "");
}

/** The first hit of the stretch of one excerpt that holds the most phrases. */
export function densest(found: readonly PhraseHit[]): {
  readonly first: number;
  readonly held: number;
} {
  const all = new Set(found.map(({ phrase }) => phrase)).size;
  let first = 0;
  let held = 0;
  for (const [i, { at }] of found.entries()) {
    const phrases = new Set<number | string>();
    for (
      let j = i;
      found[j] && found[j]!.at < at + EXCERPT_LENGTH - EXCERPT_LEAD;
      j++
    )
      phrases.add(found[j]!.phrase);
    if (phrases.size > held) [first, held] = [i, phrases.size];
    if (held === all) break;
  }
  return { first, held };
}

/** Characters below which a passage explains little. */
const SHORT = EXCERPT_LENGTH / 2;
/** The words of a query as they stand in an index, for `weighWords`. */
export const needlesOf = (words: readonly QueryWord[]) =>
  words.map((word) =>
    word.map((phrase) => ` ${withoutDiacritics(phrase.join(" "))} `),
  );

/**
 * How much of a passage is the query: term frequency levelled off as in BM25,
 * without the weight of rare words, which would read every match in the
 * library. Being short earns nothing, and a label of a few words loses to a
 * sentence that says as much.
 */
export function weighWords(
  body: string,
  words: readonly (readonly string[])[],
) {
  const text = ` ${withoutDiacritics(body)} `;
  const found: PhraseHit[] = [];
  let relevance = 0;
  for (const [phrase, word] of words.entries()) {
    let times = 0;
    for (const needle of word)
      for (
        let at = text.indexOf(needle);
        at >= 0;
        at = text.indexOf(needle, at + needle.length - 1)
      ) {
        found.push({ at, phrase });
        times++;
      }
    relevance +=
      times / (times + 1.2 * Math.max(1, text.length / (2 * EXCERPT_LENGTH)));
  }
  found.sort((a, b) => a.at - b.at);
  return {
    held: densest(found).held,
    relevance: relevance * Math.min(1, text.length / SHORT),
  };
}
