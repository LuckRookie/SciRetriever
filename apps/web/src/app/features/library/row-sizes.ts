import type { Virtualizer } from "@tanstack/react-virtual";
import { useRef, type RefObject } from "react";
import type { RowSlots } from "./held-pages.js";

/**
 * A let-go row's place keeps the height the row was measured at, under its
 * index, so nothing below or in view moves; its own entry is let go too.
 */
export function keepLetGoSizes(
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

/**
 * Rows that grow while they are out of sight leave what is on screen where it
 * is: the first row to be seen under the heads that stick keeps its place,
 * and the rows before it grow upwards (page specs “行下的证据”). The list's
 * own rule counts a row under those heads as seen, and leaves rows alone
 * after scrolling back.
 */
export function useSteadyGrowth(
  virtual: Virtualizer<HTMLElement, Element>,
  growing: boolean,
  list: RefObject<HTMLElement | null>,
) {
  // Taken before the first of the rows that grow together is measured.
  const first = useRef<number | null>(null);
  virtual.shouldAdjustScrollPositionOnItemSizeChange = growing
    ? (item) => {
        const scroll = virtual.scrollElement;
        if (!scroll) return false;
        if (first.current === null) {
          const head = list.current?.querySelector(
            ".library-list-head, .library-table-head",
          );
          const top = head
            ? head.getBoundingClientRect().bottom -
              scroll.getBoundingClientRect().top
            : 0;
          first.current =
            virtual.measurementsCache.find(
              (row) => row.end > scroll.scrollTop + top,
            )?.index ?? 0;
          requestAnimationFrame(() => {
            first.current = null;
          });
        }
        return item.index < first.current;
      }
    : undefined;
}
