import { useEffect, useMemo, useState } from "react";
import type { LibraryQuery, LibrarySort } from "@sciretriever/contracts";
import type { MenuOption } from "../../components/index.js";
import { preferences } from "../../data/preferences.js";
import { record } from "../../data/wire.js";
import type { LibraryView } from "../../data/library.js";

/**
 * The library table's columns (page specs “表头、列与排序”): which are
 * shown, in what order and how wide, kept in this browser for every view.
 * The title is always the first column and takes the room left over.
 */
export type ColumnId =
  | "author"
  | "year"
  | "venue"
  | "added"
  | "material"
  | "opened"
  | "publisher"
  | "type"
  | "issue"
  | "doi"
  | "language"
  | "tags"
  | "folders"
  | "attachments"
  | "proofread"
  | "origin"
  | "differences"
  | "scanned";
/** A head of the table or of the list: the title or a column. */
export type HeadId = "title" | ColumnId;
interface ColumnSpec {
  readonly label: string;
  /** Default width in px. */
  readonly width: number;
  /** Numbers and dates: tabular figures; numbers to the right. */
  readonly align?: "end";
}
const COLUMN_SPECS: Readonly<Record<ColumnId, ColumnSpec>> = {
  author: { label: "作者", width: 120 },
  year: { label: "年份", width: 56, align: "end" },
  venue: { label: "期刊", width: 200 },
  added: { label: "添加时间", width: 128 },
  material: { label: "材料", width: 112 },
  opened: { label: "最近阅读", width: 128 },
  publisher: { label: "出版社", width: 160 },
  type: { label: "类型", width: 88 },
  issue: { label: "卷期页", width: 128 },
  doi: { label: "DOI", width: 200 },
  language: { label: "语言", width: 64 },
  tags: { label: "标签", width: 160 },
  folders: { label: "文件夹", width: 140 },
  attachments: { label: "附件", width: 120 },
  proofread: { label: "校对", width: 64 },
  origin: { label: "来源", width: 88 },
  differences: { label: "差异段数", width: 72, align: "end" },
  scanned: { label: "扫描页数", width: 72, align: "end" },
};
export const columnLabel = (id: HeadId) =>
  id === "title" ? "标题" : COLUMN_SPECS[id].label;
export const columnAlign = (id: ColumnId) => COLUMN_SPECS[id].align;
const DEFAULT_COLUMNS: readonly ColumnId[] = [
  "author",
  "year",
  "venue",
  "added",
  "material",
];
/** The chooser's order: the defaults, then the rest. */
const CHOOSABLE: readonly ColumnId[] = [
  ...DEFAULT_COLUMNS,
  "opened",
  "publisher",
  "type",
  "issue",
  "doi",
  "language",
  "tags",
  "folders",
  "attachments",
  "proofread",
  "origin",
];
/** A column that comes with a condition and goes with it. */
const CONDITION_COLUMNS = [
  { id: "differences", field: "has_draft_differences" },
  { id: "scanned", field: "has_image_only_pages" },
] as const satisfies readonly {
  id: ColumnId;
  field: keyof LibraryQuery;
}[];

/** A head's two orders: the first press, then the reverse. */
const HEAD_SORTS: Readonly<
  Partial<Record<HeadId, { first: LibrarySort; second: LibrarySort | null }>>
> = {
  title: { first: "title-asc", second: "title-desc" },
  author: { first: "author-asc", second: "author-desc" },
  venue: { first: "venue-asc", second: "venue-desc" },
  publisher: { first: "publisher-asc", second: "publisher-desc" },
  year: { first: "publication-year-desc", second: "publication-year-asc" },
  added: { first: "added-desc", second: "added-asc" },
  opened: { first: "opened-desc", second: "opened-asc" },
  // Only “many to few” exists for these two (technical 06 2.1.7).
  differences: { first: "draft-differences-desc", second: null },
  scanned: { first: "image-only-pages-desc", second: null },
};
/** The heads the list shows over its rows, in this order. */
export const LIST_HEADS: readonly HeadId[] = [
  "title",
  "author",
  "venue",
  "year",
  "added",
  "opened",
];
export const sortable = (id: HeadId) => HEAD_SORTS[id] !== undefined;
/**
 * Which of its orders a head stands in. The orders “最近加入” and “最近新增”
 * of older addresses and saved filters are 添加时间 now.
 */
export function headOrder(
  id: HeadId,
  sort: LibrarySort,
): "first" | "second" | null {
  const sorts = HEAD_SORTS[id];
  if (!sorts) return null;
  if (
    sort === sorts.first ||
    (id === "added" && (sort === "collected-desc" || sort === "intake-desc"))
  )
    return "first";
  return sort === sorts.second ? "second" : null;
}
/** What a press on a head sorts by: its first order, or the reverse once on it. */
export function nextSort(id: HeadId, sort: LibrarySort): LibrarySort | null {
  const sorts = HEAD_SORTS[id];
  if (!sorts) return null;
  return headOrder(id, sort) === "first" && sorts.second
    ? sorts.second
    : sorts.first;
}
export const ascending = (sort: LibrarySort) => sort.endsWith("-asc");

/** The one order a scope over 10,000 papers keeps, by the name of its head. */
export function sortLimitReason(allowed: LibrarySort): string {
  const name =
    allowed === "relevance"
      ? "相关度"
      : allowed === "opened-desc"
        ? "最近阅读"
        : "添加时间";
  return `超过 1 万篇时只能按${name}排序；请添加条件或缩小范围`;
}
/** The way back to that order, for the list's own button. */
export const allowedSortLabel = (allowed: LibrarySort) =>
  allowed === "relevance"
    ? "相关度"
    : allowed === "opened-desc"
      ? "最近阅读"
      : "添加时间";

/** What 添加时间 means where it stands, said on its head. */
export function addedMeaning(view: LibraryView, query: LibraryQuery): string {
  switch (view) {
    case "collected":
      return "添加时间：加入文献库的时间";
    case "folder":
      return query.folder?.include_descendants
        ? "添加时间：放进这个文件夹或其下级的最近一次"
        : "添加时间：放进这个文件夹的时间";
    case "batch":
      return "添加时间：这一批收进它的时间";
    default:
      return "添加时间：入库时间";
  }
}

/**
 * A condition just applied that brings its column sorts by that column,
 * many to few (page specs “随条件出现的列”); otherwise null.
 */
export function conditionSort(
  next: LibraryQuery,
  previous: LibraryQuery,
): LibrarySort | null {
  for (const { id, field } of CONDITION_COLUMNS)
    if (next[field] === true && previous[field] !== true)
      return HEAD_SORTS[id]!.first;
  return null;
}

export interface ColumnSettings {
  readonly columns: readonly ColumnId[];
  readonly widths: Readonly<Partial<Record<ColumnId, number>>>;
}
const COLUMNS_KEY = "sciretriever:library:columns:v1";
const MIN_WIDTH = 40;
const MAX_WIDTH = 600;
export const clampWidth = (width: number) =>
  Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width)));
const isChoosable = (value: unknown): value is ColumnId =>
  typeof value === "string" && (CHOOSABLE as readonly string[]).includes(value);
const isColumn = (value: string): value is ColumnId =>
  Object.hasOwn(COLUMN_SPECS, value);
const DEFAULT_SETTINGS: ColumnSettings = {
  columns: DEFAULT_COLUMNS,
  widths: {},
};
/** What this browser kept; anything it does not recognise is dropped. */
export function readColumnSettings(): ColumnSettings {
  try {
    const stored = preferences.read(COLUMNS_KEY);
    if (stored === null) return DEFAULT_SETTINGS;
    const { columns, widths } = record(JSON.parse(stored), "columns");
    const chosen = Array.isArray(columns)
      ? [...new Set(columns.filter(isChoosable))]
      : DEFAULT_COLUMNS;
    const kept: Partial<Record<ColumnId, number>> = {};
    if (widths && typeof widths === "object")
      for (const [id, width] of Object.entries(widths))
        if (isColumn(id) && typeof width === "number" && Number.isFinite(width))
          kept[id] = clampWidth(width);
    return { columns: chosen, widths: kept };
  } catch {
    return DEFAULT_SETTINGS;
  }
}
function writeColumnSettings(settings: ColumnSettings) {
  if (
    settings.columns.join() === DEFAULT_COLUMNS.join() &&
    !Object.keys(settings.widths).length
  )
    preferences.remove(COLUMNS_KEY);
  else preferences.write(COLUMNS_KEY, JSON.stringify(settings));
}
/** Moves `id` to stand before `target` (or last, with null). */
export function moveColumn(
  columns: readonly ColumnId[],
  id: ColumnId,
  target: ColumnId | null,
): ColumnId[] {
  const rest = columns.filter((column) => column !== id);
  const at = target === null ? rest.length : rest.indexOf(target);
  return at < 0 ? [...columns] : [...rest.slice(0, at), id, ...rest.slice(at)];
}

export const NARROW = "(max-width: 720px)";
const PHONE = "(max-width: 480px)";
export function useMedia(query: string) {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const media = matchMedia(query);
    const change = () => setMatches(media.matches);
    change();
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, [query]);
  return matches;
}
/** Where the 文件夹 column can be chosen (page specs “表头、列与排序”). */
const FOLDERS_VIEWS: readonly LibraryView[] = [
  "collected",
  "batch",
  "candidates",
  "search",
];
/** The grid of the head and of every row, as CSS. */
function template(columns: readonly ColumnId[], widths: ColumnWidths) {
  const width = (id: ColumnId) => widths[id] ?? COLUMN_SPECS[id].width;
  const fixed = columns.reduce((sum, id) => sum + width(id), 0);
  return {
    "--library-table-columns": [
      "var(--table-check)",
      "minmax(var(--table-title-min), 1fr)",
      ...columns.map((id) => `${width(id)}px`),
      "var(--table-tools)",
    ].join(" "),
    // The narrowest the rows go before the table scrolls sideways.
    "--library-table-width": `calc(var(--table-check) + var(--table-title-min) + ${fixed}px + var(--table-tools) + ${columns.length + 2} * var(--space-3) + 2 * var(--space-2))`,
  };
}
type ColumnWidths = Readonly<Partial<Record<ColumnId, number>>>;
/**
 * Which columns show, at what widths. At most 720 px wide the set is fixed
 * (the year and the materials; at most 480 px the materials) at the default
 * widths, with no column a condition brings: the title keeps room to be
 * read. The desktop choice is kept for when the window is wide again.
 */
export function tableLayout(
  settings: ColumnSettings,
  view: LibraryView,
  query: LibraryQuery,
  width: "wide" | "narrow" | "phone",
): { columns: readonly ColumnId[]; widths: ColumnWidths } {
  if (width !== "wide")
    return {
      columns: width === "phone" ? ["material"] : ["year", "material"],
      widths: {},
    };
  return {
    columns: [
      ...settings.columns.filter(
        (id) => id !== "folders" || FOLDERS_VIEWS.includes(view),
      ),
      ...CONDITION_COLUMNS.filter(({ field }) => query[field] === true).map(
        ({ id }) => id,
      ),
    ],
    widths: settings.widths,
  };
}

/**
 * The table's columns for the page: the chosen ones (or, at most 720 px
 * wide, the year and the materials only; at most 480 px, the materials),
 * then those the conditions bring; their grid; the chooser.
 */
export function useTableColumns(view: LibraryView, query: LibraryQuery) {
  const [settings, setSettings] = useState(readColumnSettings);
  const narrow = useMedia(NARROW),
    phone = useMedia(PHONE);
  const save = (next: ColumnSettings) => {
    setSettings(next);
    writeColumnSettings(next);
  };
  const layout = useMemo(
    () =>
      tableLayout(
        settings,
        view,
        query,
        phone ? "phone" : narrow ? "narrow" : "wide",
      ),
    [settings, view, query, narrow, phone],
  );
  const shown = layout.columns;
  // One object while nothing changes: the head watches it to measure again.
  const style = useMemo(
    () => template(layout.columns, layout.widths),
    [layout],
  );
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    keyboard: boolean;
    opening: number;
  } | null>(null);
  const toggle = (id: ColumnId) =>
    save({
      ...settings,
      columns: settings.columns.includes(id)
        ? settings.columns.filter((column) => column !== id)
        : [...settings.columns, id],
    });
  const menuItems: MenuOption[] = [
    ...CHOOSABLE.filter(
      (id) => id !== "folders" || FOLDERS_VIEWS.includes(view),
    ).map((id) => ({
      id,
      label: COLUMN_SPECS[id].label,
      checked: settings.columns.includes(id),
      keepOpen: true,
      onAction: () => toggle(id),
    })),
    {
      id: "reset",
      label: "恢复默认列",
      divider: true,
      onAction: () => save(DEFAULT_SETTINGS),
    },
  ];
  return {
    shown,
    /** Narrow screens keep a fixed set: nothing to choose, move or widen. */
    fixed: narrow,
    style,
    /** The grid with one column at another width, while its edge is dragged. */
    styleWith: (id: ColumnId, width: number) =>
      template(shown, { ...settings.widths, [id]: width }),
    width: (id: ColumnId) => settings.widths[id] ?? COLUMN_SPECS[id].width,
    setWidth: (id: ColumnId, width: number | null) => {
      const { [id]: _drop, ...rest } = settings.widths;
      void _drop;
      save({
        ...settings,
        widths: width === null ? rest : { ...rest, [id]: clampWidth(width) },
      });
    },
    move: (id: ColumnId, target: ColumnId | null) =>
      save({
        ...settings,
        columns: moveColumn(settings.columns, id, target),
      }),
    menu,
    menuItems,
    openMenu: (x: number, y: number, keyboard: boolean) =>
      setMenu({ x, y, keyboard, opening: Date.now() }),
    closeMenu: () => setMenu(null),
  };
}
export type TableColumns = ReturnType<typeof useTableColumns>;
