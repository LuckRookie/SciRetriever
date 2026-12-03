import type {
  FullTextBlock,
  FullTextPage,
  ReadingMark,
} from "@sciretriever/contracts";
import type { PdfPageView } from "../../../../reading/contract.js";
import { markdown } from "../../../../reading/markdown.js";
import { originalPdfText } from "../../../../reading/marks.js";

export type FullTextMode = "off" | "pair" | "only";
/** Translation type in page points: it scales with the page like the print does. */
const START_PT = 10,
  TITLE_PT = 14,
  MIN_PT = 6;
/** Gap between a page and its twin, the same as fit zoom leaves for it. */
const GAP = 24;
/** Letters a located run may pass over between two spans: those of skipped short spans. */
const SKIP = 12;

/**
 * The letters and digits of a text, compared alike in the parser's source
 * and the PDF's text layer: a formula keeps its letters ("$J - V$" is the
 * print's "J–V", "$J_{SC}$" its "JSC") without its commands, and Greek
 * letters are left out on both sides (the source writes "\chi", the print
 * "χ"). Captions with inline math are then found on the text layer.
 */
export const words = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\\[a-z]+/gu, "")
    .replace(/[\u0370-\u03ff]/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
/**
 * The spans (as indices) of the longest run whose letters follow one another
 * in the target: each span found after the previous one, at most SKIP letters
 * on; spans under three letters are passed over. Null when the run holds
 * less than 40 % of the target's letters.
 */
export function locatedRun(
  target: string,
  pieces: readonly string[],
): number[] | null {
  let best: number[] = [],
    run: number[] = [],
    covered = 0,
    bestCovered = 0,
    at = 0;
  pieces.forEach((w, i) => {
    if (w.length < 3) return;
    const next = run.length ? target.indexOf(w, at) : -1;
    if (next >= 0 && next - at <= SKIP) {
      run.push(i);
      covered += w.length;
      at = next + w.length;
    } else {
      const start = target.indexOf(w);
      run = start >= 0 ? [i] : [];
      covered = start >= 0 ? w.length : 0;
      at = start >= 0 ? start + w.length : 0;
    }
    if (covered > bestCovered) {
      best = [...run];
      bestCovered = covered;
    }
  });
  return bestCovered < target.length * 0.4 ? null : best;
}
/**
 * Where the text layer prints a block: the longest run of consecutive spans
 * whose letters follow one another in the block's text, as 0–1000 page
 * coordinates. Each span must be found after the previous one, at most a
 * few letters on (short spans and Greek letters are skipped), so a word
 * just below the block that happens to repeat a piece of it (a table's
 * “Dye” under “…of the dyes.”) does not extend the run. Null when that
 * run covers less than 40 % of the block.
 */
function locate(
  block: FullTextBlock,
  view: PdfPageView,
): readonly [number, number, number, number] | null {
  const target = words(block.source);
  if (target.length < 8) return null;
  const spans = [...view.text.querySelectorAll<HTMLElement>("span")].filter(
    (s) => !s.querySelector("span"),
  );
  const run = locatedRun(
    target,
    spans.map((span) => words(span.textContent ?? "")),
  );
  if (!run) return null;
  // The short spans passed over inside the run (a “×”, an exponent) are the block's too.
  const best = spans.slice(run[0], run[run.length - 1]! + 1);
  const page = view.element.getBoundingClientRect();
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const span of best) {
    const r = span.getBoundingClientRect();
    x0 = Math.min(x0, r.left);
    y0 = Math.min(y0, r.top);
    x1 = Math.max(x1, r.right);
    y1 = Math.max(y1, r.bottom);
  }
  const to = (v: number, from: number, size: number) =>
    Math.round(((v - from) / size) * 1000);
  return [
    to(x0, page.left, page.width),
    to(y0, page.top, page.height),
    to(x1, page.left, page.width),
    to(y1, page.top, page.height),
  ];
}
type Region = readonly [number, number, number, number];
/** Whether a block's text and a mark's words overlap: one holds the other's head or tail. */
function shares(source: string, quote: string) {
  if (!source || !quote) return true;
  const k = (t: string) => Math.min(16, t.length);
  return (
    source.includes(quote.slice(0, k(quote))) ||
    source.includes(quote.slice(-k(quote))) ||
    quote.includes(source.slice(0, k(source))) ||
    quote.includes(source.slice(-k(source)))
  );
}
/**
 * The marks drawn on each block of a translated page (ADR 0051: per block,
 * no word alignment), by index of `blocks` (regions in 0–1000 page
 * coordinates). Only a block that holds some of a mark's words is marked:
 * - each line box of the mark ([x, y, w, h] in page points) belongs to one
 *   block: of the blocks its centre lies in (4 ‰ of slack), the one it
 *   covers most, on a tie the one the whole mark covers most;
 * - such a block is kept when its text shares words with the mark's quote,
 *   so a stray box (the space after a heading, saved with older marks)
 *   does not mark the heading. When no block's text agrees (the parser and
 *   the PDF spell a formula apart), the boxes alone decide.
 */
export function marksByBlock(
  blocks: readonly { readonly region: Region; readonly source: string }[],
  marks: readonly ReadingMark[],
  page: { readonly width: number; readonly height: number },
): ReadingMark[][] {
  const out = blocks.map((): ReadingMark[] => []),
    sources = blocks.map((b) => words(b.source));
  for (const m of marks) {
    const boxes = (m.pdf?.rects ?? []).map(
      ([rx, ry, rw, rh]) =>
        [
          (rx * 1000) / page.width,
          (ry * 1000) / page.height,
          ((rx + rw) * 1000) / page.width,
          ((ry + rh) * 1000) / page.height,
        ] as const,
    );
    const holds = (box: Region, [x0, y0, x1, y1]: Region) => {
      const cx = (box[0] + box[2]) / 2,
        cy = (box[1] + box[3]) / 2;
      return cx >= x0 - 4 && cx <= x1 + 4 && cy >= y0 - 4 && cy <= y1 + 4;
    };
    const covers = (box: Region, r: Region) =>
      Math.max(0, Math.min(box[2], r[2]) - Math.max(box[0], r[0])) *
      Math.max(0, Math.min(box[3], r[3]) - Math.max(box[1], r[1]));
    const total = blocks.map(({ region }) =>
      boxes.reduce(
        (sum, b) => sum + (holds(b, region) ? covers(b, region) : 0),
        0,
      ),
    );
    const owners = new Set<number>();
    for (const box of boxes) {
      let best = -1;
      blocks.forEach(({ region }, i) => {
        if (!holds(box, region)) return;
        const here = covers(box, region);
        if (best < 0) best = i;
        else {
          const there = covers(box, blocks[best]!.region);
          if (here > there || (here === there && total[i]! > total[best]!))
            best = i;
        }
      });
      if (best >= 0) owners.add(best);
    }
    const quote = m.kind === "region" ? "" : words(m.quote);
    const agreed = [...owners].filter((i) => shares(sources[i]!, quote));
    for (const i of agreed.length ? agreed : owners) out[i]!.push(m);
  }
  return out;
}
const setSize = (el: HTMLElement, pt: number) => {
  el.style.fontSize = `calc(${pt.toFixed(2)}px * var(--ft-scale, 1))`;
};
/**
 * Where blocks are measured: one block kept in a box of its own off screen,
 * its words and size changed for each translation. Laid out in place, a
 * block takes the whole page with it (its text layer, the copied picture),
 * some 30 ms a step; a new element anywhere costs about as much again. The
 * one kept element costs a fraction of a millisecond a step.
 */
let ruler: HTMLElement | null = null;
const rulerBlock = () => {
  if (!ruler?.isConnected) {
    const host = document.createElement("div");
    host.className = "ft-ruler";
    host.setAttribute("aria-hidden", "true");
    ruler = document.createElement("div");
    ruler.className = "ft-block";
    host.append(ruler);
    document.body.append(host);
  }
  return ruler;
};
/**
 * The largest type, in page points, at which a translation fits its block
 * of `width` × `height` page points, between `min` and `start`. The size is
 * written in page points times the page's scale (`--ft-scale` on the twin),
 * so a page drawn wider or narrower keeps the same lines. A halving search.
 */
function fit(
  html: string,
  type: string,
  width: number,
  height: number,
  start: number,
  min: number,
): Fitted {
  const el = rulerBlock();
  el.dataset.type = type;
  el.style.width = `${width}px`;
  el.style.height = `${height}px`;
  el.innerHTML = html;
  const at = (pt: number) => {
    el.style.fontSize = `${pt}px`;
    return (
      el.scrollHeight <= el.clientHeight + 1 &&
      el.scrollWidth <= el.clientWidth + 1
    );
  };
  if (at(start)) return { pt: start, overflow: false };
  let low = min,
    high = start;
  for (let i = 0; i < 7 && high - low > 0.15; i++) {
    const mid = (low + high) / 2;
    if (at(mid)) low = mid;
    else high = mid;
  }
  return { pt: low, overflow: !at(low) };
}
/** A block's fitted type, in page points: the same at every scale of the page. */
interface Fitted {
  readonly pt: number;
  readonly overflow: boolean;
}

/** A block of a translated page as the context menu reads it (reading-experience 3.5). */
export interface TranslatedBlock {
  readonly page: number;
  readonly leafId: string;
  /** Where the block and its original stand on the page, 0–1000 page coordinates. */
  readonly region: Region;
  /** The original paragraph, as the parser wrote it. */
  readonly source: string;
}
const blockInfo = new WeakMap<Element, TranslatedBlock>();
/** The text a selection may begin in on the PDF: a translated page, or an original's text layer. */
const TEXT = ".ft-twin, .textLayer";
const elementOf = (node: Node) =>
  node instanceof Element ? node : node.parentElement;
/** The translated block an element of the page lies in, if any. */
export function translatedBlock(el: Element | null): {
  element: HTMLElement;
  block: TranslatedBlock;
} | null {
  const element = el?.closest<HTMLElement>(".ft-twin .ft-block[data-leaf-id]");
  const block = element ? blockInfo.get(element) : undefined;
  return element && block ? { element, block } : null;
}
/**
 * The original paragraph's words, for a quotation: the parser's text drawn
 * as the reading copy draws it (formulas by KaTeX), read without the
 * formulas' MathML.
 */
export function sourceText(source: string): string {
  const el = document.createElement("div");
  el.innerHTML = markdown.parseInline(source, { async: false }) as string;
  for (const m of el.querySelectorAll(".katex-mathml")) m.remove();
  return (el.textContent ?? "").replace(/\s+/gu, " ").trim();
}

/** What a mark says in its popover: its note, else its words. */
const said = (m: ReadingMark) => m.note.trim() || `“${m.quote.trim()}”`;
/**
 * The marks on a block of the translated page (reading-experience 3.5,
 * Owner 2026-11-30: “只画色线”): a 3 px bar in each mark's colour just
 * outside the block's left edge, as tall as the block, side by side 2 px
 * apart. A bar opens a popover with these marks' notes; “在原文里看” goes
 * to the mark's place on the original page.
 */
function bars(
  region: Region,
  inside: readonly ReadingMark[],
  onMark: (markId: string) => void,
) {
  const [x0, y0, , y1] = region,
    box = document.createElement("div");
  box.className = "ft-bars";
  Object.assign(box.style, {
    right: `calc(${100 - x0 / 10}% + 2px)`,
    top: `${y0 / 10}%`,
    height: `${(y1 - y0) / 10}%`,
  });
  for (const m of inside) {
    const bar = document.createElement("button");
    bar.type = "button";
    bar.className = "ft-bar";
    bar.dataset.color = m.color;
    bar.dataset.markId = m.mark_id;
    bar.setAttribute("aria-label", `批注：${said(m).slice(0, 60)}`);
    bar.setAttribute("aria-haspopup", "dialog");
    bar.onclick = () => notes(bar, inside, onMark);
    box.append(bar);
  }
  return box;
}
/** The popover of a block's marks, beside the bar pressed; it goes when it closes. */
function notes(
  bar: HTMLElement,
  inside: readonly ReadingMark[],
  onMark: (markId: string) => void,
) {
  document.querySelector(".ft-mark-pop")?.remove();
  const pop = document.createElement("div");
  pop.className = "ui-popover ft-mark-pop";
  pop.popover = "auto";
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", `这段的 ${inside.length} 条批注`);
  for (const m of inside) {
    const item = document.createElement("div");
    item.className = "ft-mark-note";
    item.dataset.color = m.color;
    const text = document.createElement("p");
    text.textContent = said(m);
    if (!m.note.trim()) text.dataset.quote = "";
    const go = document.createElement("button");
    go.type = "button";
    go.className = "ft-mark-go";
    go.textContent = "在原文里看";
    go.onclick = () => {
      pop.hidePopover();
      onMark(m.mark_id);
    };
    item.append(text, go);
    pop.append(item);
  }
  pop.addEventListener("toggle", (event) => {
    if ((event as ToggleEvent).newState === "closed") {
      pop.remove();
      if (document.activeElement === document.body && bar.isConnected)
        bar.focus();
    }
  });
  document.body.append(pop);
  pop.showPopover();
  // Beside the bar: to its left when there is room, else to its right.
  const at = bar.getBoundingClientRect(),
    size = pop.getBoundingClientRect();
  const left =
    at.left - size.width - 8 >= 8 ? at.left - size.width - 8 : at.right + 8;
  pop.style.left = `${Math.min(left, innerWidth - size.width - 8)}px`;
  pop.style.top = `${Math.max(8, Math.min(at.top, innerHeight - size.height - 8))}px`;
  pop.querySelector<HTMLElement>(".ft-mark-go")?.focus();
}
/**
 * The translated page beside each PDF page (ADR 0051): a copy of the page
 * drawing with every translated block covered and written over in place.
 * It lives as long as one PDF mount; Reader feeds it pages, data and marks.
 */
export function createFullTextLayer(
  container: () => HTMLElement | null,
  onMark: (markId: string) => void,
) {
  const views = new Map<number, PdfPageView>(),
    data = new Map<number, FullTextPage>(),
    /** The page data each twin was last laid out from. */
    drawn = new Map<number, FullTextPage | undefined>();
  let marks: readonly ReadingMark[] = [],
    mode: FullTextMode = "off",
    pageWidth = "";
  /*
   * Scrolling draws pages again and again (a page comes into view, is drawn
   * sharp, leaves, comes back). What a page's translation needs is worked
   * out once and kept: each block's place on the text layer, its fitted
   * type (scale-free, in page points), and the blocks themselves while the
   * page's data and the marks are the same. A new drawing of the page only
   * copies its picture. Measuring a block's type lays the page out several
   * times; doing it on every drawing made scrolling stall.
   */
  const built = new Map<
      number,
      { page: FullTextPage; marks: readonly ReadingMark[] }
    >(),
    copied = new Map<number, HTMLCanvasElement>(),
    fitted = new Map<string, Fitted>(),
    located = new Map<string, Region | null>();
  /*
   * Spec 3.5: a selection stays on the translated pages or off them. Where
   * the press falls decides which text can be selected until the next
   * press: the translated blocks, or the original's text layers.
   */
  const pressed = (event: PointerEvent) => {
    const root = container(),
      target = event.target as Element | null;
    if (!root || !target?.closest || !root.contains(target)) return;
    const twin = !!target.closest(".ft-twin");
    if (twin === (root.dataset.selectIn === "twin")) return;
    if (twin) root.dataset.selectIn = "twin";
    else delete root.dataset.selectIn;
  };
  document.addEventListener("pointerdown", pressed, true);
  /*
   * Text that cannot be selected still lies inside a range that passes it:
   * dragged from an original page over its translated page, the browser
   * puts the selection's end past the page (in the spine), the translation
   * inside it. So the end is kept where it may be: on the kind of text the
   * selection began on (translated pages, or text layers), else at the edge
   * of the block of text it began in.
   */
  const keep = () => {
    const root = container(),
      s = getSelection();
    if (mode === "off" || !root || !s?.anchorNode || !s.focusNode) return;
    if (s.isCollapsed) return;
    const from = elementOf(s.anchorNode);
    const own = from && root.contains(from) && from.closest(TEXT);
    if (!own) return;
    const kind = own.classList.contains("ft-twin") ? ".ft-twin" : ".textLayer";
    const to = elementOf(s.focusNode);
    if (to && root.contains(to) && to.closest(kind)) return;
    const start = document.createRange();
    start.setStart(s.anchorNode, s.anchorOffset);
    const forward = start.comparePoint(s.focusNode, s.focusOffset) >= 0;
    // A translated page's text is its blocks; not its count of blocks left out.
    const blocks =
      kind === ".ft-twin"
        ? own.querySelectorAll(".ft-block[data-leaf-id]")
        : null;
    const edge = document.createRange();
    edge.selectNodeContents(
      blocks?.length ? blocks[forward ? blocks.length - 1 : 0]! : own,
    );
    s.setBaseAndExtent(
      s.anchorNode,
      s.anchorOffset,
      forward ? edge.endContainer : edge.startContainer,
      forward ? edge.endOffset : edge.startOffset,
    );
  };
  document.addEventListener("selectionchange", keep);
  // Copied from the original across a page break, the translated page the
  // selection passes stays out (spec 3.5); the menu's “复制” reads the same.
  const onCopy = (event: ClipboardEvent) => {
    const root = container(),
      s = getSelection();
    if (mode === "off" || !root || !event.clipboardData) return;
    if (!s?.rangeCount || s.isCollapsed) return;
    const range = s.getRangeAt(0);
    if (!root.contains(range.startContainer)) return;
    const text = originalPdfText(range);
    if (text === null) return;
    event.clipboardData.setData("text/plain", text);
    event.preventDefault();
  };
  document.addEventListener("copy", onCopy);
  const clear = (view: PdfPageView) => {
    view.element.querySelector(":scope > .ft-twin")?.remove();
    drawn.delete(view.page);
    built.delete(view.page);
    copied.delete(view.page);
  };
  const draw = (n: number) => {
    const view = views.get(n);
    if (!view || !view.element.isConnected) return;
    if (mode === "off") return clear(view);
    // Read before anything is written: no layout forced in between.
    const width = view.element.clientWidth;
    let twin = view.element.querySelector<HTMLElement>(":scope > .ft-twin");
    if (!twin) {
      twin = document.createElement("div");
      twin.className = "ft-twin";
      twin.setAttribute("aria-label", `第 ${n} 页译文`);
      view.element.append(twin);
    }
    const reserved = `${width + GAP}px`;
    if (reserved !== pageWidth) {
      pageWidth = reserved;
      container()?.style.setProperty("--ft-page-width", reserved);
    }
    // The page drawing underneath: figures, formulas and kept text stay
    // visible. Copied once per drawing of the page, not per change here.
    const source =
      view.element.querySelector<HTMLCanvasElement>(":scope > canvas");
    let canvas = twin.querySelector("canvas");
    if (source && source.width && (copied.get(n) !== source || !canvas)) {
      if (!canvas) {
        canvas = document.createElement("canvas");
        twin.prepend(canvas);
      }
      canvas.width = source.width;
      canvas.height = source.height;
      canvas.getContext("2d")?.drawImage(source, 0, 0);
      copied.set(n, source);
    }
    const page = data.get(n);
    twin.dataset.state = page ? "ready" : "pending";
    drawn.set(n, page);
    twin.style.setProperty("--ft-scale", String(width / view.width));
    const before = built.get(n);
    if (page && before?.page === page && before.marks === marks) return;
    for (const el of twin.querySelectorAll(".ft-block, .ft-bars, .ft-unplaced"))
      el.remove();
    if (!page) {
      built.delete(n);
      return;
    }
    built.set(n, { page, marks });
    const unplaced: FullTextBlock[] = [];
    // A mark running on to the next page marks the blocks there too: each
    // page reads the mark's line boxes on that page.
    const pageMarks = marks.flatMap((m): ReadingMark[] => {
      if (!m.pdf) return [];
      if (m.pdf.page === n) return [m];
      const next = m.pdf.continued;
      return next?.page === n && m.kind !== "region"
        ? [{ ...m, pdf: { sha256: m.pdf.sha256, page: n, rects: next.rects } }]
        : [];
    });
    // Every place is read before anything is written, so the text layer is
    // measured once rather than after each block.
    const placed: {
      block: FullTextBlock;
      translation: string;
      region: readonly [number, number, number, number];
    }[] = [];
    for (const block of page.blocks) {
      const translation = block.translation;
      if (!translation) continue;
      const at = `${n}\u0000${block.leaf_id}`;
      if (block.placement !== "region" && !located.has(at))
        located.set(at, locate(block, view));
      const region =
        block.placement === "region" ? block.region : located.get(at)!;
      if (region) placed.push({ block, translation, region });
      else unplaced.push(block);
    }
    const fitting: {
      el: HTMLElement;
      html: string;
      type: string;
      box: readonly [number, number];
      start: number;
      key: string;
    }[] = [];
    const marked = marksByBlock(
      placed.map((p) => ({ region: p.region, source: p.block.source })),
      pageMarks,
      view,
    );
    for (const [index, { block, translation, region }] of placed.entries()) {
      const [x0, y0, x1, y1] = region,
        el = document.createElement("div");
      el.className = "ft-block";
      el.dataset.leafId = block.leaf_id;
      blockInfo.set(el, {
        page: n,
        leafId: block.leaf_id,
        region,
        source: block.source,
      });
      el.dataset.type = block.type;
      el.dataset.role = block.role;
      Object.assign(el.style, {
        left: `${x0 / 10}%`,
        top: `${y0 / 10}%`,
        width: `${(x1 - x0) / 10}%`,
        height: `${(y1 - y0) / 10}%`,
      });
      const html = markdown.parseInline(translation, {
        async: false,
      }) as string;
      el.innerHTML = html;
      el.title = translation;
      const inside = marked[index]!;
      if (inside.length) {
        el.dataset.marks = String(inside.length);
        twin.append(bars(region, inside, onMark));
      }
      twin.append(el);
      const key = [n, block.leaf_id, translation, region.join(",")].join(
        "\u0000",
      );
      const known = fitted.get(key);
      if (known) {
        setSize(el, known.pt);
        if (known.overflow) el.dataset.overflow = "true";
      } else
        fitting.push({
          el,
          html,
          type: block.type,
          box: [
            ((x1 - x0) / 1000) * view.width,
            ((y1 - y0) / 1000) * view.height,
          ],
          start: block.type === "title" ? TITLE_PT : START_PT,
          key,
        });
    }
    const fitAll = () => {
      // All measured in the ruler first, then all written: a size written on
      // the page between two measurements would lay the page out again.
      const sizes = fitting.map((f) =>
        fit(f.html, f.type, f.box[0], f.box[1], f.start, MIN_PT),
      );
      for (const [i, f] of fitting.entries()) {
        const got = sizes[i]!;
        fitted.set(f.key, got);
        if (!f.el.isConnected) continue;
        setSize(f.el, got.pt);
        if (got.overflow) f.el.dataset.overflow = "true";
        else delete f.el.dataset.overflow;
      }
    };
    fitAll();
    // A face still on its way measures with the fallback's widths: fit again
    // once the page's fonts are in.
    if (document.fonts && document.fonts.status !== "loaded")
      void document.fonts.ready.then(() => {
        if (twin?.isConnected && drawn.get(n) === page) fitAll();
      });
    // Region marks keep their box on the translated page.
    for (const m of pageMarks)
      if (m.kind === "region" && m.pdf)
        for (const [rx, ry, rw, rh] of m.pdf.rects) {
          const box = document.createElement("div");
          box.className = "ft-block ft-region-mark";
          box.dataset.color = m.color;
          Object.assign(box.style, {
            left: `${(rx / view.width) * 100}%`,
            top: `${(ry / view.height) * 100}%`,
            width: `${(rw / view.width) * 100}%`,
            height: `${(rh / view.height) * 100}%`,
          });
          twin.append(box);
        }
    if (unplaced.length) {
      const badge = document.createElement("div");
      badge.className = "ft-unplaced";
      badge.textContent = `${unplaced.length} 段未放置`;
      badge.title = unplaced.map((b) => b.translation).join("\n\n");
      twin.append(badge);
    }
  };
  return {
    /** A PDF page was drawn (again): copy it and lay its translation over it. */
    page(view: PdfPageView) {
      views.set(view.page, view);
      // Only drawn pages keep a copy; pages scrolled away let theirs go.
      for (const [n, v] of views)
        if (n !== view.page && !v.element.dataset.rendered) {
          v.element.querySelector(":scope > .ft-twin canvas")?.remove();
          views.delete(n);
        }
      draw(view.page);
    },
    setPages(pages: ReadonlyMap<number, FullTextPage>) {
      data.clear();
      for (const [index, page] of pages) data.set(index + 1, page);
      // Pages come back one by one: only a page whose translation changed is
      // laid out again, not every page drawn so far.
      for (const n of views.keys())
        if (drawn.get(n) !== data.get(n) || !drawn.has(n)) draw(n);
    },
    setMarks(next: readonly ReadingMark[]) {
      marks = next;
      if (mode !== "off") for (const n of views.keys()) draw(n);
    },
    setMode(next: FullTextMode) {
      if (next === mode) return;
      mode = next;
      const root = container();
      if (root) {
        if (next === "off") delete root.dataset.fulltext;
        else root.dataset.fulltext = next;
      }
      for (const n of views.keys()) draw(n);
    },
    destroy() {
      document.removeEventListener("pointerdown", pressed, true);
      document.removeEventListener("selectionchange", keep);
      document.removeEventListener("copy", onCopy);
      for (const view of views.values()) clear(view);
      views.clear();
      data.clear();
      drawn.clear();
      fitted.clear();
      located.clear();
      const root = container();
      if (root) {
        delete root.dataset.fulltext;
        delete root.dataset.selectIn;
      }
    },
  };
}
export type FullTextLayer = ReturnType<typeof createFullTextLayer>;
