import type {
  PDFDocumentProxy,
  PDFPageProxy,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import type {
  LibraryPaper,
  PageBox,
  PdfLinkServices,
  ReferenceEntry,
} from "./contract.js";

/**
 * Links on the original PDF page (reading-experience 3.5 “链接”): the
 * file's own link annotations, laid over the page as transparent areas.
 * A link to a place in the file previews that place's block as a picture of
 * the page and jumps there; a web link shows its address and opens in a new
 * tab. The areas take no pointer: words under them select as ever, and only
 * a click that did not move opens a link.
 */

/** A link of a page: where it is (0–1000 page coordinates) and what it opens. */
export type PdfLink =
  | { readonly kind: "internal"; readonly box: PageBox; readonly dest: unknown }
  | { readonly kind: "external"; readonly box: PageBox; readonly url: string };
/** Spec 3.5: only these are links; `file:`, `javascript:` and others are page. */
export function webLink(url: unknown): string | null {
  if (typeof url !== "string" || !url.trim()) return null;
  try {
    const parsed = new URL(url.trim());
    return ["http:", "https:", "mailto:"].includes(parsed.protocol)
      ? parsed.href
      : null;
  } catch {
    return null;
  }
}
/** The DOI a doi.org address names, if it is one. */
export function doiOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (!/^(dx\.)?doi\.org$/iu.test(parsed.hostname)) return null;
    const doi = decodeURIComponent(parsed.pathname.slice(1));
    return /^10\.\d{4,9}\/\S+$/u.test(doi) ? doi : null;
  } catch {
    return null;
  }
}
interface AnnotationData {
  readonly subtype?: string;
  readonly rect?: readonly number[];
  readonly url?: string;
  readonly unsafeUrl?: string;
  readonly dest?: unknown;
}
/** A page's link annotations, as links (pdf.js `getAnnotations`). */
export async function pageLinks(page: PDFPageProxy): Promise<PdfLink[]> {
  const base = page.getViewport({ scale: 1 });
  const all = (await page.getAnnotations({
    intent: "display",
  })) as AnnotationData[];
  const out: PdfLink[] = [];
  for (const a of all) {
    if (a.subtype !== "Link" || !a.rect || a.rect.length !== 4) continue;
    const [x1, y1] = base.convertToViewportPoint(a.rect[0]!, a.rect[1]!) as [
        number,
        number,
      ],
      [x2, y2] = base.convertToViewportPoint(a.rect[2]!, a.rect[3]!) as [
        number,
        number,
      ];
    const to = (v: number, size: number) =>
      Math.max(0, Math.min(1000, (v / size) * 1000));
    const box: PageBox = [
      to(Math.min(x1, x2), base.width),
      to(Math.min(y1, y2), base.height),
      to(Math.max(x1, x2), base.width),
      to(Math.max(y1, y2), base.height),
    ];
    if (box[2] - box[0] < 0.5 || box[3] - box[1] < 0.5) continue;
    const url = webLink(a.url ?? a.unsafeUrl);
    if (url) out.push({ kind: "external", box, url });
    else if (a.dest && !(a.url ?? a.unsafeUrl))
      out.push({ kind: "internal", box, dest: a.dest });
  }
  return out;
}
/** Where a destination points: its one-based page and point (0–1000). */
export async function resolveDest(
  pdf: PDFDocumentProxy,
  dest: unknown,
): Promise<{ page: number; x: number; y: number } | null> {
  const explicit = (
    typeof dest === "string" ? await pdf.getDestination(dest) : dest
  ) as unknown[] | null;
  if (!Array.isArray(explicit) || !explicit.length) return null;
  const ref = explicit[0];
  let index: number;
  try {
    index =
      typeof ref === "number"
        ? ref
        : await pdf.getPageIndex(ref as Parameters<typeof pdf.getPageIndex>[0]);
  } catch {
    return null;
  }
  if (!(index >= 0 && index < pdf.numPages)) return null;
  const page = await pdf.getPage(index + 1),
    view = page.getViewport({ scale: 1 });
  const kind = (explicit[1] as { name?: string } | undefined)?.name ?? "Fit";
  const num = (v: unknown) => (typeof v === "number" ? v : null);
  // [ref, /XYZ left top zoom], [/FitH top], [/FitBH top], [/FitR l b r t].
  const left =
      kind === "XYZ" || kind === "FitV" || kind === "FitBV" || kind === "FitR"
        ? num(explicit[2])
        : null,
    top =
      kind === "XYZ"
        ? num(explicit[3])
        : kind === "FitH" || kind === "FitBH"
          ? num(explicit[2])
          : kind === "FitR"
            ? num(explicit[5])
            : null;
  const [vx, vy] = view.convertToViewportPoint(
    left ?? 0,
    top ?? (view.viewBox[3] as number),
  ) as [number, number];
  const clamp = (v: number) => Math.max(0, Math.min(1000, v));
  return {
    page: index + 1,
    x: left === null ? 0 : clamp((vx / view.width) * 1000),
    y: top === null ? 0 : clamp((vy / view.height) * 1000),
  };
}

/** A target without a block of its own: a strip of the page from the point. */
const strip = (x: number, y: number): PageBox => [
  Math.min(x, 500) > 80 ? Math.min(x, 500) - 20 : 60,
  Math.max(0, y - 10),
  940,
  Math.min(1000, y + 250),
];
const HOVER_MS = 300,
  LEAVE_MS = 200,
  PREVIEW_WIDTH = 480;

/** Every live link layer, for the context menu's “what is under the point”. */
const layers = new Set<{
  linkAt(x: number, y: number): HTMLAnchorElement | null;
}>();
/** The link under a point of the reading area, for the context menu (spec 1.8.2). */
export function pdfLinkAt(x: number, y: number): HTMLAnchorElement | null {
  for (const layer of layers) {
    const found = layer.linkAt(x, y);
    if (found) return found;
  }
  return null;
}

export interface PdfLinkOptions {
  readonly body: HTMLElement;
  readonly pdf: () => PDFDocumentProxy | null;
  readonly services: () => PdfLinkServices | undefined;
  /** Before a jump: the place is recorded (spec 4.4). */
  readonly beforeJump: () => void;
  /** Puts a region of a page on the reading line with the line left of it. */
  readonly show: (page: number, region: PageBox) => void;
  readonly notify: (message: string) => void;
}
/**
 * The PDF's links for one mount: each drawn page gets its layer; the
 * pointer over the pages is read for the link under it.
 */
export function createPdfLinks(options: PdfLinkOptions) {
  const { body } = options;
  const known = new Map<number, Promise<PdfLink[]>>(),
    links = new WeakMap<HTMLAnchorElement, PdfLink>();
  /** A drawn page's links, laid over it once their annotations are read. */
  const page = (n: number, element: HTMLElement, proxy: PDFPageProxy) => {
    let found = known.get(n);
    if (!found) {
      found = pageLinks(proxy).catch(() => []);
      known.set(n, found);
    }
    void found.then((list) => {
      if (!element.isConnected) return;
      element.querySelector(":scope > .pdf-links")?.remove();
      if (!list.length) return;
      const layer = document.createElement("div");
      layer.className = "pdf-links";
      for (const link of list) {
        const a = document.createElement("a");
        a.className = "pdf-link";
        a.dataset.link = link.kind;
        a.tabIndex = -1;
        if (link.kind === "external") {
          a.href = link.url;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
        } else {
          a.href = "#";
          // The context menu's internal link: “跳到此处”.
          a.setAttribute("data-reading-fragment", "");
        }
        const [x0, y0, x1, y1] = link.box;
        Object.assign(a.style, {
          left: `${x0 / 10}%`,
          top: `${y0 / 10}%`,
          width: `${(x1 - x0) / 10}%`,
          height: `${(y1 - y0) / 10}%`,
        });
        a.addEventListener("click", (event) => {
          event.preventDefault();
          void activate(a);
        });
        links.set(a, link);
        layer.append(a);
      }
      element.append(layer);
    });
  };
  /** The tools that mark take the pointer: links do not answer (spec 3.5). */
  const marking = () => {
    const tool = body.dataset.markTool;
    return tool === "pen" || tool === "region";
  };
  /** The link drawn under a point of an original page (not its translation). */
  const linkAt = (x: number, y: number): HTMLAnchorElement | null => {
    if (!body.isConnected || marking()) return null;
    for (const a of body.querySelectorAll<HTMLAnchorElement>(
      ".reading-pdf-page > .pdf-links > .pdf-link",
    )) {
      const r = a.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        // Over the translated page laid over the original: no link.
        const top = document.elementFromPoint(x, y);
        if (top?.closest(".ft-twin")) return null;
        return a;
      }
    }
    return null;
  };
  const registered = { linkAt };
  layers.add(registered);

  /** Goes to a link's place: its block on the reading line, the line left of it. */
  const jump = async (link: PdfLink & { kind: "internal" }) => {
    const pdf = options.pdf();
    if (!pdf) return;
    const at = await resolveDest(pdf, link.dest);
    if (!at) {
      options.notify("这个链接在 PDF 里没有可定位的位置。");
      return;
    }
    const block = await options
      .services()
      ?.blockAt(at.page, at.x, at.y)
      .catch(() => null);
    options.beforeJump();
    options.show(at.page, block?.region ?? strip(at.x, at.y));
  };
  const activate = async (a: HTMLAnchorElement) => {
    const link = links.get(a);
    if (!link) return;
    hide(true);
    if (link.kind === "internal") return jump(link);
    if (link.url.startsWith("mailto:")) {
      // The system's mail program takes it.
      const mail = document.createElement("a");
      mail.href = link.url;
      mail.click();
      return;
    }
    window.open(link.url, "_blank", "noopener,noreferrer");
  };

  // --- The preview (spec 3.5): after 300 ms over a link; 200 ms after leaving.
  let hovered: HTMLAnchorElement | null = null,
    preview: HTMLElement | null = null,
    previewFor: HTMLAnchorElement | null = null,
    showTimer: ReturnType<typeof setTimeout> | undefined,
    hideTimer: ReturnType<typeof setTimeout> | undefined,
    revision = 0;
  const hide = (now = false) => {
    clearTimeout(showTimer);
    clearTimeout(hideTimer);
    const go = () => {
      revision++;
      preview?.remove();
      preview = null;
      previewFor = null;
    };
    if (now) go();
    else hideTimer = setTimeout(go, LEAVE_MS);
  };
  const place = (box: HTMLElement, at: DOMRect) => {
    const size = box.getBoundingClientRect();
    let top = at.bottom + 6;
    if (top + size.height > innerHeight - 8)
      top = Math.max(8, at.top - size.height - 6);
    const left = Math.max(8, Math.min(at.left, innerWidth - size.width - 8));
    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
  };
  /** The block at a link's target, drawn as the page draws it. */
  const picture = async (
    pdf: PDFDocumentProxy,
    n: number,
    region: PageBox,
  ): Promise<HTMLCanvasElement> => {
    const p = await pdf.getPage(n),
      base = p.getViewport({ scale: 1 });
    const [x0, y0, x1, y1] = region,
      w = ((x1 - x0) / 1000) * base.width,
      h = ((y1 - y0) / 1000) * base.height;
    const scale = Math.min(2, PREVIEW_WIDTH / Math.max(1, w)),
      ratio = Math.min(devicePixelRatio || 1, 2);
    const viewport = p.getViewport({
      scale: scale * ratio,
      offsetX: -((x0 / 1000) * base.width) * scale * ratio,
      offsetY: -((y0 / 1000) * base.height) * scale * ratio,
    });
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.ceil(w * scale * ratio));
    canvas.height = Math.max(1, Math.ceil(h * scale * ratio));
    canvas.style.width = `${Math.ceil(w * scale)}px`;
    canvas.style.height = `${Math.ceil(h * scale)}px`;
    await p.render({ canvas, viewport }).promise;
    return canvas;
  };
  /** A text button of a preview's line. */
  const lineButton = (
    label: string,
    press: (button: HTMLButtonElement) => void,
  ) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.onclick = () => press(button);
    return button;
  };
  /** A line's part that opens a paper in the library: “打开”. */
  const opener = (part: HTMLElement, open: () => void) =>
    part.append(
      lineButton("打开", () => {
        hide(true);
        open();
      }),
    );
  /**
   * A reference entry's part of its line (spec 3.5): in the library
   * “打开”; else with a DOI “加入文献库”, added in one step; without one
   * “去‘指定文献’核对”.
   */
  const entryLine = (
    line: HTMLElement,
    entry: ReferenceEntry,
    paper: LibraryPaper | null,
  ) => {
    line.querySelector(".pdf-link-paper")?.remove();
    const services = options.services();
    if (!services) return;
    const part = document.createElement("span");
    part.className = "pdf-link-paper";
    if (!entry.doi)
      part.append(
        lineButton("去‘指定文献’核对", () => {
          hide(true);
          services.check(entry);
        }),
      );
    else if (paper?.state === "collected" && paper.open)
      opener(part, paper.open);
    else if (paper)
      part.append(
        lineButton("加入文献库", (add) => {
          add.disabled = true;
          add.textContent = "正在加入…";
          // Withdrawn from the prompt: the line offers it again.
          const undone = () => {
            if (line.isConnected)
              entryLine(line, entry, { state: "absent", open: null });
          };
          services.add(entry, undone).then(
            (open) => {
              if (!line.isConnected) return;
              line.querySelector(".pdf-link-paper")?.remove();
              const done = document.createElement("span");
              done.className = "pdf-link-paper";
              opener(done, open);
              line.append(done);
            },
            () => {
              // The reason is in the prompt; the button can be pressed again.
              add.disabled = false;
              add.textContent = "加入文献库";
            },
          );
        }),
      );
    else return;
    line.append(part);
  };
  const show = async (a: HTMLAnchorElement) => {
    const link = links.get(a),
      pdf = options.pdf();
    if (!link || !pdf) return;
    const mine = ++revision;
    const box = document.createElement("div");
    box.className = "ui-popover pdf-link-preview";
    box.setAttribute("role", "tooltip");
    box.dataset.link = link.kind;
    box.addEventListener("pointerenter", () => clearTimeout(hideTimer));
    box.addEventListener("pointerleave", () => hide());
    const services = options.services();
    if (link.kind === "external") {
      const line = document.createElement("p");
      line.className = "pdf-link-address";
      try {
        const url = new URL(link.url);
        const host = url.protocol === "mailto:" ? url.pathname : url.host;
        const at = link.url.indexOf(host);
        const strong = document.createElement("b");
        strong.textContent = host;
        line.append(
          link.url.slice(0, Math.max(0, at)),
          strong,
          at >= 0 ? link.url.slice(at + host.length) : "",
        );
      } catch {
        line.textContent = link.url;
      }
      box.append(line);
      const doi = doiOf(link.url);
      if (doi && services)
        void services
          .paper(doi)
          .catch(() => null)
          .then((paper) => {
            if (
              mine !== revision ||
              paper?.state !== "collected" ||
              !paper.open
            )
              return;
            const more = document.createElement("p");
            more.className = "pdf-link-line";
            const part = document.createElement("span");
            part.className = "pdf-link-paper";
            part.append("库里有这篇 · ");
            opener(part, paper.open);
            more.append(part);
            box.append(more);
          });
    } else {
      const at = await resolveDest(pdf, link.dest).catch(() => null);
      if (mine !== revision) return;
      if (!at) return;
      const block = await services
        ?.blockAt(at.page, at.x, at.y)
        .catch(() => null);
      if (mine !== revision) return;
      const shot = document.createElement("div");
      shot.className = "pdf-link-shot";
      shot.append(
        await picture(pdf, at.page, block?.region ?? strip(at.x, at.y)),
      );
      if (mine !== revision) return;
      box.append(shot);
      // A reference entry: its DOI and the paper in the library (spec 3.5).
      if (block && services)
        void services
          .reference(block.segmentId)
          .catch(() => null)
          .then(async (entry) => {
            if (mine !== revision || !entry) return;
            const line = document.createElement("p");
            line.className = "pdf-link-line";
            box.append(line);
            if (!entry.doi) {
              entryLine(line, entry, null);
              return;
            }
            const doi = document.createElement("a");
            doi.href = `https://doi.org/${entry.doi}`;
            doi.target = "_blank";
            doi.rel = "noopener noreferrer";
            doi.textContent = entry.doi;
            line.append(doi);
            const paper = await services.paper(entry.doi).catch(() => null);
            if (mine === revision) entryLine(line, entry, paper);
          });
    }
    if (mine !== revision || hovered !== a) return;
    preview?.remove();
    preview = box;
    previewFor = a;
    document.body.append(box);
    place(box, a.getBoundingClientRect());
  };

  // --- The pointer over the pages.
  let frame = 0,
    last: PointerEvent | null = null,
    down: { x: number; y: number } | null = null;
  const setHovered = (a: HTMLAnchorElement | null) => {
    if (a === hovered) return;
    const was = hovered?.closest<HTMLElement>(".reading-pdf-page");
    if (was) delete was.dataset.linkHover;
    hovered = a;
    clearTimeout(showTimer);
    if (!a) {
      if (preview) hide();
      return;
    }
    a.closest<HTMLElement>(".reading-pdf-page")!.dataset.linkHover = "";
    clearTimeout(hideTimer);
    if (previewFor === a) return;
    showTimer = setTimeout(() => {
      if (hovered === a) void show(a);
    }, HOVER_MS);
  };
  const look = () => {
    frame = 0;
    const event = last;
    if (!event) return;
    if (
      event.buttons ||
      marking() ||
      (event.target as Element | null)?.closest?.(".pdf-link-preview")
    ) {
      if (!(event.target as Element | null)?.closest?.(".pdf-link-preview"))
        setHovered(null);
      return;
    }
    setHovered(linkAt(event.clientX, event.clientY));
  };
  const move = (event: PointerEvent) => {
    last = event;
    frame ||= requestAnimationFrame(look);
  };
  const leave = () => {
    last = null;
    setHovered(null);
  };
  const press = (event: PointerEvent) => {
    down = event.button === 0 ? { x: event.clientX, y: event.clientY } : null;
  };
  /** A press anywhere outside the preview, the prompt below included, closes it. */
  const outside = (event: PointerEvent) => {
    if (preview && !(event.target as Element).closest?.(".pdf-link-preview"))
      hide(true);
  };
  /** Only a click that did not move opens a link: a drag selects words. */
  const click = (event: MouseEvent) => {
    const from = down;
    down = null;
    if (event.button !== 0 || !from || marking()) return;
    if (Math.hypot(event.clientX - from.x, event.clientY - from.y) > 4) return;
    if (!getSelection()?.isCollapsed) return;
    if ((event.target as Element).closest?.(".pdf-link-preview, .ft-twin"))
      return;
    const a = linkAt(event.clientX, event.clientY);
    if (!a) return;
    event.preventDefault();
    void activate(a);
  };
  const keys = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !preview) return;
    // Menus, popovers and dialogs above it close first (spec 1.8.6): a
    // dialog opened from the preview's prompt takes its own Esc.
    if (
      document.querySelector(".ui-context-menu, .ui-overlay") ||
      (event.target as Element | null)?.closest?.(
        "[role='dialog'], [role='menu'], .ui-popover:not(.pdf-link-preview)",
      )
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    hide(true);
  };
  body.addEventListener("pointermove", move, { passive: true });
  body.addEventListener("pointerleave", leave);
  body.addEventListener("pointerdown", press, true);
  body.addEventListener("click", click);
  addEventListener("pointerdown", outside, true);
  addEventListener("keydown", keys, true);
  return {
    page,
    destroy() {
      cancelAnimationFrame(frame);
      hide(true);
      setHovered(null);
      layers.delete(registered);
      body.removeEventListener("pointermove", move);
      body.removeEventListener("pointerleave", leave);
      body.removeEventListener("pointerdown", press, true);
      body.removeEventListener("click", click);
      removeEventListener("pointerdown", outside, true);
      removeEventListener("keydown", keys, true);
      known.clear();
    },
  };
}
