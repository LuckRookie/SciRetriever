import type { LibraryQuery } from "@sciretriever/contracts";
import type { QueryApplication } from "../../bootstrap/application.js";
import { foldersOf } from "../find/names.js";
import { named } from "../read/voice.js";

/** The page's own words for what a list is narrowed by, those in common use. */
const NAMES: Readonly<Record<string, string>> = {
  title: "标题",
  author: "作者",
  venue: "期刊",
  keywords: "作者关键词",
  intake_batch_ids: "导入批次",
  publication_year_from: "起始年份",
  publication_year_to: "结束年份",
  min_material_level: "材料",
  has_primary_pdf: "有主 PDF",
  needs_manual_pdf: "没找到 PDF",
  needs_metadata: "书目不全",
  recently_opened: "最近读过的",
  original: "有 PDF",
  text: "有全文",
  proofread: "已校对",
  true: "是",
  false: "否",
};
const SCOPE = "text match_in folder tags collection_scope deleted";

/** Which papers a list is of, and the conditions in use, in words. */
export async function describeQuery(
  q: QueryApplication,
  query: LibraryQuery,
  signal: AbortSignal,
): Promise<readonly [scope: string, conditions: readonly string[]]> {
  const { folder, tags, text, collection_scope: kept } = query,
    said = [text && `检索词“${named(text)}”`];
  if (tags?.ids.length) {
    const some = tags.ids.slice(0, 10).map((id) => q.tags!.get(id, signal)),
      names = (await Promise.all(some)).flatMap((found) =>
        found ? named(found.tag.name_zh || found.tag.name_en) : [],
      ),
      left = tags.ids.length - names.length;
    said.push(
      `标签：${[...names, ...(left ? [`另有 ${left} 个标签`] : [])].join("、")}`,
    );
  }
  let others = 0;
  for (const [key, value] of Object.entries(query)) {
    const none = value === null || (Array.isArray(value) && !value.length);
    if (none || SCOPE.split(" ").includes(key)) continue;
    if (value === false && key !== "has_primary_pdf") continue;
    const words = [value].flat().map((v) => NAMES[String(v)] ?? String(v));
    if (NAMES[key]) said.push(`${NAMES[key]}：${named(words.join("、"))}`);
    else others++;
  }
  if (others) said.push(`另有 ${others} 个条件`);
  const place =
    folder &&
    (await foldersOf(q, signal)).find((f) => f.folder_id === folder.id);
  return [
    query.deleted
      ? "最近删除"
      : folder
        ? `文件夹“${place ? named(place.path) : "（已删除）"}”`
        : { candidates: "文献池", all: "文献库和文献池", collected: "文献库" }[
            kept ?? "all"
          ],
    said.filter((part) => typeof part === "string"),
  ];
}
