/** How far back the pace is measured. */
const SPAN_MS = 150;
/** Scrolled by this much of the window within the span: too fast to read. */
const FAST = 0.5;
/** Still for this long, the reader has stopped. */
const STILL_MS = 90;

/**
 * Whether the pages are scrolled past faster than they can be read. What a
 * page passing by would need (its layout, its picture, its type) is not
 * begun: the page stopped at would wait behind all of them. `slower` is
 * called once the pages can be read again.
 */
export function watchScrollPace(
  container: () => HTMLElement | null,
  slower: () => void,
) {
  let moves: { at: number; top: number }[] = [],
    timer: ReturnType<typeof setTimeout> | null = null;
  const recent = () => {
    const from = performance.now() - SPAN_MS;
    return (moves = moves.filter((m) => m.at >= from));
  };
  const fast = () => {
    const now = performance.now(),
      list = recent(),
      last = list.at(-1);
    // One move alone is a jump to a place, not a passing by.
    if (!last || list.length < 3 || now - last.at > STILL_MS) return false;
    return Math.abs(last.top - list[0]!.top) > innerHeight * FAST;
  };
  const check = () => {
    timer = null;
    if (fast()) timer = setTimeout(check, 30);
    else slower();
  };
  const scrolled = (event: Event) => {
    const area = event.target,
      root = container();
    if (!(area instanceof Element) || !root || !area.contains(root)) return;
    recent().push({ at: performance.now(), top: area.scrollTop });
  };
  document.addEventListener("scroll", scrolled, {
    capture: true,
    passive: true,
  });
  return {
    /** True while too fast to read; `slower` then follows. */
    fast() {
      const is = fast();
      if (is) timer ??= setTimeout(check, 30);
      return is;
    },
    stop() {
      document.removeEventListener("scroll", scrolled, { capture: true });
      if (timer) clearTimeout(timer);
    },
  };
}
