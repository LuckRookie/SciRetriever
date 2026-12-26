import type {
  PDFDocumentProxy,
  PDFWorker,
} from "pdfjs-dist/legacy/build/pdf.mjs";

/**
 * The clean pages of a translated page set (ADR 0083 §1, document spec
 * 9.10 “按页生成”): each page its own one-page PDF with the translated
 * lines' text removed, opened by PDF.js when its translated page is drawn
 * and shared by every layer that shows it (the PDF view's, the one beside
 * the reading copy). A page's document is closed when the last of them
 * lets it go; the pages share one PDF.js worker, ended when no page is open.
 */
interface Open {
  readonly doc: Promise<PDFDocumentProxy>;
  readonly destroy: () => void;
  users: number;
}
const open = new Map<string, Open>();
interface Shared {
  worker: Promise<PDFWorker>;
  port: Worker | null;
  users: number;
  /** The worker ends this long after its last page closed, unless a page opens. */
  ending: ReturnType<typeof setTimeout> | null;
}
const LINGER_MS = 10_000;
let shared: Shared | null = null;
const pdfjsModule = () => import("pdfjs-dist/legacy/build/pdf.mjs");
/** The worker the clean pages share; started with the first. */
function holdWorker(): { worker: Promise<PDFWorker>; release: () => void } {
  if (!shared) {
    const held: Shared = {
      port: null,
      users: 0,
      ending: null,
      worker: pdfjsModule().then((pdfjs) => {
        const port = new Worker("/reader/pdf.worker.mjs", { type: "module" });
        held.port = port;
        return pdfjs.PDFWorker.create({ port });
      }),
    };
    held.worker.catch(() => undefined);
    shared = held;
  }
  const held = shared;
  held.users++;
  if (held.ending) clearTimeout(held.ending);
  held.ending = null;
  let released = false;
  return {
    worker: held.worker,
    release: () => {
      if (released) return;
      released = true;
      if (--held.users > 0) return;
      // Scrolling closes one page as it opens the next: the worker waits.
      held.ending = setTimeout(() => {
        if (held.users > 0) return;
        if (shared === held) shared = null;
        void held.worker.then(
          (worker) => {
            worker.destroy();
            held.port?.terminate();
          },
          () => undefined,
        );
      }, LINGER_MS);
    },
  };
}

/** Starts PDF.js and the clean pages' worker ahead of the first page (it lingers a while). */
export function warmCleanPdf() {
  holdWorker().release();
}
/** Opens the clean page stored under `key` (the layout key and the page), or shares it. */
export function acquireCleanPdf(
  key: string,
  bytes: Uint8Array,
): { doc: Promise<PDFDocumentProxy>; release: () => void } {
  let entry = open.get(key);
  if (!entry) {
    let destroyed = false;
    let stop = () => {
      destroyed = true;
    };
    const doc = (async () => {
      const pdfjs = await pdfjsModule();
      if (destroyed) throw new Error("closed");
      const worker = holdWorker();
      let done = false;
      const end = () => {
        if (done) return;
        done = true;
        worker.release();
      };
      stop = end;
      const port = await worker.worker;
      if (destroyed) {
        end();
        throw new Error("closed");
      }
      const loading = pdfjs.getDocument({
        // PDF.js takes the bytes over; the caller's copy stays for another layer.
        data: bytes.slice(),
        worker: port,
        enableXfa: false,
        // Its few letters left drawn as shapes: a face put into the document
        // has every page's text laid out again, a dozen times for each page.
        disableFontFace: true,
        cMapUrl: "/reader/cmaps/",
        cMapPacked: true,
        standardFontDataUrl: "/reader/standard_fonts/",
        wasmUrl: "/reader/wasm/",
      });
      stop = () => {
        void loading.destroy().finally(end);
      };
      if (destroyed) {
        stop();
        throw new Error("closed");
      }
      return loading.promise;
    })();
    doc.catch(() => undefined);
    entry = {
      doc,
      destroy: () => {
        destroyed = true;
        stop();
      },
      users: 0,
    };
    open.set(key, entry);
  }
  entry.users++;
  const held = entry;
  let released = false;
  return {
    doc: held.doc,
    release: () => {
      if (released) return;
      released = true;
      if (--held.users > 0) return;
      if (open.get(key) === held) open.delete(key);
      held.destroy();
    },
  };
}
