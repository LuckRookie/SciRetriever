import type { WritingPdfBox } from "@sciretriever/contracts";
import type { ReaderFrame } from "../../../reading/contract.js";
import type { PdfSource } from "../../../reading/pdf-bytes.js";
import {
  createReadingState,
  readingPosition,
  type ReadingPosition,
} from "../../../reading/state.js";
import { preferences } from "../../data/preferences.js";

/**
 * A PDF beside the source: the reader's own PDF view (`reading/pdf.ts`) over
 * bytes that are already here. A newer version is drawn out of sight, takes
 * the place the reader is at and then replaces the old one, so the page
 * neither goes blank nor moves.
 */
export interface PdfView {
  /** Resolves once this version is on screen; false when it cannot be read. */
  open(bytes: ArrayBuffer): Promise<boolean>;
  /** Scrolls to the boxes and lights them for a moment. */
  light(boxes: readonly WritingPdfBox[]): void;
  destroy(): void;
}
/** Where a point of the window is on a page, in PDF points from its top left. */
export interface PagePoint {
  readonly page: number;
  readonly x: number;
  readonly y: number;
}
interface Shown {
  readonly controller: AbortController;
  readonly layer: HTMLElement;
  readonly frame: ReaderFrame;
  readonly state: ReadingPosition;
}
const LIGHT_MS = 1600;

const held = (bytes: Uint8Array<ArrayBuffer>): PdfSource => ({
  size: bytes.byteLength,
  verified: true,
  verifiedCopy: () => bytes,
  file: () => null,
  read: async (begin, end) => bytes.slice(begin, end),
  complete: () => {},
  whole: async () => bytes.slice(),
  checked: Promise.resolve(),
  release: () => {},
});
/** The page's edge to the pane's, less on a narrow one. */
const margin = (desk: number) => (desk < 520 ? 12 : 28);

/** Lit in the evidence yellow, then gone. */
function lightUp(
  layer: HTMLElement,
  boxes: readonly WritingPdfBox[],
  scale: number,
) {
  for (const box of boxes) {
    const page = layer.querySelector<HTMLElement>(
      `[data-pdf-page="${box.page}"]`,
    );
    if (!page) continue;
    const lit = document.createElement("div");
    lit.className = "writing-pdf-light";
    lit.setAttribute("aria-hidden", "true");
    Object.assign(lit.style, {
      left: `${box.x * scale - 3}px`,
      top: `${box.y * scale - 2}px`,
      width: `${box.width * scale + 6}px`,
      height: `${box.height * scale + 4}px`,
    });
    page.append(lit);
    setTimeout(() => lit.remove(), LIGHT_MS);
  }
}

export function createPdfView(
  body: HTMLElement,
  /** The place is remembered under this name; null for a figure. */
  memory: string | null,
): PdfView {
  const engine = document.createElement("div");
  engine.className = "reader-engine";
  body.replaceChildren(engine);
  let shown: Shown | null = null,
    coming: Shown | null = null,
    scale = 1;
  const drop = (view: Shown | null) => {
    if (!view) return;
    view.frame.hide(true);
    view.controller.abort();
    view.layer.remove();
  };
  const remember = () => {
    if (memory && shown)
      preferences.write(
        memory,
        JSON.stringify([shown.state.anchorPage, shown.state.anchorRatio]),
      );
  };
  const begin = (): Shown => {
    const state = readingPosition(createReadingState(), [], "");
    if (shown) {
      state.anchorPage = shown.state.anchorPage;
      state.anchorRatio = shown.state.anchorRatio;
      state.zoom = shown.state.zoom;
    } else if (memory)
      try {
        const [page, ratio] = JSON.parse(
          preferences.read(memory) ?? "[1,0]",
        ) as [number, number];
        state.anchorPage = Math.max(1, Math.trunc(page) || 1);
        state.anchorRatio = Number(ratio) || 0;
      } catch {
        // Unreadable: from the first page.
      }
    const layer = document.createElement("div");
    layer.className = "reader-view";
    layer.dataset.view = "pdf";
    layer.hidden = true;
    engine.append(layer);
    const frame: ReaderFrame = {
      body,
      layer,
      controls: document.createElement("div"),
      outline: document.createElement("nav"),
      findStatus: document.createElement("span"),
      onFind: () => {},
      beforeLayout: () => () => {},
      hide: () => {},
      show: () => {},
      startHidden: true,
      pageColumn: (desk, zoomed) => {
        const width = zoomed ?? desk - 2 * margin(desk);
        return {
          pageWidth: width,
          width,
          left: Math.max(margin(desk), (desk - width) / 2),
        };
      },
      onPdfControls: (controls) => {
        scale = controls.scale;
      },
      onAnchor: remember,
      onOutline: () => {},
    };
    return { controller: new AbortController(), layer, frame, state };
  };
  return {
    async open(bytes) {
      drop(coming);
      const view = (coming = begin());
      let failed = false;
      view.frame.onIssue = () => {
        failed = true;
      };
      const { renderPdf } = await import("../../../reading/pdf.js");
      if (view.controller.signal.aborted) return true;
      await renderPdf(
        {
          root: view.layer,
          signal: view.controller.signal,
          api: {
            query: () => Promise.reject(new Error("no library here")),
            fetch: () => Promise.reject(new Error("no library here")),
          },
          refresh: () => {},
        },
        view.frame,
        view.state,
        held(new Uint8Array(bytes)),
      );
      if (view.controller.signal.aborted) return true;
      coming = null;
      if (failed) {
        drop(view);
        return false;
      }
      const old = shown;
      if (old) {
        // Read on while this one was being drawn: it opens where they are now.
        view.state.anchorPage = old.state.anchorPage;
        view.state.anchorRatio = old.state.anchorRatio;
        old.frame.hide(true);
        old.layer.hidden = true;
      }
      shown = view;
      view.layer.hidden = false;
      view.frame.show();
      drop(old);
      return true;
    },
    light(boxes) {
      const first = boxes[0];
      if (!first || !shown) return;
      const { layer, frame } = shown;
      frame.showPdfRects?.(
        first.page,
        boxes
          .filter((box) => box.page === first.page)
          .map((box) => [box.x, box.y, box.width, box.height] as const),
      );
      lightUp(layer, boxes, scale);
    },
    destroy() {
      drop(coming);
      drop(shown);
      coming = shown = null;
      engine.remove();
    },
  };
}

export function pagePoint(event: {
  readonly target: EventTarget | null;
  readonly clientX: number;
  readonly clientY: number;
}): PagePoint | null {
  const page = (event.target as Element | null)?.closest<HTMLElement>(
    ".reading-pdf-page",
  );
  if (!page) return null;
  const box = page.getBoundingClientRect(),
    scale = Number(page.style.getPropertyValue("--scale-factor")) || 1;
  return {
    page: Number(page.dataset.pdfPage),
    x: (event.clientX - box.left) / scale,
    y: (event.clientY - box.top) / scale,
  };
}
