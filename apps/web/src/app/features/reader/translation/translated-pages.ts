import {
  parseTranslatedPageLayout,
  type TranslatedPageLayoutPage,
} from "@sciretriever/contracts";
import { ApiError, type ApiClient } from "../../../data/api.js";

/**
 * The translated pages' layout and clean pages, read page by page (document
 * spec 9.10 “接口”: 按页生成). A page drawn asks for itself: its layout with
 * the next pages' in one request (`layout?pages=a-b`, the server's window of
 * four), then its own one-page clean PDF (`clean-pdf?layout_key=…&page=n`).
 * Nothing is read for a page nobody draws. Read once for the version and
 * language and shared by every translated-page layer showing it (the PDF
 * view's, the one beside the reading copy).
 */
export type TranslatedPageState =
  | { readonly state: "pending" }
  | { readonly state: "failed"; readonly reason: string }
  | {
      readonly state: "ready";
      /** The layout key (the clean pages' cache key on the server). */
      readonly key: string;
      readonly layout: TranslatedPageLayoutPage;
      /** The page's one-page clean PDF; null for a page that keeps its original. */
      readonly pdf: Uint8Array | null;
    };
export interface TranslatedPages {
  /** What page `n` (from 1) stands on now; a page not asked for yet is asked for. */
  page(n: number): TranslatedPageState;
  /** Told the pages whose state changed. */
  subscribe(listener: (pages: readonly number[]) => void): () => void;
  /**
   * Reads page `n`'s layout, with the next pages' (the server's window),
   * and its clean PDF before the page is drawn (the reading page, idle,
   * before the translation is opened). What fails is asked again when the
   * translation is opened (`retry`).
   */
  prefetch(n: number): void;
  /** Pages that failed are asked again when next drawn. */
  retry(): void;
  /** Whether page `n`'s layout was read. */
  known(n: number): boolean;
  /**
   * Reads `pages` anew while the translation is being made (ADR 0089): what
   * stands on them stays until the answer is applied by the function given
   * back, which leaves a page nothing changed on as it is.
   */
  renew(pages: readonly number[]): Promise<() => void>;
  dispose(): void;
}
/** Pages asked for together: the server generates this many in one run. */
const WINDOW = 4;
/** One-page clean PDFs kept in memory; older ones are read again (the browser keeps them). */
const KEPT_PDFS = 24;
const PENDING: TranslatedPageState = { state: "pending" };
/** Reasons that hold for every page: nothing more is asked until the view is opened again. */
const WHOLE = new Set(["service-unavailable", "mupdf-unavailable"]);
const reasonOf = (error: unknown) =>
  error instanceof ApiError
    ? error.message
    : error instanceof Error
      ? error.name
      : "unavailable";

/** The two reads of spec 9.10 “接口”: pages' layouts, and one clean page. */
function pageReads(
  api: ApiClient,
  documentVersionId: string,
  language: string,
  signal: AbortSignal,
) {
  return {
    async cleanPage(layoutKey: string, n: number) {
      const response = await api.fetch(
        `/api/translation/fulltext/clean-pdf?layout_key=${encodeURIComponent(layoutKey)}&page=${n}`,
        { signal },
      );
      if (!response.ok) await api.json(response);
      return new Uint8Array(await response.arrayBuffer());
    },
    layoutPages: async (from: number, to: number) =>
      parseTranslatedPageLayout(
        await api.read(
          `/api/translation/fulltext/layout?document_version_id=${encodeURIComponent(documentVersionId)}&target_language=${encodeURIComponent(language)}&pages=${from}-${to}`,
          signal,
        ),
      ),
  };
}
/** The last page to ask for with `from`: not past one already known or asked for. */
function windowEnd(from: number, taken: (n: number) => boolean) {
  let to = from;
  while (to + 1 < from + WINDOW && !taken(to + 1)) to++;
  return to;
}
/** Keeps page `n`'s clean page, the latest; gives the pages let go. */
function keepLast(pdfs: Map<number, Uint8Array>, n: number, bytes: Uint8Array) {
  pdfs.delete(n);
  pdfs.set(n, bytes);
  const gone = [...pdfs.keys()].slice(0, Math.max(0, pdfs.size - KEPT_PDFS));
  for (const oldest of gone) pdfs.delete(oldest);
  return gone;
}
/** The layouts of `pages` that differ from `known`, with their clean pages. */
async function readGrown(
  { cleanPage, layoutPages }: ReturnType<typeof pageReads>,
  pages: readonly number[],
  known: (n: number) => TranslatedPageLayoutPage | undefined,
) {
  const value = await layoutPages(Math.min(...pages), Math.max(...pages));
  const next = value.pages.filter(
    (p) =>
      pages.includes(p.page) &&
      JSON.stringify(known(p.page)) !== JSON.stringify(p),
  );
  const clean = new Map(
    await Promise.all(
      next
        .filter((p) => p.status === "ok")
        .map(
          async (p) => [p.page, await cleanPage(value.key, p.page)] as const,
        ),
    ),
  );
  return { value, next, clean };
}

export function createTranslatedPages(
  api: ApiClient,
  documentVersionId: string,
  language: string,
): TranslatedPages {
  const controller = new AbortController(),
    reads = pageReads(api, documentVersionId, language, controller.signal),
    listeners = new Set<(pages: readonly number[]) => void>(),
    /** With the key each came with: a translation being made changes it. */
    layouts = new Map<
      number,
      { readonly key: string; readonly layout: TranslatedPageLayoutPage }
    >(),
    /** Clean pages, least recently used first. */
    pdfs = new Map<number, Uint8Array>(),
    failed = new Map<number, string>(),
    /** Pages whose layout is being read. */
    asking = new Set<number>(),
    /** Pages whose clean PDF is being read. */
    fetching = new Set<number>(),
    wanted = new Set<number>(),
    states = new Map<number, TranslatedPageState>();
  let key: string | null = null,
    whole: string | null = null,
    scheduled = false;
  const tell = (pages: readonly number[]) => {
    if (!pages.length || controller.signal.aborted) return;
    for (const n of pages) states.delete(n);
    for (const l of listeners) l(pages);
  };
  const fail = (pages: readonly number[], reason: string) => {
    for (const n of pages) failed.set(n, reason);
    tell(pages);
  };
  const keepPdf = (n: number, bytes: Uint8Array) => {
    for (const oldest of keepLast(pdfs, n, bytes)) states.delete(oldest);
  };
  const take = (now: string, pages: readonly TranslatedPageLayoutPage[]) => {
    key = now;
    for (const p of pages) {
      layouts.set(p.page, { key: now, layout: p });
      failed.delete(p.page);
    }
  };
  const readPdf = async (n: number) => {
    const held = layouts.get(n);
    if (fetching.has(n) || !held) return;
    fetching.add(n);
    try {
      const bytes = await reads.cleanPage(held.key, n);
      if (controller.signal.aborted || layouts.get(n) !== held) return;
      keepPdf(n, bytes);
      tell([n]);
    } catch (error) {
      if (controller.signal.aborted || layouts.get(n) !== held) return;
      // The server may have let an earlier key's pages go: read as it is now.
      if (held.key !== key) {
        layouts.delete(n);
        tell([n]);
      } else fail([n], reasonOf(error));
    } finally {
      fetching.delete(n);
    }
  };
  const readLayouts = async (from: number, to: number) => {
    const range: number[] = [];
    for (let n = from; n <= to; n++) range.push(n);
    for (const n of range) asking.add(n);
    try {
      const value = await reads.layoutPages(from, to);
      if (controller.signal.aborted) return;
      take(value.key, value.pages);
      // A page past the paper's end, or one the server left out, keeps its original.
      const missing = range.filter((n) => !layouts.has(n));
      for (const n of missing) failed.set(n, "no-layout");
      tell(range);
    } catch (error) {
      if (controller.signal.aborted) return;
      const reason = reasonOf(error);
      if (WHOLE.has(reason)) {
        whole = reason;
        tell([...wanted]);
      } else fail(range, reason);
    } finally {
      for (const n of range) asking.delete(n);
    }
  };
  const taken = (n: number) => layouts.has(n) || asking.has(n);
  /** The pages drawn since the last ask, read as runs of the server's window. */
  const ask = () => {
    scheduled = false;
    if (controller.signal.aborted || whole) return;
    const need = [...wanted]
      .filter((n) => !layouts.has(n) && !asking.has(n) && !failed.has(n))
      .sort((a, b) => a - b);
    while (need.length) {
      const from = need.shift()!;
      while (need.length && need[0]! < from + WINDOW) need.shift();
      const to = windowEnd(from, taken);
      void readLayouts(from, to);
    }
  };
  const stateOf = (n: number): TranslatedPageState => {
    if (whole) return { state: "failed", reason: whole };
    const reason = failed.get(n);
    if (reason) return { state: "failed", reason };
    const held = layouts.get(n);
    if (!held) return PENDING;
    if (held.layout.status !== "ok")
      return { state: "ready", ...held, pdf: null };
    const pdf = pdfs.get(n);
    if (!pdf) {
      void readPdf(n);
      return PENDING;
    }
    // Used: kept longest.
    pdfs.delete(n);
    pdfs.set(n, pdf);
    return { state: "ready", ...held, pdf };
  };
  return {
    page(n) {
      wanted.add(n);
      if (!whole && !layouts.has(n) && !asking.has(n) && !failed.has(n)) {
        if (!scheduled) {
          scheduled = true;
          // Pages drawn together are asked for together.
          queueMicrotask(ask);
        }
        return PENDING;
      }
      // The same object while nothing changed, so a layer can tell.
      const known = states.get(n);
      if (known) return known;
      const state = stateOf(n);
      if (state !== PENDING) states.set(n, state);
      return state;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    prefetch(n) {
      if (controller.signal.aborted || whole || n < 1) return;
      if (layouts.has(n)) {
        const { layout } = layouts.get(n)!;
        if (layout.status === "ok" && !pdfs.has(n)) void readPdf(n);
        return;
      }
      if (asking.has(n) || failed.has(n)) return;
      void readLayouts(n, windowEnd(n, taken)).then(() => {
        const layout = layouts.get(n)?.layout;
        if (layout?.status === "ok" && !pdfs.has(n)) void readPdf(n);
      });
    },
    retry() {
      if (!whole && !failed.size) return;
      const pages = [...new Set([...failed.keys(), ...wanted])];
      whole = null;
      failed.clear();
      tell(pages);
    },
    known: (n) => layouts.has(n),
    async renew(pages) {
      if (!pages.length || whole) return () => {};
      const { value, next, clean } = await readGrown(
        reads,
        pages,
        (n) => layouts.get(n)?.layout,
      );
      return () => {
        if (controller.signal.aborted) return;
        take(value.key, next);
        for (const [n, bytes] of clean) keepPdf(n, bytes);
        tell(next.map((p) => p.page));
      };
    },
    dispose() {
      controller.abort();
      listeners.clear();
    },
  };
}
