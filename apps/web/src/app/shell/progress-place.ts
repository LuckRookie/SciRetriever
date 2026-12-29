import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import { progress, type ProgressStore } from "../data/progress.js";
import { useUrlState } from "../data/url.js";

/**
 * The panels that stand at the window's right edge over the page: the
 * library's right column, a task beside its list, the reader's right panel.
 */
const SIDE_PANELS = ".library-preview, .task-panel, .reader-information";
/** The area's width and its two margins: less room than this beside a panel, and it stays put. */
const AREA_ROOM = 340 + 2 * 16;
/**
 * The mark of an operation under way in the main area (the library's
 * selection bar, a row opened for editing, an evidence peek): “进行中” gives
 * way to it.
 */
const AVOID = "data-progress-avoid";
const DIALOGS = '[role="dialog"], [role="alertdialog"]';
/** The area's distance from the window's edges (`--space-4`), px. */
const MARGIN = 16;
/** Between the chip and what it rises above, px. */
const GAP = 8;

/** How far from the window's right edge the open side panels reach, in px. */
function sidePanelWidth(): number {
  const right = document.documentElement.clientWidth;
  let width = 0;
  for (const panel of document.querySelectorAll<HTMLElement>(SIDE_PANELS)) {
    if (panel.hidden) continue;
    const box = panel.getBoundingClientRect();
    if (!box.width || !box.height || box.right < right - 1) continue;
    width = Math.max(width, right - box.left);
  }
  // A panel over the whole of a narrow window leaves no main area to stand in.
  return right - width >= AREA_ROOM ? Math.round(width) : 0;
}

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
interface Size {
  width: number;
  height: number;
}
const meets = (a: Box, b: Box) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** The operations under way on screen. */
function operations(): Box[] {
  const boxes: Box[] = [];
  for (const element of document.querySelectorAll(`[${AVOID}]`)) {
    const box = element.getBoundingClientRect();
    if (box.width && box.height) boxes.push(box);
  }
  return boxes;
}

/** A box this size at the area's corner, left of `clear`, raised by `lift`. */
function atCorner(size: Size, clear: number, lift: number): Box {
  const right = document.documentElement.clientWidth - clear - MARGIN;
  const bottom = window.innerHeight - MARGIN - lift;
  return { left: right - size.width, top: bottom - size.height, right, bottom };
}

/**
 * How far the chip rises to stand clear of every operation it would cover:
 * just above the highest one it meets. Never past the window's middle:
 * there it stays at the corner.
 */
function chipLift(size: Size, clear: number, boxes: readonly Box[]): number {
  let lift = 0;
  for (let round = 0; round <= boxes.length; round++) {
    const chip = atCorner(size, clear, lift);
    const met = boxes.filter((box) => meets(chip, box));
    if (!met.length) return chip.top >= window.innerHeight / 2 ? lift : 0;
    lift =
      window.innerHeight -
      MARGIN -
      Math.min(...met.map((box) => box.top)) +
      GAP;
  }
  return 0;
}

/** The open areas' ways to be held open by a person's press elsewhere. */
const holds = new Set<() => void>();
/**
 * Opened by a person from outside the area (the ring beside 任务 in the
 * sidebar): held open as when its chip is pressed.
 */
export function openProgress(store: ProgressStore = progress) {
  store.setCollapsed(false);
  for (const hold of holds) hold();
}

interface Measured {
  clear: number;
  covering: boolean;
  lift: number;
}
const NONE: Measured = { clear: 0, covering: false, lift: 0 };

/**
 * Where “进行中” stands (page specs “进行中 → 位置与开合”), followed as
 * panels and operations come and go, move, or the window changes:
 *
 * - left of an open side panel, at the main area's bottom right, never over
 *   it (Owner 2026-12-12);
 * - giving way to the operation under way: where the open area would meet a
 *   marked one, by the two boxes on screen and no window width, it folds to
 *   its chip, and the chip rises above what it would still cover. Opened by
 *   the person (`hold`), it stays open until the pointer and the focus have
 *   left it, or a press lands elsewhere;
 * - told by the page itself on 任务 and on a task's page (`told`).
 */
export function useProgressPlace(
  /** It has items. */
  present: boolean,
  /** On the reader page, where it is folded unless opened and never gives way. */
  reader: boolean,
  /** On the reader page: at the window's corner, not in the slot above the balls. */
  corner: boolean,
): {
  /** The open area, as read. */
  panel: RefObject<HTMLElement | null>;
  /** To set on the open area. */
  ref: (element: HTMLElement | null) => void;
  style: CSSProperties;
  folded: boolean;
  /** The page lists the same work, and the person has not opened the area. */
  told: boolean;
  hold: () => void;
} {
  const route = useUrlState();
  const panel = useRef<HTMLElement>(null);
  const [open, setOpen] = useState<HTMLElement | null>(null);
  const ref = useCallback((element: HTMLElement | null) => {
    panel.current = element;
    setOpen(element);
  }, []);
  const [measured, setMeasured] = useState(NONE);
  const [held, setHeld] = useState(false);
  // The open area's size, kept while it is folded.
  const size = useRef<Size>({ width: 340, height: 120 });
  const enabled = present && (!reader || corner);
  useEffect(() => {
    const hold = () => setHeld(true);
    holds.add(hold);
    return () => void holds.delete(hold);
  }, []);
  useEffect(() => {
    if (!enabled) {
      setMeasured(NONE);
      return;
    }
    let frame = 0;
    const sizes = new ResizeObserver(() => schedule());
    const measure = () => {
      frame = 0;
      sizes.disconnect();
      for (const element of document.querySelectorAll(
        `${SIDE_PANELS}, [${AVOID}], .progress-area`,
      ))
        sizes.observe(element);
      const clear = sidePanelWidth();
      const area = document.querySelector(".progress-area");
      const box = area?.getBoundingClientRect();
      const chip = area?.hasAttribute("data-collapsed") ? box : undefined;
      if (box && !chip) size.current = box;
      const boxes = reader ? [] : operations();
      const next = {
        clear,
        covering: boxes.some((b) => meets(atCorner(size.current, clear, 0), b)),
        lift: chip ? chipLift(chip, clear, boxes) : 0,
      };
      setMeasured((now) =>
        now.clear === next.clear &&
        now.covering === next.covering &&
        now.lift === next.lift
          ? now
          : next,
      );
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    // Panels and operations come and go with the page, are hidden in
    // place, or move as it scrolls.
    const changes = new MutationObserver(schedule);
    changes.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden", AVOID],
    });
    const events = ["scroll", "transitionend", "animationend"];
    addEventListener("resize", schedule);
    for (const name of events) document.addEventListener(name, schedule, true);
    measure();
    return () => {
      cancelAnimationFrame(frame);
      sizes.disconnect();
      changes.disconnect();
      removeEventListener("resize", schedule);
      for (const name of events)
        document.removeEventListener(name, schedule, true);
    };
  }, [enabled, reader]);
  // Held open until the pointer and the focus have left the area, or a
  // press lands elsewhere; folded by the person, it is let go.
  // The element is read from the ref, set before this runs; `open`
  // brings it back here when the area folds away.
  useEffect(() => {
    const element = panel.current;
    if (!held) return;
    if (!element) return setHeld(false);
    // A dialog it opened (停止's confirmation, 撤销) is still the area.
    const within = (node: EventTarget | null) =>
      node instanceof Element &&
      (element.contains(node) || !!node.closest(DIALOGS));
    const leave = () => {
      if (!element.matches(":hover") && !within(document.activeElement))
        setHeld(false);
    };
    // The focus has moved on once the event is over.
    const blur = () => setTimeout(leave);
    const press = (event: PointerEvent) => {
      if (!within(event.target)) setHeld(false);
    };
    element.addEventListener("pointerleave", leave);
    element.addEventListener("focusout", blur);
    document.addEventListener("pointerdown", press, true);
    return () => {
      element.removeEventListener("pointerleave", leave);
      element.removeEventListener("focusout", blur);
      document.removeEventListener("pointerdown", press, true);
    };
  }, [held, open]);
  const tasks = route.section === "task" && !route.literature;
  return {
    panel,
    ref,
    style: {
      "--progress-clear": `${measured.clear}px`,
      "--progress-lift": `${measured.lift}px`,
    } as CSSProperties,
    folded: !reader && (measured.covering || tasks) && !held,
    told: tasks && !held,
    hold: () => setHeld(true),
  };
}
