import {
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { Icon, LocalTime, type IconName } from "../../components/index.js";
import {
  fileType,
  linkHost,
  noteName,
  paperChildren,
  sizeText,
  useAttachments,
  type PaperChild,
} from "../../data/attachments.js";
import { errorMessage } from "../../strings.js";
import { useShell } from "../../shell/context.js";
import { openAttachment } from "../reader/open-attachment.js";
import { useAttachmentActions } from "../reader/attachments/actions.js";
import {
  ContextMenu,
  type ContextMenuRequest,
} from "../reader/input/ContextMenu.js";

/**
 * Which library rows are opened up (page specs “展开”): kept on the page,
 * so they are still open on coming back from the reader, and never stored,
 * so a reload closes them all.
 */
const opened = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export function setExpanded(id: string, value: boolean) {
  if (opened.has(id) === value) return;
  if (value) opened.add(id);
  else opened.delete(id);
  version++;
  for (const listener of listeners) listener();
}
export function useExpanded(id: string): boolean {
  useSyncExternalStore(subscribe, () => version);
  return opened.has(id);
}

/** The arrow before a row's title; only on a paper that holds something. */
export function ExpandToggle({
  id,
  title,
  expanded,
}: {
  id: string;
  title: string;
  expanded: boolean;
}) {
  return (
    <button
      type="button"
      className="paper-expand"
      aria-expanded={expanded}
      aria-label={`${expanded ? "收起" : "展开"}：${title}`}
      // Not a press on the row: it neither chooses nor selects it.
      onClick={(event) => {
        event.stopPropagation();
        setExpanded(id, !expanded);
      }}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <Icon name="chevron" />
    </button>
  );
}

const ICONS: Readonly<Record<PaperChild["kind"], IconName>> = {
  primary: "book",
  note: "note",
  file: "file",
  link: "link",
};
/** A child's two parts: its name, and the small text after it. */
function childText(child: PaperChild): { name: string; detail: string } {
  switch (child.kind) {
    case "primary":
      return { name: child.name, detail: sizeText(child.byteSize) };
    case "note":
      return { name: noteName(child.note), detail: "" };
    case "file":
      return {
        name: child.file.label,
        detail: `${fileType(child.file)} · ${sizeText(child.file.byte_size)}`,
      };
    case "link":
      return {
        name: child.link.label || child.link.url,
        detail: linkHost(child.link.url),
      };
  }
}
/**
 * What an opened-up row holds (page specs “展开”), indented under it: the
 * primary PDF, notes, files, links. Children are not papers: they have no
 * checkbox, are never selected or made current, and a press opens them
 * (open-attachment.ts). ← goes back to the row, ↑ ↓ move among them.
 */
export function PaperChildren({
  id,
  title,
  table,
}: {
  id: string;
  title: string;
  table: boolean;
}) {
  const shell = useShell();
  const list = useAttachments(id);
  const children = list.data ? paperChildren(list.data) : [];
  // Page specs “打开”: a child's right-click menu is the attachments tab's
  // row menu; the primary PDF's has 打开 and 下载 only.
  const actions = useAttachmentActions({
    paper: { id, title },
    list: list.data,
    open: (child, how) =>
      openAttachment(shell.openPaper, { id, title }, child, how),
    besideReason: null,
  });
  const [menu, setMenu] = useState<ContextMenuRequest | null>(null);
  const key = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    const row = event.currentTarget.closest<HTMLElement>(".paper-row");
    const all = [
      ...(row?.querySelectorAll<HTMLButtonElement>(".paper-child") ?? []),
    ];
    const at = all.indexOf(event.currentTarget);
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      row?.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = all[at + (event.key === "ArrowDown" ? 1 : -1)];
      if (next) next.focus();
      else if (event.key === "ArrowUp") row?.focus();
    }
    // Enter is the button's own press.
    event.stopPropagation();
  };
  return (
    <div
      className="paper-children"
      role={table ? "cell" : "group"}
      aria-label={`${title} 的内容`}
      // A press here is on a child, never on the row (pages.css, selection.ts).
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      {list.isPending ? (
        <p className="paper-child-status" role="status">
          正在读取…
        </p>
      ) : list.isError ? (
        <p className="paper-child-status" role="alert">
          {errorMessage(list.error)}
        </p>
      ) : !children.length ? (
        <p className="paper-child-status">尚无附件。</p>
      ) : (
        <ul>
          {children.map((child) => {
            const { name, detail } = childText(child);
            return (
              <li key={child.key}>
                <button
                  type="button"
                  className="paper-child"
                  data-kind={child.kind}
                  title={name || "主 PDF"}
                  onKeyDown={key}
                  onClick={() =>
                    openAttachment(shell.openPaper, { id, title }, child)
                  }
                  onContextMenu={(event) => {
                    event.stopPropagation();
                    if (event.shiftKey) return;
                    event.preventDefault();
                    const keyboard = event.button !== 2,
                      box = event.currentTarget.getBoundingClientRect();
                    setMenu({
                      x: keyboard ? box.left : event.clientX,
                      y: keyboard ? box.bottom : event.clientY,
                      label: "附件操作",
                      items: actions.items(child),
                      keyboard,
                    });
                  }}
                >
                  <Icon name={ICONS[child.kind]} />
                  {child.kind === "primary" ? (
                    <span className="paper-child-tag">主 PDF</span>
                  ) : null}
                  {name ? (
                    <span className="paper-child-name">{name}</span>
                  ) : null}
                  {detail || child.kind === "note" ? (
                    <span className="paper-child-detail">
                      {detail}
                      {child.kind === "note" ? (
                        <LocalTime value={child.note.updated_at} />
                      ) : null}
                    </span>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <ContextMenu
        request={menu}
        onClose={() => setMenu(null)}
        onRetarget={() => setMenu(null)}
      />
      {actions.dialogs}
    </div>
  );
}
