import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import {
  keepPreviousData,
  replaceEqualDeep,
  useInfiniteQuery,
  useQueryClient,
  type InfiniteData,
  type UseInfiniteQueryResult,
} from "@tanstack/react-query";
import {
  useVirtualizer,
  type Virtualizer,
  type VirtualItem,
} from "@tanstack/react-virtual";
import type { LiteratureSearchItem } from "@sciretriever/contracts";
import { Button } from "../../components/index.js";
import type { searchLibrary } from "../../data/library.js";

/**
 * One scope keeps at most this many pages of rows on the page (page specs
 * “文献库”): 20 pages of 50, 1,000 rows. Further down, the top page is let
 * go; back up, it is read again.
 */
const HELD_PAGES = 20;

type LibraryPage = Awaited<ReturnType<typeof searchLibrary>>;
const NO_PAGES: readonly LibraryPage[] = [];

/**
 * Every page a scope has read, in order. The service's cursors only go
 * forwards, so going back up reads a let-go page with the cursor it was read
 * with. It lives in the pages' params, and so as long as the query's data.
 * A class, not a plain object: structural sharing keeps the one instance.
 */
class PageLedger {
  readonly cursors: (string | null)[] = [];
  readonly rows: number[] = [];
  /** The scope's first page with its first row only: its count and notes. */
  first: LibraryPage | undefined;
  note(index: number, cursor: string | null, page: LibraryPage) {
    this.cursors[index] = cursor;
    this.rows[index] = page.items.length;
    if (index === 0) this.first = { ...page, items: page.items.slice(0, 1) };
  }
}
type HeldParam = { index: number; cursor: string | null; ledger: PageLedger };
type HeldQuery = UseInfiniteQueryResult<
  InfiniteData<LibraryPage, HeldParam>,
  Error
>;
const rowsOf = (ledger: PageLedger, from: number, to: number) =>
  ledger.rows.slice(from, to).reduce((sum, n) => sum + n, 0);

/** The part of the query's data that sharing reads, checked as it says. */
function isPaged(
  value: unknown,
): value is { pages: unknown[]; pageParams: { index: number }[] } {
  return (
    typeof value === "object" &&
    value !== null &&
    "pages" in value &&
    "pageParams" in value &&
    Array.isArray(value.pages) &&
    Array.isArray(value.pageParams) &&
    value.pages.length === value.pageParams.length &&
    value.pageParams.every(
      (param: unknown) =>
        typeof param === "object" &&
        param !== null &&
        "index" in param &&
        typeof param.index === "number",
    )
  );
}
/**
 * Once the top page is let go every page moves up one place, so each page
 * is compared with its own earlier read rather than with the page that held
 * its place: unchanged rows stay the same objects and none is copied.
 */
function sharePages(old: unknown, next: unknown): unknown {
  if (!isPaged(old) || !isPaged(next)) return next;
  const earlier = new Map(
    old.pageParams.map((param, i) => [param.index, old.pages[i]]),
  );
  return {
    ...next,
    pages: next.pages.map((page, i) =>
      replaceEqualDeep(earlier.get(next.pageParams[i]!.index), page),
    ),
  };
}

/**
 * The library's list, read a page at a time and held at most 20 pages at a
 * time. `before` and `after` count the rows of the pages let go above and
 * below the held ones; `first` is the scope's first page even once let go.
 */
export function useHeldPages({
  queryKey,
  read,
  enabled,
}: {
  queryKey: readonly unknown[];
  read: (cursor: string | null, signal: AbortSignal) => Promise<LibraryPage>;
  enabled: boolean;
}) {
  // Only a query read from its start takes it, so each gets its own ledger.
  const start: HeldParam = { index: 0, cursor: null, ledger: new PageLedger() };
  const query = useInfiniteQuery<
    LibraryPage,
    Error,
    InfiniteData<LibraryPage, HeldParam>,
    readonly unknown[],
    HeldParam
  >({
    queryKey,
    queryFn: async ({ pageParam, signal }) => {
      const page = await read(pageParam.cursor, signal);
      pageParam.ledger.note(pageParam.index, pageParam.cursor, page);
      return page;
    },
    initialPageParam: start,
    getNextPageParam: (page, _pages, param) =>
      page.cursor === null
        ? undefined
        : { index: param.index + 1, cursor: page.cursor, ledger: param.ledger },
    getPreviousPageParam: (_page, _pages, param) => {
      const cursor = param.ledger.cursors[param.index - 1];
      return cursor === undefined
        ? undefined
        : { index: param.index - 1, cursor, ledger: param.ledger };
    },
    maxPages: HELD_PAGES,
    structuralSharing: sharePages,
    placeholderData: keepPreviousData,
    enabled,
  });
  const { data, hasNextPage } = query;
  const held = useMemo(() => {
    const top = data?.pageParams[0],
      bottom = data?.pageParams.at(-1);
    if (!data || !top || !bottom)
      return { before: 0, after: 0, first: undefined };
    const { ledger } = top;
    return {
      before: rowsOf(ledger, 0, top.index),
      // Past the end, nothing is left to read again.
      after: hasNextPage ? rowsOf(ledger, bottom.index + 1, Infinity) : 0,
      first: top.index === 0 ? data.pages[0] : ledger.first,
    };
  }, [data, hasNextPage]);
  const jump = useJump(query, queryKey, read);
  return { query, pages: data?.pages ?? NO_PAGES, ...held, jump };
}

/** The page a row of the scope's pages (the head not counted) is on. */
function pageOf(ledger: PageLedger, row: number) {
  let end = 0;
  for (const [page, rows] of ledger.rows.entries())
    if (row < (end += rows)) return page;
  return ledger.rows.length - 1;
}

/** A jump of the held pages to a let-go place, and where it stands. */
export type HeldJump = {
  /** Holds the page of this row (the head not counted) and nothing else. */
  to: (row: number) => void;
  retry: () => void;
  pending: boolean;
  failed: boolean;
};

/**
 * Far from the held pages (back to the top, the scroll bar dragged), the
 * pages in between are not walked one by one: the page at the place is read
 * with its recorded cursor and held alone; the list then grows from it.
 */
function useJump(
  query: HeldQuery,
  queryKey: readonly unknown[],
  read: (cursor: string | null, signal: AbortSignal) => Promise<LibraryPage>,
): HeldJump {
  const queries = useQueryClient();
  // A jump belongs to its scope: another scope does not wait for it.
  const scope = JSON.stringify(queryKey);
  const [jump, setState] = useState<{
    scope: string;
    page: number;
    failed: boolean;
  }>();
  const state = jump?.scope === scope ? jump : undefined;
  const latest = useRef({ data: query.data, queryKey, read, state });
  latest.current = { data: query.data, queryKey, read, state };
  const reading = useRef(false);
  const toPage = useCallback(
    async (page: number, again: boolean) => {
      const { data, queryKey, read, state } = latest.current;
      const ledger = data?.pageParams[0]?.ledger;
      const cursor = ledger?.cursors[page];
      if (!ledger || cursor === undefined || reading.current) return;
      // A failed page is read again on “重试” only.
      if (!again && state?.failed && state.page === page) return;
      reading.current = true;
      const scope = JSON.stringify(queryKey);
      setState({ scope, page, failed: false });
      try {
        // A read under way would put the old pages back.
        await queries.cancelQueries({ queryKey, exact: true });
        const held = await read(cursor, new AbortController().signal);
        ledger.note(page, cursor, held);
        await queries.cancelQueries({ queryKey, exact: true });
        queries.setQueryData<InfiniteData<LibraryPage, HeldParam>>(queryKey, {
          pages: [held],
          pageParams: [{ index: page, cursor, ledger }],
        });
        setState(undefined);
      } catch {
        setState({ scope, page, failed: true });
      } finally {
        reading.current = false;
      }
    },
    [queries],
  );
  return useMemo(
    () => ({
      to: (row: number) => {
        const ledger = latest.current.data?.pageParams[0]?.ledger;
        if (ledger) void toPage(pageOf(ledger, row), false);
      },
      retry: () => {
        if (state) void toPage(state.page, true);
      },
      pending: !!state && !state.failed,
      failed: !!state?.failed,
    }),
    [state, toPage],
  );
}

/**
 * The list's places, in order: the rows at hand before the held pages (a
 * whole-library search's own hits, `head`), the let-go rows above, the held
 * rows, the let-go rows below. A let-go place keeps the row's height.
 */
export type RowSlots = ReturnType<typeof rowSlots>;
export function rowSlots(
  items: readonly LiteratureSearchItem[],
  head: number,
  before: number,
  after: number,
) {
  const places = new Map<string, number>(
    items.map((item, i) => [
      item.literature.literature_id,
      i < head ? i : i + before,
    ]),
  );
  const held = items.length - head,
    from = head + before;
  return {
    items,
    head,
    before,
    held,
    /** The place after the last held row: the rows read through. */
    end: from + held,
    count: from + held + after,
    at: (index: number): LiteratureSearchItem | undefined =>
      index < head
        ? items[index]
        : index >= from && index < from + held
          ? items[index - before]
          : undefined,
    indexOf: (id: string) => places.get(id) ?? -1,
  };
}

/**
 * A let-go row's place keeps the height the row was measured at, under its
 * index, so nothing below or in view moves; its own entry is let go too.
 */
function keepLetGoSizes(
  sizes: Map<string | number | bigint, number>,
  was: RowSlots,
  now: RowSlots,
) {
  for (let i = was.end - was.held; i < was.end; i++) {
    const id = was.at(i)?.literature.literature_id;
    const size = id === undefined ? undefined : sizes.get(id);
    if (id === undefined || size === undefined) continue;
    if (i < now.count && !now.at(i)) sizes.set(i, size);
    if (now.indexOf(id) < 0) sizes.delete(id);
  }
}

/** What the list reads of the query: where it stands and the next reads. */
export type HeldPaging = Pick<
  HeldQuery,
  | "hasNextPage"
  | "isFetchingNextPage"
  | "hasPreviousPage"
  | "isFetching"
  | "isError"
  | "isPlaceholderData"
  | "isFetchNextPageError"
  | "isFetchPreviousPageError"
  | "fetchNextPage"
  | "fetchPreviousPage"
>;

/**
 * The virtual list over a scope's places: reads the pages coming into view,
 * keeps let-go places at their height, and moves the current row with ↑ ↓,
 * onto a let-go place too, where the row is read again and then focused.
 * A scope reads nothing for the rows in view until `place` has put the list
 * at that scope's place.
 */
export function useHeldList({
  rows,
  estimate,
  scrollKey,
  getScrollElement,
  scrollMargin,
  initial,
  paging,
  jump,
  list,
  peek,
  keepsKeys,
  onPreview,
}: {
  rows: RowSlots;
  /** A row's height before it is measured. */
  estimate: number;
  scrollKey: string;
  getScrollElement: () => HTMLElement | null;
  scrollMargin: number;
  initial: { offset: number; measurements: VirtualItem[] };
  paging: HeldPaging;
  jump: HeldJump;
  list: RefObject<HTMLElement | null>;
  peek: string | null;
  /** Where ↑ ↓ keep their own meaning while a preview is open. */
  keepsKeys: string;
  onPreview: (id: string) => void;
}) {
  const instance = useRef<Virtualizer<HTMLElement, Element> | null>(null);
  const estimateSize = useCallback(
    (index: number) => instance.current?.itemSizeCache.get(index) ?? estimate,
    [estimate],
  );
  const getItemKey = useCallback(
    (index: number) => rows.at(index)?.literature.literature_id ?? index,
    [rows],
  );
  const virtual = useVirtualizer({
    count: rows.count,
    getScrollElement,
    // Keep the scroll range and row positions in the same measured commit.
    directDomUpdates: true,
    estimateSize,
    overscan: 6,
    scrollMargin,
    initialOffset: initial.offset,
    initialMeasurementsCache: initial.measurements,
    getItemKey,
  });
  instance.current = virtual;
  // Before the places are measured again with the new rows.
  const previous = useRef({ rows, scrollKey });
  if (previous.current.rows !== rows) {
    const sizes = virtual.itemSizeCache;
    if (previous.current.scrollKey === scrollKey)
      keepLetGoSizes(sizes, previous.current.rows, rows);
    // Another scope's places are not this one's.
    else
      for (const key of sizes.keys())
        if (typeof key === "number") sizes.delete(key);
    previous.current = { rows, scrollKey };
  }
  const { placed, place } = usePlace(getScrollElement, scrollKey);
  const shown = virtual.getVirtualItems(),
    top = shown[0]?.index ?? 0,
    bottom = shown.at(-1)?.index ?? -1;
  const { hasNextPage, hasPreviousPage, fetchNextPage, fetchPreviousPage } =
    paging;
  const waiting = paging.isFetching || paging.isError || jump.pending;
  const quiet = !waiting && !paging.isPlaceholderData && placed;
  // The rows on screen, without those drawn around them.
  const { startIndex: first, endIndex: last } = virtual.range ?? {
    startIndex: top,
    endIndex: bottom,
  };
  const scrolling = virtual.isScrolling;
  useEffect(() => {
    if (!quiet) return;
    const from = rows.end - rows.held,
      screen = last - first + 1;
    // More than a screen from the held rows: the page there, read alone
    // once the scrolling (a dragged scroll bar) has come to rest.
    let gap = first;
    while (gap <= last && rows.at(gap)) gap++;
    if (gap <= last && (last < from - screen || first > rows.end + screen)) {
      if (!scrolling) jump.to(gap - rows.head);
    } else if (bottom >= rows.end - 6 && hasNextPage) void fetchNextPage();
    else if (top < from + 6 && hasPreviousPage) void fetchPreviousPage();
  }, [
    quiet,
    scrolling,
    top,
    bottom,
    first,
    last,
    rows,
    jump,
    hasNextPage,
    hasPreviousPage,
    fetchNextPage,
    fetchPreviousPage,
  ]);
  // While a preview is open, moving through the rows moves the preview too.
  const previewing = useRef(peek !== null);
  previewing.current = peek !== null;
  /** A move onto a let-go place, finished once its row is read again. */
  const pending = useRef<{ index: number; focus: boolean } | null>(null);
  const arrive = useCallback(
    (index: number, focus: boolean) => {
      const item = rows.at(index);
      pending.current = item ? null : { index, focus };
      if (item && previewing.current) onPreview(item.literature.literature_id);
      if (focus)
        requestAnimationFrame(() =>
          list.current
            ?.querySelector<HTMLElement>(`[data-index="${index}"]`)
            ?.focus(),
        );
    },
    [rows, list, onPreview],
  );
  const go = useCallback(
    (index: number, focus: boolean) => {
      const target = Math.max(0, Math.min(rows.count - 1, index));
      virtual.scrollToIndex(target);
      arrive(target, focus);
    },
    [virtual, rows, arrive],
  );
  useEffect(() => {
    const wait = pending.current;
    if (wait && rows.at(wait.index)) arrive(wait.index, wait.focus);
  }, [rows, arrive]);
  usePeekKeys(peek, rows, go, keepsKeys);
  const onMove = useCallback((index: number) => go(index, true), [go]);
  return { virtual, shown, onMove, place };
}

/**
 * Whether the list has been put at its scope's place. Until then the scroll
 * position is the last scope's: the new scope's first page laid out there
 * stands at its own bottom and would read the next page, which nobody
 * scrolled to.
 */
function usePlace(
  getScrollElement: () => HTMLElement | null,
  scrollKey: string,
) {
  const [placed, setPlaced] = useState<string | null>(null);
  /** Puts the list at the scope's place, for the virtualizer too, at once. */
  const place = useCallback(
    (top: number) => {
      const element = getScrollElement();
      if (element) {
        element.scrollTo({ top });
        // The virtualizer otherwise learns of the move with the next frame's
        // scroll event; rows measured before it would be kept in place
        // against the old position and move the list back there.
        element.dispatchEvent(new Event("scroll"));
      }
      setPlaced(scrollKey);
    },
    [getScrollElement, scrollKey],
  );
  return { placed: placed === scrollKey, place };
}

/** ↑ and ↓ outside the rows (the preview, a row's buttons) step the preview. */
function usePeekKeys(
  peek: string | null,
  rows: RowSlots,
  go: (index: number, focus: boolean) => void,
  keepsKeys: string,
) {
  useEffect(() => {
    if (peek === null) return;
    const key = (event: KeyboardEvent) => {
      if (
        (event.key !== "ArrowUp" && event.key !== "ArrowDown") ||
        event.defaultPrevented ||
        event.altKey ||
        event.metaKey ||
        event.ctrlKey
      )
        return;
      const target = event.target as HTMLElement | null;
      if (
        target?.matches?.(".paper-row") ||
        target?.closest?.(keepsKeys) ||
        document.querySelector("[role='dialog'], [role='menu']")
      )
        return;
      const at = rows.indexOf(peek);
      if (at < 0) return;
      event.preventDefault();
      const to = at + (event.key === "ArrowDown" ? 1 : -1);
      if (to >= 0 && to < rows.count) go(to, false);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [peek, rows, go, keepsKeys]);
}

/**
 * A let-go row's place (page specs “文献库”): the row's height and the words
 * of a page being read; read again once in view.
 */
export function HeldPlace({
  row,
  offset,
  table,
  above,
  paging,
  jump,
  measure,
  onMove,
}: {
  row: VirtualItem;
  offset: number;
  table: boolean;
  /** Above the held rows: read again with the page before them. */
  above: boolean;
  paging: HeldPaging;
  jump: HeldJump;
  measure: (element: HTMLElement | null) => void;
  onMove: (index: number) => void;
}) {
  const failed =
    jump.failed ||
    (above ? paging.isFetchPreviousPageError : paging.isFetchNextPageError);
  const words = failed ? (
    <>
      未能读取
      <Button
        variant="text"
        size="compact"
        onPress={() =>
          jump.failed
            ? jump.retry()
            : void (above ? paging.fetchPreviousPage() : paging.fetchNextPage())
        }
      >
        重试
      </Button>
    </>
  ) : (
    "正在读取…"
  );
  return (
    <div
      ref={measure}
      className="library-row-pending"
      data-index={row.index}
      data-display={table ? "table" : "list"}
      aria-busy={!failed}
      tabIndex={-1}
      style={{
        transform: `translateY(${row.start - offset}px)`,
        height: row.size,
      }}
      onKeyDown={(event: ReactKeyboardEvent<HTMLElement>) => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        onMove(row.index + (event.key === "ArrowDown" ? 1 : -1));
      }}
      {...(table ? { role: "row", "aria-rowindex": row.index + 2 } : {})}
    >
      {table ? <span role="cell">{words}</span> : words}
    </div>
  );
}
