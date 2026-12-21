import {
  useCallback,
  useEffect,
  useRef,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type {
  LiteratureSearchItem,
  MaterialLevel,
} from "@sciretriever/contracts";

import type { RowSlots } from "./held-pages.js";
import {
  LEVEL_LABELS,
  levelMeets,
  materialLevel,
} from "../bibliography/material-level.js";
/**
 * The selection bar's groups (page specs “选择栏”): the chosen papers by
 * material level, in the badge's words; a paper not known here is “其他”.
 */
type SelectionGroup = MaterialLevel | "other";
export const SELECTION_GROUPS: readonly {
  group: SelectionGroup;
  label: string;
}[] = [
  ...(["none", "original", "text", "proofread"] as const).map((group) => ({
    group,
    label: LEVEL_LABELS[group],
  })),
  { group: "other", label: "其他" },
];
/** The groups, and the papers each batch action takes. */
export interface SelectionGroups
  extends Readonly<Record<SelectionGroup, string[]>> {
  /** 解析全文: a PDF whose archiving is not done (or failed). */
  readonly unarchived: string[];
  /** 运行算子: any full text; the dialog says when it must be proofread. */
  readonly withText: string[];
}
export function groupSelection(
  ids: ReadonlySet<string>,
  known: ReadonlyMap<string, LiteratureSearchItem>,
): SelectionGroups {
  const groups = {
    none: [] as string[],
    original: [] as string[],
    text: [] as string[],
    proofread: [] as string[],
    other: [] as string[],
    unarchived: [] as string[],
    withText: [] as string[],
  };
  for (const id of ids) {
    const item = known.get(id);
    if (!item) {
      groups.other.push(id);
      continue;
    }
    const level = materialLevel(item),
      status = item.literature.status;
    groups[level].push(id);
    // Archiving parses first when needed (Owner 2026-10-30), so a paper
    // without a parse is simply waiting for archiving.
    if (status === "ASSET_READY" || status === "ARCHIVE_FAILED")
      groups.unarchived.push(id);
    if (levelMeets(level, "text")) groups.withText.push(id);
  }
  return groups;
}
/** Why a batch button waits: none to act on, or more than 1,000. */
export const countReason = (n: number, none: string) =>
  n === 0 ? none : n > 1000 ? "一次最多处理 1,000 篇，请减少选择。" : undefined;

/**
 * The selection bar's one primary action (page specs “连续选择与选择栏”): the
 * first of 获取 PDF and 解析全文 that can act, each given as the reason it is
 * disabled, if it is; a disabled button is never the primary, and with both
 * disabled the bar has none.
 */
export function selectionPrimary(
  acquire: string | undefined,
  archive: string | undefined,
): "acquire" | "archive" | null {
  return acquire === undefined
    ? "acquire"
    : archive === undefined
      ? "archive"
      : null;
}

/** Edge band where a held drag scrolls the list, and its top speed per frame. */
const EDGE = 56,
  SPEED = 18;

/** Movement that turns a press on a row into a marquee instead of a click. */
const MARQUEE_START = 4;

/**
 * Pointer selection on the checkbox column: press and drag to select or clear
 * a run of rows, Shift+click to extend from the last row clicked. Keyboard
 * toggles still go through the checkbox itself.
 *
 * Pressing an unselected row and moving draws a marquee over the rows it
 * crosses; it replaces the selection unless Shift, ⌘ or Ctrl is held. A
 * selected row is not a marquee start: it is picked up and dragged to a folder.
 */
export function useRangeSelection({
  rows,
  selected,
  setSelected,
}: {
  /** The list's places; a let-go row's place has no row and joins no run. */
  rows: Pick<RowSlots, "at" | "indexOf">;
  selected: ReadonlySet<string>;
  setSelected: (next: Set<string>) => void;
}) {
  const latest = useRef({ rows, selected, setSelected });
  latest.current = { rows, selected, setSelected };
  const anchor = useRef<string | null>(null);
  const suppress = useRef(false);
  const drag = useRef<{
    start: number;
    current: number;
    mode: boolean;
    base: ReadonlySet<string>;
    scroller: HTMLElement | null;
    x: number;
    y: number;
    frame: number;
    marquee?: { x: number; y: number; box: HTMLElement };
  } | null>(null);
  const pending = useRef<{
    index: number;
    x: number;
    y: number;
    additive: boolean;
    scroller: HTMLElement | null;
  } | null>(null);
  /** The marquee follows the content while the list scrolls under it. */
  const paint = useCallback(() => {
    const state = drag.current;
    if (!state?.marquee || !state.scroller) return;
    const view = state.scroller.getBoundingClientRect(),
      top = state.marquee.y - state.scroller.scrollTop + view.top;
    const y1 = Math.max(view.top, Math.min(top, state.y)),
      y2 = Math.min(view.bottom, Math.max(top, state.y));
    const x1 = Math.min(state.marquee.x, state.x),
      x2 = Math.max(state.marquee.x, state.x);
    Object.assign(state.marquee.box.style, {
      left: `${x1}px`,
      top: `${y1}px`,
      width: `${Math.max(1, x2 - x1)}px`,
      height: `${Math.max(1, y2 - y1)}px`,
    });
  }, []);
  const apply = useCallback(
    (from: number, to: number, mode: boolean, base: ReadonlySet<string>) => {
      const { rows, setSelected } = latest.current;
      const next = new Set(base);
      for (let i = Math.min(from, to); i <= Math.max(from, to); i++) {
        const id = rows.at(i)?.literature.literature_id;
        if (!id) continue;
        if (mode) next.add(id);
        else next.delete(id);
      }
      setSelected(next);
    },
    [],
  );
  const rowAt = (x: number, y: number) => {
    const row = document
      .elementFromPoint(x, y)
      ?.closest<HTMLElement>(".paper-row[data-index]");
    return row ? Number(row.dataset.index) : null;
  };
  const stop = useCallback(() => {
    pending.current = null;
    const state = drag.current;
    if (!state) return;
    cancelAnimationFrame(state.frame);
    state.marquee?.box.remove();
    document.documentElement.classList.remove("library-range-selecting");
    drag.current = null;
  }, []);
  /** Scroll while the pointer rests near the list edge, and keep extending the run. */
  const autoscroll = useCallback(() => {
    const state = drag.current;
    if (!state?.scroller) return;
    const box = state.scroller.getBoundingClientRect();
    const step =
      state.y < box.top + EDGE
        ? -Math.ceil(((box.top + EDGE - state.y) / EDGE) * SPEED)
        : state.y > box.bottom - EDGE
          ? Math.ceil(((state.y - (box.bottom - EDGE)) / EDGE) * SPEED)
          : 0;
    if (step) {
      state.scroller.scrollBy(0, step);
      paint();
      const index = rowAt(
        state.x,
        Math.min(Math.max(state.y, box.top + 1), box.bottom - 1),
      );
      if (index !== null && index !== state.current) {
        state.current = index;
        apply(state.start, index, state.mode, state.base);
      }
    }
    state.frame = requestAnimationFrame(autoscroll);
  }, [apply, paint]);
  useEffect(() => {
    const release = () => {
      stop();
      // Clicks are dispatched after pointerup, before this timer.
      setTimeout(() => (suppress.current = false));
    };
    const move = (event: PointerEvent) => {
      const start = pending.current;
      if (
        start &&
        !drag.current &&
        Math.hypot(event.clientX - start.x, event.clientY - start.y) >
          MARQUEE_START
      ) {
        pending.current = null;
        // From here the press is a selection, not a click on the title.
        suppress.current = true;
        getSelection()?.removeAllRanges();
        const box = document.createElement("div");
        box.className = "library-marquee";
        document.body.append(box);
        const view = start.scroller?.getBoundingClientRect();
        const base = start.additive
          ? latest.current.selected
          : new Set<string>();
        drag.current = {
          start: start.index,
          current: start.index,
          mode: true,
          base: new Set(base),
          scroller: start.scroller,
          x: event.clientX,
          y: event.clientY,
          frame: 0,
          marquee: {
            x: start.x,
            y: start.y - (view?.top ?? 0) + (start.scroller?.scrollTop ?? 0),
            box,
          },
        };
        document.documentElement.classList.add("library-range-selecting");
        apply(start.index, start.index, true, base);
        drag.current.frame = requestAnimationFrame(autoscroll);
      }
      const state = drag.current;
      if (!state) return;
      state.x = event.clientX;
      state.y = event.clientY;
      paint();
      const index = rowAt(event.clientX, event.clientY);
      if (index !== null && index !== state.current) {
        state.current = index;
        apply(state.start, index, state.mode, state.base);
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      stop();
    };
  }, [apply, stop, paint, autoscroll]);
  const onPointerDown = useCallback(
    (index: number, event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0 || event.pointerType === "touch") return;
      const { rows, selected } = latest.current;
      const id = rows.at(index)?.literature.literature_id;
      if (!id) return;
      event.preventDefault();
      // The press already decided; the click that follows must not toggle again.
      suppress.current = true;
      const from = anchor.current ? rows.indexOf(anchor.current) : -1;
      if (event.shiftKey && from >= 0) {
        apply(from, index, !selected.has(id), selected);
        return;
      }
      anchor.current = id;
      const mode = !selected.has(id);
      drag.current = {
        start: index,
        current: index,
        mode,
        base: new Set(selected),
        scroller:
          event.currentTarget.closest<HTMLElement>(".workspace-content"),
        x: event.clientX,
        y: event.clientY,
        frame: 0,
      };
      document.documentElement.classList.add("library-range-selecting");
      apply(index, index, mode, selected);
      drag.current.frame = requestAnimationFrame(autoscroll);
    },
    [apply, autoscroll],
  );
  /** A press on an unselected row may become a marquee once it moves. */
  const onRowPointerDown = useCallback(
    (index: number, event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0 || event.pointerType === "touch") return;
      const id = latest.current.rows.at(index)?.literature.literature_id;
      if (
        !id ||
        latest.current.selected.has(id) ||
        (event.target as Element).closest(
          ".paper-check, .paper-tools, .paper-children, .paper-expand, input, textarea",
        )
      )
        return;
      pending.current = {
        index,
        x: event.clientX,
        y: event.clientY,
        additive: event.shiftKey || event.metaKey || event.ctrlKey,
        scroller:
          event.currentTarget.closest<HTMLElement>(".workspace-content"),
      };
    },
    [],
  );
  /** Clicks after a handled press are swallowed; keyboard toggles pass through. */
  const onClickCapture = useCallback((event: ReactMouseEvent) => {
    if (suppress.current) event.preventDefault();
  }, []);
  /**
   * React still reports the checkbox change for a cancelled click, so the
   * toggle handler asks whether the press already decided this row.
   */
  const handledByPress = useCallback(() => suppress.current, []);
  const remember = useCallback((id: string) => {
    anchor.current = id;
  }, []);
  const dragging = useCallback(() => drag.current !== null, []);
  return {
    onPointerDown,
    onRowPointerDown,
    onClickCapture,
    handledByPress,
    remember,
    dragging,
  };
}
