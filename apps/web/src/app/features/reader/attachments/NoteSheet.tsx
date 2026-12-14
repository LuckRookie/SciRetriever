import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  LiteratureNote,
  LiteratureNoteSummary,
} from "@sciretriever/contracts";
import {
  Button,
  Dialog,
  Icon,
  IconButton,
  Menu,
  Skeleton,
  type MenuOption,
} from "../../../components/index.js";
import { attachmentsKey, noteName } from "../../../data/attachments.js";
import { createNote, readNote, updateNote } from "../../../data/notes.js";
import { useApi } from "../../../data/query.js";
import { registerNavigationGuard } from "../../../data/url.js";
import { unsavedPapers } from "../../../shell/paper-tabs.js";
import { errorMessage, shortTime } from "../../../strings.js";
import { AUTHORS } from "./AttachmentsTab.js";
import { useSheetGeometry, type LeafPlacement } from "./Leaf.js";
import { keptDraft, NoteDraft, type NoteSaveState } from "./note-draft.js";
import { NoteEditor } from "./NoteEditor.js";
import { splitNote } from "./note-blocks.js";
import type { ReaderOutlineEntry } from "../../../../reading/contract.js";

/** The header's saving state (page specs “自动保存”). */
const SAVE_TEXT: Record<NoteSaveState, string> = {
  idle: "",
  saving: "正在保存…",
  saved: "已保存",
  retrying: "未能保存，正在重试",
  conflict: "未保存",
  "too-long": "未保存",
};
/** How long “此笔记已由 Agent 更新” stays (page specs “别处改过时”). */
const UPDATED_MS = 8000;
/** How often a note on the desk asks whether it changed elsewhere. */
const CHECK_MS = 15_000;

/**
 * A note on the desk (reading-experience 3.10 “笔记”; page specs “笔记”):
 * a sheet of writing paper — the pen's rule down the left, the title box,
 * the body set as Markdown and written in place — with “笔记 ▾” and the
 * note's time, author and saving state in its header. Saved by itself;
 * a newer version elsewhere is taken in or, over unsaved writing, stops
 * the saving and says so; leaving with writing not saved asks first.
 */
export function NoteSheet({
  literatureId,
  noteId,
  notes,
  revision,
  placement,
  onClose,
  onSwitch,
  onCreated,
  onLost,
  notify,
  fontSize,
  columnEm,
  leading,
  onScroller,
  onOutline,
  readOnly = false,
}: {
  literatureId: string;
  /**
   * The paper is in 最近删除 (page specs “删除的文献”): the note is set
   * for reading, with no title box, no writing and no new note.
   */
  readOnly?: boolean;
  /** The note shown; null for a blank sheet, made a note by its first word. */
  noteId: string | null;
  notes: readonly LiteratureNoteSummary[];
  /** The note's revision as the paper's list has it now. */
  revision: number | null;
  placement: LeafPlacement;
  onClose: () => void;
  /** Another note (its id), or a blank sheet (null). */
  onSwitch: (noteId: string | null) => void;
  /** A blank sheet's first save, while the sheet is on the desk. */
  onCreated: (note: LiteratureNote) => void;
  /**
   * Left, and the writing could not be saved after all (page specs “离开时”):
   * the note's id, or null for a blank sheet never made a note.
   */
  onLost: (noteId: string | null) => void;
  notify: (message: string) => void;
  fontSize: number;
  columnEm: number;
  leading: number;
  onScroller?: (element: HTMLElement | null) => void;
  /** 目录 on a note: its headings (reading-experience 3.10). */
  onOutline?: (entries: ReaderOutlineEntry[]) => void;
}) {
  const api = useApi(),
    queries = useQueryClient();
  const scroller = useRef<HTMLDivElement>(null);
  useSheetGeometry(scroller, fontSize, columnEm);
  useLayoutEffect(() => {
    onScroller?.(scroller.current);
    return () => onScroller?.(null);
  }, [onScroller]);
  const created = useRef(onCreated),
    lost = useRef(onLost);
  created.current = onCreated;
  lost.current = onLost;
  const refreshList = () =>
    void queries.invalidateQueries({ queryKey: attachmentsKey(literatureId) });
  const make = (base: LiteratureNote | null) =>
    new NoteDraft(
      {
        create: (title, body) => createNote(api, literatureId, title, body),
        update: (id, expected, title, body) =>
          updateNote(api, id, expected, title, body),
        read: (id) => readNote(api, id),
      },
      base,
      { paper: literatureId },
    );
  // The paper's draft of this note when the page still has one (writing
  // left unsaved comes back with it); else the note is read once, when the
  // sheet comes, and a blank sheet reads nothing.
  const [draft, setDraft] = useState<NoteDraft | null>(
    () => keptDraft(literatureId, noteId) ?? (noteId ? null : make(null)),
  );
  const read = useQuery({
    queryKey: ["note", noteId],
    queryFn: ({ signal }) => readNote(api, noteId!, signal),
    enabled: !!noteId && !draft,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  useEffect(() => {
    if (!draft && read.data)
      setDraft(keptDraft(literatureId, noteId) ?? make(read.data));
    // The draft is made once, from the first read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [read.data, draft]);
  useSyncExternalStore(
    draft?.subscribe ?? noSubscribe,
    draft?.snapshot ?? noSnapshot,
  );
  // Leaving the note (another note, the leaf closed, another paper): what
  // is unsaved is saved at once and tried again after the sheet has gone;
  // if it still cannot be saved, the writer is told. A note made after the
  // sheet went is only listed on its paper.
  useEffect(() => {
    if (!draft) return;
    const detach = draft.attach({ created: (note) => created.current(note) });
    const hidden = () => {
      if (document.visibilityState === "hidden") void draft.flush();
    };
    document.addEventListener("visibilitychange", hidden);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      detach();
      void draft.leave({
        saved: refreshList,
        lost: () => {
          refreshList();
          lost.current(draft.base?.note_id ?? null);
        },
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft]);
  // Saved: the paper's list (修改时间, the tab's rows) reads it again.
  const state = draft?.state ?? "idle";
  useEffect(() => {
    if (state === "saved") refreshList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, draft?.base?.revision]);
  // A newer version elsewhere: asked of the list now and then.
  useEffect(() => {
    if (!draft?.base) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible" && !draft.dirty())
        refreshList();
    }, CHECK_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft]);
  useEffect(() => {
    if (draft && revision !== null) void draft.remote(revision);
  }, [draft, revision]);
  // 目录: the note's headings, each taking the sheet to it.
  const body = draft?.body ?? "";
  useEffect(() => {
    if (!onOutline) return;
    const headings = splitNote(body).blocks.filter(
      (block) => block.kind === "heading",
    );
    onOutline(
      headings.map((block, index) => ({
        title: block.text
          .replace(/^ {0,3}#+\s*/u, "")
          .replace(/\s*#+\s*$/u, ""),
        level: /#+/u.exec(block.text)![0].length,
        activate: () => {
          const all = scroller.current?.querySelectorAll<HTMLElement>(
            '.note-block[data-kind="heading"]',
          );
          all?.[index]?.scrollIntoView({ block: "start" });
        },
      })),
    );
  }, [body, onOutline]);
  useEffect(() => () => onOutline?.([]), [onOutline]);
  // “此笔记已由 Agent 更新”, 8 s.
  const updatedAt = draft?.updatedBy?.at ?? 0;
  const [, rerender] = useState(0);
  useEffect(() => {
    if (!updatedAt) return;
    const timer = setTimeout(
      () => rerender((n) => n + 1),
      Math.max(0, updatedAt + UPDATED_MS - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [updatedAt]);
  // Writing not saved (trying again, a conflict, too long): leaving asks,
  // and a batch close of tabs leaves this paper open (1.8.3).
  const unsaved = draft?.unsaved() ?? false;
  const [asking, setAsking] = useState(false);
  const decision = useRef<((allow: boolean) => void) | null>(null);
  useEffect(() => {
    if (!unsaved) return;
    unsavedPapers.add(literatureId);
    const unregister = registerNavigationGuard(() =>
      draft?.unsaved()
        ? new Promise((resolve) => {
            decision.current = resolve;
            setAsking(true);
          })
        : Promise.resolve(true),
    );
    const unload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", unload);
    return () => {
      unsavedPapers.delete(literatureId);
      unregister();
      window.removeEventListener("beforeunload", unload);
    };
  }, [unsaved, literatureId, draft]);
  // “放弃修改” lets the writing go: nothing waiting is tried again, and
  // nothing is written on leaving.
  const decide = (allow: boolean) => {
    if (allow) draft?.abandon();
    setAsking(false);
    decision.current?.(allow);
    decision.current = null;
  };
  useEffect(() => () => decision.current?.(false), []);

  const base = draft?.base ?? null;
  const items: MenuOption[] = [
    ...[...notes]
      .filter((note) => !note.removed_at)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .map((note) => ({
        id: note.note_id,
        label: `${noteName(note)} · ${shortTime(note.updated_at)}`,
        checked: note.note_id === (base?.note_id ?? noteId),
        onAction: () => {
          if (note.note_id !== (base?.note_id ?? noteId))
            onSwitch(note.note_id);
        },
      })),
    ...(readOnly
      ? []
      : [
          {
            id: "new",
            label: "新建整篇笔记",
            divider: true,
            onAction: () => onSwitch(null),
          },
        ]),
  ];
  const meta = [
    base
      ? `${shortTime(base.updated_at)} · ${AUTHORS[base.updated_by_kind]}`
      : null,
    SAVE_TEXT[state] || null,
  ]
    .filter(Boolean)
    .join(" · ");
  // One line under the rule (reading-experience 1.2): what most needs saying.
  const conflict = state === "conflict" ? draft?.conflict : null;
  const updated =
    draft?.updatedBy && Date.now() - draft.updatedBy.at < UPDATED_MS
      ? draft.updatedBy
      : null;
  let line: {
    text: string;
    transient?: boolean;
    actions: { label: string; run: () => void }[];
  } | null = null;
  if (conflict)
    line = {
      text: `此笔记已在别处修改（${AUTHORS[conflict.updated_by_kind]} · ${shortTime(conflict.updated_at)}），你的修改尚未保存。`,
      actions: [
        {
          label: "另存为新笔记",
          run: () =>
            void draft!.saveAsNew().then(
              (made) => {
                notify("已另存为新笔记");
                refreshList();
                onSwitch(made.note_id);
              },
              (error: unknown) => notify(errorMessage(error)),
            ),
        },
        {
          label: "放弃我的修改",
          run: () =>
            void draft!
              .discard()
              .catch((error: unknown) => notify(errorMessage(error))),
        },
      ],
    };
  else if (state === "too-long")
    line = {
      text: "正文超过 200,000 个字符，缩短后才能保存",
      actions: [],
    };
  else if (updated)
    line = {
      text: `此笔记已由 ${AUTHORS[updated.kind]} 更新`,
      transient: true,
      actions: [],
    };
  else if (placement === "alone")
    line = { text: "笔记", actions: [{ label: "回到正文", run: onClose }] };
  return (
    <div
      className="reader-leaf"
      data-placement={placement}
      data-kind="note"
      aria-label="笔记"
    >
      <div
        ref={scroller}
        className="reading-scroll reader-leaf-scroll"
        data-mode="leaf"
        style={
          {
            "--reading-font-size": `${fontSize}px`,
            "--reading-leading": leading,
          } as CSSProperties
        }
      >
        <div className="reader-leaf-sheet reader-note-sheet">
          <header className="reader-page-header">
            <span className="reader-page-header-source reader-note-menu">
              <Menu label="笔记" indicator variant="text" items={items} />
            </span>
            <span className="reader-page-header-view">
              <span className="reader-note-meta" role="status">
                {meta}
              </span>
              {placement === "beside" ? (
                <IconButton
                  aria-label="关闭笔记"
                  tip="关闭"
                  className="reader-leaf-close"
                  onPress={onClose}
                >
                  <Icon name="close" />
                </IconButton>
              ) : null}
            </span>
            {line ? (
              <p
                className="reader-page-header-line"
                role="status"
                data-transient={line.transient || undefined}
              >
                <span
                  className="reader-page-header-line-text"
                  title={line.text}
                >
                  {line.text}
                </span>
                {line.actions.map((action) => (
                  <button
                    key={action.label}
                    type="button"
                    className="reader-page-header-action"
                    onClick={action.run}
                  >
                    {action.label}
                  </button>
                ))}
              </p>
            ) : null}
          </header>
          <div className="reader-leaf-body reader-note-body">
            {draft && readOnly ? (
              <>
                {draft.title ? (
                  <h1 className="reader-note-title">{draft.title}</h1>
                ) : null}
                <NoteEditor
                  body={draft.body}
                  readOnly
                  onChange={() => {}}
                  onSave={() => {}}
                  notify={notify}
                />
              </>
            ) : draft ? (
              <>
                <input
                  className="reader-note-title"
                  aria-label="笔记标题"
                  placeholder="标题（可不填）"
                  maxLength={500}
                  value={draft.title}
                  onChange={(event) =>
                    draft.edit({ title: event.target.value })
                  }
                  onKeyDown={(event) => {
                    const mod = event.metaKey || event.ctrlKey;
                    if (mod && event.key.toLowerCase() === "s") {
                      event.preventDefault();
                      void draft.flush();
                    }
                  }}
                />
                <NoteEditor
                  body={draft.body}
                  onChange={(body) => draft.edit({ body })}
                  onSave={() => void draft.flush()}
                  notify={notify}
                />
              </>
            ) : read.isError ? (
              <div className="reader-leaf-failed" role="alert">
                <p>无法读取此笔记</p>
                <Button size="compact" onPress={() => void read.refetch()}>
                  重试
                </Button>
              </div>
            ) : (
              <Skeleton label="正在读取笔记" rows={6} />
            )}
          </div>
        </div>
      </div>
      <Dialog
        title="此笔记有未保存的修改"
        isOpen={asking}
        onOpenChange={(open) => {
          if (!open) decide(false);
        }}
        footer={
          <>
            <Button onPress={() => decide(true)}>放弃修改</Button>
            <Button variant="primary" onPress={() => decide(false)}>
              继续编辑
            </Button>
          </>
        }
      >
        <p>离开后，尚未保存的修改将丢失。</p>
      </Dialog>
    </div>
  );
}
const noSubscribe = () => () => {};
const noSnapshot = () => 0;
