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

/**
 * The phrases of a query as FTS5 strings for results, whose text is indexed as
 * written: a run of CJK characters is one word there. A record must hold all.
 */
export const resultFtsTokens = (phrases: readonly (readonly string[])[]) =>
  phrases.map((words) => `"${words.join("")}"`);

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
