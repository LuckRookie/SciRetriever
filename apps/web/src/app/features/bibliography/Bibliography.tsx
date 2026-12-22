import type { ReactNode } from "react";
import {
  PUBLICATION_FORM_LABELS,
  type LiteratureSearchItem,
  type SearchExcerpt,
} from "@sciretriever/contracts";
import { RichTitle } from "../../components/index.js";
import { paperAuthors, paperTitleParts } from "../../data/library.js";
import { Excerpt } from "../retrieval/Excerpt.js";
import { excerptPieces, unmarked } from "../retrieval/excerpt-pieces.js";
import { MaterialLevel } from "./material-level.js";
import "./bibliography.css";

const CJK = /[㐀-鿿豈-﫿]/u;
/** Journal names are italic in Latin script only; CJK has no true italic. */
export function Venue({ name }: { name: string | null | undefined }) {
  if (!name) return <span className="paper-venue-missing">期刊未提供</span>;
  return CJK.test(name) ? <span>{name}</span> : <i>{name}</i>;
}

/**
 * The note on a paper's bibliography (page specs “界面用词”, literature
 * materials 8.4): “书目不全” while it still lacks parts, else “书目来自原文”
 * when it was read only from the PDF's own text. Lacking parts comes first:
 * then the bibliography has not been read yet.
 */
export function bibliographyNote(
  item: LiteratureSearchItem,
): "书目不全" | "书目来自原文" | null {
  if (item.needs_metadata) return "书目不全";
  if (item.bibliography_from_original_text) return "书目来自原文";
  return null;
}

/** What kind of paper and when: “期刊论文 · 2024”. */
export function paperKind(item: LiteratureSearchItem): string {
  const m = item.literature.metadata;
  return [
    m.publication_form ? PUBLICATION_FORM_LABELS[m.publication_form] : null,
    m.publication_year,
  ]
    .filter((part) => part !== null && part !== undefined)
    .join(" · ");
}
/**
 * A paper's bibliography as one block: what kind and when, the title, its
 * authors, where it appeared, what the library holds of it with the caller's
 * actions, then the abstract, keywords, tags and the caller's folders line.
 * The library's preview shows it; the reader's bibliography page shows the
 * same (plan 25 block 30).
 */
export function BibliographyContent({
  item,
  actions,
  heading = "h2",
  kind: showKind = true,
  holdings = true,
  attachments,
  hits,
  abstract,
  place,
  folders,
}: {
  /** A paper's detail also says whether lane 2 still runs. */
  item: LiteratureSearchItem & { readonly lane2_running?: boolean };
  /** Where the paper stands, before the actions: in 最近删除, when and from where. */
  place?: ReactNode;
  /** “打开阅读”, “获取 PDF”: what the place showing it lets one do. */
  actions?: ReactNode;
  /** “附件 n（…）” under the actions (page specs “右栏”); the library's. */
  attachments?: ReactNode;
  /** Where a search's words stand in the paper, before the abstract; the library's. */
  hits?: ReactNode;
  /** The abstract with a search's words marked, once that is read. */
  abstract?: SearchExcerpt | null;
  /** The title's heading level where the block sits. */
  heading?: "h1" | "h2";
  /** The kind and year line; the reader's page header carries it instead. */
  kind?: boolean;
  /** Tags and what the library holds; the reader's page says that its own way. */
  holdings?: boolean;
  /** The folders the paper is in, last (page specs “右栏”); the library's. */
  folders?: ReactNode;
}) {
  const m = item.literature.metadata;
  const doi = m.identifiers.find((id) => id.namespace === "doi")?.value;
  const kind = paperKind(item);
  const note = bibliographyNote(item);
  const issue = [
    m.volume ? `${m.volume} 卷` : null,
    m.issue ? `${m.issue} 期` : null,
    m.pages ? `${m.pages} 页` : null,
  ].filter(Boolean);
  const terms = m.keywords.length ? m.keywords : m.subject_terms;
  const Title = heading;
  return (
    <div className="bibliography">
      {kind && showKind ? <p className="bibliography-kind">{kind}</p> : null}
      <Title className="bibliography-title">
        <RichTitle parts={paperTitleParts(item)} />
      </Title>
      <p className="bibliography-authors">{paperAuthors(item)}</p>
      <p className="bibliography-source">
        <Venue name={m.venue} />
        {m.publication_year ? ` · ${m.publication_year}` : " · 年份未提供"}
        {issue.length ? ` · ${issue.join(" ")}` : null}
        {doi ? (
          <>
            {" · "}
            <a
              href={`https://doi.org/${encodeURI(doi)}`}
              target="_blank"
              rel="noreferrer"
            >
              doi:{doi}
            </a>
          </>
        ) : null}
      </p>
      {/* What the library holds and what to do with it come before the
          abstract: they are what a reader decides by. */}
      {holdings ? (
        <p className="bibliography-material">
          <span>材料</span>
          {/* The material level, with organizing when unfinished in the
              same badge (ADR 0086 §2, page specs “右栏”). */}
          <MaterialLevel item={item} note="bibliography-note" />
          {note ? <span className="bibliography-note">{note}</span> : null}
        </p>
      ) : null}
      {place}
      {actions ? <div className="bibliography-actions">{actions}</div> : null}
      {attachments}
      {hits}
      <section className="bibliography-part" aria-label="摘要">
        <h3>摘要</h3>
        <p>
          {m.abstract ? (
            <Excerpt pieces={excerptPieces(abstract ?? unmarked(m.abstract))} />
          ) : (
            "尚未提供摘要。"
          )}
        </p>
      </section>
      {terms.length ? (
        <p className="bibliography-terms">
          <span>{m.keywords.length ? "关键词" : "主题词"}</span>
          {terms.join(" · ")}
        </p>
      ) : null}
      {/* Names only, the primary one weighted (page specs “右栏”): who put
          a tag there and why are read in the reader's “编辑标签”. */}
      {holdings && item.tags?.length ? (
        <p className="bibliography-tags" role="group" aria-label="标签">
          <span>标签</span>
          {item.tags.map((tag) => (
            <span
              key={tag.tag_id}
              className={tag.rank === 1 ? "paper-tag primary" : "paper-tag"}
            >
              {tag.name}
            </span>
          ))}
        </p>
      ) : null}
      {folders}
    </div>
  );
}
