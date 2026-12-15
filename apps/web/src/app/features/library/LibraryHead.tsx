import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type { LibrarySort } from "@sciretriever/contracts";
import { ContextMenu } from "../reader/input/ContextMenu.js";
import { Menu } from "../../components/index.js";
import {
  LIST_HEADS,
  ascending,
  clampWidth,
  columnAlign,
  columnLabel,
  headOrder,
  nextSort,
  sortable,
  type ColumnId,
  type HeadId,
  type TableColumns,
} from "./columns.js";
import "./library-table.css";

/** How the heads sort the page (page specs “表头、列与排序”). */
export interface HeadSorting {
  readonly sort: LibrarySort;
  readonly onSort: (sort: LibrarySort) => void;
  /**
   * Over 10,000 papers: the orders left, and why the other heads are grey.
   * Null when every order is open.
   */
  readonly limit: { allowed: readonly LibrarySort[]; reason: string } | null;
  /** The head's hover words for 添加时间 in this view. */
  readonly addedMeaning: string;
}
const COLUMN_DRAG = "application/x-sciretriever-library-column";

/** One head: a button that sorts, or a plain name. */
function Head({
  id,
  sorting,
}: {
  id: HeadId;
  sorting: HeadSorting;
}): ReactNode {
  const label = columnLabel(id);
  const next = nextSort(id, sorting.sort);
  if (!next) return <span className="library-head-name">{label}</span>;
  const order = headOrder(id, sorting.sort);
  const blocked =
    sorting.limit !== null && !sorting.limit.allowed.includes(next);
  // The order in use stays in ink; only the others say why they are grey.
  const title =
    blocked && order === null
      ? sorting.limit!.reason
      : id === "added"
        ? sorting.addedMeaning
        : undefined;
  return (
    <button
      type="button"
      className="library-head-sort"
      data-on={order !== null || undefined}
      aria-disabled={blocked || undefined}
      {...(title ? { title } : {})}
      onClick={() => {
        if (!blocked) sorting.onSort(next);
      }}
    >
      {label}
      {order !== null ? (
        <span className="library-table-arrow" aria-hidden>
          {ascending(sorting.sort) ? "↑" : "↓"}
        </span>
      ) : null}
    </button>
  );
}
/** `aria-sort` of a head that stands in one of its orders. */
function ariaSort(id: HeadId, sort: LibrarySort) {
  const order = headOrder(id, sort);
  if (order === null) return "none";
  return ascending(sort) ? "ascending" : "descending";
}

/**
 * The edge after a column: dragged, the grid follows the pointer without
 * drawing the rows again and keeps the width when it lets go; ← → move it
 * by 8 px; a double press returns the default width.
 */
function ColumnEdge({
  id,
  columns,
  table,
}: {
  id: ColumnId;
  columns: TableColumns;
  table: RefObject<HTMLElement | null>;
}) {
  const start = useRef<{ x: number; width: number } | null>(null);
  const follow = (clientX: number) => {
    const from = start.current!;
    const width = clampWidth(from.width + clientX - from.x);
    const style = columns.styleWith(id, width);
    for (const [name, value] of Object.entries(style))
      table.current?.style.setProperty(name, value);
    return width;
  };
  const end = (event: ReactPointerEvent<HTMLElement>) => {
    if (!start.current) return;
    const width = follow(event.clientX);
    start.current = null;
    document.documentElement.classList.remove("library-resizing");
    columns.setWidth(id, width);
  };
  return (
    <span
      className="library-column-edge"
      role="separator"
      aria-orientation="vertical"
      aria-label={`调整“${columnLabel(id)}”列宽`}
      aria-valuenow={columns.width(id)}
      tabIndex={0}
      title="拖动调整列宽，双击恢复默认"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.setPointerCapture(event.pointerId);
        start.current = { x: event.clientX, width: columns.width(id) };
        document.documentElement.classList.add("library-resizing");
      }}
      onPointerMove={(event) => {
        if (start.current) follow(event.clientX);
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={() => columns.setWidth(id, null)}
      onKeyDown={(event) => {
        const step =
          event.key === "ArrowLeft" ? -8 : event.key === "ArrowRight" ? 8 : 0;
        if (!step) return;
        event.preventDefault();
        columns.setWidth(id, columns.width(id) + step);
      }}
    />
  );
}

/**
 * The table's head row: the box that selects the loaded rows, the title,
 * the chosen columns, the row tools' place. Right-click opens the column
 * chooser; a head is dragged to another place; its edge to another width.
 * It scrolls sideways with the rows, and its own bar moves them.
 */
export function TableHead({
  columns,
  sorting,
  selectAll,
  rows,
  table,
}: {
  columns: TableColumns;
  sorting: HeadSorting;
  selectAll: ReactNode;
  /** The rows' box, which scrolls sideways with the head. */
  rows: RefObject<HTMLElement | null>;
  /** The table, which carries the grid while an edge is dragged. */
  table: RefObject<HTMLElement | null>;
}) {
  const head = useRef<HTMLDivElement>(null);
  const [target, setTarget] = useState<ColumnId | null>(null);
  useEffect(() => {
    const top = head.current,
      body = rows.current;
    if (!top || !body) return;
    const follow = (from: HTMLElement, to: HTMLElement) => () => {
      if (to.scrollLeft !== from.scrollLeft) to.scrollLeft = from.scrollLeft;
    };
    const down = follow(top, body),
      up = follow(body, top);
    top.addEventListener("scroll", down, { passive: true });
    body.addEventListener("scroll", up, { passive: true });
    // Whether the rows are wider than the page: the title column then
    // needs a ground of its own as the others pass under it.
    const measure = () =>
      table.current?.toggleAttribute(
        "data-overflowing",
        body.scrollWidth > body.clientWidth + 1,
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    observer.observe(top);
    return () => {
      top.removeEventListener("scroll", down);
      body.removeEventListener("scroll", up);
      observer.disconnect();
    };
  }, [rows, table, columns.style]);
  const movable = (id: ColumnId) =>
    !columns.fixed && id !== "differences" && id !== "scanned";
  const drop = (event: ReactDragEvent<HTMLElement>, id: ColumnId) => {
    const data = event.dataTransfer.getData(COLUMN_DRAG);
    const moved = columns.shown.find((column) => column === data);
    setTarget(null);
    if (!moved || moved === id) return;
    event.preventDefault();
    const box = event.currentTarget.getBoundingClientRect();
    const after = event.clientX > box.left + box.width / 2;
    const index = columns.shown.indexOf(id);
    const before = after ? (columns.shown[index + 1] ?? null) : id;
    columns.move(
      moved,
      before === "differences" || before === "scanned" ? null : before,
    );
  };
  return (
    <div
      ref={head}
      className="library-table-head"
      role="row"
      aria-rowindex={1}
      onContextMenu={(event) => {
        if (columns.fixed || event.shiftKey) return;
        event.preventDefault();
        columns.openMenu(event.clientX, event.clientY, false);
      }}
    >
      <span role="columnheader" className="paper-check">
        {selectAll}
      </span>
      <span
        role="columnheader"
        className="library-table-cell library-table-title"
        aria-sort={ariaSort("title", sorting.sort)}
      >
        <Head id="title" sorting={sorting} />
      </span>
      {columns.shown.map((id) => (
        <span
          key={id}
          role="columnheader"
          className="library-table-cell"
          data-column={id}
          data-align={columnAlign(id)}
          data-drop={target === id || undefined}
          {...(sortable(id) ? { "aria-sort": ariaSort(id, sorting.sort) } : {})}
          draggable={movable(id)}
          onDragStart={(event) => {
            // A press on the edge widens the column; it never moves it.
            if (document.documentElement.classList.contains("library-resizing"))
              return event.preventDefault();
            if (!movable(id)) return;
            event.dataTransfer.setData(COLUMN_DRAG, id);
            event.dataTransfer.effectAllowed = "move";
          }}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes(COLUMN_DRAG)) return;
            event.preventDefault();
            setTarget(id);
          }}
          onDragLeave={() => setTarget(null)}
          onDrop={(event) => drop(event, id)}
        >
          <Head id={id} sorting={sorting} />
          {columns.fixed ? null : (
            <ColumnEdge id={id} columns={columns} table={table} />
          )}
        </span>
      ))}
      <span role="columnheader" className="paper-tools" aria-label="操作" />
    </div>
  );
}

/** Over the list's rows: the names it can be sorted by, pressed the same way. */
export function ListHead({ sorting }: { sorting: HeadSorting }) {
  return (
    <div className="library-list-head" role="toolbar" aria-label="排序">
      {LIST_HEADS.map((id, index) => (
        <span key={id}>
          {index ? (
            <span className="library-head-dot" aria-hidden>
              ·
            </span>
          ) : null}
          <Head id={id} sorting={sorting} />
        </span>
      ))}
    </div>
  );
}

/** The column chooser, from a right-click on the head or “显示 → 列…”. */
export function ColumnMenu({ columns }: { columns: TableColumns }) {
  const menu = columns.menu;
  return (
    <ContextMenu
      request={
        menu
          ? {
              x: menu.x,
              y: menu.y,
              keyboard: menu.keyboard,
              opening: menu.opening,
              label: "列",
              items: columns.menuItems,
            }
          : null
      }
      onClose={columns.closeMenu}
      onRetarget={(event, element) => {
        if (element?.closest(".library-table-head"))
          columns.openMenu(event.clientX, event.clientY, false);
        else columns.closeMenu();
      }}
    />
  );
}
/** The grid of the head and the rows, on the table. */
export const tableStyle = (columns: TableColumns) =>
  columns.style as CSSProperties;

/**
 * “显示” (page specs “工具条”): 列表 / 表格, 列… while the table shows and
 * the columns can be chosen, and 仅显示本层 in a folder.
 */
export function DisplayMenu({
  display,
  onDisplay,
  columns,
  layer,
  onLayer,
}: {
  display: "list" | "table";
  onDisplay: (display: "list" | "table") => void;
  columns: TableColumns;
  /** In a folder, whether only its own level shows; null elsewhere. */
  layer: boolean | null;
  onLayer: (only: boolean) => void;
}) {
  const trigger = useRef<HTMLSpanElement>(null);
  return (
    <span ref={trigger} className="library-display-menu">
      <Menu
        label="显示"
        indicator
        variant="text"
        className="library-display"
        items={[
          ...(["list", "table"] as const).map((id) => ({
            id,
            label: id === "list" ? "列表" : "表格",
            checked: display === id,
            onAction: () => onDisplay(id),
          })),
          ...(display === "table" && !columns.fixed
            ? [
                {
                  id: "columns",
                  label: "列…",
                  divider: true,
                  // After the menu has closed and given focus back.
                  onAction: () =>
                    requestAnimationFrame(() => {
                      const box = trigger.current?.getBoundingClientRect();
                      if (box) columns.openMenu(box.left, box.bottom + 4, true);
                    }),
                },
              ]
            : []),
          ...(layer === null
            ? []
            : [
                {
                  id: "layer",
                  label: "仅显示本层",
                  divider: true,
                  checked: layer,
                  onAction: () => onLayer(!layer),
                },
              ]),
        ]}
      />
    </span>
  );
}
