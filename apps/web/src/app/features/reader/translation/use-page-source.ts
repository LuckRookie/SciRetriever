import { useCallback, useEffect, useRef, useState } from "react";
import type { TranslationLanguage } from "@sciretriever/contracts";
import { useApi } from "../../../data/query.js";
import type { TranslatedPageSource } from "./fulltext-layer.js";
import { warmPageFaces } from "./page-faces.js";
import { createTranslatedPages } from "./translated-pages.js";

const PENDING: TranslatedPageSource = { state: "pending" };
/**
 * The translated pages' layout and clean pages (spec 9.10 “接口”): one
 * reader for a version and language, which reads each page as a layer
 * draws it; pages that failed are asked again on the next opening.
 */
export function usePageSource(
  literatureId: string,
  language: TranslationLanguage,
  /** Null before it is known. */
  documentVersionId: string | null,
) {
  const api = useApi();
  const [layout, setLayout] = useState<TranslatedPageSource>(PENDING);
  /** The version and language the layout is read for, its pages, and the source the layer is given. */
  const current = useRef<{
    key: string;
    pages: ReturnType<typeof createTranslatedPages>;
    source: TranslatedPageSource;
  } | null>(null);
  const latest = useRef({ language, version: documentVersionId });
  latest.current = { language, version: documentVersionId };
  const drop = () => {
    current.current?.pages.dispose();
    current.current = null;
  };
  useEffect(() => {
    drop();
    setLayout(PENDING);
  }, [literatureId]);
  useEffect(() => drop, []);
  const pagesFor = useCallback(
    (id: string) => {
      const { language } = latest.current;
      const key = `${id}|${language}`;
      const was = current.current;
      if (was?.key === key) return was;
      drop();
      const pages = createTranslatedPages(api, id, language);
      const made = { key, pages, source: { state: "pages", pages } as const };
      current.current = made;
      return made;
    },
    [api],
  );
  /** `anew`: what was read before is old. */
  const readLayout = useCallback(
    (anew = false) => {
      const id = latest.current.version;
      if (anew) drop();
      if (!id) {
        drop();
        setLayout({ state: "failed", reason: "no-document-version" });
        return;
      }
      const was = current.current,
        made = pagesFor(id);
      // Read before (`prefetch`), or opened before: what failed is asked again.
      if (made === was) made.pages.retry();
      setLayout(made.source);
    },
    [pagesFor],
  );
  /**
   * Reads page `n`'s translated page ahead of the translation being opened
   * (spec 9.10 “按页生成”: the reading page, idle, when the paper has a
   * complete translation): its layout with the server's window, and its
   * clean page. Opening the translation then draws them as they are.
   */
  const prefetch = useCallback(
    (n: number) => {
      const id = latest.current.version;
      if (!id) return;
      pagesFor(id).pages.prefetch(n);
      warmPageFaces();
    },
    [pagesFor],
  );
  /** The pages read now, null before any. */
  const pagesNow = useCallback(() => current.current?.pages ?? null, []);
  return { layout, readLayout, prefetch, pagesNow };
}
