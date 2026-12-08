import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AttachmentFileItem, Sha256 } from "@sciretriever/contracts";
import type { ApiClient } from "../../../data/api.js";
import type { ReaderMode } from "../../../data/url.js";
import type {
  PdfControls,
  ReaderFrame,
  ReaderOutlineEntry,
} from "../../../../reading/contract.js";
import type { MarkSurface } from "../../../../reading/marks.js";
import type { PdfMaterialRef } from "../../../../reading/pdf-bytes.js";
import type { ReadingState } from "../../../../reading/state.js";
import {
  createReaderEngines,
  type ReaderIssue,
  type ReaderSources,
} from "../engines.js";
import type { FullTextLayer } from "../translation/fulltext-layer.js";

/** What the reader page lends the PDF leaf; called at the time of use. */
export interface LeafPdfBindings {
  /** The find bar's status, while the leaf is alone on the desk. */
  findHost(): HTMLElement | null;
  marksActive(): boolean;
  attachMarks(
    host: HTMLElement,
    material: { kind: "pdf"; sha256: string },
    onJump: () => void,
  ): MarkSurface;
  image(src: string, alt: string): void;
  openPaper(id: string, mode: ReaderMode, source: Record<string, string>): void;
  notify(message: string): void;
  lookUp(text: string): void;
  fontSize(): number;
}

/**
 * The PDF leaf (page specs “PDF 夹页”; reading-experience 3.10, 4.5): the
 * paper's own PDF view, an engine of its own in the leaf's scroll area,
 * reading the attachment's bytes. Its marks belong to that file; its place
 * and zoom are kept apart from the main PDF's (its key names the
 * attachment). No full text, translation or layers: those are the text's.
 */
export function useLeafPdf({
  scroller,
  file,
  literatureId,
  api,
  catalog,
  reading,
  title,
  bindings,
}: {
  scroller: HTMLElement | null;
  file: AttachmentFileItem | null;
  literatureId: string;
  api: ApiClient;
  catalog: string | null;
  reading: ReadingState;
  title: string;
  bindings: LeafPdfBindings;
}) {
  const b = useRef(bindings);
  b.current = bindings;
  const [pdf, setPdf] = useState<PdfControls | null>(null),
    [header, setHeader] = useState<HTMLElement | null>(null),
    [outline, setOutline] = useState<ReaderOutlineEntry[]>([]),
    [ready, setReady] = useState(false),
    [issue, setIssue] = useState<ReaderIssue | null>(null),
    [nextMatch, setNextMatch] = useState<((step?: 1 | -1) => void) | null>(
      null,
    ),
    [findHits, setFindHits] = useState<readonly number[]>([]),
    [retries, setRetries] = useState(0);
  const frame = useRef<ReaderFrame | null>(null),
    twins = useRef<FullTextLayer | null>(null),
    applied = useRef(new WeakMap<FullTextLayer, string>());
  const [engines] = useState(() => {
    const none = () => {};
    return createReaderEngines({
      // The page's “ready” mark is the text's: the leaf does not set it.
      root: () => null,
      findHost: () => b.current.findHost(),
      set: {
        pdf: setPdf,
        pdfUrl: none,
        outline: setOutline,
        outlineNote: none,
        readingOffset: none,
        readingHead: none,
        nextMatch: (value) => setNextMatch(() => value),
        findHits: setFindHits,
        issue: setIssue,
        empty: none,
        textLevel: none,
        ready: setReady,
        resources: none,
        shown: none,
        prepared: none,
        header: setHeader,
      },
      frame,
      twins,
      appliedMode: applied.current,
      fullTextMode: () => "off",
      marksActive: () => b.current.marksActive(),
      attachMarks: (host, material, onJump) => {
        if (material.kind !== "pdf") throw new Error("a PDF leaf is a PDF");
        return b.current.attachMarks(host, material, onJump);
      },
      openMark: none,
      image: (src, alt) => b.current.image(src, alt),
      documentLink: none,
      doubt: none,
      cover: none,
      progress: none,
      openPaper: (paper, value, parameters) =>
        b.current.openPaper(paper, value, parameters),
      notify: (message) => b.current.notify(message),
      referenceAdded: none,
      lookUp: (text) => b.current.lookUp(text),
      jumped: none,
      retry: () => setRetries((value) => value + 1),
      viewChanged: none,
      offer: none,
      note: none,
      history: none,
      changeView: none,
      fontSize: () => b.current.fontSize(),
      textMode: () => "original",
      textModeChanged: none,
      translationLanguage: () => null,
      layer: () => "full",
      layerChanged: none,
      layersReady: none,
    });
  });
  useEffect(() => () => engines.destroy(), [engines]);
  const fileId = file?.attachment_id ?? null,
    sha = file?.sha256 ?? null;
  // The material: the attachment's bytes, by its own route (pdf-bytes.ts).
  const material = useRef<{ key: string; value: ReaderSources } | null>(null);
  useLayoutEffect(() => {
    if (!scroller || !file) {
      engines.view(null);
      engines.destroy();
      return;
    }
    const key = `${file.attachment_id}|${file.sha256}`;
    if (material.current?.key !== key) {
      const ref: PdfMaterialRef = {
        literature_id: literatureId,
        asset_id: file.asset_id,
        asset_sha256: file.sha256 as Sha256,
        media_type: "application/pdf",
        byte_size: file.byte_size,
        artifact: {
          sha256: file.sha256 as Sha256,
          media_type: "application/pdf",
          byte_size: file.byte_size,
        },
        attachment_id: file.attachment_id,
      };
      material.current = { key, value: { material: ref, document: null } };
    }
    setReady(false);
    setIssue(null);
    engines.open(
      {
        key: `leaf|${literatureId}|${key}`,
        id: literatureId,
        api,
        material: material.current.value,
        source: null,
        reading,
        // Reading-experience 4.5: a PDF leaf is a material of its own, its
        // place and zoom kept under a key that names the attachment.
        catalog: `${catalog ?? ""}|attachment:${file.attachment_id}`,
        title,
        revision: retries,
      },
      scroller,
    );
    engines.view("pdf");
    // `file` by its identity and bytes; the rest is read at the time of use.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scroller, fileId, sha, literatureId, api, catalog, retries, engines]);
  return {
    pdf: file ? pdf : null,
    header: file ? header : null,
    outline: file ? outline : [],
    ready: !!file && ready,
    issue: file ? issue : null,
    nextMatch: file ? nextMatch : null,
    findHits: file ? findHits : [],
    frame,
    retry: () => setRetries((value) => value + 1),
  };
}
export type LeafPdf = ReturnType<typeof useLeafPdf>;
