import { useMemo, useRef } from "react";
import type { FullTextPage } from "@sciretriever/contracts";
import type { TranslatedPages } from "./translated-pages.js";

type Pages = ReadonlyMap<number, FullTextPage>;
/** Before what shows is read again after a renewal failed. */
const AGAIN_MS = 3000;

/**
 * Keeps the PDF's translated pages up with a translation being made (ADR
 * 0089): which pages (from 0) were read how far, and which are being read.
 * `made` is how far the translation is (`translationStamp`); a page read at
 * another is behind, and is read again as it shows.
 */
export function createPageGrowth(host: {
  /** The pages' layout and clean pages; null while the pages are not open. */
  layouts(): TranslatedPages | null;
  /** Ends with the reading the pages were opened for. */
  signal(): AbortSignal | undefined;
  readPage(index: number, signal: AbortSignal): Promise<FullTextPage>;
  setPages(change: (was: Pages) => Pages): void;
  /** Settles once pages (from 1) may be replaced: no text is selected on them. */
  free(pages: readonly number[], signal: AbortSignal): Promise<void>;
}) {
  const readAt = new Map<number, string>();
  let made = "",
    reading = new Set<number>(),
    /** Pages with text to translate, as the summary lists them. */
    withText: ReadonlySet<number> = new Set(),
    /** The pages in view, from 1. */
    shown: readonly number[] = [],
    /** It grew while the pages were not open: what is kept of them is old. */
    missed = false;
  const behind = () =>
    shown.filter(
      (n) =>
        withText.has(n - 1) &&
        readAt.get(n - 1) !== made &&
        !reading.has(n - 1),
    );
  /**
   * Reads the pages in view that are behind: their layout, clean page and
   * words, put on together. The others follow when they come into view.
   */
  const catchUp = async (again: boolean): Promise<void> => {
    const layouts = host.layouts(),
      signal = host.signal(),
      late = behind(),
      stamp = made;
    if (!layouts || !signal || signal.aborted || !late.length) return;
    for (const n of late) reading.add(n - 1);
    try {
      // The layout first: the words read after it hold all it sets.
      const lay = await layouts.renew(late);
      const words = await Promise.all(
        late.map(
          async (n) => [n - 1, await host.readPage(n - 1, signal)] as const,
        ),
      );
      await host.free(late, signal);
      if (signal.aborted || host.layouts() !== layouts) return;
      for (const [index] of words) readAt.set(index, stamp);
      host.setPages((was) => {
        const next = new Map(was);
        for (const [index, page] of words)
          if (JSON.stringify(was.get(index)) !== JSON.stringify(page))
            next.set(index, page);
        return next;
      });
      lay();
    } catch {
      // What shows stays. Read once more in a while: the last growth has no
      // other after it to bring the rest.
      if (again) setTimeout(() => void catchUp(false), AGAIN_MS);
      return;
    } finally {
      for (const n of late) reading.delete(n - 1);
    }
    // It grew meanwhile, or another page shows.
    if (made !== stamp) await catchUp(again);
  };
  return {
    /** Another paper: nothing is read. */
    reset() {
      made = "";
      missed = false;
      readAt.clear();
      reading.clear();
    },
    /** Another version's pages: all are read anew. */
    forget: () => readAt.clear(),
    /**
     * The pages are opened: which of them have text is being asked. True
     * when the layouts read before are old.
     */
    opening(): boolean {
      const old = missed;
      missed = false;
      withText = new Set();
      return old;
    },
    /** The first read of `indexes` begins. */
    begin(indexes: readonly number[]) {
      withText = new Set([...withText, ...indexes]);
      reading = new Set(indexes);
    },
    /** How far the translation is now: what a page asked for now has. */
    now: () => made,
    /** A page came back as it was at `stamp`; without one, it did not. */
    read(index: number, stamp?: string) {
      if (stamp !== undefined) readAt.set(index, stamp);
      reading.delete(index);
      // Grown since it was asked for, and in view.
      if (stamp !== undefined && stamp !== made) void catchUp(true);
    },
    /** The translation is `stamp` far and `pages` (from 1) are in view. */
    refresh(pages: readonly number[], stamp: string) {
      const grew = made !== "" && made !== stamp,
        layouts = host.layouts();
      made = stamp;
      shown = pages;
      if (!layouts) {
        missed ||= grew;
        return;
      }
      // Words read for a page that was never laid out would be older than
      // the layout it gets: they are read again with it.
      if (grew)
        host.setPages((was) => {
          const kept = [...was].filter(([i]) => layouts.known(i + 1));
          return kept.length === was.size ? was : new Map(kept);
        });
      void catchUp(true);
    },
  };
}
/** One {@link createPageGrowth} for the life of a page. */
export function usePageGrowth(host: Parameters<typeof createPageGrowth>[0]) {
  const latest = useRef(host);
  latest.current = host;
  return useMemo(
    () =>
      createPageGrowth({
        layouts: () => latest.current.layouts(),
        signal: () => latest.current.signal(),
        readPage: (index, signal) => latest.current.readPage(index, signal),
        setPages: (change) => latest.current.setPages(change),
        free: (pages, signal) => latest.current.free(pages, signal),
      }),
    [],
  );
}
