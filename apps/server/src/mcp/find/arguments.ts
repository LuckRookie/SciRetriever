import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { LibraryQuery } from "@sciretriever/contracts";
import { ReadProblem, takeArguments } from "../agent-arguments.js";

const text = (maxLength: number, description?: string) => ({
  type: "string",
  maxLength,
  ...(description ? { description } : {}),
});
export const FIND_TOOL: Tool = {
  name: "find",
  description:
    "Search the library: bibliographies, full texts and operator results. One entry per paper: title, authors, venue, year, id, what can be read, and where the words were found, quoted with a place. All words of query must occur, so use the papers' language, mostly English. Without query lists papers. Then read(paper: id).",
  inputSchema: {
    type: "object",
    properties: {
      query: text(2_000, "Words, a title, a DOI or other identifier."),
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
      years: {
        type: "array",
        items: { type: ["integer", "null"], maxLength: 40 },
        minItems: 2,
        maxItems: 2,
        description: "First and last year; null leaves that end open.",
      },
      material: {
        type: "string",
        enum: ["any", "pdf", "text", "proofread"],
        description: "At least this.",
      },
      which: {
        type: "string",
        enum: ["library", "candidates", "both", "deleted"],
        default: "library",
        description: "Candidates were found by a search outside, not kept yet.",
      },
      sort: {
        type: "string",
        enum: ["relevance", "newest", "added", "opened", "title"],
      },
      limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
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

/** The list to begin, or where to go on in one. */
export function parseFindArguments(
  args: Record<string, unknown>,
): FindRequest | FindPosition {
  const given = takeArguments(FIND_TOOL, args) as {
    [K in string]?: string;
  } & { tags?: readonly string[]; years?: readonly string[]; limit?: number };
  if (given.more) return parseMore(given.more);
  const { query: words, author, venue, material, which, sort } = given,
    look_in = (given.look_in ?? "everywhere") as LookIn,
    tags = given.tags?.filter(Boolean),
    query: FindQuery = {},
    remarks: string[] = [];
  if (words && Buffer.byteLength(words) > 512)
    throw new ReadProblem(
      "query 太长了。写几个关键词或标题就够；要核对一整句话用 check_quote。",
    );
  if (words) {
    query.text = words;
    if (which !== "deleted") query.match_in = PLACES[look_in];
  }
  if (tags && tags.length > 64)
    throw new ReadProblem("tags 一次最多写 64 个。分几次找。");
  if (author) query.author = author;
  if (venue) query.venue = venue;
  if (given.years) {
    const ends =
        given.years.length > 1
          ? given.years
          : given.years[0]!.split(/\s*[-–~至到]\s*/u),
      [from, to] = [ends[0], ends.at(-1)].map((y) =>
        /^\d{4}$/u.test(y!) ? Number(y) : null,
      ) as [number | null, number | null];
    if (!from && !to)
      throw new ReadProblem(
        "years 写起止两个年份，例如 [2015, 2020]；一头不限就写 null，例如 [2015, null]。",
      );
    const turned = from && to && from > to;
    query.publication_year_from = turned ? to : from;
    query.publication_year_to = turned ? from : to;
  }
  if (material && material !== "any")
    query.min_material_level =
      material === "pdf" ? "original" : (material as "text" | "proofread");
  if (which === "deleted") query.deleted = true;
  else
    query.collection_scope =
      which === "candidates"
        ? "candidates"
        : which === "both"
          ? "all"
          : "collected";
  if (!words && sort === "relevance")
    remarks.push("没有写 query，不能按相关度排，按默认次序列出");
  const order = words ? (sort ?? "relevance") : sort;
  return {
    list: {
      words: words ?? null,
      look_in: which === "deleted" ? "bibliography" : look_in,
      query,
      ...(order && (words || order !== "relevance")
        ? { sort: SORTS[order]! }
        : {}),
      limit: given.limit ?? 10,
    },
    ...(given.folder ? { folder: given.folder } : {}),
    ...(tags?.length ? { tags } : {}),
    ...(which ? { which } : {}),
    remarks,
  };
}
