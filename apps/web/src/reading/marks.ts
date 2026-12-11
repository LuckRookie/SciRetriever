import type {
  MarkColor,
  MarkDocumentAnchor,
  MarkPdfAnchor,
  MarkPdfContinuation,
  MarkRect,
  MarkTarget,
  ReadingMark,
} from "@sciretriever/contracts";
import type { PdfPageView } from "./contract.js";
import { recordedPlace, relocate, wantsSearch } from "./mark-relocate.js";
import {
  APPROXIMATE,
  PLACE,
  canon,
  indexText,
  locate,
  rangeOf,
} from "./mark-locate.js";
import { ADDED as TRANSLATED } from "./block-text.js";
import {
  BLOCK_SOURCE_FALLBACK,
  BLOCK_SOURCE_LABELS,
  BLOCK_SOURCE_PAGE_ONLY,
} from "./dom.js";
import { markdown } from "./markdown.js";
import {
  alignedPairs,
  meets,
  pairedWith,
  sourceSpan,
  type AlignedPair,
} from "./aligned.js";

/**
 * Draws a paper's reading marks on the reader engines and turns pointer
 * gestures into drafts (ADR 0046). Framework-neutral: React owns the marks
 * and the toolbars, this layer owns geometry. PDF marks sit in two layers per
 * drawn page, sized in percent of the page so zoom never redraws them; the
 * full text uses CSS highlights, so its DOM is never changed.
 */
export type MarkTool = "select" | "pen" | "region";
export interface SelectionDraft {
  readonly quote: string;
  readonly prefix: string;
  readonly suffix: string;
  readonly pdf: MarkPdfAnchor | null;
  readonly document: MarkDocumentAnchor | null;
  readonly anchor: DOMRect;
  /**
   * Made on an aligned translation (ADR 0076): the mark lies on the
   * original's paired words; it is marked and noted, never quoted or
   * translated from here.
   */
  readonly translated?: boolean;
}
export interface RegionDraft {
  readonly pdf: MarkPdfAnchor;
  readonly anchor: DOMRect;
}
export interface MarkSurfaceEvents {
  hot(id: string | null): void;
  activate(id: string, anchor: DOMRect, viaMarker: boolean): void;
  /** A mark found on another material (9.4): record where, with how close. */
  record?(id: string, target: MarkTarget, similarity: number): void;
  /** Whether a mark belongs to the part shown (9.4 “只在同一部分里找”). */
  samePart?(mark: ReadingMark): boolean;
  /** A PDF note marker hovered (spec 3.5): show its note, or stop (null). */
  peek?(id: string | null, anchor: DOMRect | null): void;
  selection(draft: SelectionDraft | null): void;
  region(draft: RegionDraft): void;
  /** A mark found its place on this material; React saves the second anchor. */
  place(
    id: string,
    anchor: { pdf?: MarkPdfAnchor; document?: MarkDocumentAnchor },
  ): void;
  /** Marks this view shows, and those only approximately placed. */
  placed?(placed: ReadonlySet<string>, approximate: ReadonlySet<string>): void;
}
export interface MarkOnText {
  readonly id: string;
  readonly quote: string;
  readonly start: number;
  readonly end: number;
  readonly holder: HTMLElement | null;
}
export interface MarkSurface {
  setMarks(marks: readonly ReadingMark[]): void;
  setHot(id: string | null): void;
  setTool(tool: MarkTool): void;
  preview(color: MarkColor | null): void;
  reveal(id: string): boolean;
  /** The full-text block a mark starts in (its note goes below it, spec 2.5). */
  blockOf?(id: string): HTMLElement | null;
  /** The mark under the pointer of this event, if any (the context menu's target). */
  markAt(event: MouseEvent): string | null;
  anchorRect(id: string): DOMRect | null;
  clearSelection(): void;
  /**
   * What marks with a full-text place are also looked for by when their
   * saved quote is not found here: the clean words of that place.
   */
  setAlternates?(alternates: ReadonlyMap<string, MarkAlternate>): void;
  /** Where each placed mark sits along the scroll height, 0-1. */
  positions(): { id: string; color: MarkColor; at: number }[];
  /**
   * The highlights on this version (reading-experience 3.3.6): the byte
   * range of the blocks each lies in, and what holds it where it is drawn
   * (a block, or a copy of its words on 概览 and 脉络); null when it is not
   * drawn (its words are not shown).
   */
  onText?(): MarkOnText[];
  /** Copies a region from its drawn page into `target`; false while the page is not drawn. */
  drawThumbnail(id: string, target: HTMLCanvasElement): boolean;
  pdfPage(view: PdfPageView): void;
  documentPainted(): void;
  destroy(): void;
}

const norm = (s: string) => s.replace(/\s+/gu, " ").trim();
/**
 * What the page puts among the author's words that is none of them: a
 * formula's MathML (KaTeX draws its visible HTML beside it), the source
 * control and the doubt mark of a checked segment, margin notes, a
 * translation and what 概览 and 脉络 add. A quote, the words around it and
 * the text a mark is found in all leave these out, in every view.
 */
const NOT_AUTHOR = [
  ".katex-mathml",
  ".reading-block-source",
  ".reading-doubt",
  ".reading-margin-note",
  ".reading-margin-note-below",
  ".rl-pi",
  ".rl-pi-n",
  ".rl-pn",
  ".rl-mu-tr",
  TRANSLATED,
].join(", ");
const notAuthor = (node: Node) =>
  !!(node instanceof Element ? node : node.parentElement)?.closest(NOT_AUTHOR);
/** The author's words of a range: the text nodes it covers, less what the page adds. */
export function authorWords(range: Range): string {
  const root = range.commonAncestorContainer;
  if (root.nodeType === Node.TEXT_NODE)
    return notAuthor(root)
      ? ""
      : (root as Text).data.slice(range.startOffset, range.endOffset);
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      !range.intersectsNode(node) || notAuthor(node)
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT,
  });
  let out = "";
  for (let n = walker.nextNode() as Text | null; n; ) {
    const from = n === range.startContainer ? range.startOffset : 0,
      to = n === range.endContainer ? range.endOffset : n.data.length;
    out += n.data.slice(from, to);
    n = walker.nextNode() as Text | null;
  }
  return out;
}
const UI_WORDS = [
  ...Object.values(BLOCK_SOURCE_LABELS),
  BLOCK_SOURCE_FALLBACK,
  BLOCK_SOURCE_PAGE_ONLY.trim(),
];
/**
 * A quote saved before the page's own words were left out (the source
 * control's “对照 PDF 自带的文字”…) without them. Kept marks are never
 * rewritten; this is only what they are looked for by.
 */
export function withoutUiWords(text: string): string {
  let out = text;
  for (const words of UI_WORDS) out = out.split(words).join(" ");
  return norm(out);
}
/** The author's words of Markdown as the page shows them (a formula once, as drawn). */
export function visibleText(source: string): string {
  const box = document.createElement("div");
  box.innerHTML = markdown.parse(source, { async: false }) as string;
  for (const x of box.querySelectorAll(NOT_AUTHOR)) x.remove();
  return norm(box.textContent ?? "");
}
/**
 * What a mark kept with a full-text place is looked for by when its saved
 * quote is not found (a quote saved with a formula's MathML in it): the
 * same words in the clean text of its place, canonical. Null when they are
 * not there.
 */
export function cleanQuote(quote: string, clean: string): string | null {
  const text = canon(clean),
    words = canon(withoutUiWords(quote)),
    hit = locate(words, text);
  if (!hit || hit.sim < APPROXIMATE) return null;
  // A near match's ends are approximate: its first and last words, found
  // exactly near them, set them.
  const head = words.slice(0, 8),
    tail = words.slice(-8);
  let start = text.indexOf(head, Math.max(0, hit.start - 8));
  if (start < 0 || start > hit.start + 16) start = hit.start;
  let end = text.lastIndexOf(tail, hit.end + 8);
  end =
    end < start || end + tail.length < hit.end - 16
      ? hit.end
      : end + tail.length;
  return text.slice(start, end);
}
/** What a mark is looked for by besides its own saved words. */
export interface MarkAlternate {
  readonly quote: string;
  readonly prefix: string;
  readonly suffix: string;
}
const reduced = () =>
  document.documentElement.dataset.reducedMotion === "true" ||
  matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Where a mark lies on one PDF here: its page, and the next one it may run on to. */
interface Placed {
  readonly page: number;
  readonly rects: readonly MarkRect[];
  readonly sim: number;
  readonly continued?: MarkPdfContinuation;
}
/** The part of `range` inside `root`'s contents; null when they do not meet. */
function within(range: Range, root: Node): Range | null {
  const r = document.createRange();
  r.selectNodeContents(root);
  if (range.compareBoundaryPoints(Range.START_TO_START, r) > 0)
    r.setStart(range.startContainer, range.startOffset);
  if (range.compareBoundaryPoints(Range.END_TO_END, r) < 0)
    r.setEnd(range.endContainer, range.endOffset);
  return r.collapsed ? null : r;
}
/**
 * The words of a range inside one PDF text layer, as a selection reads
 * them: its text, a line break where the layer ends a line (`<br>`).
 */
function layerText(range: Range): string {
  const root = range.commonAncestorContainer;
  if (root.nodeType === Node.TEXT_NODE)
    return (root as Text).data.slice(range.startOffset, range.endOffset);
  const walker = document.createTreeWalker(
    root,
    NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
    {
      acceptNode: (node) =>
        range.intersectsNode(node) &&
        (node.nodeType === Node.TEXT_NODE || node.nodeName === "BR")
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_SKIP,
    },
  );
  let out = "";
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeName === "BR") {
      out += "\n";
      continue;
    }
    const t = n as Text,
      from = t === range.startContainer ? range.startOffset : 0,
      to = t === range.endContainer ? range.endOffset : t.data.length;
    out += t.data.slice(from, to);
  }
  return out;
}
/**
 * What a selection begun on an original PDF page copies when it passes a
 * translated page (spec 3.5, 对照): the original's text layers' parts of
 * it, page after page; the translated page between them is no part of it.
 * Null for any other selection, which copies as the browser has it.
 */
export function originalPdfText(range: Range): string | null {
  const start = (
    range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement
  )?.closest(".reading-pdf-page .textLayer");
  const pages = start?.closest(".reading-pdf-pages");
  if (!start || !pages) return null;
  if (
    ![...pages.querySelectorAll(".ft-twin")].some((t) =>
      range.intersectsNode(t),
    )
  )
    return null;
  return [...pages.querySelectorAll(".textLayer")]
    .flatMap((layer) => {
      const part = range.intersectsNode(layer) ? within(range, layer) : null;
      return part ? [layerText(part)] : [];
    })
    .join("\n");
}
/** Two pages' text as one, and where the second begins. */
function joinIndex(
  a: ReturnType<typeof indexText>,
  b: ReturnType<typeof indexText>,
) {
  return {
    text: a.text + b.text,
    nodes: [...a.nodes, ...b.nodes],
    offsets: [...a.offsets, ...b.offsets],
    split: a.text.length,
  };
}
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
/** Merge the browser's per-fragment rectangles into one per line and column, in page units. */
function lineRects(range: Range, page: HTMLElement, scale: number): MarkRect[] {
  const box = page.getBoundingClientRect();
  const raw = [...inkRange(range).getClientRects()]
    .filter((r) => r.width > 0.5 && r.height > 3)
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
    .map((l) => [l.x - 0.5, l.y, l.w + 1, l.h] as const);
}
/**
 * The text around a selection, skipping `skip`: a translation shown beside
 * the original is no part of what the author wrote around a quote.
 */
function contextSkipping(range: Range, root: Node, skip: string) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest(skip)
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT,
  });
  let before = "",
    after = "";
  for (let n = walker.nextNode() as Text | null; n; ) {
    const text = n.data;
    if (n === range.startContainer) before += text.slice(0, range.startOffset);
    else if (range.comparePoint(n, text.length) < 0) before += text;
    if (n === range.endContainer) after += text.slice(range.endOffset);
    else if (range.comparePoint(n, 0) > 0) after += text;
    n = walker.nextNode() as Text | null;
  }
  return {
    prefix: norm(before).slice(-80),
    suffix: norm(after).slice(0, 80),
  };
}
function context(range: Range, root: Node) {
  return contextSkipping(range, root, NOT_AUTHOR);
}
/** Pointer moves are read once per frame; selection and clicks after the press settles. */
function pointerTracking(
  body: HTMLElement,
  handlers: {
    move(event: PointerEvent): void;
    up(event: PointerEvent, moved: boolean): void;
    down?(event: PointerEvent): void;
  },
) {
  let frame = 0,
    last: PointerEvent | null = null,
    down: { x: number; y: number } | null = null;
  const move = (event: PointerEvent) => {
    last = event;
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (last) handlers.move(last);
      });
  };
  const press = (event: PointerEvent) => {
    down = { x: event.clientX, y: event.clientY };
    handlers.down?.(event);
  };
  const release = (event: PointerEvent) => {
    const moved =
      !!down && Math.hypot(event.clientX - down.x, event.clientY - down.y) > 4;
    down = null;
    setTimeout(() => handlers.up(event, moved), 0);
  };
  body.addEventListener("pointermove", move, { passive: true });
  body.addEventListener("pointerdown", press);
  body.addEventListener("pointerup", release);
  return () => {
    cancelAnimationFrame(frame);
    body.removeEventListener("pointermove", move);
    body.removeEventListener("pointerdown", press);
    body.removeEventListener("pointerup", release);
  };
}

export function createPdfMarkSurface(
  body: HTMLElement,
  sha256: string,
  events: MarkSurfaceEvents,
): MarkSurface {
  let peekTimer: ReturnType<typeof setTimeout> | undefined,
    peekShown = false,
    peekShownAt = -Infinity;
  let marks: readonly ReadingMark[] = [],
    hot: string | null = null,
    tool: MarkTool = "select",
    draft: SelectionDraft | null = null,
    pendingFlash: string | null = null;
  const pages = new Map<number, PdfPageView>();
  const tried = new Set<string>();
  let alternates: ReadonlyMap<string, MarkAlternate> = new Map();
  /**
   * Where each mark is on this PDF (user organization 9.4): its own anchor;
   * else the place recorded for this file; else where this session found
   * it. Marks of another file found nowhere here are not drawn.
   */
  const found = new Map<string, Placed>();
  const anchorOf = (m: ReadingMark): Placed | null => {
    if (m.pdf?.sha256 === sha256)
      return {
        page: m.pdf.page,
        rects: m.pdf.rects,
        sim: 1,
        ...(m.pdf.continued ? { continued: m.pdf.continued } : {}),
      };
    const recorded = recordedPlace(m, { kind: "pdf", sha256 });
    if (recorded && "pdf" in recorded.target)
      return {
        page: recorded.target.pdf.page,
        rects: recorded.target.pdf.rects,
        sim: recorded.similarity,
        ...(recorded.target.pdf.continued
          ? { continued: recorded.target.pdf.continued }
          : {}),
      };
    return found.get(m.mark_id) ?? null;
  };
  const pdfOf = (m: ReadingMark) => anchorOf(m)!;
  const onPage = (m: ReadingMark) => !!anchorOf(m);
  /** A mark's line boxes page by page: its page, and the next one it runs on to. */
  const partsOf = (m: ReadingMark): MarkPdfContinuation[] => {
    const a = anchorOf(m);
    if (!a) return [];
    return a.continued
      ? [{ page: a.page, rects: a.rects }, a.continued]
      : [{ page: a.page, rects: a.rects }];
  };
  const rectsOn = (m: ReadingMark, n: number) =>
    partsOf(m).find((part) => part.page === n)?.rects ?? null;
  const layers = (view: PdfPageView) => {
    let under = view.element.querySelector<HTMLElement>(":scope > .mark-under"),
      over = view.element.querySelector<HTMLElement>(":scope > .mark-over");
    if (!under) {
      under = document.createElement("div");
      under.className = "mark-under";
      view.element.append(under);
    }
    if (!over) {
      over = document.createElement("div");
      over.className = "mark-over";
      view.element.append(over);
    }
    return { under, over };
  };
  const box = (view: PdfPageView, [x, y, w, h]: MarkRect) => ({
    left: `${(x / view.width) * 100}%`,
    top: `${(y / view.height) * 100}%`,
    width: `${(w / view.width) * 100}%`,
    height: `${(h / view.height) * 100}%`,
  });
  const scaleOf = (view: PdfPageView) =>
    view.element.clientWidth / view.width || 1;
  const draw = (n: number, sweep?: string) => {
    const view = pages.get(n);
    if (!view || !view.element.isConnected) return;
    const { under, over } = layers(view);
    under.replaceChildren();
    over.replaceChildren();
    let note = 0;
    for (const m of marks) {
      const here = onPage(m) ? rectsOn(m, n) : null;
      if (!here) continue;
      // The note's dot and a region stand on the mark's first page only.
      const own = pdfOf(m).page === n,
        first = here[0]!;
      if (m.kind === "region") {
        if (!own) continue;
        const region = document.createElement("div");
        region.className = "mark-region";
        region.dataset.color = m.color;
        region.dataset.id = m.mark_id;
        if (m.mark_id === hot) region.dataset.hot = "";
        Object.assign(region.style, box(view, first));
        over.append(region);
      } else
        here.forEach((rect, i) => {
          const hl = document.createElement("div");
          hl.className = "mark-highlight";
          // Found on this file only approximately (9.4, 5.3): a dashed line.
          if (pdfOf(m).sim < PLACE) hl.dataset.near = "";
          hl.dataset.color = m.color;
          hl.dataset.id = m.mark_id;
          if (m.mark_id === hot) hl.dataset.hot = "";
          if (m.mark_id === sweep && !reduced()) {
            hl.dataset.sweep = "";
            hl.style.animationDelay = `${i * 45}ms`;
          }
          Object.assign(hl.style, box(view, rect));
          under.append(hl);
        });
      if (own && m.note.trim()) {
        const marker = document.createElement("button");
        marker.type = "button";
        marker.className = "mark-note";
        marker.dataset.color = m.color;
        marker.dataset.id = m.mark_id;
        marker.dataset.side =
          first[0] + first[2] / 2 < view.width / 2 ? "left" : "right";
        marker.textContent = String(++note);
        marker.setAttribute("aria-label", `打开笔记 ${note}`);
        if (m.mark_id === hot) marker.dataset.hot = "";
        marker.style.top = `${(first[1] / view.height) * 100}%`;
        // Spec 3.5: resting on the dot shows the note too, with the hint's
        // timing (design core): 500 ms, at once right after another.
        marker.onpointerenter = () => {
          clearTimeout(peekTimer);
          const show = () => {
            peekShown = true;
            events.peek?.(m.mark_id, marker.getBoundingClientRect());
          };
          if (performance.now() - peekShownAt < 1000) show();
          else peekTimer = setTimeout(show, 500);
        };
        marker.onpointerleave = () => {
          clearTimeout(peekTimer);
          if (peekShown) peekShownAt = performance.now();
          peekShown = false;
          events.peek?.(null, null);
        };
        over.append(marker);
      }
    }
    if (
      pendingFlash &&
      marks.some(
        (m) => m.mark_id === pendingFlash && onPage(m) && pdfOf(m).page === n,
      )
    ) {
      const id = pendingFlash;
      pendingFlash = null;
      flash(id);
    }
  };
  /** Marks made on the full text try to find their words on each drawn page. */
  const placeMissing = (view: PdfPageView) => {
    const key = (m: ReadingMark) => `${m.mark_id}:${view.page}`;
    // Marks made on the full text, and (9.4) highlights of another PDF of
    // this part not yet found here: looked for on each drawn page, once a
    // session, never on opening the whole file.
    const missing = marks.filter(
      (m) =>
        !tried.has(key(m)) &&
        !found.has(m.mark_id) &&
        // A full-text mark of a part that cannot be told is not looked for.
        ((!m.pdf && m.kind === "highlight" && (events.samePart?.(m) ?? true)) ||
          (!!m.pdf &&
            wantsSearch(
              m,
              { kind: "pdf", sha256 },
              events.samePart?.(m) ?? true,
            ))),
    );
    if (!missing.length) return;
    const index = indexText(view.text);
    /** The text of this page with its neighbour's, for words across the break. */
    const pairs = [view.page - 1, view.page + 1]
      .map((k) => pages.get(k))
      .filter((v): v is PdfPageView => !!v && v.element.isConnected)
      .map((other) => {
        const [a, b] = other.page < view.page ? [other, view] : [view, other];
        return { a, b, index: joinIndex(indexText(a.text), indexText(b.text)) };
      });
    /** The best place of `m` in `text`, by its own words and those it is also looked for by. */
    const search = (m: ReadingMark, text: string) => {
      if (m.pdf) {
        const hit = relocate(m, text);
        return hit
          ? { start: hit.start, end: hit.end, sim: hit.similarity }
          : null;
      }
      // The saved quote; else without the page's own words; else the
      // clean words of its full-text place (a formula once, as drawn).
      const alternate = alternates.get(m.mark_id);
      let hit: ReturnType<typeof locate> = null;
      for (const look of [
        { quote: m.quote, prefix: m.quote_prefix, suffix: m.quote_suffix },
        {
          quote: withoutUiWords(m.quote),
          prefix: withoutUiWords(m.quote_prefix),
          suffix: withoutUiWords(m.quote_suffix),
        },
        ...(alternate ? [alternate] : []),
      ]) {
        const at = locate(canon(look.quote), text, {
          prefix: look.prefix,
          suffix: look.suffix,
        });
        if (at && (!hit || at.sim > hit.sim)) hit = at;
        if (hit && hit.sim >= PLACE) break;
      }
      return hit && hit.sim >= PLACE ? hit : null;
    };
    /** Where a hit lies, page by page: this page alone, or two pages across the break. */
    const placeOf = (
      m: ReadingMark,
    ): { anchor: MarkPdfAnchor; sim: number } | null => {
      const alone = search(m, index.text);
      if (alone && alone.sim >= PLACE) {
        const range = rangeOf(index, alone.start, alone.end),
          rects = range ? lineRects(range, view.element, scaleOf(view)) : [];
        if (rects.length)
          return {
            anchor: { sha256, page: view.page, rects },
            sim: alone.sim,
          };
      }
      let best: { anchor: MarkPdfAnchor; sim: number } | null = null;
      for (const pair of pairs) {
        const pairKey = `${m.mark_id}:${pair.a.page}+${pair.b.page}`;
        if (tried.has(pairKey)) continue;
        tried.add(pairKey);
        const hit = search(m, pair.index.text);
        const cut = pair.index.split;
        if (!hit || hit.start >= cut || hit.end <= cut) continue;
        if (best && hit.sim <= best.sim) continue;
        const first = rangeOf(pair.index, hit.start, cut),
          second = rangeOf(pair.index, cut, hit.end);
        const rects = first
            ? lineRects(first, pair.a.element, scaleOf(pair.a))
            : [],
          more = second
            ? lineRects(second, pair.b.element, scaleOf(pair.b))
            : [];
        if (!rects.length || !more.length) continue;
        best = {
          anchor: {
            sha256,
            page: pair.a.page,
            rects,
            continued: { page: pair.b.page, rects: more },
          },
          sim: hit.sim,
        };
      }
      if (best) return best;
      // Approximately on this page alone (9.4: a dashed line).
      if (alone) {
        const range = rangeOf(index, alone.start, alone.end),
          rects = range ? lineRects(range, view.element, scaleOf(view)) : [];
        if (rects.length)
          return { anchor: { sha256, page: view.page, rects }, sim: alone.sim };
      }
      return null;
    };
    let drew = false;
    for (const m of missing) {
      tried.add(key(m));
      const at = placeOf(m);
      if (!at) continue;
      const { anchor, sim } = at;
      if (!m.pdf) {
        events.place(m.mark_id, { pdf: anchor });
        continue;
      }
      found.set(m.mark_id, {
        page: anchor.page,
        rects: anchor.rects,
        sim,
        ...(anchor.continued ? { continued: anchor.continued } : {}),
      });
      drew = true;
      // Recorded once (9.4): the next opening reads it, not looking again.
      events.record?.(m.mark_id, { pdf: anchor }, sim);
    }
    if (drew) {
      for (const n of new Set(
        missing.flatMap((m) => partsOf(m).map((part) => part.page)),
      ))
        draw(n);
      draw(view.page);
      report();
    }
  };
  const report = () =>
    events.placed?.(
      new Set(marks.filter(onPage).map((m) => m.mark_id)),
      new Set(
        marks
          .filter((m) => onPage(m) && anchorOf(m)!.sim < PLACE)
          .map((m) => m.mark_id),
      ),
    );
  const hitTest = (event: PointerEvent | MouseEvent): string | null => {
    const target = event.target as Element | null;
    const marker = target?.closest<HTMLElement>(".mark-note");
    if (marker) return marker.dataset.id ?? null;
    const page = target?.closest<HTMLElement>(".reading-pdf-page");
    if (!page) return null;
    const n = Number(page.dataset.pdfPage),
      view = pages.get(n);
    if (!view) return null;
    const r = page.getBoundingClientRect(),
      s = scaleOf(view),
      x = (event.clientX - r.left) / s,
      y = (event.clientY - r.top) / s;
    let found: string | null = null;
    for (const m of marks) {
      const here = onPage(m) ? rectsOn(m, n) : null;
      if (!here) continue;
      if (
        here.some(
          ([rx, ry, rw, rh]) =>
            x >= rx - 1 && x <= rx + rw + 1 && y >= ry - 1 && y <= ry + rh + 1,
        )
      ) {
        found = m.mark_id;
        if (m.kind === "highlight") break;
      }
    }
    return found;
  };
  const setHot = (id: string | null) => {
    if (id === hot) return;
    for (const el of body.querySelectorAll<HTMLElement>("[data-hot]"))
      delete el.dataset.hot;
    hot = id;
    if (id)
      for (const el of body.querySelectorAll<HTMLElement>(
        `[data-id="${CSS.escape(id)}"]`,
      ))
        el.dataset.hot = "";
  };
  const readSelection = (): SelectionDraft | null => {
    const selection = getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount)
      return null;
    const range = selection.getRangeAt(0);
    return (
      draftOf(range, range.getClientRects()[0], false) ?? translatedDraft(range)
    );
  };
  /**
   * A selection on the translated page (ADR 0076 §5, reading-experience
   * 3.5): every block it touches aligned. The mark is the original from the
   * first to the last chunk paired with the selected ones, drafted as a
   * selection of those words on the original page.
   */
  const translatedDraft = (range: Range): SelectionDraft | null => {
    const of = (n: Node) =>
      n.nodeType === 1 ? (n as Element) : n.parentElement;
    if (
      !of(range.startContainer)?.closest(".ft-twin") ||
      !of(range.endContainer)?.closest(".ft-twin")
    )
      return null;
    const blocks = [
      ...body.querySelectorAll(".ft-twin .ft-block[data-leaf-id]"),
    ].filter((b) => range.intersectsNode(b));
    const pairs: AlignedPair[] = [];
    for (const block of blocks) {
      const own = alignedPairs(block);
      if (!own) return null;
      pairs.push(...own);
    }
    const span = sourceSpan(pairs, range);
    return span ? draftOf(span, range.getClientRects()[0], true) : null;
  };
  /** The draft of a range on the original's text layers. */
  const draftOf = (
    range: Range,
    first: DOMRect | undefined,
    translated: boolean,
  ): SelectionDraft | null => {
    const start = (
      range.startContainer.nodeType === 1
        ? range.startContainer
        : range.startContainer.parentElement
    ) as Element | null;
    const layer = start?.closest<HTMLElement>(".textLayer"),
      page = layer?.closest<HTMLElement>(".reading-pdf-page");
    if (!layer || !page || !body.contains(page)) return null;
    const n = Number(page.dataset.pdfPage),
      view = pages.get(n);
    const own = view ? within(range, layer) : null;
    if (!view || !own) return null;
    const rects = lineRects(own, page, scaleOf(view));
    if (!rects.length || !first) return null;
    // Run on to the next page (a paragraph across the page break): the
    // part there is the mark's continuation; a third page is not kept.
    const next = pages.get(n + 1),
      nextLayer = next?.element.querySelector<HTMLElement>(".textLayer"),
      onward = nextLayer ? within(range, nextLayer) : null,
      more =
        onward && next ? lineRects(onward, next.element, scaleOf(next)) : [];
    // The words are the text layers' only, as the boxes are: a range from
    // one page to the next also passes what lies between the two layers in
    // the page, the translated page beside it among them (spec 3.5).
    const quote = norm(
      [own, ...(more.length && onward ? [onward] : [])]
        .map(layerText)
        .join("\n"),
    ).slice(0, 4000);
    if (!quote) return null;
    return {
      quote,
      ...context(range, layer),
      pdf: {
        sha256,
        page: n,
        rects,
        ...(more.length ? { continued: { page: n + 1, rects: more } } : {}),
      },
      document: null,
      anchor: first,
      ...(translated ? { translated: true } : {}),
    };
  };
  let marquee: {
    page: HTMLElement;
    view: PdfPageView;
    x: number;
    y: number;
    el: HTMLElement;
    pointer: number;
  } | null = null;
  const stopTracking = pointerTracking(body, {
    down(event) {
      if (event.button !== 0) return;
      const page = (event.target as Element).closest<HTMLElement>(
        ".reading-pdf-page",
      );
      // The translated page beside or over it makes no marks (spec 3.5).
      if (!page || (event.target as Element).closest(".mark-note, .ft-twin"))
        return;
      if (!(tool === "region" || event.altKey)) return;
      const view = pages.get(Number(page.dataset.pdfPage));
      if (!view) return;
      event.preventDefault();
      getSelection()?.removeAllRanges();
      const r = page.getBoundingClientRect(),
        el = document.createElement("div");
      el.className = "mark-marquee";
      el.innerHTML = "<b></b>";
      layers(view).over.append(el);
      marquee = {
        page,
        view,
        x: event.clientX - r.left,
        y: event.clientY - r.top,
        el,
        pointer: event.pointerId,
      };
      page.setPointerCapture?.(event.pointerId);
    },
    move(event) {
      if (marquee) {
        const r = marquee.page.getBoundingClientRect(),
          x = Math.max(0, Math.min(r.width, event.clientX - r.left)),
          y = Math.max(0, Math.min(r.height, event.clientY - r.top));
        const left = Math.min(x, marquee.x),
          top = Math.min(y, marquee.y),
          w = Math.abs(x - marquee.x),
          h = Math.abs(y - marquee.y),
          s = scaleOf(marquee.view);
        Object.assign(marquee.el.style, {
          left: `${left}px`,
          top: `${top}px`,
          width: `${w}px`,
          height: `${h}px`,
        });
        marquee.el.firstElementChild!.textContent = `第 ${marquee.view.page} 页 · ${Math.round(w / s)} × ${Math.round(h / s)} pt`;
        return;
      }
      if (event.buttons) return;
      const id = hitTest(event);
      if (id !== hot) {
        setHot(id);
        events.hot(id);
      }
    },
    up(event, moved) {
      if (marquee) {
        const m = marquee;
        marquee = null;
        m.page.releasePointerCapture?.(m.pointer);
        const el = m.el.getBoundingClientRect(),
          r = m.page.getBoundingClientRect(),
          s = scaleOf(m.view);
        m.el.remove();
        if (el.width < 10 || el.height < 10) return;
        events.region({
          pdf: {
            sha256,
            page: m.view.page,
            rects: [
              [
                (el.left - r.left) / s,
                (el.top - r.top) / s,
                el.width / s,
                el.height / s,
              ],
            ],
          },
          anchor: el,
        });
        return;
      }
      draft = readSelection();
      if (draft) {
        events.selection(draft);
        return;
      }
      events.selection(null);
      if (moved) return;
      const id = hitTest(event);
      if (id) {
        const viaMarker = !!(event.target as Element).closest(".mark-note");
        events.activate(
          id,
          anchorRect(id) ?? new DOMRect(event.clientX, event.clientY, 0, 0),
          viaMarker,
        );
      }
    },
  });
  const keyup = (event: KeyboardEvent) => {
    if (event.shiftKey && event.key.startsWith("Arrow")) {
      draft = readSelection();
      events.selection(draft);
    }
  };
  body.addEventListener("keyup", keyup);
  const anchorRect = (id: string): DOMRect | null => {
    const m = marks.find((x) => x.mark_id === id);
    if (!m || !onPage(m)) return null;
    const page = body.querySelector<HTMLElement>(
        `.reading-pdf-page[data-pdf-page="${pdfOf(m).page}"]`,
      ),
      view = pages.get(pdfOf(m).page);
    if (!page || !view) return null;
    const r = page.getBoundingClientRect(),
      s = scaleOf(view),
      [x, y, w, h] = pdfOf(m).rects[0]!;
    return new DOMRect(r.left + x * s, r.top + y * s, w * s, h * s);
  };
  const flash = (id: string) => {
    const m = marks.find((x) => x.mark_id === id);
    if (!m) return;
    for (const part of partsOf(m)) {
      const view = pages.get(part.page);
      if (!view) continue;
      const { over } = layers(view);
      for (const rect of part.rects) {
        const f = document.createElement("div");
        f.className = "mark-flash";
        f.dataset.color = m.color;
        Object.assign(f.style, box(view, rect));
        over.append(f);
        setTimeout(() => f.remove(), 1000);
      }
    }
  };
  let previewing: HTMLElement[] = [];
  return {
    setMarks(next) {
      marks = next;
      for (const n of pages.keys()) draw(n);
      for (const view of pages.values()) placeMissing(view);
      report();
    },
    setAlternates(next) {
      alternates = next;
      // What was not found before is looked for again by these words.
      for (const id of next.keys())
        for (const n of pages.keys()) tried.delete(`${id}:${n}`);
      for (const view of pages.values()) placeMissing(view);
    },
    setHot,
    setTool(next) {
      tool = next;
      body.dataset.markTool = next;
    },
    preview(color) {
      for (const el of previewing) el.remove();
      previewing = [];
      body.classList.toggle("marks-previewing", !!color);
      if (!color || !draft?.pdf) return;
      const pdf = draft.pdf;
      previewing = [
        { page: pdf.page, rects: pdf.rects },
        ...(pdf.continued ? [pdf.continued] : []),
      ].flatMap((part) => {
        const view = pages.get(part.page);
        if (!view) return [];
        const { under } = layers(view);
        return part.rects.map((rect) => {
          const el = document.createElement("div");
          el.className = "mark-highlight";
          el.dataset.color = color;
          el.dataset.preview = "";
          Object.assign(el.style, box(view, rect));
          under.append(el);
          return el;
        });
      });
    },
    markAt: (event) => hitTest(event),
    reveal(id) {
      const m = marks.find((x) => x.mark_id === id);
      if (!m || !onPage(m)) return false;
      const page = body.querySelector<HTMLElement>(
        `.reading-pdf-page[data-pdf-page="${pdfOf(m).page}"]`,
      );
      if (!page) return false;
      const s =
        page.clientWidth /
        (pages.get(pdfOf(m).page)?.width ?? page.clientWidth);
      const target =
        page.offsetTop + pdfOf(m).rects[0]![1] * s - body.clientHeight * 0.3;
      const distance = Math.abs(body.scrollTop - target);
      body.scrollTo({
        top: target,
        behavior: reduced() || distance > 6000 ? "auto" : "smooth",
      });
      if (pages.has(pdfOf(m).page))
        setTimeout(
          () => flash(id),
          reduced() ? 0 : Math.min(450, 120 + distance / 6),
        );
      else pendingFlash = id;
      return true;
    },
    anchorRect,
    clearSelection() {
      draft = null;
      getSelection()?.removeAllRanges();
    },
    positions() {
      const total = Math.max(1, body.scrollHeight);
      return marks.filter(onPage).flatMap((m) => {
        const page = body.querySelector<HTMLElement>(
          `.reading-pdf-page[data-pdf-page="${pdfOf(m).page}"]`,
        );
        if (!page) return [];
        const width = pages.get(pdfOf(m).page)?.width;
        const s = width ? page.clientWidth / width : 1;
        return [
          {
            id: m.mark_id,
            color: m.color,
            at: (page.offsetTop + pdfOf(m).rects[0]![1] * s) / total,
          },
        ];
      });
    },
    drawThumbnail(id, target) {
      const m = marks.find((x) => x.mark_id === id);
      const view = m && onPage(m) ? pages.get(pdfOf(m).page) : undefined;
      const canvas = view?.element.querySelector("canvas");
      if (!m || !view || !canvas?.width) return false;
      const [x, y, w, h] = pdfOf(m).rects[0]!,
        k = canvas.width / view.width,
        fit = Math.min(1, 640 / (w * k));
      target.width = Math.max(1, Math.round(w * k * fit));
      target.height = Math.max(1, Math.round(h * k * fit));
      target
        .getContext("2d")
        ?.drawImage(
          canvas,
          x * k,
          y * k,
          w * k,
          h * k,
          0,
          0,
          target.width,
          target.height,
        );
      return true;
    },
    pdfPage(view) {
      pages.set(view.page, view);
      draw(view.page);
      placeMissing(view);
    },
    documentPainted() {},
    destroy() {
      stopTracking();
      body.removeEventListener("keyup", keyup);
      body.classList.remove("marks-previewing");
      delete body.dataset.markTool;
      for (const el of body.querySelectorAll(".mark-under, .mark-over"))
        el.remove();
    },
  };
}

/**
 * What holds the author's words with their place in the full text: a block
 * of the text, or a copy of its words on 概览 and 脉络 (a quote line, an
 * opened paragraph, a paragraph set as it is) carrying its block's range
 * (reading-experience 3.3.6). Only those on screen are marked.
 */
const HOLDER = "section[data-byte-start], [data-copy][data-byte-start]";
/** What a reading puts beside a block's words that is no word of either side. */
const TRANSLATED_SIGNS =
  ".reading-untranslated, .reading-translation-marks, .reading-block-source, .reading-doubt, .reading-margin-note, .reading-margin-note-below";
const COLORS: readonly MarkColor[] = [
  "yellow",
  "blue",
  "green",
  "red",
  "purple",
];
export function createDocumentMarkSurface(
  body: HTMLElement,
  documentVersionId: string,
  events: MarkSurfaceEvents,
): MarkSurface {
  let marks: readonly ReadingMark[] = [],
    hot: string | null = null,
    draft: SelectionDraft | null = null;
  const ranges = new Map<string, Range>(),
    approximate = new Set<string>(),
    persisted = new Set<string>();
  /** Each mark's words in an aligned translation (ADR 0076). */
  const paired = new Map<string, Range[]>();
  // Searches that found nothing in the text loaded so far (9.4, once a session).
  const missed = new Set<string>();
  const registry =
    typeof CSS !== "undefined" && "highlights" in CSS ? CSS.highlights : null;
  // What shows: not what is hidden, nor kept out of sight with its lines
  // (a reading layer's text while another shows, content-visibility).
  const sections = () =>
    [...body.querySelectorAll<HTMLElement>(HOLDER)].filter(
      (el) => el.checkVisibility() && el.getClientRects().length > 0,
    );
  const indexed = new WeakMap<
    HTMLElement,
    { content: string; index: ReturnType<typeof indexText> }
  >();
  const skip = (node: Text) => notAuthor(node);
  let alternates: ReadonlyMap<string, MarkAlternate> = new Map();
  /**
   * The highlights this surface painted. The registry is the document's, so a
   * surface going away removes only its own: a newer surface's marks stay.
   */
  const painted = new Map<string, Highlight>();
  const paintHighlights = () => {
    if (!registry) return;
    for (const c of COLORS) {
      registry.delete(`mark-${c}`);
      registry.delete(`mark-near-${c}`);
    }
    registry.delete("mark-hot");
    const groups = new Map<string, Range[]>();
    for (const m of marks) {
      const range = ranges.get(m.mark_id);
      if (!range) continue;
      const name = `${approximate.has(m.mark_id) ? "mark-near" : "mark"}-${m.color}`;
      groups.set(name, [
        ...(groups.get(name) ?? []),
        range,
        ...(paired.get(m.mark_id) ?? []),
      ]);
    }
    for (const [name, list] of groups) {
      const highlight = new Highlight(...list);
      registry.set(name, highlight);
      painted.set(name, highlight);
    }
    const h = hot && ranges.get(hot);
    if (h) {
      const highlight = new Highlight(h, ...(paired.get(hot!) ?? []));
      highlight.priority = 1;
      registry.set("mark-hot", highlight);
      painted.set("mark-hot", highlight);
    }
  };
  /** Find every mark in the loaded text; marks from the PDF save their place once found. */
  /**
   * ADR 0076, reading-experience 3.4.1: the translation chunks paired with
   * the original chunks a mark's words cover, in the blocks it spans.
   */
  const onTranslation = (range: Range): Range[] => {
    const el = (n: Node) =>
      n.nodeType === 1 ? (n as Element) : n.parentElement;
    const last = el(range.endContainer)?.closest(HOLDER);
    let block: Element | null | undefined = el(range.startContainer)?.closest(
      HOLDER,
    );
    const out: Range[] = [];
    for (let i = 0; block && i < 64; i++) {
      const pairs = alignedPairs(block);
      if (pairs) out.push(...pairedWith(pairs, (s) => meets(s, range)));
      if (block === last) break;
      block = block.nextElementSibling;
    }
    return out;
  };
  const place = () => {
    ranges.clear();
    approximate.clear();
    paired.clear();
    const all = sections();
    if (!all.length) {
      paintHighlights();
      return;
    }
    const spans = all.map((el) => {
      // Index a section again only when its text changed (an image replacing
      // its placeholder); painted sections otherwise keep their text nodes.
      // The reading layers put elements around a section's words without
      // changing them; they say so with a revision.
      const content = `${el.dataset.textRevision ?? ""}\u0000${el.textContent ?? ""}`,
        cached = indexed.get(el);
      if (cached?.content === content) return { el, index: cached.index };
      const index = indexText(el, skip);
      indexed.set(el, { content, index });
      return { el, index };
    });
    const searchIn = (list: typeof spans) => {
      let text = "";
      const at: { span: (typeof spans)[number]; offset: number }[] = [];
      for (const span of list) {
        at.push({ span, offset: text.length });
        text += span.index.text;
      }
      return { text, at };
    };
    const here = { kind: "document" as const, version: documentVersionId };
    for (const m of marks) {
      if (m.kind !== "highlight") continue;
      let candidates = spans;
      // User organization 9.4: on another text version, the place recorded
      // for this one first; else a search (in this part only), once for the
      // text loaded so far, recorded when found.
      const recorded =
        m.document && m.document.document_version_id !== documentVersionId
          ? recordedPlace(m, here)
          : null;
      const searching =
        !!m.document &&
        !recorded &&
        m.document.document_version_id !== documentVersionId;
      if (searching) {
        if (!wantsSearch(m, here, events.samePart?.(m) ?? true)) continue;
        const attempt = `${m.mark_id}:${spans.length}`;
        if (missed.has(attempt)) continue;
        missed.add(attempt);
      }
      const span =
        recorded && "document" in recorded.target
          ? recorded.target.document
          : m.document?.document_version_id === documentVersionId
            ? m.document
            : null;
      if (span) {
        const a = span.start_utf8,
          b = span.end_utf8;
        candidates = spans.filter(
          (s) =>
            Number(s.el.dataset.byteEnd) > a &&
            Number(s.el.dataset.byteStart) < b,
        );
      } else if (m.pdf) {
        const near = spans.filter(
          (s) => Math.abs(Number(s.el.dataset.page ?? NaN) - m.pdf!.page) <= 1,
        );
        if (near.length) candidates = near;
      }
      // The saved quote; else without the page's own words a quote saved
      // before they were left out may hold; else the clean words of its
      // place (3.3.6: a formula once, as drawn).
      const alternate = alternates.get(m.mark_id);
      const looks = [
        { quote: m.quote, prefix: m.quote_prefix, suffix: m.quote_suffix },
        {
          quote: withoutUiWords(m.quote),
          prefix: withoutUiWords(m.quote_prefix),
          suffix: withoutUiWords(m.quote_suffix),
        },
        ...(alternate ? [alternate] : []),
      ];
      const tryIn = (list: typeof spans) => {
        if (!list.length) return null;
        const joined = searchIn(list);
        let best: {
          hit: NonNullable<ReturnType<typeof locate>>;
          joined: typeof joined;
        } | null = null;
        for (const look of looks) {
          const hit = locate(canon(look.quote), joined.text, {
            prefix: look.prefix,
            suffix: look.suffix,
          });
          if (hit && (!best || hit.sim > best.hit.sim)) best = { hit, joined };
          if (best && best.hit.sim >= PLACE) break;
        }
        return best;
      };
      let found = tryIn(candidates);
      if ((!found || found.hit.sim < APPROXIMATE) && candidates !== spans)
        found = tryIn(spans);
      if (!found || found.hit.sim < APPROXIMATE) continue;
      const { hit, joined } = found;
      const locateIn = (pos: number) => {
        let k = joined.at.length - 1;
        while (k > 0 && joined.at[k]!.offset > pos) k--;
        return { span: joined.at[k]!.span, local: pos - joined.at[k]!.offset };
      };
      const a = locateIn(hit.start),
        b = locateIn(hit.end - 1);
      const sa = a.span.index,
        sb = b.span.index;
      const range = document.createRange();
      range.setStart(sa.nodes[a.local]!, sa.offsets[a.local]!);
      range.setEnd(sb.nodes[b.local]!, sb.offsets[b.local]! + 1);
      ranges.set(m.mark_id, range);
      const there = onTranslation(range);
      if (there.length) paired.set(m.mark_id, there);
      if (searching) {
        missed.delete(`${m.mark_id}:${spans.length}`);
        if (!persisted.has(m.mark_id)) {
          persisted.add(m.mark_id);
          events.record?.(
            m.mark_id,
            {
              document: {
                document_version_id: documentVersionId,
                start_utf8: Number(a.span.el.dataset.byteStart),
                end_utf8: Number(b.span.el.dataset.byteEnd),
              },
            },
            Math.round(hit.sim * 1000) / 1000,
          );
        }
      }
      if (hit.sim < PLACE) approximate.add(m.mark_id);
      else if (!m.document && !persisted.has(m.mark_id)) {
        persisted.add(m.mark_id);
        events.place(m.mark_id, {
          document: {
            document_version_id: documentVersionId,
            start_utf8: Number(a.span.el.dataset.byteStart),
            end_utf8: Number(b.span.el.dataset.byteEnd),
          },
        });
      }
    }
    paintHighlights();
    events.placed?.(new Set(ranges.keys()), new Set(approximate));
  };
  /** The pointer is over a mark when it is inside one of the mark's line boxes. */
  const hitTest = (event: PointerEvent | MouseEvent): string | null => {
    for (const [id, range] of ranges)
      for (const one of [range, ...(paired.get(id) ?? [])])
        for (const r of one.getClientRects())
          if (
            event.clientX >= r.left &&
            event.clientX <= r.right &&
            event.clientY >= r.top &&
            event.clientY <= r.bottom
          )
            return id;
    return null;
  };
  /** Where a mark shows: its words, else (the translation reading) its paired translation. */
  const shownRange = (id: string): Range | null => {
    const range = ranges.get(id);
    if (range?.getClientRects().length) return range;
    return (
      paired.get(id)?.find((r) => r.getClientRects().length > 0) ??
      range ??
      null
    );
  };
  /**
   * A selection on an aligned translation (ADR 0076 §5, reading-experience
   * 3.4.1): every block it touches aligned, and only the translation's
   * words in it. The mark is the original from the first to the last chunk
   * paired with the selected ones, drafted as a selection of those words.
   */
  const translatedDraft = (
    range: Range,
    article: HTMLElement,
  ): SelectionDraft | null => {
    const el = (n: Node) =>
      n.nodeType === 1 ? (n as Element) : n.parentElement;
    const first = el(range.startContainer)?.closest<HTMLElement>(HOLDER),
      last = el(range.endContainer)?.closest<HTMLElement>(HOLDER);
    if (!first || !last || first.closest(".rl-leaf, [data-copy]")) return null;
    // Only the translation's words are selected: no word of the original
    // that shows, and nothing of a block without its alignment.
    const root = range.commonAncestorContainer;
    const walker = document.createTreeWalker(
      root.nodeType === Node.TEXT_NODE ? root.parentNode! : root,
      NodeFilter.SHOW_TEXT,
    );
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!range.intersectsNode(n) || !(n as Text).data.trim()) continue;
      const parent = n.parentElement;
      if (!parent || parent.closest(`${TRANSLATED_SIGNS}, .katex-mathml`))
        continue;
      if (parent.closest(".reading-translation")) continue;
      if (parent.getClientRects().length) return null;
    }
    const pairs: AlignedPair[] = [];
    let block: Element | null = first;
    for (let i = 0; block && i < 64; i++) {
      const box = block.querySelector(":scope > .reading-translation");
      if (box && range.intersectsNode(box)) {
        const own = alignedPairs(block);
        if (!own) return null;
        pairs.push(...own);
      }
      if (block === last) break;
      block = block.nextElementSibling;
    }
    const span = sourceSpan(pairs, range);
    const anchor = range.getClientRects()[0];
    if (!span || !anchor) return null;
    const from = el(span.startContainer)?.closest<HTMLElement>(HOLDER),
      to = el(span.endContainer)?.closest<HTMLElement>(HOLDER);
    const quote = norm(authorWords(span)).slice(0, 4000);
    if (!from || !to || !quote) return null;
    return {
      quote,
      ...context(span, article),
      pdf: null,
      document: {
        document_version_id: documentVersionId,
        start_utf8: Number(from.dataset.byteStart),
        end_utf8: Math.max(
          Number(to.dataset.byteEnd),
          Number(from.dataset.byteStart) + 1,
        ),
      },
      anchor,
      translated: true,
    };
  };
  const readSelection = (): SelectionDraft | null => {
    const selection = getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount)
      return null;
    const range = selection.getRangeAt(0);
    const el = (n: Node) =>
      n.nodeType === 1 ? (n as Element) : n.parentElement;
    const first = el(range.startContainer)?.closest<HTMLElement>(HOLDER),
      last = el(range.endContainer)?.closest<HTMLElement>(HOLDER);
    const quote = norm(authorWords(range)).slice(0, 4000);
    const anchor = range.getClientRects()[0];
    // Only the translation selected leaves no author's words: drafted below.
    if (!first || !last || !body.contains(first) || !anchor) return null;
    // A copy on 概览 or 脉络 is its own context; the full text its article.
    const article =
      first.closest(".rl-leaf") && first === last
        ? first
        : (first.closest<HTMLElement>("article") ?? body);
    const reading =
      first.closest<HTMLElement>("[data-text-mode]")?.dataset.textMode;
    // Reading-experience 3.4.1: marks lie on the original only. On the
    // translation a selection marks the original's paired words where the
    // translation is aligned (ADR 0076); else it is only copied.
    if (
      reading === "translation" ||
      [...article.querySelectorAll(`${TRANSLATED}, .rl-mu-tr`)].some((el) =>
        range.intersectsNode(el),
      )
    )
      return translatedDraft(range, article);
    if (!quote) return null;
    return {
      quote,
      ...context(range, article),
      pdf: null,
      document: {
        document_version_id: documentVersionId,
        start_utf8: Number(first.dataset.byteStart),
        end_utf8: Math.max(
          Number(last.dataset.byteEnd),
          Number(first.dataset.byteStart) + 1,
        ),
      },
      anchor,
    };
  };
  const setHot = (id: string | null) => {
    if (id === hot) return;
    hot = id;
    paintHighlights();
  };
  const stopTracking = pointerTracking(body, {
    move(event) {
      if (event.buttons) return;
      const id = hitTest(event);
      if (id !== hot) {
        setHot(id);
        events.hot(id);
      }
    },
    up(event, moved) {
      draft = readSelection();
      if (draft) {
        events.selection(draft);
        return;
      }
      events.selection(null);
      if (moved) return;
      const id = hitTest(event);
      if (id)
        events.activate(
          id,
          shownRange(id)?.getClientRects()[0] ??
            new DOMRect(event.clientX, event.clientY, 0, 0),
          false,
        );
    },
  });
  const keyup = (event: KeyboardEvent) => {
    if (event.shiftKey && event.key.startsWith("Arrow")) {
      draft = readSelection();
      events.selection(draft);
    }
  };
  body.addEventListener("keyup", keyup);
  return {
    setMarks(next) {
      marks = next;
      place();
    },
    setAlternates(next) {
      alternates = next;
      place();
    },
    setHot,
    setTool() {},
    preview(color) {
      if (!registry) return;
      registry.delete("mark-preview");
      for (const c of COLORS) registry.delete(`mark-preview-${c}`);
      body.classList.toggle("marks-previewing", !!color);
      const selection = getSelection();
      if (!color || !selection?.rangeCount) return;
      const highlight = new Highlight(selection.getRangeAt(0).cloneRange());
      highlight.priority = 2;
      registry.set(`mark-preview-${color}`, highlight);
      painted.set(`mark-preview-${color}`, highlight);
    },
    blockOf: (id) => {
      const node = ranges.get(id)?.startContainer;
      const el = node instanceof Element ? node : node?.parentElement;
      return el?.closest<HTMLElement>(HOLDER) ?? null;
    },
    markAt: (event) => hitTest(event),
    reveal(id) {
      // Hidden by the translation reading (spec 9): its paired translation
      // where aligned, else the caller shows the original first.
      const range = shownRange(id);
      if (!range || !range.getClientRects().length) return false;
      const r = range.getBoundingClientRect(),
        top = body.getBoundingClientRect().top;
      body.scrollBy({
        top: r.top - top - body.clientHeight * 0.3,
        behavior: reduced() ? "auto" : "smooth",
      });
      if (registry) {
        const flash = new Highlight(range);
        flash.priority = 3;
        registry.set("mark-flash", flash);
        painted.set("mark-flash", flash);
        setTimeout(() => {
          if (registry.get("mark-flash") === flash)
            registry.delete("mark-flash");
        }, 900);
      }
      return true;
    },
    anchorRect(id) {
      return shownRange(id)?.getClientRects()[0] ?? null;
    },
    clearSelection() {
      draft = null;
      getSelection()?.removeAllRanges();
    },
    positions() {
      return [];
    },
    onText() {
      return marks.flatMap((m) => {
        if (
          m.kind !== "highlight" ||
          m.document?.document_version_id !== documentVersionId
        )
          return [];
        const node = ranges.get(m.mark_id)?.startContainer;
        const el = node instanceof Element ? node : node?.parentElement;
        return [
          {
            id: m.mark_id,
            quote: m.quote,
            start: m.document.start_utf8,
            end: m.document.end_utf8,
            holder: el?.closest<HTMLElement>(HOLDER) ?? null,
          },
        ];
      });
    },
    drawThumbnail() {
      return false;
    },
    pdfPage() {},
    documentPainted() {
      place();
    },
    destroy() {
      stopTracking();
      body.removeEventListener("keyup", keyup);
      body.classList.remove("marks-previewing");
      if (registry)
        for (const [name, highlight] of painted)
          if (registry.get(name) === highlight) registry.delete(name);
      painted.clear();
    },
  };
}
