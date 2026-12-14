import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
  type Ref,
} from "react";
import { useMotionPreference } from "../motion/index.js";

/**
 * What a ball says: one word, or the two of a pair once the ball is split
 * in two (design core “浮动物件 · 并”).
 */
type BallFace = string | readonly [string, string];

interface BallProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  face: BallFace;
  /** Shows the second of its pair: ink spreads in from the press. */
  inked?: boolean;
  /** Work it handed on is running: a thin ring turns around it. */
  busy?: boolean;
  /** A number at its corner (what that work added); none for 0 or null. */
  count?: number | null;
  /** Files dragged into the window that it takes: it swells and ripples. */
  catching?: boolean;
  /** Its place in its group: the balls pop in one after another. */
  order?: number;
  ref?: Ref<HTMLButtonElement>;
}

/** The pointer leans the ball toward it by at most this, px. */
const LEAN = 4;
/** How long the old word takes to roll away (the spring's span). */
const ROLL_MS = 560;
/** A press this recent set the ink's origin; a change without one starts at the middle. */
const PRESS_MS = 400;

const keyOf = (face: BallFace) =>
  typeof face === "string" ? face : face.join("/");
interface Shown {
  /** Which showing this is: the same word shown again is another. */
  readonly id: number;
  readonly key: string;
  readonly face: BallFace;
  readonly phase: "in" | "stay" | "out";
}

/**
 * The word on the ball rolls: the old one goes up and out, the new one
 * comes up from below. Under reduced motion it is replaced at once.
 */
function useRoll(face: BallFace, reduced: boolean) {
  const key = keyOf(face);
  const [shown, setShown] = useState<readonly Shown[]>(() => [
    { id: 0, key, face, phase: "stay" },
  ]);
  const root = useRef<HTMLButtonElement | null>(null);
  const showing = shown.find((s) => s.phase !== "out");
  if (showing?.key !== key) {
    const id = (showing?.id ?? 0) + 1;
    setShown((before) => [
      ...(reduced
        ? []
        : before
            .filter((s) => s.phase !== "out")
            .map((s) => ({ ...s, phase: "out" as const }))),
      { id, key, face, phase: reduced ? "stay" : "in" },
    ]);
  }
  useLayoutEffect(() => {
    if (!shown.some((s) => s.phase === "in")) return;
    // The new word is laid out below first, so it has somewhere to rise from.
    void root.current?.offsetWidth;
    setShown((before) =>
      before.map((s) => (s.phase === "in" ? { ...s, phase: "stay" } : s)),
    );
  }, [shown]);
  useEffect(() => {
    if (!shown.some((s) => s.phase === "out")) return;
    const timer = setTimeout(
      () => setShown((before) => before.filter((s) => s.phase !== "out")),
      ROLL_MS,
    );
    return () => clearTimeout(timer);
  }, [shown]);
  return { shown, root };
}

/**
 * The word leaving is drawn from an attribute, so the ball's text and name
 * are only the word it says now.
 */
function Face({ shown }: { shown: Shown }) {
  const out = shown.phase === "out";
  const word = (text: string) =>
    out ? { "data-text": text, children: null } : { children: text };
  if (typeof shown.face === "string")
    return (
      <span
        className="ball-face"
        data-phase={shown.phase}
        aria-hidden={out || undefined}
        {...word(shown.face)}
      />
    );
  return (
    <span
      className="ball-face"
      data-phase={shown.phase}
      data-pair=""
      aria-hidden={out || undefined}
    >
      <span {...word(shown.face[0])} />
      <span {...word(shown.face[1])} />
    </span>
  );
}

/**
 * A floating ball (design core “浮动物件”): a 44 px circle of paper lit from
 * the upper left, floating on three soft shadows. Hovered it lifts and leans
 * toward the pointer, a glint following it; pressed it squashes and springs
 * back; inked, the ink spreads from where it was pressed (from its middle
 * when the change came from the keyboard); given a pair it splits in two.
 * Its group pops in one after another. Every movement is transform,
 * opacity or clip-path; under reduced motion all of it is immediate.
 */
export function Ball({
  face,
  inked = false,
  busy = false,
  count = null,
  catching = false,
  order = 0,
  ref,
  className = "",
  onClick,
  onPointerDown,
  onPointerMove,
  onPointerLeave,
  ...props
}: BallProps) {
  const { reduced } = useMotionPreference();
  const { shown, root } = useRoll(face, reduced);
  const wrap = useRef<HTMLSpanElement>(null);
  const frame = useRef(0);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const pressed = useRef(-Infinity);
  const split = typeof face !== "string";
  // The number shrinking away still shows what it was.
  const lastCount = useRef(0);
  if (count) lastCount.current = count;
  const setRef = (element: HTMLButtonElement | null) => {
    root.current = element;
    if (typeof ref === "function") ref(element);
    else if (ref) ref.current = element;
  };
  const set = (name: string, value: string) =>
    root.current?.style.setProperty(name, value);
  // One reading of the pointer a frame, however often it moves.
  const lean = () => {
    frame.current = 0;
    const at = pointer.current,
      box = wrap.current?.getBoundingClientRect();
    if (!at || !box?.width) return;
    const dx = at.x - (box.left + box.width / 2),
      dy = at.y - (box.top + box.height / 2);
    const far = Math.hypot(dx, dy) / (box.width / 2),
      scale = (LEAN * Math.min(far, 1)) / (far || 1);
    set("--mx", `${((dx / (box.width / 2)) * scale).toFixed(2)}px`);
    set("--my", `${((dy / (box.height / 2)) * scale).toFixed(2)}px`);
    set("--gx", `${(((at.x - box.left) / box.width) * 100).toFixed(1)}%`);
    set("--gy", `${(((at.y - box.top) / box.height) * 100).toFixed(1)}%`);
  };
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  // A change no press made (a shortcut key) spreads from the middle.
  useLayoutEffect(() => {
    if (performance.now() - pressed.current < PRESS_MS) return;
    set("--ink-x", "50%");
    set("--ink-y", "50%");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inked, split]);
  const origin = (event: MouseEvent<HTMLButtonElement>) => {
    pressed.current = performance.now();
    const box = event.currentTarget.getBoundingClientRect();
    // A click from the keyboard has no place: the middle.
    const keyboard = event.detail === 0 || !box.width;
    const x = keyboard ? 50 : ((event.clientX - box.left) / box.width) * 100,
      y = keyboard ? 50 : ((event.clientY - box.top) / box.height) * 100;
    set("--ink-x", `${x.toFixed(1)}%`);
    set("--ink-y", `${y.toFixed(1)}%`);
  };
  const shownCount = count ? count : lastCount.current;
  return (
    <span
      ref={wrap}
      className="ball-wrap"
      data-busy={busy || undefined}
      data-catching={catching || undefined}
      style={{ "--ball-order": order } as CSSProperties}
    >
      <button
        type="button"
        {...props}
        ref={setRef}
        className={`ball ${className}`}
        data-inked={inked && !split ? "" : undefined}
        data-split={split ? "" : undefined}
        onClick={(event) => {
          origin(event);
          onClick?.(event);
        }}
        onPointerDown={(event: PointerEvent<HTMLButtonElement>) => {
          pressed.current = performance.now();
          onPointerDown?.(event);
        }}
        onPointerMove={(event: PointerEvent<HTMLButtonElement>) => {
          onPointerMove?.(event);
          if (event.pointerType !== "mouse" || reduced) return;
          pointer.current = { x: event.clientX, y: event.clientY };
          if (!frame.current) frame.current = requestAnimationFrame(lean);
        }}
        onPointerLeave={(event: PointerEvent<HTMLButtonElement>) => {
          onPointerLeave?.(event);
          cancelAnimationFrame(frame.current);
          frame.current = 0;
          pointer.current = null;
          set("--mx", "0px");
          set("--my", "0px");
        }}
      >
        <span className="ball-ink" />
        <span className="ball-half" />
        <span className="ball-glint" />
        {shown.map((s) => (
          <Face key={s.id} shown={s} />
        ))}
      </button>
      <span className="ball-ripple" aria-hidden="true" />
      <span className="ball-ripple" aria-hidden="true" />
      <svg className="ball-ring" viewBox="0 0 52 52" aria-hidden="true">
        <circle cx="26" cy="26" r="24" />
      </svg>
      <span
        className="ball-count"
        data-on={count ? "" : undefined}
        aria-hidden="true"
      >
        {shownCount ? shownCount.toLocaleString() : null}
      </span>
    </span>
  );
}
