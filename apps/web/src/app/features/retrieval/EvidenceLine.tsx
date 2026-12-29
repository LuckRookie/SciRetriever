import type {
  LibraryMatchLocation,
  SearchEvidenceItem,
  SearchEvidencePassage,
  SearchEvidenceResult,
  SearchExcerpt,
} from "@sciretriever/contracts";
import { useEffect, type ComponentProps, type ReactNode } from "react";
import { sourceParameters } from "../../../reading/source.js";
import { titleParts, titleText } from "../../../reading/title.js";
import { addressOf, navigate } from "../../data/url.js";
import type { ShellState } from "../../shell/context.js";
import { processorName } from "../../strings.js";
import { NARROW, useMedia } from "../library/columns.js";
import { excerptPieces, startNearHit } from "./excerpt-pieces.js";
import { Excerpt } from "./Excerpt.js";
import "./evidence.css";

/** Opens a paper as the shell does; the library notes the row as well. */
export type OpenPaper = ShellState["openPaper"];
export interface EvidencePaper {
  readonly id: string;
  readonly title: string;
}

/** A link within the workbench; its address opens the same in another tab. */
export function AddressLink({
  parameters,
  onGo = () => navigate(parameters, { clearSource: true }),
  ...link
}: {
  parameters: Record<string, string | null>;
  onGo?: () => void;
} & Omit<ComponentProps<"a">, "href" | "onClick" | "draggable">) {
  const { pathname, search } = addressOf(parameters, { clearSource: true });
  return (
    <a
      {...link}
      href={`${pathname}${search}`}
      // The row is what is dragged, not its link.
      draggable={false}
      onClick={(event) => {
        // A press that drew a selection, or one for another tab.
        if (
          event.defaultPrevented ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        event.preventDefault();
        onGo();
      }}
    />
  );
}
/** The reader, and the place in it, a passage stands at. */
function placeIn(
  paper: string,
  passage: SearchEvidencePassage,
): readonly ["doc" | "pdf", Record<string, string>] {
  if (passage.document_version_id === null)
    return [
      "pdf",
      {
        asset: passage.asset_id,
        assetHash: passage.asset_sha256,
        page: String(passage.page),
      },
    ];
  return [
    "doc",
    sourceParameters({
      kind: "document",
      literature_id: paper,
      document_version_id: passage.document_version_id,
      representation_sha256: passage.representation_sha256,
      asset_id: passage.asset_id,
      asset_sha256: null,
      start_utf8: passage.unit_start_utf8,
      end_utf8: passage.unit_end_utf8,
    }),
  ];
}
/**
 * A match, as a link to where it stands: a passage in the reader's full text,
 * or on its page of a PDF that is not parsed, a result in 加工.
 */
export function EvidenceLink({
  paper,
  passage,
  result,
  onOpen,
  ...link
}: {
  paper: EvidencePaper;
  onOpen: OpenPaper;
  children: ReactNode;
  className: string;
} & (
  | { passage: SearchEvidencePassage; result?: never }
  | { result: SearchEvidenceResult; passage?: never }
)) {
  // `from`: the way back is to these results.
  const [reader, place] = passage
    ? placeIn(paper.id, passage)
    : (["doc", { result: result.result_id }] as const);
  const source = { ...place, from: "ask" };
  const parameters = passage
    ? { literature: paper.id, reader, layer: null, ...source }
    : { view: "ext", literature: null, results: null, tab: null, ...source };
  return (
    <AddressLink
      {...link}
      parameters={parameters}
      {...(passage
        ? { onGo: () => onOpen(paper.id, reader, source, paper.title) }
        : {})}
    />
  );
}

/** The text of a PDF that is not parsed, and what to beware of. */
export const PDF_OWN_TEXT = "PDF 自带文字，未校对";

/** Where a passage stands: its section and page, what is known of them. */
export function passagePlace(
  { section_title, page }: SearchEvidencePassage,
  paperTitle: string,
): { section: string | null; page: string | null } {
  const section = titleText(titleParts(section_title));
  return {
    // A “section” that is the paper's own title says nothing of the place.
    section:
      section && section.toLowerCase() !== paperTitle.trim().toLowerCase()
        ? section
        : page === null
          ? "正文"
          : null,
    page: page === null ? null : `第 ${page.toLocaleString()} 页`,
  };
}
/** Passages in the paper's own text; its reference list is counted apart. */
export const bodyCount = (counts: {
  readonly total: number;
  readonly references: number;
}) => counts.total - counts.references;

/**
 * The one line that says why a paper is in the results (page specs
 * “行下的证据”): its text, else a result, else its abstract, or only the place
 * the search is narrowed to. Nothing for a match in the title or the authors.
 */
export function EvidenceLine({
  evidence,
  at,
  paper,
  columns,
  onOpen,
  onDrawn,
}: {
  /** Undefined until it is read; the row leaves no room for it. */
  evidence: SearchEvidenceItem | undefined;
  at: LibraryMatchLocation;
  paper: EvidencePaper;
  /** A table row's columns after its title; none in the list. */
  columns: readonly string[] | null;
  onOpen: OpenPaper;
  /** Told that the row is on screen, until what it gives back is called. */
  onDrawn: (id: string) => () => void;
}) {
  const narrow = useMedia(NARROW);
  useEffect(() => onDrawn(paper.id), [onDrawn, paper.id]);
  if (!evidence) return null;
  // In the table it stands under the title, as far as the material column.
  const material = columns?.indexOf("material") ?? -1;
  const cell = (line: ReactNode) =>
    columns ? (
      <div
        role="cell"
        className="paper-evidence-cell"
        style={{ gridColumn: `2 / ${material < 0 ? -2 : material + 3}` }}
      >
        {line}
      </div>
    ) : (
      line
    );
  const within = (place: LibraryMatchLocation) => at === "all" || at === place;
  // Two lines of text where the text is what was asked for. What stands
  // before the match leaves it inside them, on a phone's short lines too.
  const lines = at === "passage" ? 2 : 1,
    lead = lines === 1 ? 28 : narrow ? 40 : 90;
  const quote = (excerpt: SearchExcerpt) => (
    <Excerpt pieces={startNearHit(excerptPieces(excerpt), lead)} />
  );
  const { passages, results, abstract } = evidence;
  if (within("passage") && passages?.best) {
    const passage = passages.best,
      place = passagePlace(passage, paper.title),
      n = bodyCount(passages);
    const translated = passage.matched === "translation";
    return cell(
      <EvidenceLink className="paper-evidence" {...{ paper, passage, onOpen }}>
        <span className="paper-evidence-place">
          {passage.in_references ? (
            <span>仅在参考文献中</span>
          ) : (
            <>
              {place.section ? (
                <span
                  className="paper-evidence-section"
                  data-paged={place.page ? "" : undefined}
                >
                  {place.section}{" "}
                </span>
              ) : null}
              {place.page ? <span>{place.page} </span> : null}
            </>
          )}
          {translated ? <span>译文 </span> : null}
          {passage.document_version_id === null ? (
            <span title={PDF_OWN_TEXT}>PDF 自带文字 </span>
          ) : null}
        </span>
        <span
          className="paper-evidence-text"
          data-lines={lines}
          data-origin={translated ? "machine" : "author"}
          {...(translated && passage.language
            ? { lang: passage.language }
            : {})}
        >
          {quote(passage)}
        </span>
        {n > 1 || (n > 0 && passages.truncated) ? (
          <span className="paper-evidence-count">
            {" "}
            {passages.truncated ? "至少" : "共"} {n.toLocaleString()} 处
          </span>
        ) : null}
      </EvidenceLink>,
    );
  }
  if (within("result") && results?.best) {
    const result = results.best;
    return cell(
      <EvidenceLink className="paper-evidence" {...{ paper, result, onOpen }}>
        <span className="paper-evidence-place">
          <span>{processorName(result.processor_id)} </span>
          {result.freshness === "stale" ? <span>已过时 </span> : null}
        </span>
        <span
          className="paper-evidence-text"
          data-lines={1}
          data-origin="machine"
        >
          {quote(result)}
        </span>
      </EvidenceLink>,
    );
  }
  if (within("bibliography") && abstract)
    // Part of the row: a press on it chooses the row, as anywhere else.
    return cell(
      <div className="paper-evidence">
        <span className="paper-evidence-place">摘要 </span>
        <span
          className="paper-evidence-text"
          data-lines={1}
          data-origin="author"
        >
          {quote(abstract)}
        </span>
      </div>,
    );
  return null;
}
