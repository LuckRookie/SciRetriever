import type { ReactNode } from "react";
import {
  PUBLICATION_FORM_LABELS,
  type IntakeOrigin,
  type LiteratureSearchItem,
} from "@sciretriever/contracts";
import { Venue } from "../bibliography/Bibliography.js";
import { languageName, localTime, shortTime } from "../../strings.js";
import { useFolders, usePaperFolders } from "./Folders.js";
import { TEXT_LEVEL_LABELS } from "./conditions.js";
import { columnAlign, type ColumnId } from "./columns.js";

const CJK = /[㐀-鿿豈-﫿]/u;
/**
 * The first author as a table cell says it (page specs “单元格”): the family
 * name, a Chinese name whole, “等” after it when there are more.
 */
function firstAuthorName(item: LiteratureSearchItem): string {
  const [first, ...rest] = item.literature.metadata.authors;
  if (!first) return "";
  const name =
    CJK.test(first.display_name) || !first.family_name
      ? first.display_name ||
        [first.family_name, first.given_name].filter(Boolean).join("")
      : first.family_name;
  return rest.length ? `${name} 等` : name;
}
const ORIGIN_LABELS: Readonly<Record<IntakeOrigin, string>> = {
  page: "网页收藏",
  file: "文件",
  import: "导入",
  citation: "引用扩展",
  topic: "主题发现",
  manual: "手动添加",
  // Papers from before the intake record kept its route.
  legacy: "早期导入",
};
/** “7(4): 615–626”. */
function issueLine(item: LiteratureSearchItem): string {
  const { volume, issue, pages } = item.literature.metadata;
  const head = `${volume ?? ""}${issue ? `(${issue})` : ""}`;
  const range = pages?.replace(/-+/gu, "–") ?? "";
  return head && range ? `${head}: ${range}` : head || range;
}
function tagsLine(item: LiteratureSearchItem) {
  const tags = [...(item.tags ?? [])].sort((a, b) => a.rank - b.rank);
  if (!tags.length) return null;
  const names = tags.slice(0, 2).map((tag) => tag.name);
  return {
    text: `${names.join("、")}${tags.length > 2 ? ` +${tags.length - 2}` : ""}`,
    title: tags.map((tag) => tag.name).join("、"),
  };
}
function Time({ value }: { value: string | null | undefined }) {
  return value ? (
    <time dateTime={value} title={localTime(value)}>
      {shortTime(value)}
    </time>
  ) : null;
}
/** Each folder by its own name (a name may hold “ / ”), its path on hover. */
function FoldersCell({ ids }: { ids: readonly string[] | undefined }) {
  const paths = usePaperFolders(ids);
  const items = useFolders().data?.items;
  if (!paths.length) return null;
  const name = (id: string) =>
    items?.find((folder) => folder.folder_id === id)?.name;
  return (
    <span title={paths.map((path) => path.label).join("\n")}>
      {paths.map((path) => name(path.id) ?? path.label).join("、")}
    </span>
  );
}
/** One column's words for one paper; nothing at all when it has none. */
function cell(
  id: ColumnId,
  item: LiteratureSearchItem,
  material: ReactNode,
): ReactNode {
  const m = item.literature.metadata;
  switch (id) {
    case "author":
      return firstAuthorName(item) || null;
    case "year":
      return m.publication_year ?? null;
    case "venue":
      return m.venue ? <Venue name={m.venue} /> : null;
    case "added":
      return <Time value={item.added_at} />;
    case "opened":
      return <Time value={item.last_opened_at} />;
    case "material":
      return material;
    case "publisher":
      return m.publisher;
    case "type":
      return item.literature.version_role === "preprint"
        ? "预印本"
        : m.publication_form
          ? PUBLICATION_FORM_LABELS[m.publication_form]
          : null;
    case "issue":
      return issueLine(item) || null;
    case "doi":
      return m.identifiers.find((i) => i.namespace === "doi")?.value ?? null;
    case "language":
      return m.language ? languageName(m.language) : null;
    case "tags": {
      const tags = tagsLine(item);
      return tags ? <span title={tags.title}>{tags.text}</span> : null;
    }
    case "folders":
      return <FoldersCell ids={item.folder_ids} />;
    case "attachments": {
      const counts = item.child_counts;
      if (!counts) return null;
      return (
        [
          ["笔记", counts.notes],
          ["文件", counts.files],
          ["链接", counts.links],
        ] as const
      )
        .filter(([, n]) => n > 0)
        .map(([name, n]) => `${name} ${n.toLocaleString()}`)
        .join(" · ");
    }
    case "proofread":
      return item.text_level ? TEXT_LEVEL_LABELS[item.text_level] : null;
    case "origin":
      return item.intake_origin ? ORIGIN_LABELS[item.intake_origin] : null;
    case "differences":
      return item.draft_facts?.differs_segments.toLocaleString() ?? null;
    case "scanned":
      return item.draft_facts?.image_only_pages.toLocaleString() ?? null;
    default: {
      const unhandled: never = id;
      return unhandled;
    }
  }
}
/** The cells after the title, in the head's order (page specs “单元格”). */
export function TableCells({
  item,
  columns,
  material,
}: {
  item: LiteratureSearchItem;
  columns: readonly ColumnId[];
  /** The material column: the row's state, or the work in progress. */
  material: ReactNode;
}) {
  return columns.map((id) => (
    <span
      key={id}
      role="cell"
      className="library-table-cell"
      data-column={id}
      data-align={columnAlign(id)}
    >
      {cell(id, item, material)}
    </span>
  ));
}
