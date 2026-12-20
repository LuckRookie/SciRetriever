import type {
  GeneratedKnowledgeContextItem,
  KnowledgeContextBundle,
  KnowledgeContextItem,
  LiteratureDetail,
} from "@sciretriever/contracts";

/** The translation language of a hit on the library's translation; null for any other. */
export const translatedHit = (item: KnowledgeContextItem) =>
  "matched" in item && item.matched === "translation"
    ? (item.language ?? "zh-Hans")
    : null;
const textOf = (item: KnowledgeContextItem) =>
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
  // A result read from proofread and unproofread full texts alike.
  if (item.text_level === "mixed") return "全文 · 部分未校对";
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

/** Why a result is out of date, in plain words. */
const STALE_REASONS: Record<string, string> = {
  "content-version-changed": "所读全文已更新",
  "method-changed": "算子已更新",
  "description-version-changed": "所用书目或标签已变化",
};
/** Why a result is “已过时”, or null for a current one. */
export function staleReason(item: GeneratedKnowledgeContextItem) {
  if (item.freshness !== "stale") return null;
  return [
    ...new Set(
      item.freshness_reasons.map(
        (reason) => STALE_REASONS[reason] ?? "来源已变化",
      ),
    ),
  ].join("；");
}
/** “覆盖 m/n” when the result read only some of its inputs. */
export const coverageNote = ({
  result_coverage: c,
}: GeneratedKnowledgeContextItem) =>
  c.status === "complete" ? null : `覆盖 ${c.covered_inputs}/${c.total_inputs}`;

/** One sentence per result-branch gap, counted; other gaps are the index line's. */
const GAP_WORDS: Record<string, (count: number) => string> = {
  "result-source-missing": (n) => `${n} 条算子结果所需的文件缺失，未能列出。`,
  "result-source-corrupt": (n) => `${n} 条算子结果所需的文件已损坏，未能列出。`,
  "result-index-unverified": () => "索引正在后台核对，结果可能不全。",
  "result-index-stale": () =>
    "索引还没跟上新的算子结果，这次可能缺少最新的命中。",
  "result-index-unavailable": () => "索引暂时不可用，这次没有列出算子结果。",
};
export function gapNotes(gaps: KnowledgeContextBundle["gaps"]) {
  const counts = new Map<string, number>();
  for (const { code } of gaps)
    if (GAP_WORDS[code]) counts.set(code, (counts.get(code) ?? 0) + 1);
  return [...counts].map(([code, count]) => GAP_WORDS[code]!(count));
}
