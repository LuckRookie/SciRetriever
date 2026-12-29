import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { preferences } from "../data/preferences.js";

/**
 * The column a page keeps at the window's right edge beside its list: the
 * library's preview (page specs “文献库 · 右栏”) and a task (“任务 · 右侧面板”).
 * Wider than this it stands beside the list; narrower it lies over it.
 */
const WIDE = "(min-width: 1101px)";
export function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(
    () => window.matchMedia(query).matches,
  );
  useEffect(() => {
    const media = window.matchMedia(query);
    const change = () => setMatches(media.matches);
    change();
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, [query]);
  return matches;
}
export const useWide = () => useMedia(WIDE);

export interface SideColumnRules {
  /** Where this browser keeps the width a person gave it. */
  readonly key: string;
  /** The page's custom property for the width; its style has the default. */
  readonly variable: `--${string}`;
  readonly min: number;
  /** How wide it may be drawn now. */
  readonly max: () => number;
  /** The same as a CSS length, for when the window gets smaller afterwards. */
  readonly limit: string;
}
/** The column's width: a person's own choice, kept in this browser. */
export function useSideColumn(
  rules: SideColumnRules,
  page: RefObject<HTMLElement | null>,
) {
  const { key, variable, min, max, limit } = rules;
  const [width, setWidth] = useState<number | null>(() => {
    const kept = Number(preferences.read(key));
    return Number.isFinite(kept) && kept >= min ? kept : null;
  });
  const largest = () => Math.max(min, max());
  const clamp = (value: number) =>
    Math.round(Math.min(largest(), Math.max(min, value)));
  return {
    variable,
    width,
    min,
    largest,
    clamp,
    style:
      width === null
        ? undefined
        : ({ [variable]: `min(${width}px, ${limit})` } as CSSProperties),
    /** Follows the pointer without drawing the page again. */
    follow: (value: number) =>
      page.current?.style.setProperty(variable, `${clamp(value)}px`),
    commit: (value: number | null) => {
      const next = value === null ? null : clamp(value);
      setWidth(next);
      preferences.write(key, next === null ? "" : String(next));
      if (next === null) page.current?.style.removeProperty(variable);
    },
  };
}

/**
 * The column's left edge, to drag; the width is kept when the pointer lets
 * go. ← → move it by the keyboard; a double press returns the default.
 */
export function SideColumnResizer({
  column,
  label,
}: {
  column: ReturnType<typeof useSideColumn>;
  label: string;
}) {
  const dragging = useRef(false);
  const { width, variable } = column;
  const reach = (clientX: number) =>
    document.documentElement.clientWidth - clientX;
  const end = (event: ReactPointerEvent<HTMLElement>) => {
    if (!dragging.current) return;
    dragging.current = false;
    document.documentElement.classList.remove("column-resizing");
    column.commit(reach(event.clientX));
  };
  return (
    <div
      className="side-column-resizer"
      style={{ right: `calc(var(${variable}) - 4px)` }}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={column.min}
      aria-valuemax={column.largest()}
      {...(width === null ? {} : { "aria-valuenow": width })}
      tabIndex={0}
      title="拖动调整宽度，双击恢复默认"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        dragging.current = true;
        document.documentElement.classList.add("column-resizing");
      }}
      onPointerMove={(event) => {
        if (dragging.current) column.follow(reach(event.clientX));
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={() => column.commit(null)}
      onKeyDown={(event) => {
        const step =
          event.key === "ArrowLeft" ? 16 : event.key === "ArrowRight" ? -16 : 0;
        if (!step) return;
        event.preventDefault();
        // Drawn from the edge the handle stands on, 4 px inside it.
        const now = reach(event.currentTarget.getBoundingClientRect().left + 4);
        column.commit(now + step);
      }}
    />
  );
}
