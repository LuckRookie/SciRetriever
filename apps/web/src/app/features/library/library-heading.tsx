import { useEffect, useRef, useState } from "react";
import type { LibraryQuery } from "@sciretriever/contracts";
import {
  Button,
  FilterChip,
  Radio,
  RadioGroup,
} from "../../components/index.js";
import { useApi } from "../../data/query.js";
import {
  exactSearchTotal,
  libraryCount,
  type LibraryPage,
} from "../../data/library.js";
import { errorMessage } from "../../strings.js";
import type { LibrarySort } from "@sciretriever/contracts";
import { allowedSortLabel, sortLimitReason } from "./columns.js";

/*
 * The lines at the library's title: the count, and where a search looks
 * and how much of it was read (page specs “文献库”, “搜索结果”).
 */
/** The working set a search began in. */
export interface SearchOrigin {
  readonly scope: Partial<
    Pick<
      LibraryQuery,
      "folder" | "recently_opened" | "intake_batch_ids" | "collection_scope"
    >
  >;
  readonly name: string;
}
/** The search's words and conditions in another scope. */
export function inScope(
  query: LibraryQuery,
  scope: "all" | "collected" | SearchOrigin["scope"],
): LibraryQuery {
  const {
    collection_scope: _scope,
    folder: _folder,
    recently_opened: _recent,
    ...rest
  } = query;
  void _scope;
  void _folder;
  void _recent;
  const widened = { ...rest, intake_batch_ids: [] };
  if (scope === "all") return widened;
  if (scope === "collected")
    return { ...widened, collection_scope: "collected" };
  return { ...widened, ...scope };
}

/**
 * A count at the title (page specs “超过一万篇”): a count stopped at 10,000
 * reads “1 万篇以上” and offers “算出准确数”, worked out in the background
 * for exactly this query; another query starts over (the caller keys it).
 */
export function CountFigure({
  query,
  value,
  truncated,
  incomplete = false,
  exact = true,
  prefix = "",
  suffix = "",
}: {
  query: LibraryQuery;
  value: number;
  truncated: boolean;
  /** Older raw hits are still unread: “至少 n 篇”. */
  incomplete?: boolean;
  /** Offers “算出准确数” for a count stopped at 10,000. */
  exact?: boolean;
  prefix?: string;
  suffix?: string;
}) {
  const api = useApi();
  const [state, setState] = useState<
    | { kind: "idle" | "running" }
    | { kind: "done"; total: number; at: string }
    | { kind: "failed"; reason: string }
  >({ kind: "idle" });
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  // The time follows the whole number group, never inside it.
  if (state.kind === "done")
    return (
      <>
        {prefix}
        {libraryCount(state.total, false, "篇")}
        {suffix}
        <span className="library-count-at">
          {" · "}
          {new Date(state.at).toLocaleTimeString("zh-CN", {
            hour: "2-digit",
            minute: "2-digit",
          })}{" "}
          算出
        </span>
      </>
    );
  const compute = async () => {
    const controller = new AbortController();
    abort.current = controller;
    setState({ kind: "running" });
    try {
      const exact = await exactSearchTotal(api, query, controller.signal);
      setState({ kind: "done", total: exact.total, at: exact.at });
    } catch (error) {
      if (controller.signal.aborted) return;
      setState({ kind: "failed", reason: errorMessage(error) });
    }
  };
  return (
    <>
      {prefix}
      {libraryCount(value, { truncated, incomplete }, "篇")}
      {suffix}
      {truncated && exact ? (
        state.kind === "running" ? (
          <span className="library-count-running" role="status">
            正在计算…
          </span>
        ) : (
          <>
            {/* A text link after the count, never heavier than the title. */}
            <Button
              variant="text"
              size="compact"
              className="library-count-exact"
              onPress={() => void compute()}
            >
              算出准确数
            </Button>
            {state.kind === "failed" ? (
              <span className="library-count-error" role="alert">
                {state.reason}
              </span>
            ) : null}
          </>
        )
      ) : null}
    </>
  );
}

/**
 * Where a search looks and how much of it was read, in one line under the
 * title (page specs “搜索结果”): a whole-library search narrowed to the
 * library can take that off; a working set's search can widen to the whole
 * library. Switching keeps the words and the conditions.
 */
export function SearchScope({
  query,
  origin,
  relevanceLimit,
  scoredNote,
  windowPhrase,
  continueLabel,
  firstWindowLabel,
  onFirstWindow,
  onContinue,
  onRelevance,
  onChange,
}: {
  query: LibraryQuery;
  origin: SearchOrigin | null;
  relevanceLimit: number | null;
  /** Only part of a working set was ranked by relevance. */
  scoredNote: string | null;
  /** The scan window, when older hits are left or an earlier one is shown. */
  windowPhrase: string | null;
  /** “继续查更早的”. */
  continueLabel: string;
  firstWindowLabel: string;
  onFirstWindow: (() => void) | null;
  onContinue: (() => void) | null;
  /** Sorted by a column: “改回按相关度” ends the line (page specs “默认排序”). */
  onRelevance: (() => void) | null;
  onChange: (query: LibraryQuery) => void;
}) {
  const inView =
    !!query.folder ||
    !!query.recently_opened ||
    query.intake_batch_ids.length > 0 ||
    query.collection_scope === "candidates";
  const value = inView
    ? "view"
    : query.collection_scope === "collected"
      ? "collected"
      : "all";
  const note =
    relevanceLimit ||
    windowPhrase ||
    onFirstWindow ||
    scoredNote ||
    onRelevance;
  // The whole library needs no switch: its results list the library's own
  // hits and then the candidates. Nothing to say, nothing shown.
  if (!origin && value === "all" && !note) return null;
  return (
    <div className="library-search-scope">
      {origin ? (
        <RadioGroup
          label="范围"
          segmented
          value={value}
          onChange={(next) =>
            onChange(inScope(query, next === "view" ? origin.scope : "all"))
          }
        >
          <Radio value="view">「{origin.name}」里</Radio>
          <Radio value="all">全部文献</Radio>
        </RadioGroup>
      ) : value === "collected" ? (
        // Narrowed to the library from the results; taking it off lists the
        // candidates again.
        <FilterChip
          isSelected
          onChange={() => onChange(inScope(query, "all"))}
          onRemove={() => onChange(inScope(query, "all"))}
        >
          仅限文献库
        </FilterChip>
      ) : null}
      {note ? (
        <span className="library-relevance-limit">
          {/* One short sentence: what was read, then how it is ranked. */}
          {windowPhrase
            ? `只查了${windowPhrase}${
                scoredNote
                  ? `，${scoredNote}`
                  : relevanceLimit
                    ? `，按相关度显示前 ${relevanceLimit.toLocaleString()} 篇`
                    : ""
              }`
            : (scoredNote ??
              (relevanceLimit
                ? `按相关度显示前 ${relevanceLimit.toLocaleString()} 篇`
                : ""))}
          {onFirstWindow ? (
            <>
              <span aria-hidden="true"> · </span>
              <Button variant="text" size="inline" onPress={onFirstWindow}>
                {firstWindowLabel}
              </Button>
            </>
          ) : null}
          {onContinue ? (
            <>
              <span aria-hidden="true"> · </span>
              <Button variant="text" size="inline" onPress={onContinue}>
                {continueLabel}
              </Button>
            </>
          ) : null}
          {onRelevance ? (
            <>
              {windowPhrase || scoredNote || relevanceLimit || onFirstWindow ? (
                <span aria-hidden="true"> · </span>
              ) : null}
              <Button variant="text" size="inline" onPress={onRelevance}>
                改回按相关度
              </Button>
            </>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}

/** The head of a whole-library search's own hits (page specs “搜索结果”). */
export function LibrarySectionHead({
  page,
  onOnly,
}: {
  page: LibraryPage | undefined;
  /** “仅限文献库”: lists all of them, and only them. */
  onOnly: () => void;
}) {
  return (
    <>
      <b>文献库</b>
      {page ? (
        <span className="paper-section-count">
          {libraryCount(
            page.total,
            { truncated: page.truncated, incomplete: page.scanIncomplete },
            "篇",
          )}
        </span>
      ) : null}
      {page && page.total > page.items.length ? (
        <Button variant="text" size="compact" onPress={onOnly}>
          仅限文献库
        </Button>
      ) : null}
    </>
  );
}
/** What the pool is: beside its head in a search, and under its own page's title. */
const POOL_NOTE = "发现任务找来和移出文献库的文献，供搜索选取";
/** The line under the title of the pool's own page. */
export function PoolNote() {
  return (
    <div className="library-search-note library-pool-note">{POOL_NOTE}</div>
  );
}
/** After the library's total: how many papers the pool holds, and the way to them. */
export function PoolLink({
  count,
  onPress,
}: {
  count: number;
  onPress: () => void;
}) {
  return (
    <Button
      variant="text"
      size="compact"
      className="library-candidates"
      onPress={onPress}
    >
      文献池 {count.toLocaleString()} 篇
    </Button>
  );
}
/** The head the candidates begin with. */
export function CandidatesHead({
  page,
  incomplete,
}: {
  page: LibraryPage | undefined;
  /** Earlier hits are still unread: “至少 n 篇”. */
  incomplete: boolean;
}) {
  return (
    <>
      <b>文献池</b>
      <span className="paper-section-count">
        {/* Both limits in one phrase, “至少 1 万篇”, never with “以上”. */}
        {libraryCount(
          page?.total ?? 0,
          { truncated: !!page?.truncated, incomplete },
          "篇",
        )}
      </span>
      <span className="paper-section-note">{POOL_NOTE}</span>
    </>
  );
}

/**
 * The service refused the sort (page specs “超过一万篇”): the reason, and the
 * one order that works. In a whole-library search, which section is missing.
 */
export function SortRefused({
  part,
  allowed,
  onRestore,
}: {
  /** The section left out; null when the whole list is. */
  part: string | null;
  allowed: LibrarySort;
  onRestore: () => void;
}) {
  const reason = sortLimitReason(allowed);
  return (
    <div className="library-sort-limit" role="status">
      <p>{part ? `${part}未列出：${reason}` : reason}</p>
      <Button onPress={onRestore}>改按{allowedSortLabel(allowed)}</Button>
    </div>
  );
}
