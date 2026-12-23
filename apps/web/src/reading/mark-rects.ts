import type { MarkRect } from "@sciretriever/contracts";

/**
 * The range without the white space at its ends. A PDF's text layer prints
 * the space after a heading as its own glyph: a range that starts there
 * would draw a box on the heading's line, which holds none of its words.
 */
function inkRange(range: Range): Range {
  const r = range.cloneRange(),
    root = r.commonAncestorContainer;
  const walker = document.createTreeWalker(
    root.nodeType === Node.TEXT_NODE ? root.parentNode! : root,
    NodeFilter.SHOW_TEXT,
  );
  const texts: Text[] = [];
  for (let t = walker.nextNode(); t; t = walker.nextNode())
    if (r.intersectsNode(t)) texts.push(t as Text);
  const span = (t: Text) =>
    [
      t === r.startContainer ? r.startOffset : 0,
      t === r.endContainer ? r.endOffset : t.data.length,
    ] as const;
  for (const t of texts) {
    const [from, to] = span(t),
      at = t.data.slice(from, to).search(/\S/u);
    if (at < 0) continue;
    r.setStart(t, from + at);
    break;
  }
  for (const t of texts.reverse()) {
    const [from, to] = span(t),
      last = /\S\s*$/u.exec(t.data.slice(from, to));
    if (!last) continue;
    r.setEnd(t, from + last.index + 1);
    break;
  }
  return r;
}
/** Whether the words at a range's start run up or down a page turned by /Rotate. */
function sideways({ startContainer: at }: Range, page: HTMLElement): boolean {
  const turned = Number(
    page.querySelector<HTMLElement>(".textLayer")?.dataset.mainRotation ?? 0,
  );
  const own = parseFloat(
    at.parentElement?.style.getPropertyValue("--rotate") ?? "",
  );
  return !!turned && Math.round((turned + (own || 0)) / 90) % 2 !== 0;
}
/** Merge the browser's per-fragment rectangles into one per line and column, in page units. */
export function lineRects(
  range: Range,
  page: HTMLElement,
  scale: number,
): MarkRect[] {
  const box = page.getBoundingClientRect(),
    ink = inkRange(range),
    // Lines are told apart along the words: x and y change places and back.
    down = sideways(ink, page);
  const raw = [...ink.getClientRects()]
    .filter((r) =>
      down ? r.height > 0.5 && r.width > 3 : r.width > 0.5 && r.height > 3,
    )
    .filter((r) => {
      const x = r.left + r.width / 2,
        y = r.top + r.height / 2;
      return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
    })
    .map((r) => ({
      x: (r.left - box.left) / scale,
      y: (r.top - box.top) / scale,
      w: r.width / scale,
      h: r.height / scale,
    }))
    .map((r) => (down ? { x: r.y, y: r.x, w: r.h, h: r.w } : r))
    .sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: { x: number; y: number; w: number; h: number }[] = [];
  for (const r of raw) {
    const line = lines.find(
      (l) =>
        Math.min(l.y + l.h, r.y + r.h) - Math.max(l.y, r.y) >
          Math.min(l.h, r.h) * 0.5 &&
        r.x <= l.x + l.w + 10 &&
        r.x + r.w >= l.x - 10,
    );
    if (line) {
      const x2 = Math.max(line.x + line.w, r.x + r.w),
        y2 = Math.max(line.y + line.h, r.y + r.h);
      line.x = Math.min(line.x, r.x);
      line.y = Math.min(line.y, r.y);
      line.w = x2 - line.x;
      line.h = y2 - line.y;
    } else lines.push({ ...r });
  }
  return lines
    .slice(0, 400)
    .map((l) =>
      down
        ? ([l.y, l.x - 0.5, l.h, l.w + 1] as const)
        : ([l.x - 0.5, l.y, l.w + 1, l.h] as const),
    );
}
export const reduced = () =>
  document.documentElement.dataset.reducedMotion === "true" ||
  matchMedia("(prefers-reduced-motion: reduce)").matches;
/**
 * Scrolls a mark's rectangle into the desk and answers how far that is. A
 * page not drawn yet has no scale (null): its size is not known, so only to
 * the page.
 */
export function scrollToRect(
  body: HTMLElement,
  page: HTMLElement,
  [x, y, w]: MarkRect,
  scale: number | null,
): number {
  const s = scale ?? 0,
    target = page.offsetTop + y * s - body.clientHeight * 0.3,
    distance = Math.abs(body.scrollTop - target),
    // A page wider than the desk (on its side, enlarged) also moves across.
    at =
      page.getBoundingClientRect().left -
      body.getBoundingClientRect().left +
      x * s,
    seen = scale === null || (at >= 0 && at + w * s <= body.clientWidth);
  body.scrollTo({
    top: target,
    left: body.scrollLeft + (seen ? 0 : at - body.clientWidth * 0.3),
    behavior: reduced() || distance > 6000 ? "auto" : "smooth",
  });
  return distance;
}
