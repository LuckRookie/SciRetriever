import type { LibraryQuery, TextLevel } from "@sciretriever/contracts";
import {
  MATERIAL_STATES,
  queryMaterialState,
} from "../../data/material-states.js";
import { pageQuery } from "../../data/library.js";
import { statusLabels } from "../../strings.js";
import { LEVEL_FILTER_LABELS } from "../bibliography/material-level.js";

/**
 * The library page's condition bar in words (page specs “文献库”): one
 * “名称：值” per condition, as its chips show them. The page adds what a
 * chip clears; 共同视野 names a scope an Agent sends with the same words.
 */
/** The draft-difference filter in words (page specs “界面用词”). */
export const DIFFERS_LABEL = "全文与 PDF 自带的文字不一致";
/** Text levels in words (page specs “文献库”, reading-experience 3.4). */
export const TEXT_LEVEL_LABELS = {
  draft: "未校对",
  proofread: "已校对",
} as const satisfies Record<TextLevel, string>;
export interface QueryCondition {
  readonly key: string;
  readonly label: string;
  readonly value: unknown;
}
/** Each condition of a query; `batchLabel` names its one batch. */
export function queryConditions(
  query: LibraryQuery,
  batchLabel: string,
): QueryCondition[] {
  return Object.entries(query).flatMap(([key, value]) => {
    const names: Record<string, string> = {
      author: "作者",
      venue: "期刊",
      keywords: "作者关键词",
      subject_terms: "主题词",
      intake_batch_ids: "批次",
      identifiers: "标识符",
      publication_year_from: "起始年份",
      publication_year_to: "结束年份",
      statuses: "状态",
      publication_forms: "出版形式",
      article_kinds: "文章性质",
      tags: "标签",
      needs_manual_pdf: statusLabels.UNAVAILABLE!,
      has_primary_pdf: "主 PDF",
      min_material_level: "材料",
      needs_metadata: "书目不全",
      text_levels: "文本等级",
      has_draft_differences: DIFFERS_LABEL,
      has_image_only_pages: "含扫描页",
    };
    // Folder and "recently read" are the page's scope, shown in its title;
    // the search words stay in the search box (page specs “文献库”).
    if (
      key === "text" ||
      key === "match_in" ||
      key === "folder" ||
      key === "recently_opened" ||
      key === "deleted" ||
      key === "collection_scope" ||
      value === null ||
      (value === false &&
        key !== "has_draft_differences" &&
        key !== "has_image_only_pages" &&
        key !== "has_primary_pdf") ||
      (Array.isArray(value) && !value.length)
    )
      return [];
    if (key === "tags" && !query.tags?.ids.length) return [];
    const label =
      key === "intake_batch_ids"
        ? query.intake_batch_ids.length === 1
          ? batchLabel
          : `${query.intake_batch_ids.length} 批`
        : key === "tags"
          ? `${query.tags!.ids.length} 个${query.tags!.mode === "primary" ? "主标签" : "标签"}`
          : key === "identifiers"
            ? query.identifiers.map((id) => id.value).join("、")
            : key === "statuses"
              ? query.statuses
                  .map(
                    (status) =>
                      MATERIAL_STATES.find((s) => s.tone === status)?.label ??
                      statusLabels[status],
                  )
                  .join("、")
              : key === "min_material_level" && query.min_material_level
                ? LEVEL_FILTER_LABELS[query.min_material_level]
                : key === "text_levels"
                  ? (query.text_levels ?? [])
                      .map((level) => TEXT_LEVEL_LABELS[level])
                      .join("、")
                  : key === "has_draft_differences" ||
                      key === "has_image_only_pages" ||
                      key === "has_primary_pdf"
                    ? value
                      ? "有"
                      : "无"
                    : key === "needs_metadata"
                      ? "是"
                      : Array.isArray(value)
                        ? value.join("、")
                        : String(value);
    return [{ key, label: `${names[key] ?? key}：${label}`, value }];
  });
}
/**
 * The quick filter selected (“有 PDF”) shows as its selected chip alone:
 * no condition chip repeats it (plan 25 block 30).
 */
export function quickFilterFields(query: LibraryQuery): ReadonlySet<string> {
  if (query.min_material_level) return new Set(["min_material_level"]);
  return typeof query.has_primary_pdf !== "boolean" && queryMaterialState(query)
    ? new Set(["statuses", "needs_manual_pdf"])
    : new Set();
}
/**
 * The bar as one line: the quick filter selected, then the chips (“有全文 ·
 * 起始年份：2020”); empty without conditions.
 */
export function conditionWords(
  query: LibraryQuery,
  batchLabel: string,
): string[] {
  const state = queryMaterialState(query);
  const quick = quickFilterFields(query);
  return [
    ...(query.min_material_level
      ? [LEVEL_FILTER_LABELS[query.min_material_level]]
      : quick.size
        ? [MATERIAL_STATES.find((s) => s.id === state)?.label ?? ""]
        : []),
    ...queryConditions(query, batchLabel)
      .filter((c) => !quick.has(c.key))
      .map((c) => c.label),
  ].filter(Boolean);
}
/**
 * A set of conditions by itself, away from the page: where the page would
 * look for them (its folder, “文献库”, or “全部文献” with the candidates),
 * then the bar's words.
 */
export function scopeWords(
  query: LibraryQuery,
  folderName: (id: string) => string | null | undefined,
  batchLabel: string,
): string[] {
  const { collection_scope } = pageQuery(query);
  const where = query.folder
    ? `${folderName(query.folder.id) ?? "文件夹"}${query.folder.include_descendants ? "" : "（只看本层）"}`
    : query.recently_opened
      ? "最近读过"
      : query.deleted
        ? "最近删除"
        : collection_scope === "candidates"
          ? "文献池"
          : collection_scope === "collected"
            ? "文献库"
            : "全部文献";
  return [where, ...conditionWords(query, batchLabel)];
}
