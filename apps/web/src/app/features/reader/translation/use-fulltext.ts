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
import type { FullTextMode } from "./fulltext-layer.js";
import { twinSelectionLeft } from "./twin-selection.js";
import { usePageGrowth } from "./use-page-growth.js";
import { usePageSource } from "./use-page-source.js";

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
  const { layout, readLayout, prefetch, pagesNow } = usePageSource(
    literatureId,
    language,
    documentVersionId,
  );
  const abort = useRef<AbortController | null>(null);
  const latest = useRef(language);
  latest.current = language;
  const opened = useRef(mode);
  opened.current = mode;
  /** Page `n` (from 0) of the stored translation, as it is now. */
  const readPage = useCallback(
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
      return record(value.page, "page") as unknown as FullTextPage;
    },
    [api, literatureId],
  );
  const growth = usePageGrowth({
    layouts: () => (opened.current === "off" ? null : pagesNow()),
    signal: () => abort.current?.signal,
    readPage,
    setPages,
    free: twinSelectionLeft,
  });
  useEffect(() => {
    abort.current?.abort();
    growth.reset();
    setMode("off");
    setPages(new Map());
    setProgress(null);
  }, [literatureId, growth]);
  useEffect(() => () => abort.current?.abort(), []);
  const request = useCallback(
    async (page: number, signal: AbortSignal) => {
      const stamp = growth.now();
      const result = await readPage(page, signal);
      setPages((was) => new Map(was).set(page, result));
      growth.read(page, stamp);
      return result;
    },
    [readPage, growth],
  );
  const run = useCallback(
    async (indexes: readonly number[]) => {
      abort.current?.abort();
      const controller = new AbortController();
      abort.current = controller;
      const queue = [...indexes],
        failed: number[] = [];
      let done = 0;
      growth.begin(indexes);
      setProgress({ total: indexes.length, done, failed, running: true });
      await Promise.all(
        Array.from({ length: PARALLEL }, async () => {
          while (queue.length && !controller.signal.aborted) {
            const page = queue.shift()!;
            try {
              await request(page, controller.signal);
            } catch (error) {
              if (controller.signal.aborted) return;
              growth.read(page);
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
    [notify, request, growth],
  );
  /** Turns the view on and reads the pages that have text to translate. */
  const open = useCallback(async () => {
    setMode((m) => (m === "off" ? "pair" : m));
    // The translated pages are read while the summary is asked for.
    readLayout(growth.opening());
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
  }, [api, literatureId, notify, run, readLayout, growth]);
  // A version known only after the pages were opened is laid out then; a new
  // one (the proofread text, taken) is read from the start: its paragraphs
  // are its own.
  const versionRead = useRef(documentVersionId),
    reopen = useRef(open);
  reopen.current = open;
  useEffect(() => {
    const before = versionRead.current;
    versionRead.current = documentVersionId;
    if (opened.current === "off" || !documentVersionId) return;
    if (!before || before === documentVersionId) return readLayout();
    growth.forget();
    setPages(new Map());
    void reopen.current();
  }, [documentVersionId, readLayout, growth]);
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
    /** Page `n` ahead of the translation being opened. */
    prefetch: useCallback(
      (n: number) => {
        if (opened.current === "off") prefetch(n);
      },
      [prefetch],
    ),
    refresh: growth.refresh,
  };
}
export type ReaderFullText = ReturnType<typeof useFullTextTranslation>;
