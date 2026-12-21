import type { ReactNode } from "react";
import type {
  LiteratureSearchItem,
  MaterialLevel,
  MinMaterialLevel,
  ProcessorMaterialLevel,
} from "@sciretriever/contracts";
import type { StatusTone } from "../../components/index.js";
import { statusLabels } from "../../strings.js";

/**
 * A paper's material level and what its words are (ADR 0086 §2, page specs
 * “界面用词”): what the paper can be used for now, apart from how far its
 * organizing went. The levels nest: a higher one has every lower one.
 */

/** The quick filters' words: “at least this level”, so they overlap. */
export const LEVEL_FILTER_LABELS: Readonly<Record<MinMaterialLevel, string>> = {
  original: "有 PDF",
  text: "有全文",
  proofread: "已校对",
};
/** One paper's level in words, as its material line says it. */
export const LEVEL_LABELS: Readonly<Record<MaterialLevel, string>> = {
  none: statusLabels.UNREVIEWED!,
  original: "有 PDF",
  text: "全文未校对",
  proofread: "已校对",
};
/** What an operator needs, in words: “本算子需要已校对的全文”. */
const NEEDED: Readonly<Record<ProcessorMaterialLevel, string>> = {
  text: "全文",
  proofread: "已校对的全文",
};
/** What a paper has, after “目前”. */
const HELD: Readonly<Record<MaterialLevel, string>> = {
  none: "只有书目",
  original: "只有 PDF，尚无全文",
  text: "只有未校对的全文",
  proofread: "已有已校对的全文",
};
/** What the papers an operator or a snapshot leaves out lack, after “n 篇”. */
export const LACKING: Readonly<Record<ProcessorMaterialLevel, string>> = {
  text: "尚无全文",
  proofread: "尚无已校对的全文",
};
/** Lane 2 (reading layers, translation, alignment) still running. */
const LANE2_RUNNING = "译文与配号仍在生成";

const RANK: Readonly<Record<MaterialLevel, number>> = {
  none: 0,
  original: 1,
  text: 2,
  proofread: 3,
};
export const levelMeets = (
  actual: MaterialLevel,
  needed: MinMaterialLevel,
): boolean => RANK[actual] >= RANK[needed];

/**
 * The paper's level, read the way the service reads it when it filters
 * (`literature/query.ts`): only the primary PDF counts, so without one (or
 * with it withdrawn) the paper has none, whatever a supplement's text is;
 * then the default text's level, else the PDF alone.
 */
export function materialLevel(item: LiteratureSearchItem): MaterialLevel {
  if (item.missing_step === "primary-pdf") return "none";
  if (item.text_level === "proofread") return "proofread";
  if (item.text_level === "draft") return "text";
  return "original";
}

/**
 * Why an operator leaves a paper out (`needs-text` / `needs-proofread`), in
 * the operator's terms: “本算子需要已校对的全文；目前只有未校对的全文”.
 */
export function materialShortfall(
  needed: ProcessorMaterialLevel,
  actual: MaterialLevel,
): string {
  return `本算子需要${NEEDED[needed]}；目前${HELD[actual]}`;
}

/**
 * The level an operator declares (`min_material_level` in the processor
 * list); a service that does not say keeps the built-in operators' levels.
 */
export function operatorNeeds(
  operator: string,
  registry: readonly Record<string, unknown>[] | undefined,
): ProcessorMaterialLevel {
  const declared = registry?.find((p) => p.id === operator)?.min_material_level;
  if (declared === "text" || declared === "proofread") return declared;
  return operator === "records" || operator === "labels" ? "text" : "proofread";
}
/** A paper of an operator's scope, as its gaps are worded. */
export interface ScopePaper {
  readonly title: string;
  readonly level: MaterialLevel;
}
/** The papers below a level, each with what the operator needs and holds. */
export function scopeGaps(
  data: { papers: readonly ScopePaper[] } | undefined,
  needed: ProcessorMaterialLevel,
): string[] {
  return (data?.papers ?? [])
    .filter((paper) => !levelMeets(paper.level, needed))
    .map(
      (paper) => `${paper.title} · ${materialShortfall(needed, paper.level)}`,
    );
}
/**
 * How many papers a snapshot fixed and how many it left out for lacking the
 * level it admits by (default proofread).
 */
export function snapshotCountWords(
  snapshot: Record<string, unknown>,
  when: "created" | "detail",
): string {
  const members = Number(snapshot.member_count).toLocaleString(),
    excluded = Number(snapshot.excluded_count),
    level = snapshot.min_material_level === "text" ? "text" : "proofread",
    left = excluded
      ? `；${when === "created" ? "" : "创建时"}${excluded.toLocaleString()} 篇${LACKING[level]}，未纳入`
      : "";
  return when === "created"
    ? `已固定 ${members} 篇${left}。`
    : `${members} 篇文献${left}。`;
}

/**
 * How far organizing went, when it is not finished (ADR 0086 §2: READY is
 * organizing done). A paper being parsed or failed says so; one with a PDF
 * or an unproofread text that waits for 解析全文 says nothing more, its level
 * already does.
 */
export function organizingWords(item: LiteratureSearchItem): string | null {
  const status = item.literature.status;
  if (status === "ARCHIVING" || status === "ARCHIVE_FAILED")
    return statusLabels[status]!;
  if (status === "EXCLUDED") return statusLabels.EXCLUDED!;
  // “书目不全” is the bibliography's own note, beside the badge.
  if (status !== "ASSET_READY" || item.missing_step === "metadata") return null;
  if (item.missing_step === "tags") return "标签待补";
  return materialLevel(item) === "proofread" ? "整理未完成" : null;
}

/**
 * The colour of the material line (design core rule 5, the 2026-10-23
 * colours): being parsed and having failed keep their own; otherwise the
 * level's — proofread green, a PDF or an unproofread text blue, no PDF grey,
 * and no PDF found after every route purple.
 */
function materialLevelTone(item: LiteratureSearchItem): StatusTone {
  const status = item.literature.status;
  if (status === "ARCHIVING") return "archiving";
  if (status === "ARCHIVE_FAILED") return "problem";
  if (status === "EXCLUDED") return "other";
  const level = materialLevel(item);
  if (level === "proofread") return "done";
  if (level !== "none") return "pdf";
  return item.needs_manual_pdf ? "unavailable" : "other";
}

/**
 * A paper's material badge, the same in the library's rows and table, the
 * right column, the reader's information, duplicates and the command
 * palette: the level, and in the same badge how organizing stands when it
 * is not finished (“已校对 · 标签待补”), then the place's own `children`.
 * A software item keeps its quiet “代码”.
 */
export function MaterialLevelBadge({
  item,
  children,
}: {
  item: LiteratureSearchItem;
  children?: ReactNode;
}) {
  if (item.software)
    return (
      <span className="paper-status" data-state="SOFTWARE">
        {statusLabels.SOFTWARE}
      </span>
    );
  const level = materialLevel(item);
  const organizing = level === "none" ? null : organizingWords(item);
  return (
    <span
      className="paper-status"
      data-level={level}
      data-tone={materialLevelTone(item)}
    >
      {level === "none" && item.needs_manual_pdf
        ? statusLabels.UNAVAILABLE
        : LEVEL_LABELS[level]}
      {organizing ? <small>{organizing}</small> : null}
      {children}
    </span>
  );
}

/**
 * The material line's contents: the badge, then lane 2 still running as a
 * quiet note in the place's own secondary class (never “正在解析全文”).
 */
export function MaterialLevel({
  item,
  note,
}: {
  item: LiteratureSearchItem & { readonly lane2_running?: boolean };
  note: string;
}) {
  return (
    <>
      <MaterialLevelBadge item={item} />
      {item.lane2_running ? (
        <span className={note}>{LANE2_RUNNING}</span>
      ) : null}
    </>
  );
}
