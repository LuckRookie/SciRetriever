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
 * and the translated pages by index, all read with one request. They carry the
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
  }, [literatureId, growth]);
  useEffect(() => () => abort.current?.abort(), []);
  /** Turns the view on and reads the translation of every page. */
  const open = useCallback(async () => {
    setMode((m) => (m === "off" ? "pair" : m));
    // The translated pages' layout is read while the words are asked for.
    readLayout(growth.opening());
    abort.current?.abort();
    const { signal } = (abort.current = new AbortController());
    const stamp = growth.now();
    try {
      const value = await api.read(
        `/api/translation/fulltext?literature_id=${encodeURIComponent(literatureId)}&target_language=${encodeURIComponent(latest.current)}`,
        signal,
      );
      if (signal.aborted) return;
      const { state } = record(
        value.summary,
        "summary",
      ) as unknown as FullTextSummary;
      const missing =
        state === undefined
          ? null
          : translationUnavailable(state, latest.current);
      if (missing) {
        notify(missing);
        setMode("off");
        return;
      }
      const read = value.pages as readonly FullTextPage[];
      setPages(new Map(read.map((page) => [page.page_index, page])));
      growth.opened(
        read.map((page) => page.page_index),
        stamp,
      );
    } catch (error) {
      if (signal.aborted) return;
      notify(message(error, latest.current));
      setMode("off");
    }
  }, [api, literatureId, notify, readLayout, growth]);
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
    setMode("off");
  }, []);
  return {
    mode,
    setMode,
    pages,
    layout,
    open,
    close,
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
