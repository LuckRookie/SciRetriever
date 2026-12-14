import {
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type ReactNode,
} from "react";
import { Icon, Menu, type IconName } from "../../../components/index.js";
import {
  attachmentCounts,
  dayText,
  fileType,
  leafKind,
  linkHost,
  noteName,
  paperChildren,
  sizeText,
  useAttachments,
  type PaperChild,
} from "../../../data/attachments.js";
import { errorMessage, shortTime } from "../../../strings.js";
import { ContextMenu, type ContextMenuRequest } from "../input/ContextMenu.js";
import { LIMIT_REASON, useAttachmentActions, type OpenHow } from "./actions.js";
import "./attachments.css";

/** A file's icon by what it is (page specs “各行的写法”). */
export function fileIcon(child: PaperChild): IconName {
  if (child.kind === "note") return "note";
  if (child.kind === "link") return "link";
  if (child.kind === "primary") return "book";
  const kind = leafKind(child.file);
  return kind === "image" ? "region" : kind === "snapshot" ? "webpage" : "file";
}
/** “人工”, “Agent”, or “Zotero” for one imported and not changed here. */
export const AUTHORS = {
  human: "人工",
  agent: "Agent",
  zotero: "Zotero",
} as const;

/**
 * The side panel's 附件 tab (page specs “附件”; reading-experience 1.4): the
 * paper's notes, files and links in three groups, newest first, the one on
 * the desk marked; “添加 ▾” at the right of its bar; files dropped on it are
 * added to the paper. A row opens by the “打开” table; its menu (⋯ or a
 * right-click) is the same one the library's children have.
 */
export function AttachmentsTab({
  paper,
  onDesk,
  open,
  besideReason,
  onNewNote,
  readOnly = false,
}: {
  paper: { id: string; title: string };
  /**
   * The paper is in 最近删除 (page specs “删除的文献”): its notes, files
   * and links open, and nothing is added, changed or removed.
   */
  readOnly?: boolean;
  /** “新建整篇笔记”: a blank sheet on the desk (page specs “笔记”). */
  onNewNote?: () => void;
  /** The key of the child on the desk (`file:<id>`), if any. */
  onDesk: string | null;
  open: (child: PaperChild, how: OpenHow) => void;
  besideReason: string | null;
}) {
  const list = useAttachments(paper.id);
  const actions = useAttachmentActions({
    paper,
    list: list.data,
    open,
    besideReason,
    readOnly,
  });
  const picker = useRef<HTMLInputElement>(null);
  const [menu, setMenu] = useState<ContextMenuRequest | null>(null);
  const [dragging, setDragging] = useState<{
    files: number;
    folder: boolean;
  } | null>(null);
  const children = list.data ? paperChildren(list.data) : [];
  const counts = list.data ? attachmentCounts(list.data) : null;
  const addItems = [
    ...(onNewNote
      ? [
          {
            id: "note",
            label: "新建整篇笔记",
            onAction: onNewNote,
            ...(actions.full
              ? { disabled: true, description: LIMIT_REASON }
              : {}),
          },
        ]
      : []),
    {
      id: "upload",
      label: "上传文件…",
      onAction: () => picker.current?.click(),
      ...(actions.full ? { disabled: true, description: LIMIT_REASON } : {}),
    },
    {
      id: "link",
      label: "添加链接…",
      onAction: actions.addLink,
      ...(actions.full ? { disabled: true, description: LIMIT_REASON } : {}),
    },
  ];
  const add = readOnly ? null : (
    <Menu label="添加" indicator variant="text" items={addItems} />
  );
  const held = (event: ReactDragEvent) => {
    const items = [...event.dataTransfer.items].filter(
      (item) => item.kind === "file",
    );
    // A folder has no type and no extension; files have one or the other.
    const folder = items.some(
      (item) => item.type === "" && !item.getAsFile()?.name.includes("."),
    );
    return { files: items.length, folder };
  };
  const carriesFiles = (event: ReactDragEvent) =>
    [...event.dataTransfer.types].includes("Files");
  const group = (title: string, rows: PaperChild[]): ReactNode =>
    rows.length ? (
      <section className="attachments-group" aria-label={title}>
        <h3>
          {title} <span>{rows.length.toLocaleString()}</span>
        </h3>
        <ul>
          {rows.map((child) => (
            <li
              key={child.key}
              className="attachments-row"
              data-current={child.key === onDesk || undefined}
              onContextMenu={(event) => {
                if (event.shiftKey) return;
                event.preventDefault();
                setMenu({
                  x: event.clientX,
                  y: event.clientY,
                  label: "附件操作",
                  items: actions.items(child),
                  keyboard: false,
                });
              }}
            >
              <button
                type="button"
                className="attachments-open"
                title={rowName(child)}
                onClick={() => open(child, "click")}
              >
                <Icon name={fileIcon(child)} />
                <span className="attachments-name">{rowName(child)}</span>
                <span className="attachments-detail">{rowDetail(child)}</span>
              </button>
              <Menu
                label={`操作：${rowName(child)}`}
                iconOnly
                items={actions.items(child)}
              />
            </li>
          ))}
        </ul>
      </section>
    ) : null;
  return (
    <div
      className="attachments-tab"
      data-own-drop=""
      data-dragging={dragging ? "" : undefined}
      onDragEnter={(event) => {
        if (!carriesFiles(event) || readOnly) return;
        event.preventDefault();
        setDragging(held(event));
      }}
      onDragOver={(event) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        // Read only, the tab takes nothing, and the file opens nowhere.
        if (readOnly) {
          event.dataTransfer.dropEffect = "none";
          return;
        }
        const now = held(event);
        event.dataTransfer.dropEffect =
          now.folder || actions.full ? "none" : "copy";
        if (
          !dragging ||
          dragging.files !== now.files ||
          dragging.folder !== now.folder
        )
          setDragging(now);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null))
          setDragging(null);
      }}
      onDrop={(event) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        if (readOnly) return;
        const now = held(event);
        setDragging(null);
        if (now.folder || actions.full) return;
        actions.upload([...event.dataTransfer.files]);
      }}
    >
      <div className="attachments-bar">
        <span>
          {counts?.total ? `附件 ${counts.total.toLocaleString()}` : "附件"}
        </span>
        {add}
      </div>
      {list.isPending ? (
        <p className="attachments-status" role="status">
          正在读取…
        </p>
      ) : list.isError ? (
        <p className="attachments-status" role="alert">
          {errorMessage(list.error)}
        </p>
      ) : !counts?.total ? (
        <p className="attachments-status">尚无附件。</p>
      ) : (
        <>
          {group(
            "笔记",
            children.filter((child) => child.kind === "note"),
          )}
          {group(
            "文件",
            children.filter((child) => child.kind === "file"),
          )}
          {group(
            "链接",
            children.filter((child) => child.kind === "link"),
          )}
        </>
      )}
      {dragging ? (
        <div className="attachments-drop" aria-hidden="true">
          {dragging.folder
            ? "附件只接受文件"
            : actions.full
              ? LIMIT_REASON
              : `松开添加为本文献的附件 · ${dragging.files.toLocaleString()} 个文件`}
        </div>
      ) : null}
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        aria-label="上传附件文件"
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = "";
          actions.upload(files);
        }}
      />
      <ContextMenu
        request={menu}
        onClose={() => setMenu(null)}
        onRetarget={() => setMenu(null)}
      />
      {actions.dialogs}
    </div>
  );
}
/** A row's first line (page specs “各行的写法”). */
export function rowName(child: PaperChild): string {
  return child.kind === "note"
    ? noteName(child.note)
    : child.kind === "file"
      ? child.file.label
      : child.kind === "link"
        ? child.link.label || child.link.url
        : child.name || "主 PDF";
}
/** A row's second line, in the secondary colour. */
export function rowDetail(child: PaperChild): string {
  switch (child.kind) {
    case "note":
      return `${shortTime(child.note.updated_at)} · ${AUTHORS[child.note.updated_by_kind]}`;
    case "file":
      return `${fileType(child.file)} · ${sizeText(child.file.byte_size)} · ${dayText(child.file.added_at)}加入`;
    case "link":
      return linkHost(child.link.url);
    case "primary":
      return sizeText(child.byteSize);
  }
}
