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

export function createTranslatedPages(
  api: ApiClient,
  documentVersionId: string,
  language: string,
): TranslatedPages {
  const controller = new AbortController(),
    listeners = new Set<(pages: readonly number[]) => void>(),
    layouts = new Map<number, TranslatedPageLayoutPage>(),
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
  const readPdf = async (n: number) => {
    if (fetching.has(n) || !key) return;
    fetching.add(n);
    try {
      const response = await api.fetch(
        `/api/translation/fulltext/clean-pdf?layout_key=${encodeURIComponent(key)}&page=${n}`,
        { signal: controller.signal },
      );
      if (!response.ok) await api.json(response);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (controller.signal.aborted) return;
      pdfs.set(n, bytes);
      while (pdfs.size > KEPT_PDFS) {
        const oldest = pdfs.keys().next().value!;
        pdfs.delete(oldest);
        states.delete(oldest);
      }
      tell([n]);
    } catch (error) {
      if (!controller.signal.aborted) fail([n], reasonOf(error));
    } finally {
      fetching.delete(n);
    }
  };
  const readLayouts = async (from: number, to: number) => {
    const range: number[] = [];
    for (let n = from; n <= to; n++) range.push(n);
    for (const n of range) asking.add(n);
    try {
      const value = parseTranslatedPageLayout(
        await api.read(
          `/api/translation/fulltext/layout?document_version_id=${encodeURIComponent(documentVersionId)}&target_language=${encodeURIComponent(language)}&pages=${from}-${to}`,
          controller.signal,
        ),
      );
      if (controller.signal.aborted) return;
      // A new key (the translation or the rule changed): what was read goes.
      if (key !== null && value.key !== key) {
        const known = [...layouts.keys()];
        layouts.clear();
        pdfs.clear();
        tell(known);
      }
      key = value.key;
      for (const p of value.pages) {
        layouts.set(p.page, p);
        failed.delete(p.page);
      }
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
  /** The pages drawn since the last ask, read as runs of the server's window. */
  const ask = () => {
    scheduled = false;
    if (controller.signal.aborted || whole) return;
    const need = [...wanted]
      .filter((n) => !layouts.has(n) && !asking.has(n) && !failed.has(n))
      .sort((a, b) => a - b);
    while (need.length) {
      const from = need.shift()!;
      let to = from + WINDOW - 1;
      while (need.length && need[0]! <= to) need.shift();
      // Not past a page already known or asked for.
      for (let n = from + 1; n <= to; n++)
        if (layouts.has(n) || asking.has(n)) {
          to = n - 1;
          break;
        }
      void readLayouts(from, to);
    }
  };
  const stateOf = (n: number): TranslatedPageState => {
    if (whole) return { state: "failed", reason: whole };
    const reason = failed.get(n);
    if (reason) return { state: "failed", reason };
    const layout = layouts.get(n);
    if (!layout || !key) return PENDING;
    if (layout.status !== "ok")
      return { state: "ready", key, layout, pdf: null };
    const pdf = pdfs.get(n);
    if (!pdf) {
      void readPdf(n);
      return PENDING;
    }
    // Used: kept longest.
    pdfs.delete(n);
    pdfs.set(n, pdf);
    return { state: "ready", key, layout, pdf };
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
        const layout = layouts.get(n)!;
        if (layout.status === "ok" && !pdfs.has(n)) void readPdf(n);
        return;
      }
      if (asking.has(n) || failed.has(n)) return;
      let to = n + WINDOW - 1;
      for (let m = n + 1; m <= to; m++)
        if (layouts.has(m) || asking.has(m)) {
          to = m - 1;
          break;
        }
      void readLayouts(n, to).then(() => {
        const layout = layouts.get(n);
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
    dispose() {
      controller.abort();
      listeners.clear();
    },
  };
}
