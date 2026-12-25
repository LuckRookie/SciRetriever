/** Whether text is selected in `el`, wholly or partly. */
function selectionIn(el: Element): boolean {
  const selection = getSelection();
  return (
    !!selection?.rangeCount &&
    !selection.isCollapsed &&
    selection.getRangeAt(0).intersectsNode(el)
  );
}

/**
 * Settles once no text is selected in `el`, at once when none is: what is
 * put in its place then takes no selection away. A press that lets the
 * selection go ends first, so nothing moves under the pointer.
 */
export function selectionLeft(el: Element, signal: AbortSignal): Promise<void> {
  if (!selectionIn(el)) return Promise.resolve();
  return new Promise((done) => {
    const watching = new AbortController();
    let pressed = false;
    const look = () => {
      if (!signal.aborted && (pressed || selectionIn(el))) return;
      watching.abort();
      done();
    };
    const on = (type: string, run: () => void) =>
      document.addEventListener(type, run, {
        capture: true,
        signal: watching.signal,
      });
    const released = () => {
      pressed = false;
      // The browser lets a selection go after the button is up.
      setTimeout(look);
    };
    on("pointerdown", () => (pressed = true));
    on("pointerup", released);
    on("pointercancel", released);
    on("selectionchange", look);
    signal.addEventListener("abort", look, { signal: watching.signal });
  });
}

/**
 * `put` on elements as text may be put in their place: those without
 * selected text now and together, any other by itself once it is let go.
 */
export function whenUnselected<E extends Element>(
  signal: AbortSignal,
  put: (elements: readonly E[]) => void,
): (elements: readonly E[]) => void {
  const waiting = new Set<E>();
  return (elements) => {
    const free = elements.filter((el) => !waiting.has(el) && !selectionIn(el));
    for (const el of elements) {
      if (waiting.has(el) || free.includes(el)) continue;
      waiting.add(el);
      void selectionLeft(el, signal).then(() => {
        waiting.delete(el);
        if (!signal.aborted) put([el]);
      });
    }
    put(free);
  };
}
