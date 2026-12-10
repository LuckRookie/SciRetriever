import { useCallback, useEffect, useRef, useState } from "react";
import {
  type FullTextPage,
  type FullTextSummary,
  type TranslationLanguage,
} from "@sciretriever/contracts";
import { ApiError } from "../../../data/api.js";
import { useApi } from "../../../data/query.js";
import { record } from "../../../data/wire.js";
import { translationUnavailable } from "../../../strings.js";
import type { FullTextMode, TranslatedPageSource } from "./fulltext-layer.js";
import { createTranslatedPages } from "./translated-pages.js";
import { warmMathFaces } from "./typeset.js";

/** Pages asked for at the same time (ADR 0051 §4). */
const PARALLEL = 3;
export interface FullTextProgress {
  readonly total: number;
  readonly done: number;
  readonly failed: readonly number[];
  readonly running: boolean;
}
function message(error: unknown, language: string): string {
  if (error instanceof ApiError) {
    if (error.code === "translation-not-archived")
      return translationUnavailable("none", language)!;
    if (error.code === "translation-unavailable") return "当前服务未开启翻译。";
  }
  return "译文未读取完整，请重试。";
}

const PENDING: TranslatedPageSource = { state: "pending" };
/**
 * The PDF view's side-by-side translation (ADR 0051, 0068): the view mode,
 * the translated pages by index, and a read that asks page by page, at most
 * three at once, showing each page as it comes back. The pages carry the
 * library's stored translation; no model is asked, so nothing is confirmed
 * first and nothing is translated again. Beside them, once per version and
 * language, the translated pages' layout and clean pages (ADR 0083), read
 * page by page as the pages are drawn (spec 9.10 “按页生成”).
 */
export function useFullTextTranslation(
  literatureId: string,
  /** The stored translation's language (the deployment's), as describe gave it. */
  language: TranslationLanguage,
  notify: (message: string) => void,
  /** The text version whose translated pages are laid out; null before it is known. */
  documentVersionId: string | null,
) {
  const api = useApi();
  const [mode, setMode] = useState<FullTextMode>("off");
  const [pages, setPages] = useState<ReadonlyMap<number, FullTextPage>>(
    () => new Map(),
  );
  const [progress, setProgress] = useState<FullTextProgress | null>(null);
  const [layout, setLayout] = useState<TranslatedPageSource>(PENDING);
  const abort = useRef<AbortController | null>(null),
    /** The version and language the layout is read for, its pages, and the source the layer is given. */
    layoutFor = useRef<{
      key: string;
      pages: ReturnType<typeof createTranslatedPages>;
      source: TranslatedPageSource;
    } | null>(null);
  const latest = useRef(language);
  latest.current = language;
  const version = useRef(documentVersionId);
  version.current = documentVersionId;
  const opened = useRef(mode);
  opened.current = mode;
  const dropLayout = () => {
    layoutFor.current?.pages.dispose();
    layoutFor.current = null;
  };
  useEffect(() => {
    abort.current?.abort();
    dropLayout();
    setMode("off");
    setPages(new Map());
    setProgress(null);
    setLayout(PENDING);
  }, [literatureId]);
  useEffect(
    () => () => {
      abort.current?.abort();
      dropLayout();
    },
    [],
  );
  /**
   * The translated pages' layout and clean pages (spec 9.10 “接口”): one
   * reader for a version and language, which reads each page as a layer
   * draws it; pages that failed are asked again on the next opening.
   */
  const pagesFor = useCallback(
    (id: string, lang: TranslationLanguage) => {
      const key = `${id}|${lang}`;
      const was = layoutFor.current;
      if (was?.key === key) return was;
      dropLayout();
      const pages = createTranslatedPages(api, id, lang);
      const made = { key, pages, source: { state: "pages", pages } as const };
      layoutFor.current = made;
      return made;
    },
    [api],
  );
  const readLayout = useCallback(() => {
    const id = version.current;
    if (!id) {
      dropLayout();
      setLayout({ state: "failed", reason: "no-document-version" });
      return;
    }
    const was = layoutFor.current,
      made = pagesFor(id, latest.current);
    // Read before (`prefetch`), or opened before: what failed is asked again.
    if (made === was) made.pages.retry();
    setLayout(made.source);
  }, [pagesFor]);
  /**
   * Reads page `n`'s translated page ahead of the translation being opened
   * (spec 9.10 “按页生成”: the reading page, idle, when the paper has a
   * complete translation): its layout with the server's window, and its
   * clean page. Opening the translation then draws them as they are.
   */
  const prefetch = useCallback(
    (n: number) => {
      const id = version.current;
      if (!id || opened.current !== "off") return;
      pagesFor(id, latest.current).pages.prefetch(n);
      warmMathFaces();
    },
    [pagesFor],
  );

  const request = useCallback(
    async (page: number, signal: AbortSignal) => {
      const value = await api.request(
        "/api/translation/fulltext/page",
        {
          literature_id: literatureId,
          page_index: page,
          target_language: latest.current,
          model: null,
          force: false,
        },
        signal,
      );
      const result = record(value.page, "page") as unknown as FullTextPage;
      setPages((was) => new Map(was).set(page, result));
      return result;
    },
    [api, literatureId],
  );
  const run = useCallback(
    async (indexes: readonly number[]) => {
      abort.current?.abort();
      const controller = new AbortController();
      abort.current = controller;
      const queue = [...indexes],
        failed: number[] = [];
      let done = 0;
      setProgress({ total: indexes.length, done, failed, running: true });
      await Promise.all(
        Array.from({ length: PARALLEL }, async () => {
          while (queue.length && !controller.signal.aborted) {
            const page = queue.shift()!;
            try {
              await request(page, controller.signal);
            } catch (error) {
              if (controller.signal.aborted) return;
              failed.push(page);
              if (!failed.slice(0, -1).length)
                notify(message(error, latest.current));
            }
            done++;
            setProgress({
              total: indexes.length,
              done,
              failed: [...failed].sort((a, b) => a - b),
              running: true,
            });
          }
        }),
      );
      if (abort.current === controller)
        setProgress((p) => (p ? { ...p, running: false } : p));
    },
    [notify, request],
  );
  /** Turns the view on and reads the pages that have text to translate. */
  const open = useCallback(async () => {
    setMode((m) => (m === "off" ? "pair" : m));
    // The translated pages are read while the summary is asked for.
    readLayout();
    try {
      const value = await api.read(
        `/api/translation/fulltext?literature_id=${encodeURIComponent(literatureId)}&target_language=${encodeURIComponent(latest.current)}`,
      );
      const summary = record(
        value.summary,
        "summary",
      ) as unknown as FullTextSummary;
      const missing =
        summary.state === undefined
          ? null
          : translationUnavailable(summary.state, latest.current);
      if (missing) {
        notify(missing);
        setMode("off");
        return;
      }
      void run(summary.pages.filter((p) => p.blocks).map((p) => p.page_index));
    } catch (error) {
      notify(message(error, latest.current));
      setMode("off");
    }
  }, [api, literatureId, notify, run, readLayout]);
  // A version known only after the pages were opened (or a new one) is laid out then.
  useEffect(() => {
    if (opened.current !== "off" && documentVersionId) readLayout();
  }, [documentVersionId, readLayout]);
  const close = useCallback(() => {
    abort.current?.abort();
    setProgress((p) => (p ? { ...p, running: false } : p));
    setMode("off");
  }, []);
  const cancel = useCallback(() => {
    abort.current?.abort();
    setProgress((p) => (p ? { ...p, running: false } : p));
  }, []);
  return {
    mode,
    setMode,
    pages,
    layout,
    progress,
    open,
    close,
    cancel,
    retry: (indexes: readonly number[]) => void run(indexes),
    prefetch,
  };
}
export type ReaderFullText = ReturnType<typeof useFullTextTranslation>;
