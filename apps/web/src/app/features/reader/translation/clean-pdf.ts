import type { PDFDocumentProxy } from "pdfjs-dist/legacy/build/pdf.mjs";

/**
 * The clean PDF of a translated page set (ADR 0083 §1): the paper's PDF
 * with the translated lines' text removed, opened once per layout key by
 * PDF.js in a worker of its own and shared by every translated-page layer
 * that shows it (the PDF view's, the one beside the reading copy). It is
 * closed when the last of them lets it go.
 */
interface Open {
  readonly doc: Promise<PDFDocumentProxy>;
  readonly destroy: () => void;
  users: number;
}
const open = new Map<string, Open>();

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
      const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
      if (destroyed) throw new Error("closed");
      const port = new Worker("/reader/pdf.worker.mjs", { type: "module" });
      const worker = pdfjs.PDFWorker.create({ port });
      // PDF.js takes the bytes over; the caller's copy stays for another layer.
      const loading = pdfjs.getDocument({
        data: bytes.slice(),
        worker,
        enableXfa: false,
        cMapUrl: "/reader/cmaps/",
        cMapPacked: true,
        standardFontDataUrl: "/reader/standard_fonts/",
        wasmUrl: "/reader/wasm/",
      });
      stop = () => {
        void loading.destroy();
        worker.destroy();
        port.terminate();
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
      destroy: () => stop(),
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
