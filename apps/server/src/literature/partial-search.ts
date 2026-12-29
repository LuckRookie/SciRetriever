import type {
  LibraryQuery,
  LiteratureSearchItem,
} from "@sciretriever/contracts";
import { contentWords, wordAsTyped } from "./content-words.js";
import { fail, object } from "./library-cursor.js";
import type { Position } from "./query.js";
import { wordMatches, type QueryWord } from "./query-words.js";
import type { ShownRecord } from "./same-paper.js";

/** The words of a phrasing that count: a bit each marks which a text holds. */
const MOST_WORDS = 31;

/** One way to ask: an FTS5 expression for each word, as texts and as results are indexed. */
export interface Phrasing {
  readonly words: readonly string[];
  readonly joined: readonly string[];
}
/** How a paper was found, in numbers of phrasings and of their words. */
export interface FoundBy {
  readonly literature_id: string;
  /** The phrasings that found it, and the one it holds most of. */
  readonly phrasings: readonly number[];
  readonly phrasing: number;
  /** What its bibliography and its best passage and result lack of that one. */
  readonly lacks: readonly number[];
  /** What that passage holds, or else the result; null without either. */
  readonly held: readonly number[] | null;
  readonly same_paper?: SamePaper;
}
/** What a listed record is of its paper, and the records not listed for it. */
export type SamePaper = Pick<ShownRecord, "kind" | "others">;
export interface PartialMatches {
  /** Papers that hold every word of a phrasing; at least, when incomplete. */
  readonly full_count: number;
  /** Too many to look for records of the same paper: it counts records. */
  readonly full_records?: true;
  /** The words are in too many papers to read them all. */
  readonly incomplete?: true;
  /** Of each phrasing, the words found nowhere the search looked. */
  readonly absent: readonly (readonly number[])[];
  /** Records of peer reviews found and left out, when that was asked. */
  readonly peer_reviews?: number;
  /** Of the page's rows. */
  readonly papers: readonly FoundBy[];
}

export interface PartialSearchRequest {
  readonly query: Partial<LibraryQuery>;
  /** One to six ways to ask; `query` holds the conditions. */
  readonly texts: readonly string[];
  readonly limit: number;
  readonly cursor?: string | undefined;
  readonly leaveOutPeerReviews?: boolean;
}
export interface PartlyFound {
  readonly item: LiteratureSearchItem;
  /** Numbers of `texts` from 0. */
  readonly phrasings: readonly number[];
  readonly phrasing: number;
  readonly lacks: readonly string[];
  readonly words: readonly QueryWord[];
  readonly held: readonly QueryWord[] | null;
  readonly same_paper?: SamePaper;
}
export interface PartialSearchPage
  extends Pick<
    PartialMatches,
    "full_count" | "full_records" | "incomplete" | "peer_reviews"
  > {
  readonly papers: readonly PartlyFound[];
  /** All papers that can be listed. */
  readonly total_count: number;
  readonly absent: readonly string[];
  readonly match_index_stale?: true;
  readonly match_index_unavailable?: true;
  readonly next_cursor: string | null;
}

/** The words of each text that has any, and how the index is asked for them. */
export const phrasingsOf = (texts: readonly string[]) =>
  texts.flatMap((text, number) => {
    const words = contentWords(text).slice(0, MOST_WORDS);
    const phrasing = {
      ...{ words: wordMatches(words), joined: wordMatches(words, true) },
    };
    return words.length ? { number, text, words, phrasing } : [];
  });

/** What storage found of `phrasings`, in the words they were typed in. */
export function inTypedWords(
  phrasings: ReturnType<typeof phrasingsOf>,
  { papers, absent }: PartialMatches,
  items: readonly LiteratureSearchItem[],
) {
  const typed = (phrasing: number, words: readonly number[]) => {
    const { text, words: all } = phrasings[phrasing]!;
    return words.map((i) => wordAsTyped(text, all[i]!));
  };
  return {
    absent: [...new Set(absent.flatMap((words, i) => typed(i, words)))],
    papers: items.map((item, i): PartlyFound => {
      const { phrasings: by, phrasing, lacks, held, same_paper } = papers[i]!;
      const { words, number } = phrasings[phrasing]!;
      return {
        ...{ item, words, phrasing: number },
        phrasings: by.map((n) => phrasings[n]!.number),
        lacks: typed(phrasing, lacks),
        held: held && held.map((i) => words[i]!),
        ...(same_paper ? { same_paper } : {}),
      };
    }),
  };
}

export const encodePlace = (
  { literature_id, value }: Position,
  ranking_id?: string,
) =>
  Buffer.from(
    JSON.stringify({ literature_id, value, ranking_id: ranking_id ?? null }),
  ).toString("base64url");
export function decodePlace(cursor: string): Position {
  try {
    const { literature_id, value, ranking_id } = object(
      JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")),
      ["literature_id", "value", "ranking_id"],
    );
    if (typeof literature_id === "string" && typeof value === "number")
      return {
        ...{ literature_id, value },
        ...(typeof ranking_id === "string" ? { ranking_id } : {}),
      };
  } catch {
    // Not a cursor of this search.
  }
  return fail();
}
