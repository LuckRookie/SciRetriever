const {
  ftsIndexText,
  ftsQueryPhrases,
}: typeof import("./unicode-casefold.js") = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "./unicode-casefold.ts"
      : "./unicode-casefold.js",
    import.meta.url,
  ).href
);
const { decodeHtmlEntities }: typeof import("./zotero-html-markdown.js") =
  await import(
    new URL(
      import.meta.url.endsWith(".ts")
        ? "./zotero-html-markdown.ts"
        : "./zotero-html-markdown.js",
      import.meta.url,
    ).href
  );

/** Maximum FTS5 BM25 candidates fetched for one incoming title. */
export const POSSIBLE_DUPLICATE_FTS_CANDIDATE_LIMIT = 50;
/** Maximum FTS5 hits scanned by exact-title queries before outer filtering/sorting. */
export const POSSIBLE_DUPLICATE_EXACT_FTS_SCAN_LIMIT = 2000;
/** Maximum recently changed / unindexed rows inspected for index-lag fallback. */
export const POSSIBLE_DUPLICATE_UNINDEXED_LIMIT = 200;
/** Maximum distinct recently-changed literature IDs added from retrieval_changes lag. */
export const POSSIBLE_DUPLICATE_LAG_LIMIT = 50;
/** Maximum OR clauses emitted in one FTS5 title candidate query. */
export const POSSIBLE_DUPLICATE_MAX_QUERY_TERMS = 24;

export interface PossibleDuplicateExactTitleQuery {
  readonly ftsQuery: string;
  readonly ftsExact: string;
}

function stripTitleMarkup(title: string): string {
  return decodeHtmlEntities(title)
    .replace(/<\/?[a-zA-Z][^>]*>/gu, " ")
    .replace(/\\[a-zA-Z]+\*?(?:\[[^\]]*\])?/gu, "");
}

const CJK_CHAR =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

const TITLE_STOPWORDS = new Set([
  "about",
  "above",
  "across",
  "after",
  "again",
  "against",
  "all",
  "along",
  "also",
  "among",
  "an",
  "and",
  "are",
  "around",
  "as",
  "at",
  "be",
  "been",
  "before",
  "behind",
  "being",
  "below",
  "beside",
  "between",
  "beyond",
  "both",
  "but",
  "by",
  "can",
  "could",
  "did",
  "do",
  "does",
  "doing",
  "down",
  "during",
  "each",
  "few",
  "for",
  "from",
  "further",
  "go",
  "had",
  "has",
  "have",
  "having",
  "he",
  "her",
  "here",
  "hers",
  "herself",
  "him",
  "himself",
  "his",
  "how",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "itself",
  "just",
  "may",
  "me",
  "might",
  "more",
  "most",
  "must",
  "my",
  "near",
  "no",
  "nor",
  "not",
  "now",
  "of",
  "off",
  "on",
  "once",
  "only",
  "onto",
  "or",
  "other",
  "our",
  "ours",
  "ourselves",
  "out",
  "over",
  "own",
  "per",
  "same",
  "she",
  "should",
  "since",
  "so",
  "some",
  "such",
  "than",
  "that",
  "the",
  "their",
  "theirs",
  "them",
  "themselves",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "throughout",
  "to",
  "too",
  "toward",
  "towards",
  "under",
  "until",
  "up",
  "upon",
  "us",
  "versus",
  "very",
  "via",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "who",
  "whom",
  "why",
  "will",
  "with",
  "within",
  "without",
  "would",
  "you",
  "your",
  "yours",
  "yourself",
  "yourselves",
]);

function quoteFtsTerm(term: string): string {
  return `"${term.replace(/"/gu, '""')}"`;
}

/**
 * Build a safe FTS5 column query against `literature_search_fts.title`.
 * Uses OR across selective title terms so minor edits/typos still rank at the
 * top of BM25, filters short words and common function stopwords, splits CJK
 * runs into bigrams (plus full run for legacy unsplit rows), and quotes every
 * token to escape all FTS5 syntax characters.
 */
export function buildPossibleDuplicateTitleQuery(title: string): string | null {
  const cleaned = stripTitleMarkup(title);
  const phrases: (readonly string[])[] = [...ftsQueryPhrases(cleaned)];
  const nfkc = cleaned.normalize("NFKC");
  if (nfkc !== cleaned.normalize("NFC")) {
    const seen = new Set(phrases.map((p) => p.join(" ")));
    for (const phrase of ftsQueryPhrases(nfkc)) {
      const key = phrase.join(" ");
      if (!seen.has(key)) {
        seen.add(key);
        phrases.push(phrase);
      }
    }
  }
  if (!phrases.length) return null;

  const selective: string[] = [];
  const fallback: string[] = [];
  const selectiveSeen = new Set<string>();
  const fallbackSeen = new Set<string>();
  const pushSelective = (term: string) => {
    if (!term || selectiveSeen.has(term)) return;
    selectiveSeen.add(term);
    selective.push(term);
  };
  const pushFallback = (term: string) => {
    if (!term || fallbackSeen.has(term)) return;
    fallbackSeen.add(term);
    fallback.push(term);
  };

  let hasCjk = false;
  for (const phrase of phrases) {
    if (phrase.length > 1) {
      hasCjk = true;
      for (let i = 0; i < phrase.length - 1; i++) {
        pushSelective(`${phrase[i]!} ${phrase[i + 1]!}`);
      }
      // Also include the unsplit run so legacy catalogs not yet reprojected to
      // cjk-char-v1 still return candidates.
      pushSelective(phrase.join(""));
      continue;
    }
    const word = phrase[0]!;
    if (CJK_CHAR.test(word)) {
      hasCjk = true;
      pushSelective(word);
      continue;
    }
    if (word.length >= 3 && !TITLE_STOPWORDS.has(word)) {
      pushSelective(word);
    } else {
      pushFallback(word);
    }
  }

  let terms: string[];
  if (selective.length >= 2) {
    terms = selective;
  } else if (selective.length === 1) {
    const extras = fallback.filter(
      (word) => word.length >= 2 && !TITLE_STOPWORDS.has(word),
    );
    terms = [...selective, ...extras];
  } else {
    terms = fallback;
  }

  if (!terms.length) return null;

  if (terms.length > POSSIBLE_DUPLICATE_MAX_QUERY_TERMS) {
    const ranked = terms
      .map((term, index) => ({ term, index, length: [...term].length }))
      .sort((a, b) => b.length - a.length || a.index - b.index)
      .slice(0, POSSIBLE_DUPLICATE_MAX_QUERY_TERMS)
      .sort((a, b) => a.index - b.index);
    terms = ranked.map((entry) => entry.term);
  }

  const clauses = terms.map(quoteFtsTerm);
  // Single long non-CJK word titles (e.g. "Electrolytes" vs "Electrolyte")
  // can have >= 0.9 similarity with 0 exact token overlap; add one bounded prefix.
  if (clauses.length === 1 && !hasCjk) {
    const chars = [...terms[0]!];
    if (chars.length >= 6) {
      const prefix = chars.slice(0, Math.max(4, chars.length - 2)).join("");
      clauses.push(`${quoteFtsTerm(prefix)}*`);
    }
  }

  return `title : (${clauses.join(" OR ")})`;
}

function buildExactTitleQueryFor(
  text: string,
): PossibleDuplicateExactTitleQuery | null {
  const phrases = ftsQueryPhrases(text);
  if (!phrases.length) return null;
  const ftsExact = ftsIndexText(text);
  if (!ftsExact) return null;
  let chosen = [...phrases];
  if (chosen.length > POSSIBLE_DUPLICATE_MAX_QUERY_TERMS) {
    chosen = chosen
      .map((phrase, index) => ({
        phrase,
        index,
        length: phrase.reduce((sum, part) => sum + [...part].length, 0),
      }))
      .sort((a, b) => b.length - a.length || a.index - b.index)
      .slice(0, POSSIBLE_DUPLICATE_MAX_QUERY_TERMS)
      .sort((a, b) => a.index - b.index)
      .map((entry) => entry.phrase);
  }
  const clauses = chosen.map((phrase) =>
    phrase.length > 1
      ? `(${quoteFtsTerm(phrase.join(" "))} OR ${quoteFtsTerm(phrase.join(""))})`
      : quoteFtsTerm(phrase[0]!),
  );
  return {
    ftsQuery: `title : (${clauses.join(" AND ")})`,
    ftsExact,
  };
}

/**
 * Build exact-title FTS5 AND queries against `literature_search_fts.title`.
 * Paired with `ORDER BY (title = ftsExact) DESC, length(title), literature_id`,
 * this retrieves short or common exact-match titles that BM25 OR queries can
 * bury below rank 50 when matching rows have long abstracts or full text.
 */
export function buildPossibleDuplicateExactTitleQueries(
  title: string,
): readonly PossibleDuplicateExactTitleQuery[] {
  const cleaned = stripTitleMarkup(title);
  const queries: PossibleDuplicateExactTitleQuery[] = [];
  const seen = new Set<string>();
  const add = (text: string) => {
    const query = buildExactTitleQueryFor(text);
    if (!query || seen.has(query.ftsExact)) return;
    seen.add(query.ftsExact);
    queries.push(query);
  };
  add(cleaned);
  const nfkc = cleaned.normalize("NFKC");
  if (nfkc !== cleaned.normalize("NFC")) add(nfkc);
  return queries;
}
