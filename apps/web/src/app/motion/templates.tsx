import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { useMotionPreference } from "./index.js";

/**
 * The four motion templates of design core “动效模版”, one implementation
 * each; a new component picks one of them and adds no other movement. Their
 * CSS is `styles/motion.css`. Under reduced motion all four are immediate.
 *
 * - 滑块 (slide): `useSlide` moves an indicator to its new place; a switch's
 *   knob is the same template in CSS.
 * - 展开 (reveal): `Reveal` opens a row's detail under it.
 * - 浮层 (float): every `.ui-popover` and `.ui-tooltip`, in CSS only.
 * - 增删 (enter/leave): `usePresenceList` keeps a removed item for its exit;
 *   `usePresence` gives an item its `data-presence` for the fold.
 */

/** `--dur-3` with `--ease-out`; the fold closes in 180 ms, a fade in 120 ms. */
const SLIDE_MS = 240;
const EASE_OUT = "cubic-bezier(0.2, 0, 0, 1)";
const FOLD_MS = 180;
const FADE_MS = 120;

/**
 * 滑块: the indicator inside `root` matching `selector` glides from where it
 * was to where it is whenever `key` changes. Measured once per change,
 * relative to `root`, so scrolling in between does not matter.
 */
export function useSlide(
  root: RefObject<HTMLElement | null>,
  selector: string,
  key: unknown,
) {
  const { reduced } = useMotionPreference();
  const last = useRef<{ x: number; y: number; w: number; h: number } | null>(
    null,
  );
  useLayoutEffect(() => {
    const container = root.current,
      indicator = container?.querySelector<HTMLElement>(selector);
    if (!container || !indicator) {
      last.current = null;
      return;
    }
    const box = container.getBoundingClientRect(),
      rect = indicator.getBoundingClientRect();
    const now = {
      x: rect.left - box.left,
      y: rect.top - box.top,
      w: rect.width,
      h: rect.height,
    };
    const before = last.current;
    last.current = now;
    if (!before || reduced || !now.w || !now.h) return;
    if (before.x === now.x && before.y === now.y) return;
    indicator.animate(
      [
        {
          transformOrigin: "0 0",
          transform: `translate(${before.x - now.x}px, ${before.y - now.y}px) scale(${before.w / now.w}, ${before.h / now.h})`,
        },
        { transformOrigin: "0 0", transform: "none" },
      ],
      { duration: SLIDE_MS, easing: EASE_OUT },
    );
  }, [key, reduced, root, selector]);
}

/**
 * 展开: the content unfolds under its row (grid rows 0fr → 1fr) and fades in
 * 60 ms later; closing folds it in 180 ms. Once folded the content leaves
 * the page, so a closed form keeps nothing typed into it.
 */
export function Reveal({
  open,
  children,
  id,
  className,
}: {
  open: boolean;
  children: ReactNode;
  id?: string;
  className?: string;
}) {
  const { reduced } = useMotionPreference();
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(open);
  const element = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    setShown(false);
    if (reduced) {
      setMounted(false);
      return;
    }
    const timer = window.setTimeout(() => setMounted(false), FOLD_MS + 20);
    return () => window.clearTimeout(timer);
  }, [open, reduced]);
  // Mounted closed, then opened: one read of the closed layout gives the
  // fold its start, in the same frame.
  useLayoutEffect(() => {
    if (!open || !mounted || shown) return;
    if (!reduced && element.current) void element.current.offsetHeight;
    setShown(true);
  }, [open, mounted, shown, reduced]);
  if (!mounted) return null;
  return (
    <div
      ref={element}
      id={id}
      className={className ? `ui-reveal ${className}` : "ui-reveal"}
      data-open={shown || undefined}
      {...(shown ? {} : { inert: true })}
    >
      <div className="ui-reveal-clip">
        <div className="ui-reveal-body">{children}</div>
      </div>
    </div>
  );
}

export type PresenceState = "enter" | "stay" | "leave";
export interface PresenceEntry<T> {
  key: string;
  item: T;
  state: PresenceState;
}
/**
 * 增删: a list's items, with those just removed kept for their exit and
 * those added after the first render marked to unfold. Items already there
 * on the first render do not move.
 */
export function usePresenceList<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
): PresenceEntry<T>[] {
  const { reduced } = useMotionPreference();
  const keys = items.map(keyOf);
  const joined = keys.join("\u0000");
  const seen = useRef<Set<string> | null>(null);
  const previous = useRef<readonly T[]>(items);
  // The newest list for the effect below, which runs when the keys change.
  const latest = useRef({ items, keyOf });
  latest.current = { items, keyOf };
  const [leaving, setLeaving] = useState<
    ReadonlyMap<string, { item: T; at: number }>
  >(() => new Map());
  useLayoutEffect(() => {
    const { items: now, keyOf: key } = latest.current;
    const present = new Set(now.map(key));
    const before = previous.current;
    previous.current = now;
    if (reduced) return;
    const gone = before
      .map((item, at) => ({ item, at }))
      .filter(({ item }) => !present.has(key(item)));
    if (!gone.length) return;
    setLeaving((current) => {
      const next = new Map(current);
      for (const entry of gone) next.set(key(entry.item), entry);
      return next;
    });
  }, [joined, reduced]);
  useEffect(() => {
    if (!leaving.size) return;
    const timer = window.setTimeout(
      () => setLeaving(new Map()),
      FADE_MS + FOLD_MS + 40,
    );
    return () => window.clearTimeout(timer);
  }, [leaving]);
  const first = seen.current === null;
  if (first) seen.current = new Set(keys);
  useEffect(() => {
    for (const key of latest.current.items.map(latest.current.keyOf))
      seen.current!.add(key);
  }, [joined]);
  const entries: PresenceEntry<T>[] = items.map((item, index) => ({
    key: keys[index]!,
    item,
    state: first || seen.current!.has(keys[index]!) ? "stay" : "enter",
  }));
  for (const [key, { item, at }] of leaving)
    if (!keys.includes(key))
      entries.splice(Math.min(at, entries.length), 0, {
        key,
        item,
        state: "leave",
      });
  return entries;
}

/**
 * The `data-presence` an item under 增删 wears: “enter” for the first frame
 * of a new item, “entering” while it unfolds, “leave” while it fades and
 * folds away; nothing otherwise.
 */
export function usePresence(
  state: PresenceState | undefined,
  element: RefObject<HTMLElement | null>,
): "enter" | "entering" | "leave" | undefined {
  const { reduced } = useMotionPreference();
  const [phase, setPhase] = useState<"enter" | "entering" | null>(
    state === "enter" && !reduced ? "enter" : null,
  );
  useLayoutEffect(() => {
    if (phase !== "enter") return;
    if (element.current) void element.current.offsetHeight;
    setPhase("entering");
  }, [phase, element]);
  useEffect(() => {
    if (phase !== "entering") return;
    const timer = window.setTimeout(() => setPhase(null), SLIDE_MS + 60);
    return () => window.clearTimeout(timer);
  }, [phase]);
  if (state === "leave" && !reduced) return "leave";
  return phase ?? undefined;
}
