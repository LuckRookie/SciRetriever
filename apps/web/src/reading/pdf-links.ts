import type {
  PDFDocumentProxy,
  PDFPageProxy,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import type {
  LibraryPaper,
  PageBox,
  PdfPageLink,
  PdfLinkServices,
  PdfStructure,
  ReferenceEntry,
} from "./contract.js";
import {
  coveredText,
  entryAt,
  entryRule,
  listLimit,
  entryNumber,
  figureBox,
  namedTarget,
  pageRuns,
  referencePlace,
  textTarget,
  type Run,
  type TargetKind,
} from "./pdf-targets.js";
import { addReferenceSource } from "./reference-targets.js";
import { keptRead } from "./session-cache.js";

const EMPTY_STRUCTURE: PdfStructure = {
  figures: [],
  references: [],
  referencePages: new Set(),
};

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
  | {
      readonly kind: "internal";
      readonly page: number;
      readonly box: PageBox;
      readonly dest: unknown;
    }
  | {
      readonly kind: "external";
      readonly page: number;
      readonly box: PageBox;
      readonly url: string;
    };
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
    const at = page.pageNumber;
    if (url) out.push({ kind: "external", page: at, box, url });
    else if (a.dest && !(a.url ?? a.unsafeUrl))
      out.push({ kind: "internal", page: at, box, dest: a.dest });
  }
  return out;
}
/** Where a destination points: its one-based page and point (0–1000), and whether the point can be trusted. */
export async function resolveDest(
  pdf: PDFDocumentProxy,
  dest: unknown,
): Promise<{ page: number; x: number; y: number; trusted: boolean } | null> {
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
  const x = left === null ? 0 : clamp((vx / view.width) * 1000),
    y = top === null ? 0 : clamp((vy / view.height) * 1000);
  // Spec 3.5 “认出目标” 3: a position is used only where it points at a
  // small part of the page — not the whole page, not the page's top.
  let trusted = top !== null && y > 30;
  if (kind === "FitR") {
    const r = [2, 3, 4, 5].map((i) => num(explicit[i]));
    if (r.some((v) => v === null)) trusted = false;
    else {
      const [x0, y0, x1, y1] = r as number[];
      const [vw, vh] = [
        view.viewBox[2]! - view.viewBox[0]!,
        view.viewBox[3]! - view.viewBox[1]!,
      ];
      if (Math.abs(x1! - x0!) > vw * 0.8 && Math.abs(y1! - y0!) > vh * 0.8)
        trusted = false;
    }
  }
  return { page: index + 1, x, y, trusted };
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
/** Spec 3.5 “预览截什么”: the whole block, at most 480 px wide and 60% of the window high. */
const fitScale = (w: number, h: number) =>
  Math.min(
    2,
    PREVIEW_WIDTH / Math.max(1, w),
    (innerHeight * 0.6) / Math.max(1, h),
  );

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
/** What a link inside the file was found to point at (spec 3.5 “认出目标”). */
export interface LinkTarget {
  readonly page: number;
  /** The block to show; null where only the page is known. */
  readonly region: PageBox | null;
  readonly kind: TargetKind | null;
  /** The reference entry, when it is one. */
  readonly entry: ReferenceEntry | null;
}
const NOWHERE = "此链接在 PDF 中无可定位的位置";
/**
 * The PDF's links for one mount: each drawn page gets its layer; the
 * pointer over the pages is read for the link under it.
 */
export function createPdfLinks(options: PdfLinkOptions) {
  const { body } = options;
  // A page's links and its text, each read once it is needed and kept once
  // read; a failed read is not kept as “none”, it is read again on a later
  // use after a pause (`keptRead`).
  const linksRead = new Map<number, () => Promise<PdfLink[]>>(),
    linksNow = new Map<number, PdfLink[]>(),
    links = new WeakMap<HTMLAnchorElement, PdfLink>();
  const textOf = new Map<number, () => Promise<Run[]>>(),
    textNow = new Map<number, Run[]>();
  const pageRead = <T>(
    reads: Map<number, () => Promise<T>>,
    now: Map<number, T>,
    n: number,
    read: (proxy: PDFPageProxy) => Promise<T>,
    proxy?: PDFPageProxy,
  ): Promise<T> | null => {
    let found = reads.get(n);
    if (!found) {
      // The page asked for afresh on each try: a drawn page's proxy may be
      // gone by a later one.
      let first = proxy;
      found = keptRead(async () => {
        const at = first ?? (await options.pdf()!.getPage(n));
        first = undefined;
        const value = await read(at);
        now.set(n, value);
        return value;
      });
      reads.set(n, found);
    }
    const pdf = options.pdf();
    return proxy || (pdf && n >= 1 && n <= pdf.numPages) ? found() : null;
  };
  /** A page's text: what links cover, captions and reference entries. */
  const runs = (n: number): Promise<Run[]> =>
    pageRead(textOf, textNow, n, pageRuns)?.catch(() => []) ??
    Promise.resolve([]);
  /** A drawn page's links, laid over it once their annotations are read. */
  const page = (n: number, element: HTMLElement, proxy: PDFPageProxy) => {
    const found = pageRead(linksRead, linksNow, n, pageLinks, proxy)!.catch(
      () => [] as PdfLink[],
    );
    // A page of the reference list: its text is ready for the menu.
    void options
      .services()
      ?.structure()
      .then((s) => {
        if (s?.referencePages.has(n)) void runs(n);
      })
      .catch(() => undefined);
    void found.then((list) => {
      if (!element.isConnected) return;
      element.querySelector(":scope > .pdf-links")?.remove();
      if (!list.length) return;
      const layer = document.createElement("div");
      layer.className = "pdf-links";
      for (const link of list) {
        const a = anchor(link);
        const [x0, y0, x1, y1] = link.box;
        Object.assign(a.style, {
          left: `${x0 / 10}%`,
          top: `${y0 / 10}%`,
          width: `${(x1 - x0) / 10}%`,
          height: `${(y1 - y0) / 10}%`,
        });
        layer.append(a);
      }
      element.append(layer);
    });
  };
  /**
   * A link's anchor: a transparent area that previews, jumps and opens
   * (spec 3.5 “链接”). The original page lays one over each link; the
   * translated page lays its own where the link's words are set.
   */
  const anchor = (link: PdfLink): HTMLAnchorElement => {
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
    a.addEventListener("click", (event) => {
      event.preventDefault();
      void activate(a);
    });
    links.set(a, link);
    return a;
  };
  /** A drawn page's links for another layer (the translated page, spec 3.5). */
  const forPage = (n: number) => ({
    list: () => linksOf(n),
    anchor: (link: PdfPageLink) => anchor(link as PdfLink),
  });
  /** The tools that mark take the pointer: links do not answer (spec 3.5). */
  const marking = () => {
    const tool = body.dataset.markTool;
    return tool === "pen" || tool === "region";
  };
  const holds = (r: DOMRect, x: number, y: number) =>
    x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  /**
   * The link drawn under a point: on a translated page its own links (an
   * area of several parts where its words run over lines), else the
   * original page's.
   */
  const linkAt = (x: number, y: number): HTMLAnchorElement | null => {
    if (!body.isConnected || marking()) return null;
    const twin = document.elementFromPoint(x, y)?.closest(".ft-twin");
    if (twin) {
      if (!body.contains(twin)) return null;
      for (const a of twin.querySelectorAll<HTMLAnchorElement>(
        ".pdf-links > .pdf-link",
      )) {
        const parts = a.children.length ? [...a.children] : [a];
        if (parts.some((p) => holds(p.getBoundingClientRect(), x, y))) return a;
      }
      return null;
    }
    for (const a of body.querySelectorAll<HTMLAnchorElement>(
      ".reading-pdf-page > .pdf-links > .pdf-link",
    ))
      if (holds(a.getBoundingClientRect(), x, y)) return a;
    return null;
  };
  const registered = { linkAt };
  layers.add(registered);
  /** The reference entry under a point of an original page (spec 1.8.2). */
  /**
   * The reference entry at a point of a page of the list (spec 1.8.2): by
   * its printed number on the page, else the structure's place where it is
   * the entry's alone. Its DOI is the parsed one, else that of a doi.org
   * link laid on it, without its query (ACS lays one on every title).
   */
  const entryOn = (
    structure: PdfStructure,
    n: number,
    px: number,
    py: number,
  ): ReferenceEntry | null => {
    const text = textNow.get(n);
    if (!text) return null;
    const hit = entryAt(text, px, py, entryRule(text, listLimit(structure)));
    let box: PageBox | null = hit?.box ?? null;
    let entry = hit
      ? (structure.references.find((e) => e.number === hit.n) ??
        structure.references.find((e) => e.index === hit.n - 1))
      : undefined;
    if (!hit)
      for (const e of structure.references) {
        const own = e.places.find(
          (p) =>
            p.page === n &&
            px >= p.region[0] &&
            px <= p.region[2] &&
            py >= p.region[1] &&
            py <= p.region[3] &&
            !structure.references.some(
              (o) =>
                o !== e &&
                o.places.some(
                  (q) => q.page === n && q.region.join() === p.region.join(),
                ),
            ),
        );
        if (own) {
          entry = e;
          box = own.region;
          break;
        }
      }
    if (!entry) return null;
    return box ? withLinkDoi(entry, n, box) : entry;
  };
  /** An entry without a parsed DOI takes that of a doi.org link laid on it. */
  const withLinkDoi = (
    entry: ReferenceEntry,
    n: number,
    box: PageBox,
  ): ReferenceEntry => {
    if (entry.doi) return entry;
    const doi = (linksNow.get(n) ?? [])
      .filter((l): l is PdfLink & { kind: "external" } => l.kind === "external")
      .filter((l) => {
        const cx = (l.box[0] + l.box[2]) / 2,
          cy = (l.box[1] + l.box[3]) / 2;
        return cx >= box[0] && cx <= box[2] && cy >= box[1] && cy <= box[3];
      })
      .map((l) => doiOf(l.url))
      .find(Boolean);
    return doi ? { ...entry, doi, doiFromLink: true } : entry;
  };
  /** A page's links, read from the file when the page has not been drawn. */
  const linksOf = async (n: number): Promise<PdfLink[]> =>
    linksNow.get(n) ??
    (await pageRead(linksRead, linksNow, n, pageLinks)?.catch(() => [])) ??
    [];
  const removeSource = addReferenceSource((element, x, y) => {
    const services = options.services();
    const host = element.closest<HTMLElement>(".reading-pdf-page");
    if (
      !services ||
      !host ||
      !body.contains(host) ||
      element.closest(".ft-twin")
    )
      return null;
    const structure = services.structureNow(),
      n = Number(host.dataset.pdfPage);
    if (!structure || !structure.referencePages.has(n)) return null;
    if (!textNow.has(n)) {
      void runs(n);
      return null;
    }
    const r = host.getBoundingClientRect();
    // A link laid on an entry may reach past its words: its middle decides.
    const link = linkAt(x, y);
    const laid = link && host.contains(link) ? links.get(link) : undefined;
    const entry =
      entryOn(
        structure,
        n,
        ((x - r.left) / r.width) * 1000,
        ((y - r.top) / r.height) * 1000,
      ) ??
      (laid
        ? entryOn(
            structure,
            n,
            (laid.box[0] + laid.box[2]) / 2,
            (laid.box[1] + laid.box[3]) / 2,
          )
        : null);
    return entry ? { entry, services } : null;
  });

  /**
   * What an internal link points at (spec 3.5 “认出目标”): its name, then
   * the words it covers, give a kind and number found on the page's text
   * and in the structure; else a position that can be trusted; else the page.
   */
  const targets = new WeakMap<HTMLAnchorElement, Promise<LinkTarget | null>>();
  const locate = (a: HTMLAnchorElement): Promise<LinkTarget | null> => {
    let found = targets.get(a);
    if (!found) {
      const whole = { read: true };
      found = find(a, whole).catch(() => null);
      targets.set(a, found);
      // An answer missing a failed read is shown, not kept: a later use
      // reads again (the reads themselves pause after a failure).
      void found.then((t) => {
        if (!t || !whole.read) targets.delete(a);
      });
    }
    return found;
  };
  const find = async (
    a: HTMLAnchorElement,
    whole: { read: boolean },
  ): Promise<LinkTarget | null> => {
    const failed = () => {
      whole.read = false;
      return null;
    };
    const read = async (p: number) => {
      const list = await runs(p);
      if (!textNow.has(p)) whole.read = false;
      return list;
    };
    const link = links.get(a),
      pdf = options.pdf();
    if (!link || link.kind !== "internal" || !pdf) return null;
    const at = await resolveDest(pdf, link.dest);
    if (!at) return null;
    const services = options.services();
    const structure =
      (await services?.structure().catch(failed)) ?? EMPTY_STRUCTURE;
    let named = namedTarget(link.dest);
    if (!named) {
      const covered = textTarget(coveredText(await read(link.page), link.box));
      if (covered?.kind === "number") {
        // Bare digits: a reference where the target page is the list's.
        const words = await read(at.page);
        if (
          structure.referencePages.has(at.page) ||
          words.filter((r) => entryNumber(r.text) !== null).length >= 3
        )
          named = { kind: "reference", n: covered.n };
      } else if (covered) named = covered;
    }
    if (named?.kind === "reference") {
      const pages = [
        ...new Set([
          at.page,
          ...[...structure.referencePages].sort((x, y) => x - y),
          at.page + 1,
          at.page - 1,
        ]),
      ].filter((p) => p >= 1 && p <= pdf.numPages);
      // The target page first; the others only when it is not there.
      await read(at.page);
      let found = referencePlace(
        structure,
        (p) => textNow.get(p) ?? null,
        [at.page],
        named.n,
      );
      if (!found.place) {
        await Promise.all(pages.map(read));
        found = referencePlace(
          structure,
          (p) => textNow.get(p) ?? null,
          pages,
          named.n,
        );
      }
      if (found.place) {
        await linksOf(found.place.page);
        return {
          page: found.place.page,
          region: found.place.region,
          kind: "reference",
          entry: found.entry
            ? withLinkDoi(found.entry, found.place.page, found.place.region)
            : null,
        };
      }
    } else if (named && named.kind !== "equation") {
      const kind = named.kind;
      await read(at.page);
      let found = figureBox(
        structure,
        (p) => textNow.get(p) ?? null,
        at.page,
        kind,
        named.n,
      );
      if (found && !textNow.has(found.page)) {
        await read(found.page);
        found = figureBox(
          structure,
          (p) => textNow.get(p) ?? null,
          at.page,
          kind,
          named.n,
        );
      }
      if (found)
        return { page: found.page, region: found.region, kind, entry: null };
    }
    if (at.trusted) {
      const block = await services?.blockAt(at.page, at.x, at.y).catch(failed);
      const entry = block
        ? await services?.reference(block.segmentId).catch(failed)
        : null;
      return {
        page: at.page,
        region: block?.region ?? strip(at.x, at.y),
        kind: named?.kind ?? null,
        entry: entry ?? null,
      };
    }
    return {
      page: at.page,
      region: null,
      kind: named?.kind ?? null,
      entry: null,
    };
  };

  /** Goes to a link's place: its block on the reading line, the line left of it. */
  const jump = async (a: HTMLAnchorElement) => {
    const target = await locate(a);
    if (!target) {
      options.notify(`${NOWHERE}。`);
      return;
    }
    options.beforeJump();
    options.show(target.page, target.region ?? [60, 0, 940, 0]);
    // “已跳到第 n 页 · 返回” (spec 3.5 “反馈”).
    options.services()?.jumped(target.page);
  };
  const activate = async (a: HTMLAnchorElement) => {
    const link = links.get(a);
    if (!link) return;
    hide(true);
    if (link.kind === "internal") return jump(a);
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
  /** The size a block is drawn at in the preview, in CSS pixels. */
  const sizeOf = async (pdf: PDFDocumentProxy, n: number, region: PageBox) => {
    const base = (await pdf.getPage(n)).getViewport({ scale: 1 });
    const w = ((region[2] - region[0]) / 1000) * base.width,
      h = ((region[3] - region[1]) / 1000) * base.height,
      scale = fitScale(w, h);
    return {
      w,
      h,
      scale,
      width: Math.ceil(w * scale),
      height: Math.ceil(h * scale),
    };
  };
  /** The block at a link's target, drawn as the page draws it, whole. */
  const picture = async (
    pdf: PDFDocumentProxy,
    n: number,
    region: PageBox,
  ): Promise<HTMLCanvasElement> => {
    const p = await pdf.getPage(n),
      base = p.getViewport({ scale: 1 });
    const { w, h, scale, width, height } = await sizeOf(pdf, n, region),
      ratio = Math.min(devicePixelRatio || 1, 2);
    const viewport = p.getViewport({
      scale: scale * ratio,
      offsetX: -((region[0] / 1000) * base.width) * scale * ratio,
      offsetY: -((region[1] / 1000) * base.height) * scale * ratio,
    });
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.ceil(w * scale * ratio));
    canvas.height = Math.max(1, Math.ceil(h * scale * ratio));
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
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
      lineButton("打开文献", () => {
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
        lineButton("查找此文献…", () => {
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
  /** A reference entry's line under its picture: its DOI and the library's part. */
  const referenceLine = async (
    box: HTMLElement,
    entry: ReferenceEntry,
    mine: number,
  ) => {
    const services = options.services();
    if (!services) return;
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
    const attach = () => {
      if (mine !== revision || hovered !== a) return false;
      preview?.remove();
      preview = box;
      previewFor = a;
      document.body.append(box);
      place(box, a.getBoundingClientRect());
      return true;
    };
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
      // On a reference entry: the entry's line, as a link inside the file
      // shows it (spec 3.5 “外部链接”).
      const structure = services
        ? await services.structure().catch(() => null)
        : null;
      if (mine !== revision) return;
      if (structure?.referencePages.has(link.page)) {
        await runs(link.page);
        if (mine !== revision) return;
        const entry = entryOn(
          structure,
          link.page,
          (link.box[0] + link.box[2]) / 2,
          (link.box[1] + link.box[3]) / 2,
        );
        if (entry) {
          void referenceLine(box, entry, mine);
          attach();
          return;
        }
      }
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
            part.append("已在文献库 · ");
            opener(part, paper.open);
            more.append(part);
            box.append(more);
          });
      attach();
      return;
    }
    // At once “正在取…”, at the target's size once known; the picture then
    // takes its place (spec 3.5 “反馈”).
    const waiting = document.createElement("div");
    waiting.className = "pdf-link-loading";
    waiting.textContent = "正在获取…";
    box.append(waiting);
    if (!attach()) return;
    const target = await locate(a);
    if (mine !== revision) return;
    if (!target) {
      waiting.textContent = NOWHERE;
      waiting.dataset.done = "";
      return;
    }
    if (!target.region) {
      waiting.textContent = `跳到第 ${target.page} 页`;
      waiting.dataset.done = "";
      return;
    }
    const size = await sizeOf(pdf, target.page, target.region);
    if (mine !== revision) return;
    waiting.style.width = `${size.width}px`;
    waiting.style.height = `${size.height}px`;
    place(box, a.getBoundingClientRect());
    const canvas = await picture(pdf, target.page, target.region).catch(
      () => null,
    );
    if (mine !== revision) return;
    if (!canvas) {
      waiting.textContent = `跳到第 ${target.page} 页`;
      waiting.dataset.done = "";
      return;
    }
    const shot = document.createElement("div");
    shot.className = "pdf-link-shot";
    shot.dataset.kind = target.kind ?? "place";
    shot.dataset.page = String(target.page);
    shot.dataset.region = target.region.map((v) => Math.round(v)).join(",");
    shot.append(canvas);
    waiting.replaceWith(shot);
    // A reference entry: its DOI and the paper in the library (spec 3.5).
    if (target.entry) void referenceLine(box, target.entry, mine);
  };

  // --- The pointer over the pages: the hand and the tint at once (spec 3.5 “反馈”).
  let frame = 0,
    last: PointerEvent | null = null,
    down: { x: number; y: number } | null = null;
  const unpress = () => {
    for (const p of body.querySelectorAll<HTMLElement>(
      ".pdf-link[data-pressed]",
    ))
      delete p.dataset.pressed;
  };
  const setHovered = (a: HTMLAnchorElement | null) => {
    if (a === hovered) return;
    const was = hovered?.closest<HTMLElement>(".reading-pdf-page");
    if (was) delete was.dataset.linkHover;
    if (hovered) delete hovered.dataset.hover;
    unpress();
    hovered = a;
    clearTimeout(showTimer);
    if (!a) {
      if (preview) hide();
      return;
    }
    a.closest<HTMLElement>(".reading-pdf-page")!.dataset.linkHover = "";
    a.dataset.hover = "";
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
    const inPreview = (event.target as Element | null)?.closest?.(
      ".pdf-link-preview",
    );
    if (marking() || inPreview) {
      if (!inPreview) setHovered(null);
      return;
    }
    // A drag from a link selects words: the link lets go.
    if (event.buttons) {
      if (
        down &&
        Math.hypot(event.clientX - down.x, event.clientY - down.y) > 4
      )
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
    if (!down || marking()) return;
    // Pressed: the tint one step deeper.
    const a = linkAt(event.clientX, event.clientY);
    if (a) {
      if (a !== hovered) setHovered(a);
      a.dataset.pressed = "";
    }
  };
  const release = () => unpress();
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
    if ((event.target as Element).closest?.(".pdf-link-preview")) return;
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
  addEventListener("pointerup", release, true);
  addEventListener("pointercancel", release, true);
  body.addEventListener("click", click);
  addEventListener("pointerdown", outside, true);
  addEventListener("keydown", keys, true);
  return {
    page,
    forPage,
    /** What a link points at, for tests and the reader (spec 3.5 “认出目标”). */
    locate,
    destroy() {
      cancelAnimationFrame(frame);
      hide(true);
      setHovered(null);
      layers.delete(registered);
      removeSource();
      body.removeEventListener("pointermove", move);
      body.removeEventListener("pointerleave", leave);
      body.removeEventListener("pointerdown", press, true);
      removeEventListener("pointerup", release, true);
      removeEventListener("pointercancel", release, true);
      body.removeEventListener("click", click);
      removeEventListener("pointerdown", outside, true);
      removeEventListener("keydown", keys, true);
      linksRead.clear();
      linksNow.clear();
      textOf.clear();
      textNow.clear();
    },
  };
}
