import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { LibraryQuery } from "@sciretriever/contracts";
import {
  listField,
  ReadProblem,
  takeArguments,
  textField as text,
} from "../agent-arguments.js";

/** How a paper is shown, how many of them at most, and when not told. */
const FORMS = {
  matches: { most: 50, usual: 10 },
  titles: { most: 200, usual: 100 },
} as const;
type FindForm = keyof typeof FORMS;
/** Papers whose abstracts are shown at once. */
const ABSTRACTS = 30;

export const YEARS = {
  type: "array",
  items: { type: ["integer", "null"], maxLength: 40 },
  minItems: 2,
  maxItems: 2,
  description: "First and last year; null leaves that end open.",
};
export const FIND_TOOL: Tool = {
  name: "find",
  description:
    "Search bibliographies, full texts and operator results. Papers with all words of query come first, then those that lack some; each says which. Rare words weigh most. Use the papers' language, mostly English. To cover a subject: several phrasings (also), as titles, limit 200; then the abstracts of the promising ones (papers); then read(paper: id). Without query lists papers.",
  inputSchema: {
    type: "object",
    properties: {
      query: text(2_000, "Words, a title, a DOI or other identifier."),
      also: listField(
        5,
        500,
        "Other ways to ask the same, searched as well and merged: synonyms, the full name or abbreviation, a formula, another question.",
      ),
      look_in: {
        type: "string",
        enum: ["everywhere", "bibliography", "text", "results"],
        default: "everywhere",
      },
      folder: text(1_000, "Folder name or id; includes subfolders."),
      tags: {
        type: "array",
        items: text(256),
        maxItems: 64,
        description: "Tag names; papers with any of them.",
      },
      author: text(200),
      venue: text(200),
      years: YEARS,
      material: {
        type: "string",
        enum: ["any", "no_pdf", "pdf", "text", "proofread"],
        description:
          "At least this (text: a readable full text); no_pdf: those without a PDF, which get can fetch.",
      },
      which: {
        type: "string",
        enum: ["library", "pool", "both", "deleted"],
        default: "library",
        description:
          "library: what the person uses. pool: the many papers that searches outside brought in, stored here to be searched; not every paper there is.",
      },
      sort: {
        type: "string",
        enum: ["relevance", "newest", "added", "opened", "title"],
      },
      as: {
        type: "string",
        enum: Object.keys(FORMS),
        default: "matches",
        description:
          "matches quotes where the words are. titles: one line per paper.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: FORMS.titles.most,
        description: `Default ${FORMS.matches.usual}; at most ${FORMS.matches.most}, or ${FORMS.titles.most} titles.`,
      },
      papers: listField(
        ABSTRACTS,
        300,
        "Instead of searching: ids whose abstracts to show.",
      ),
      more: text(8_000, "`more` from the last answer."),
    },
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
};

type LookIn = "everywhere" | "bibliography" | "text" | "results";
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
export type FindQuery = Partial<Mutable<LibraryQuery>>;
/** One list of papers; `more` carries it, so that a continuation stands alone. */
export interface FindList {
  readonly words: string | null;
  /** Other phrasings of the words. */
  readonly also?: readonly string[];
  /** There was no query: `words` are the first of `also`. */
  readonly noQuery?: true;
  /** Papers that lack some of the words are listed too. */
  readonly partly?: true;
  readonly as: FindForm;
  readonly look_in: LookIn;
  readonly query: FindQuery;
  readonly sort?: string;
  readonly limit: number;
}
export interface FindRequest {
  readonly list: FindList;
  /** Names still to be looked up. */
  readonly folder?: string;
  readonly tags?: readonly string[];
  /** Whether the caller chose where to look. */
  readonly which?: string;
  readonly remarks: readonly string[];
}
/** Papers already known, to look at closer. */
export interface GivenPapers {
  readonly papers: readonly string[];
  /** Arguments that have no say then. */
  readonly unused: readonly string[];
}
export interface FindPosition {
  readonly list: FindList;
  readonly at: "cursor" | "window_cursor";
  readonly cursor: string;
  /** Papers listed before, in this window. */
  readonly listed: number;
  readonly later: boolean;
}

const encode = (text: string) => Buffer.from(text).toString("base64url");
const decode = (text: string) => Buffer.from(text, "base64url").toString();
/** Packed, because an agent copies it by hand; a cursor is packed text itself. */
export const moreOf = ({ cursor, ...position }: FindPosition) =>
  deflateRawSync(
    JSON.stringify({ ...position, cursor: cursor.split(".").map(decode) }),
  ).toString("base64url");
function parseMore(value: string): FindPosition {
  try {
    const { cursor, ...position } = JSON.parse(
      inflateRawSync(Buffer.from(value, "base64url"), {
        maxOutputLength: 64 * 1024,
      }).toString(),
    ) as Omit<FindPosition, "cursor"> & { cursor: string[] };
    if (
      Number.isSafeInteger(position.listed) &&
      Number.isSafeInteger(position.list.limit) &&
      ["cursor", "window_cursor"].includes(position.at)
    )
      return { ...position, cursor: cursor.map(encode).join(".") };
  } catch {
    // Not a token of this tool; said below.
  }
  throw new ReadProblem(
    "more 要原样照抄上一次返回里给的那一串，这一串认不出。重新找时就不写 more。",
  );
}

const SORTS: Readonly<Record<string, string>> = {
  relevance: "relevance",
  newest: "publication-year-desc",
  added: "added-desc",
  opened: "opened-desc",
  title: "title-asc",
};
const PLACES = {
  everywhere: "all",
  bibliography: "bibliography",
  text: "passage",
  results: "result",
} as const;

/** The first and last year as one may write them, earlier one first. */
export function yearsOf(
  years: readonly string[],
): readonly [number | null, number | null] {
  const ends = years.length > 1 ? years : years[0]!.split(/\s*[-–~至到]\s*/u),
    [from, to] = [ends[0], ends.at(-1)].map((y) =>
      /^\d{4}$/u.test(y!) ? Number(y) : null,
    ) as [number | null, number | null];
  if (!from && !to)
    throw new ReadProblem(
      "years 写起止两个年份，例如 [2015, 2020]；一头不限就写 null，例如 [2015, null]。",
    );
  return from && to && from > to ? [to, from] : [from, to];
}

/** The list to begin, or where to go on in one. */
export function parseFindArguments(
  args: Record<string, unknown>,
): FindRequest | FindPosition | GivenPapers {
  const given = takeArguments(FIND_TOOL, args) as {
    [K in string]?: string;
  } & {
    tags?: readonly string[];
    years?: readonly string[];
    limit?: number;
  } & { also?: readonly string[]; papers?: readonly string[] };
  if (given.more) return parseMore(given.more);
  const { author, venue, material, which, sort } = given,
    as = given.as as FindForm | undefined;
  if (given.papers)
    return {
      papers: given.papers,
      unused: Object.keys(given).filter((name) => name !== "papers"),
    };
  const [words, ...also] = [given.query, ...(given.also ?? [])].filter(
      (one) => one !== undefined,
    ),
    form = FORMS[as ?? "matches"],
    look_in = (given.look_in ?? "everywhere") as LookIn,
    tags = given.tags?.filter(Boolean),
    query: FindQuery = {},
    remarks: string[] = [];
  if ([words ?? "", ...also].some((one) => Buffer.byteLength(one) > 512))
    throw new ReadProblem(
      "query 或 also 里有一条太长了。写几个关键词或标题就够；要核对一整句话用 check_quote。",
    );
  if (words) {
    query.text = words;
    if (which !== "deleted") query.match_in = PLACES[look_in];
  }
  if (author) query.author = author;
  if (venue) query.venue = venue;
  if (given.years)
    [query.publication_year_from, query.publication_year_to] = yearsOf(
      given.years,
    );
  if (material === "no_pdf") query.has_primary_pdf = false;
  else if (material && material !== "any")
    query.min_material_level =
      material === "pdf" ? "original" : (material as "text" | "proofread");
  if (which === "deleted") query.deleted = true;
  else
    query.collection_scope =
      which === "pool" ? "candidates" : which === "both" ? "all" : "collected";
  if (!words && sort === "relevance")
    remarks.push("没有写 query，不能按相关度排，按默认次序列出");
  const order = words ? (sort ?? "relevance") : sort;
  if (words && order !== "relevance")
    remarks.push(
      `按 ${order} 排时只列词全都有的${also.length ? "，also 也没有用上" : ""}；缺一部分的也要，就去掉 sort`,
    );
  return {
    list: {
      words: words ?? null,
      ...(also.length && order === "relevance" ? { also } : {}),
      ...(words && given.query === undefined ? { noQuery: true } : {}),
      as: as ?? "matches",
      look_in: which === "deleted" ? "bibliography" : look_in,
      query,
      ...(order && (words || order !== "relevance")
        ? { sort: SORTS[order]! }
        : {}),
      limit: Math.min(given.limit ?? form.usual, form.most),
    },
    ...(given.folder ? { folder: given.folder } : {}),
    ...(tags?.length ? { tags } : {}),
    ...(which ? { which } : {}),
    remarks,
  };
}
