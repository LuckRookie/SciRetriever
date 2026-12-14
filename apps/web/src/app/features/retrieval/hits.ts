import type {
  KnowledgeContextItem,
  LiteratureDetail,
} from "@sciretriever/contracts";
import { paperCitation, paperTitle } from "../../data/library.js";
import { retrievalStrings } from "../../strings.js";

/** The translation language of a hit on the library's translation; null for any other. */
export const translatedHit = (item: KnowledgeContextItem) =>
  "matched" in item && item.matched === "translation"
    ? (item.language ?? "zh-Hans")
    : null;
export const textOf = (item: KnowledgeContextItem) =>
  item.kind === "generated-result"
    ? item.text || "该结果超过本次预算，可打开完整结果。"
    : item.text;
export const kindOf = (item: KnowledgeContextItem) =>
  item.kind === "generated-result"
    ? item.processor_id === "knowledge-synthesis"
      ? "synthesis"
      : "knowledge"
    : item.kind === "metadata"
      ? "metadata"
      : "source";
/**
 * Where a hit sits in its paper: the section, and the PDF page when the
 * search answer carries one. Only the fields the answer already has are used.
 */
function hitLocation(item: KnowledgeContextItem): {
  section: string | null;
  pages: string | null;
} {
  if (item.kind !== "source-text") return { section: null, pages: null };
  // The first evidence entry may be the section heading placed before the hit.
  const evidence =
    item.evidence.length > 1 ? item.evidence.slice(1) : item.evidence;
  const pages = evidence
    .map((entry) =>
      "page_region" in entry && entry.page_region
        ? entry.page_region.page
        : null,
    )
    .filter((page): page is number => page !== null);
  const first = pages.length ? Math.min(...pages) : null,
    last = pages.length ? Math.max(...pages) : null;
  return {
    section: item.section_title?.trim() || null,
    pages:
      first === null
        ? null
        : first === last
          ? `第 ${first} 页`
          : `第 ${first}–${last} 页`,
  };
}
/** The location in words: section and page, or what kind of hit it is. */
export function hitPlace(
  item: KnowledgeContextItem,
  paperTitle: string | null,
): string {
  const kind = kindOf(item);
  if (kind !== "source")
    return kind === "metadata"
      ? "书目与摘要"
      : kind === "synthesis"
        ? "综合结果"
        : "加工结果";
  const place = hitLocation(item);
  // A “section” that is the paper's own title names nothing the group does not.
  const section =
    place.section &&
    paperTitle &&
    place.section.toLocaleLowerCase() === paperTitle.trim().toLocaleLowerCase()
      ? null
      : place.section;
  return [section, place.pages].filter(Boolean).join(" · ") || "正文";
}
/**
 * The hit's text level, in the reader's running-head words. A long document
 * went through the simplified pipeline and was not proofread page by page;
 * its marker belongs to the primary PDF's text, so only hits there carry it.
 */
export function hitLevel(
  item: KnowledgeContextItem,
  paper: LiteratureDetail | undefined,
): string | null {
  if (!("text_level" in item) || !item.text_level) return null;
  if (item.text_level === "draft") return "全文 · 未校对";
  return paper?.long_document &&
    item.reference.kind === "document" &&
    item.reference.asset_id === paper.primary_pdf?.asset.asset_id
    ? "全文 · 未逐页校对"
    : "全文 · 已校对";
}
/** The hit's own text, without a heading or title the line above already names. */
export function hitText(
  item: KnowledgeContextItem,
  paperTitle: string | null,
): string {
  const lines = textOf(item).split("\n");
  const plain = (line: string) =>
    line
      .replace(/^#{1,6}[ \t]+/u, "")
      .trim()
      .toLocaleLowerCase();
  const repeated = new Set(
    [item.kind === "source-text" ? item.section_title : null, paperTitle]
      .filter((value): value is string => !!value)
      .map((value) => value.trim().toLocaleLowerCase()),
  );
  // A metadata hit begins with the paper's title, which the group shows.
  if (item.kind === "metadata") lines.shift();
  while (
    lines.length > 1 &&
    (!plain(lines[0]!) || repeated.has(plain(lines[0]!)))
  )
    lines.shift();
  return lines.join("\n");
}
/**
 * The chosen hits as Markdown for a person (page specs “全文检索”): the
 * quote, the paper's reference as the reader's “复制引用” writes it, and
 * where in the paper the quote sits. A translated hit says so on that last
 * line. The fixed references for an Agent stay in the JSON export.
 */
export function contextMarkdown(
  items: readonly KnowledgeContextItem[],
  paper: (id: string) => LiteratureDetail | undefined,
): string {
  return items
    .map((item) => {
      const papers = (
        item.kind === "generated-result"
          ? item.source_literature_ids
          : [item.literature_id]
      )
        .map(paper)
        .filter((found): found is LiteratureDetail => !!found);
      const title =
        item.kind === "generated-result" || !papers[0]
          ? null
          : paperTitle(papers[0]);
      const quote = hitText(item, title)
        .replace(/^#{1,6}[ \t]+/gmu, "")
        .trimEnd()
        .split("\n")
        .map((line) => `> ${line}`.trimEnd())
        .join("\n");
      const language = translatedHit(item);
      const place = language
        ? `${hitPlace(item, title)} · ${retrievalStrings.translatedNote(language)}`
        : hitPlace(item, title);
      return [quote, ...papers.map(paperCitation), place].join("\n\n");
    })
    .join("\n\n---\n\n");
}
