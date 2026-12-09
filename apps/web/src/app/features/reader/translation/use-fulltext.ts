import { useCallback, useEffect, useRef, useState } from "react";
import {
  parseTranslatedPageLayout,
  type FullTextPage,
  type FullTextSummary,
  type TranslationLanguage,
} from "@sciretriever/contracts";
import { ApiError } from "../../../data/api.js";
import { useApi } from "../../../data/query.js";
import { record } from "../../../data/wire.js";
import { translationUnavailable } from "../../../strings.js";
import type { FullTextMode, TranslatedPageSource } from "./fulltext-layer.js";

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
 * language, the translated pages' layout and clean PDF (ADR 0083); while
 * they are read the pages count as still being read.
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
    layoutAbort = useRef<AbortController | null>(null),
    /** The version and language the layout was asked for. */
    layoutFor = useRef<string | null>(null);
  const latest = useRef(language);
  latest.current = language;
  const version = useRef(documentVersionId);
  version.current = documentVersionId;
  useEffect(() => {
    abort.current?.abort();
    layoutAbort.current?.abort();
    layoutFor.current = null;
    setMode("off");
    setPages(new Map());
    setProgress(null);
    setLayout(PENDING);
  }, [literatureId]);
  useEffect(
    () => () => {
      abort.current?.abort();
      layoutAbort.current?.abort();
    },
    [],
  );
  /**
   * Reads the layout, then the clean PDF it names (spec 9.10 “接口”): once
   * for a version and language, again only after a failure. The first
   * request may wait while the server makes them.
   */
  const readLayout = useCallback(async () => {
    const id = version.current,
      lang = latest.current,
      key = `${id ?? ""}|${lang}`;
    if (layoutFor.current === key) return;
    layoutAbort.current?.abort();
    layoutFor.current = key;
    setLayout(PENDING);
    if (!id) {
      layoutFor.current = null;
      setLayout({ state: "failed", reason: "no-document-version" });
      return;
    }
    const controller = new AbortController();
    layoutAbort.current = controller;
    try {
      const value = parseTranslatedPageLayout(
        await api.read(
          `/api/translation/fulltext/layout?document_version_id=${encodeURIComponent(id)}&target_language=${encodeURIComponent(lang)}`,
          controller.signal,
        ),
      );
      const response = await api.fetch(
        `/api/translation/fulltext/clean-pdf?layout_key=${encodeURIComponent(value.key)}`,
        { signal: controller.signal },
      );
      if (!response.ok) await api.json(response);
      const pdf = new Uint8Array(await response.arrayBuffer());
      if (controller.signal.aborted) return;
      setLayout({ state: "ready", layout: value, pdf });
    } catch (error) {
      if (controller.signal.aborted) return;
      // Asked again on the next opening.
      layoutFor.current = null;
      setLayout({
        state: "failed",
        reason:
          error instanceof ApiError
            ? error.message
            : error instanceof Error
              ? error.name
              : "unavailable",
      });
    }
  }, [api]);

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
      void readLayout();
      void run(summary.pages.filter((p) => p.blocks).map((p) => p.page_index));
    } catch (error) {
      notify(message(error, latest.current));
      setMode("off");
    }
  }, [api, literatureId, notify, run, readLayout]);
  // A version known only after the pages were opened (or a new one) is laid out then.
  const opened = useRef(mode);
  opened.current = mode;
  useEffect(() => {
    if (opened.current !== "off" && documentVersionId) void readLayout();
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
    // The pages count as read once their layout and clean PDF are in.
    progress:
      progress && layout.state === "pending" && mode !== "off"
        ? { ...progress, running: true }
        : progress,
    open,
    close,
    cancel,
    retry: (indexes: readonly number[]) => void run(indexes),
  };
}
export type ReaderFullText = ReturnType<typeof useFullTextTranslation>;
