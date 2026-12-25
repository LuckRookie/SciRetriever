/**
 * Keeps a selection begun in `words`, text floating over the page, within
 * them: dragged past their edge the browser would go on in the page below
 * and select all that lies between. The end stays at the words nearest the
 * pointer, which is held until it is let go, so the page does not take the
 * release for its own. For the press that begins it; ends with the release.
 */
export function selectWithin(words: HTMLElement, press: PointerEvent): void {
  const held = new AbortController(),
    { signal } = held;
  let x = press.clientX,
    y = press.clientY;
  const keep = () => {
    const s = getSelection();
    if (!s?.focusNode || !words.contains(s.anchorNode)) return;
    if (words.contains(s.focusNode)) return;
    const box = words.getBoundingClientRect(),
      // The words may be scrolled: only what shows can be pointed at.
      seen = (words.parentElement ?? words).getBoundingClientRect();
    const near = document.caretRangeFromPoint(
      Math.max(box.left + 1, Math.min(box.right - 1, x)),
      Math.max(
        Math.max(box.top, seen.top) + 1,
        Math.min(Math.min(box.bottom, seen.bottom) - 1, y),
      ),
    );
    if (near && words.contains(near.startContainer))
      s.extend(near.startContainer, near.startOffset);
  };
  const end = () => {
    keep();
    held.abort();
  };
  words.setPointerCapture(press.pointerId);
  words.addEventListener(
    "pointermove",
    (event) => {
      x = event.clientX;
      y = event.clientY;
    },
    { signal },
  );
  document.addEventListener("selectionchange", keep, { signal });
  words.addEventListener("pointerup", end, { signal });
  words.addEventListener("pointercancel", end, { signal });
}
