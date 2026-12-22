import {
  LIBRARY_COUNT_LIMIT,
  parseLibraryExactCount,
  parseLibrarySearchRequest,
  parseLibraryCounts,
  parseLiteratureSearchItem,
  parseLiteratureDetail,
  type CollectLiteraturesResult,
  type LibraryQuery,
  type LibrarySort,
  type LiteratureSearchItem,
} from "@sciretriever/contracts";
import { record } from "./wire.js";
import { titleParts, titleText, type TitlePart } from "../../reading/title.js";
import type { ApiClient } from "./api.js";
import { archiveWrite } from "./archive.js";
export const emptyQuery = () => parseLibrarySearchRequest({ query: {} }).query;
/**
 * A search started on a page: these words in the same scope and conditions,
 * looked for everywhere (page specs “搜索结果”), which the query says: one that
 * names no place means the bibliography (`namePlace` in `url.ts`). 最近删除
 * looks only at the deleted papers' bibliographies.
 */
export const withWords = (query: LibraryQuery, words: string): LibraryQuery => {
  const { match_in: _place, ...rest } = query;
  void _place;
  const text = words.trim() || null;
  return {
    ...rest,
    text,
    ...(text && !rest.deleted ? { match_in: "all" as const } : {}),
  };
};
/** The orders in words: the list's notices, the acquire dialog, task scopes. */
export const SORT_LABELS: Record<LibrarySort, string> = {
  "added-desc": "添加时间：近到远",
  "added-asc": "添加时间：远到近",
  "collected-desc": "最近加入",
  "intake-desc": "最近新增",
  "opened-desc": "最近阅读：近到远",
  "opened-asc": "最近阅读：远到近",
  "publication-year-desc": "年份：新到旧",
  "publication-year-asc": "年份：旧到新",
  "title-asc": "标题：A–Z",
  "title-desc": "标题：Z–A",
  "author-asc": "作者：A–Z",
  "author-desc": "作者：Z–A",
  "venue-asc": "期刊：A–Z",
  "venue-desc": "期刊：Z–A",
  "publisher-asc": "出版社：A–Z",
  "publisher-desc": "出版社：Z–A",
  relevance: "相关度",
  "draft-differences-desc": "差异段数：多到少",
  "image-only-pages-desc": "扫描页数：多到少",
  "citing-results-desc": "被结果引用：多到少",
  "unfound-citations-desc": "未找到的引用：多到少",
};
export async function searchLibrary(
  api: ApiClient,
  query: LibraryQuery,
  sort: LibrarySort,
  cursor: string | null,
  signal?: AbortSignal,
  limit = 50,
  /** An earlier window of raw text hits (technical 06 2.4); first page only. */
  windowCursor: string | null = null,
) {
  const parsed = parseLibrarySearchRequest({
    query,
    sort,
    cursor,
    limit,
    ...(windowCursor && cursor === null ? { window_cursor: windowCursor } : {}),
  });
  // 最近删除 has one order, the last deleted first: the service takes it
  // when no sort is sent (technical 06).
  const { sort: _sort, ...unsorted } = parsed;
  void _sort;
  const request = query.deleted ? unsorted : parsed;
  const value = api.workspace.capabilities.query
    ? await api.query("search", request, signal)
    : await api.request("/api/library/search", request, signal);
  const page = record(value.page, "library page");
  if (
    !Array.isArray(page.items) ||
    !Number.isSafeInteger(page.total_count) ||
    Number(page.total_count) < 0 ||
    (page.next_cursor !== null && typeof page.next_cursor !== "string")
  )
    throw new Error("文献列表返回的数据无效，请刷新后重试");
  const total = Number(page.total_count);
  return {
    items: page.items.map(parseLiteratureSearchItem),
    total,
    /** Counted only to 10,000 (technical 06 2.1.2). */
    truncated: page.count_truncated === true,
    /** Ranked by relevance, only the first 1,000 can be paged to. */
    /**
     * In a working set, only this many matches were ranked by relevance;
     * the rest follow in the set's own order (ADR 0065 §6.4).
     */
    relevanceScored:
      typeof page.relevance_scored_count === "number"
        ? page.relevance_scored_count
        : null,
    relevanceLimit:
      typeof page.relevance_limit === "number" ? page.relevance_limit : null,
    statusUpdating: page.status_updating === true,
    /** Older raw text hits wait outside this window (ADR 0065 §6.4). */
    scanIncomplete: page.scan_incomplete === true,
    /** What a window reads, C: raw text hits, or a working set's newest members. */
    scanLimit: typeof page.scan_limit === "number" ? page.scan_limit : null,
    scanSide:
      page.scan_side === "hits" || page.scan_side === "members"
        ? (page.scan_side as "hits" | "members")
        : null,
    nextWindow:
      typeof page.next_window_cursor === "string"
        ? page.next_window_cursor
        : null,
    backfillPending: Number(page.tag_backfill_pending ?? 0),
    cursor: page.next_cursor as string | null,
  };
}
/** One page of the library's list, with what was read for it. */
export type LibraryPage = Awaited<ReturnType<typeof searchLibrary>>;
export async function readLiterature(
  api: ApiClient,
  id: string,
  signal?: AbortSignal,
) {
  const value = api.workspace.capabilities.query
    ? await api.query("read", { literature_id: id }, signal)
    : await api.request("/api/library/detail", { literature_id: id }, signal);
  const detail = await parseLiteratureDetail(value.detail);
  if (detail.literature.literature_id !== id)
    throw new Error("文献响应与选择不一致");
  return detail;
}
/** Title with its inline sub/sup/italic markup, for visible headings and rows. */
export function paperTitleParts(item: LiteratureSearchItem): TitlePart[] {
  return metadataTitleParts(item.literature.metadata.title);
}
/** The same, from a stored metadata title where only the title is at hand. */
export function metadataTitleParts(title: unknown): TitlePart[] {
  const parts = titleParts(typeof title === "string" ? title : null);
  return parts.length ? parts : ["未命名文献"];
}
/** Plain title for labels, tabs and sorting. */
export function paperTitle(item: LiteratureSearchItem): string {
  return titleText(paperTitleParts(item));
}
export function paperAuthors(item: LiteratureSearchItem): string {
  return (
    item.literature.metadata.authors
      .map(
        (author) =>
          author.display_name ||
          [author.given_name, author.family_name].filter(Boolean).join(" "),
      )
      .join(", ") || "作者未提供"
  );
}
/** The first author, “等” for the rest: a table column or a one-line citation. */
function paperFirstAuthor(item: LiteratureSearchItem): string {
  const authors = item.literature.metadata.authors;
  if (authors.length <= 1) return paperAuthors(item);
  return `${paperAuthors({
    ...item,
    literature: {
      ...item.literature,
      metadata: { ...item.literature.metadata, authors: authors.slice(0, 1) },
    },
  })} 等`;
}
/** Citation expansion takes at most this many seeds (page specs “入库”). */
export const CITATION_SEED_LIMIT = 1000;
/** A paper as a person recognizes it: title · first author · year. */
export interface LiteratureChoice {
  id: string;
  title: TitlePart[];
  author: string;
  year: number | null;
}
export function literatureChoice(item: LiteratureSearchItem): LiteratureChoice {
  return {
    id: item.literature.literature_id,
    title: paperTitleParts(item),
    author: paperFirstAuthor(item),
    year: item.literature.metadata.publication_year ?? null,
  };
}
/** One plain-text reference: authors. Title. Venue volume(issue), pages (year). DOI link. */
export function paperCitation(item: LiteratureSearchItem): string {
  const m = item.literature.metadata,
    doi = m.identifiers.find((i) => i.namespace === "doi")?.value,
    issue = m.issue ? `(${m.issue})` : "",
    source = [
      [m.venue, m.volume ? `${m.volume}${issue}` : issue]
        .filter(Boolean)
        .join(" "),
      m.pages,
    ]
      .filter(Boolean)
      .join(", ");
  return [
    `${paperAuthors(item)}.`,
    m.title ? `${paperTitle(item)}.` : "",
    `${source}${m.publication_year ? ` (${m.publication_year})` : ""}.`,
    doi ? `https://doi.org/${doi}` : "",
  ]
    .filter((part) => part && part !== ".")
    .join(" ");
}
/** Every item in the current scope, at most 1,000; used to select or act on all of it. */
export async function scopeItems(
  api: ApiClient,
  scope: LibraryQuery,
  sort: LibrarySort,
  signal?: AbortSignal,
) {
  const query = pageQuery(scope);
  const items = new Map<string, LiteratureSearchItem>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    signal?.throwIfAborted();
    const page = await searchLibrary(api, query, sort, cursor, signal);
    if (page.scanIncomplete)
      throw new Error(scanIncompleteReason(page.scanSide));
    if (page.total > 1000 || page.truncated)
      throw new Error("当前范围超过 1,000 篇，请缩小筛选范围或选择部分文献。");
    for (const item of page.items)
      items.set(item.literature.literature_id, item);
    cursor = page.cursor;
    if (cursor) {
      if (cursors.has(cursor)) throw new Error("分页位置重复，请重新查询。");
      cursors.add(cursor);
    }
  } while (cursor);
  return [...items.values()];
}
export async function scopeIds(
  api: ApiClient,
  query: LibraryQuery,
  sort: LibrarySort,
  signal?: AbortSignal,
) {
  return (await scopeItems(api, query, sort, signal)).map(
    (item) => item.literature.literature_id,
  );
}

export async function readLibraryCounts(
  api: ApiClient,
  query: LibraryQuery,
  signal?: AbortSignal,
  windowCursor: string | null = null,
) {
  return parseLibraryCounts(
    (
      await api.query(
        "library-counts",
        { query, ...(windowCursor ? { window_cursor: windowCursor } : {}) },
        signal,
      )
    ).result,
  );
}

/**
 * A library number in words (page specs “超过一万篇”, “搜索结果”): a count
 * limited to 10,000 is “1 万篇以上” with its unit, “1 万+” without one; a
 * count from a scan with older hits still unread is a lower bound, “至少 n
 * 篇” or “n+”; when both hold, one phrase says both, “至少 1 万篇” (never
 * “至少” and “以上” together), “1 万+” without a unit. None found yet with
 * older hits unread is no number at all, “”: “0” would say there are none.
 * Every other number as it is. Every library count on a page goes through
 * here.
 */
export function libraryCount(
  value: number,
  limits:
    | boolean
    | {
        truncated?: boolean;
        incomplete?: boolean;
        /** False in an earlier window: it counts its own hits, exactly. */
        lowerBound?: boolean;
      },
  unit?: "篇",
): string {
  const {
    truncated = false,
    incomplete = false,
    lowerBound = true,
  } = typeof limits === "boolean" ? { truncated: limits } : limits;
  if (truncated)
    return !unit
      ? "1 万+"
      : incomplete && lowerBound
        ? `至少 1 万${unit}`
        : `1 万${unit}以上`;
  const number = value.toLocaleString();
  if (incomplete && value === 0) return "";
  if (incomplete && lowerBound)
    return unit ? `至少 ${number} ${unit}` : `${number}+`;
  return unit ? `${number} ${unit}` : number;
}
/**
 * Why a whole search cannot be taken at once while older raw hits are
 * unread (ADR 0065 §6.4): its members are not all known.
 */
export const scanIncompleteReason = (side: "hits" | "members" | null) =>
  side === "members" ? SCAN_INCOMPLETE_MEMBERS_REASON : SCAN_INCOMPLETE_REASON;
/** The same for a large working set read by its newest members. */
export const SCAN_INCOMPLETE_MEMBERS_REASON =
  "本次搜索仅查询了此范围内最近的一部分文献，更早的尚未查询；请添加条件缩小范围。";
export const SCAN_INCOMPLETE_REASON =
  "本次搜索只查了最近加入的一部分结果，更早的尚未查询；请添加条件缩小范围。";
/** Beyond 10,000 papers only the sorts with an index remain (technical 06 2.1.2). */
export const overCountLimit = (total: number, truncated: boolean) =>
  truncated || total > LIBRARY_COUNT_LIMIT;

/**
 * What the library page shows (page specs “文献库”): search results when
 * there are search words; otherwise a working set — a folder, the recently
 * read, an intake batch — or, with none of them, the collected papers.
 */
export type LibraryView =
  | "collected"
  | "folder"
  | "recent"
  | "batch"
  | "candidates"
  | "deleted"
  | "search";
export function libraryView(query: LibraryQuery): LibraryView {
  // 最近删除 stays itself while searched: its words look only among the
  // deleted papers (page specs “最近删除”).
  if (query.deleted) return "deleted";
  if (query.text) return "search";
  if (query.folder) return "folder";
  if (query.recently_opened) return "recent";
  if (query.intake_batch_ids.length || query.discovery_run_ids.length)
    return "batch";
  // Every candidate, reached from the count beside the library's (ADR 0067).
  if (query.collection_scope === "candidates") return "candidates";
  return "collected";
}
/**
 * The query the page reads. The people's interface has no list of the whole
 * library: without search words or a working set, the page is the collected
 * papers, and says so to the service, so filters narrow them too.
 */
export function pageQuery(query: LibraryQuery): LibraryQuery {
  return libraryView(query) === "collected"
    ? { ...query, collection_scope: "collected" }
    : query;
}
/**
 * The default sort of each view, which is also the one sort left beyond
 * 10,000 papers (page specs “表头、列与排序”): the time each paper joined
 * the scope, the last reading in 最近读过, relevance in a search.
 */
export function viewSort(query: LibraryQuery): LibrarySort {
  switch (libraryView(query)) {
    case "search":
      return "relevance";
    case "recent":
      return "opened-desc";
    default:
      return "added-desc";
  }
}
/** Adds papers to the library (ADR 0067 section 4). */
export async function collectLiteratures(
  api: ApiClient,
  ids: readonly string[],
): Promise<CollectLiteraturesResult> {
  const result = record(
    await archiveWrite(api, "library-collect", {
      selector: { kind: "literatures", literature_ids: ids },
    }),
    "collect result",
  );
  if (
    !Number.isSafeInteger(result.target_count) ||
    !Number.isSafeInteger(result.newly_collected)
  )
    throw new Error("加入文献库返回的数据无效，请刷新后重试");
  return {
    target_count: Number(result.target_count),
    newly_collected: Number(result.newly_collected),
  };
}
/**
 * Takes papers out of the library (ADR 0067 section 5): they become
 * candidates again and leave every folder; nothing else of theirs changes.
 * Returns how many actually left.
 */
export async function uncollectLiteratures(
  api: ApiClient,
  ids: readonly string[],
): Promise<number> {
  let removed = 0;
  for (let start = 0; start < ids.length; start += 1000) {
    const result = record(
      await archiveWrite(api, "library-uncollect", {
        selector: {
          kind: "literatures",
          literature_ids: ids.slice(start, start + 1000),
        },
      }),
      "uncollect result",
    );
    if (!Number.isSafeInteger(result.removed))
      throw new Error("移出文献库返回的数据无效，请刷新后重试");
    removed += Number(result.removed);
  }
  return removed;
}
/** The exact number of matches, counted in the background (technical 06 2.1.8). */
export async function exactSearchTotal(
  api: ApiClient,
  query: LibraryQuery,
  signal?: AbortSignal,
) {
  const value = parseLibraryExactCount(
    (
      await api.query(
        "library-exact-count",
        { kind: "search-total", query },
        signal,
      )
    ).result,
  );
  if (value.kind !== "search-total")
    throw new Error("准确数返回的数据无效，请刷新后重试");
  return { total: value.total_count, at: value.snapshot_at };
}
