import { useEffect, useState } from "react";
import {
  PUBLICATION_FORM_LABELS,
  type LiteratureSearchItem,
} from "@sciretriever/contracts";
import { paperAuthors, paperTitle } from "../../data/library.js";
import type {
  DocumentTextMode,
  PdfControls,
  ShownTextLevel,
} from "../../../reading/contract.js";
import { fullTextStrings, layerStrings } from "../../strings.js";

/**
 * The text's level as the page header writes it, alone or as what a reading
 * layer rests on (reading-experience 1.2, 3.4).
 */
export const levelWords: Record<ShownTextLevel, string> = {
  draft: "未校对",
  proofread: "已校对",
  long: "未逐页校对",
};

/** The 鱼尾 of a block-printed page's fold: the one book mark on the page (spec 1.2). */
function Yuwei() {
  return (
    <svg
      className="reader-page-header-yuwei"
      width="10"
      height="8"
      viewBox="0 0 10 8"
      aria-hidden="true"
    >
      <path d="M0 0H10V8L5 4.5L0 8Z" />
    </svg>
  );
}

/**
 * Spec 1.2: where the paper comes from. A journal paper: “《刊名》年, 卷(期):
 * 页码”; anything else: the one bibliographic item that best says its source.
 */
export function paperSource(paper: LiteratureSearchItem): string {
  const m = paper.literature.metadata;
  if (m.venue) {
    const issue = m.issue ? `(${m.issue})` : "",
      volume = m.volume ? `${m.volume}${issue}` : issue;
    let text = `《${m.venue}》`;
    if (m.publication_year) text += `${m.publication_year}`;
    if (volume) text += `${m.publication_year ? ", " : ""}${volume}`;
    if (m.pages) text += `: ${m.pages}`;
    return text;
  }
  const authors = m.authors.length ? paperAuthors(paper) : null;
  return [
    m.publication_form ? PUBLICATION_FORM_LABELS[m.publication_form] : null,
    m.publisher || authors,
    m.publication_year,
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * The running head's book (reading-experience 3.1): a journal and its year,
 * volume and issue, “Journal 2024, 89(8)”, set in italic; anything else its
 * source as the page header writes it. Null when there is no journal.
 */
export function runningJournal(paper: LiteratureSearchItem): string | null {
  const m = paper.literature.metadata;
  if (!m.venue) return null;
  const issue = m.issue ? `(${m.issue})` : "",
    volume = m.volume ? `${m.volume}${issue}` : issue;
  const when = [m.publication_year, volume].filter(Boolean).join(", ");
  return when ? `${m.venue} ${when}` : m.venue;
}

/**
 * What shows and on which text (spec 1.2): the text's grade (未校对, 已校对)
 * comes with plan 21's 10.3; no version number is written. In the PDF the
 * page number is a text button: pressed, it becomes a field, and the page
 * typed there is opened.
 */
export function ViewText({
  kind,
  pdf,
  level,
  reading,
  scaleText,
  pageEdit,
  layer,
  fromDraft = false,
  onProofread = null,
}: {
  kind: "doc" | "pdf";
  pdf: PdfControls | null;
  level: ShownTextLevel | null;
  reading: DocumentTextMode;
  scaleText: string | null;
  pageEdit: number;
  layer: HeaderLayer | null;
  fromDraft?: boolean;
  onProofread?: (() => void) | null;
}) {
  const [editing, setEditing] = useState(false);
  // `G` and “跳到页码…” put the focus in the page field (spec 1.8.4).
  useEffect(() => {
    if (pageEdit) setEditing(true);
  }, [pageEdit]);
  // The reading scale while it is not 100%, or just changed (spec 1.2).
  const [lastScale, setLastScale] = useState(scaleText);
  if (scaleText && scaleText !== lastScale) setLastScale(scaleText);
  if (kind === "doc" && layer && layer.index < 2)
    return (
      <span className="reader-page-header-layer">
        <Yuwei />
        {layerStrings.names[layer.index]}
        {layer.index === 1 ? ` · ${layerStrings.points(layer.points)}` : ""}
        {` · 基于${levelWords[level ?? "proofread"]}的全文`}
        {reading === "original" ? "" : ` · ${fullTextStrings.header[reading]}`}
      </span>
    );
  if (kind === "doc")
    return (
      <span className={layer ? "reader-page-header-layer" : undefined}>
        {layer ? <Yuwei /> : null}
        {fullTextStrings.view}
        {level ? ` · ${levelWords[level]}` : ""}
        {/* Reading-experience 9: a translation says it is one. */}
        {reading === "original" ? "" : ` · ${fullTextStrings.header[reading]}`}
        {scaleText || lastScale ? (
          <span
            className="reader-page-header-scale"
            data-shown={scaleText ? true : undefined}
            aria-hidden={!scaleText}
            // Faded out, it leaves no gap at the header's right end.
            onTransitionEnd={() => {
              if (!scaleText) setLastScale(null);
            }}
          >
            {` · ${scaleText ?? lastScale}`}
          </span>
        ) : null}
      </span>
    );
  if (!pdf) return <span>PDF</span>;
  const zoom =
    pdf.zoom === "fit" ? "适合宽度" : `${Math.round(pdf.zoom * 100)}%`;
  const go = (field: HTMLInputElement) => {
    const page = Math.trunc(Number(field.value));
    if (page >= 1 && page <= pdf.total) pdf.go(page);
    setEditing(false);
  };
  return (
    <span>
      PDF ·{" "}
      {editing ? (
        <input
          className="reader-page-header-page-field"
          type="number"
          aria-label="PDF 页码"
          min={1}
          max={pdf.total}
          defaultValue={pdf.page}
          autoFocus
          onFocus={(event) => event.currentTarget.select()}
          onKeyDown={(event) => {
            if (event.key === "Enter") go(event.currentTarget);
            else if (event.key === "Escape") setEditing(false);
          }}
          onBlur={() => setEditing(false)}
        />
      ) : (
        <button
          type="button"
          className="reader-page-header-page"
          aria-label={`第 ${pdf.page} / ${pdf.total} 页，跳转到指定页`}
          onClick={() => setEditing(true)}
        >
          第 {pdf.page} / {pdf.total} 页
        </button>
      )}{" "}
      · {zoom}
      {fromDraft ? (
        <>
          {" · 译自未校对的全文"}
          {onProofread ? (
            <button
              type="button"
              className="reader-page-header-action"
              onClick={onProofread}
            >
              校对全文
            </button>
          ) : null}
        </>
      ) : null}
    </span>
  );
}

/** The reading layer shown (ADR 0069), for a paper that has them. */
export interface HeaderLayer {
  index: 0 | 1 | 2;
  points: number;
}
export interface HeaderLine {
  /** Fades after the next scroll or 8 s; otherwise it stays (spec 1.2). */
  transient: boolean;
  text: string;
  action?: { label: string; run(): void };
}

/**
 * The sheet's page header (spec 1.2): the source on the left, what shows on
 * the right, the way back after a jump before it, and below the rule one line
 * that says what needs saying there — never more than one.
 */
export function ReaderPageHeader({
  kind,
  paper,
  narrow,
  pdf,
  level,
  back,
  line,
  scroller,
  scaleText = null,
  pageEdit = 0,
  reading = "original",
  layer = null,
  head = null,
  fromDraft = false,
  onProofread = null,
}: {
  kind: "doc" | "pdf";
  /** The full text's level, once read (reading-experience 1.2, 3.4). */
  level: ShownTextLevel | null;
  paper: LiteratureSearchItem;
  /** The top bar is narrower than 640 px: the title replaces the source. */
  narrow: boolean;
  pdf: PdfControls | null;
  back: { label: string; go(): void } | null;
  line: HeaderLine | null;
  scroller: HTMLElement | null;
  /** The full text's reading scale (“110%”) when it shows (spec 1.2). */
  scaleText?: string | null;
  /** Bumped to put the focus in the PDF's page field. */
  pageEdit?: number;
  /** The full text's reading shown (reading-experience 9). */
  reading?: DocumentTextMode;
  /** The reading layer, for a paper with layers (spec 1.2). */
  layer?: HeaderLayer | null;
  /**
   * The running head of the reading copy (reading-experience 3.1): the
   * section at the reading place, centred, and its PDF page, at the right.
   */
  head?: { section: string | null; page: number | null } | null;
  /** The PDF's translated pages come from a text nobody proofread (ADR 0089). */
  fromDraft?: boolean;
  /** “校对全文” beside it; null where it cannot be asked for. */
  onProofread?: (() => void) | null;
}) {
  const [faded, setFaded] = useState<HeaderLine | null>(null);
  useEffect(() => {
    if (!line?.transient) return;
    setFaded(null);
    const fade = () => setFaded(line);
    const timer = setTimeout(fade, 8000);
    // The next scroll by the reader, not the one that brought the text here.
    let armed = false;
    const arm = requestAnimationFrame(() =>
      requestAnimationFrame(() => (armed = true)),
    );
    const onScroll = () => {
      if (armed) fade();
    };
    scroller?.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      clearTimeout(timer);
      cancelAnimationFrame(arm);
      scroller?.removeEventListener("scroll", onScroll);
    };
  }, [line, scroller]);
  const shown = line && faded !== line ? line : null;
  const journal = kind === "doc" && !narrow ? runningJournal(paper) : null;
  const left = narrow ? paperTitle(paper) : (journal ?? paperSource(paper));
  return (
    <>
      <span
        className="reader-page-header-source"
        title={left}
        data-journal={journal ? true : undefined}
      >
        {left}
      </span>
      {kind === "doc" ? (
        <span
          className="reader-page-header-section"
          title={head?.section ?? undefined}
        >
          {head?.section ?? ""}
        </span>
      ) : null}
      <span className="reader-page-header-view">
        {back ? (
          <button
            type="button"
            className="reader-page-header-back"
            title="Alt+←"
            onClick={back.go}
          >
            ↩ 回到{back.label.startsWith("¶") ? " " : ""}
            {back.label}
          </button>
        ) : null}
        <ViewText
          kind={kind}
          pdf={pdf}
          level={level}
          reading={reading}
          scaleText={scaleText}
          pageEdit={pageEdit}
          layer={layer}
          fromDraft={fromDraft}
          onProofread={onProofread}
        />
      </span>
      {kind === "doc" ? (
        <span className="reader-page-header-folio">
          {head?.page ? `第 ${head.page} 页` : ""}
        </span>
      ) : null}
      {shown ? <PageHeaderLine line={shown} /> : null}
    </>
  );
}
/** The line below the page header's rule (spec 1.2), with its one action. */
export function PageHeaderLine({ line }: { line: HeaderLine }) {
  return (
    <p
      className="reader-page-header-line"
      role="status"
      data-transient={line.transient || undefined}
    >
      {/* One line: what does not fit is cut, and shows in full on hover. */}
      <span className="reader-page-header-line-text" title={line.text}>
        {line.text}
      </span>
      {line.action ? (
        <button
          type="button"
          className="reader-page-header-action"
          onClick={line.action.run}
        >
          {line.action.label}
        </button>
      ) : null}
    </p>
  );
}
