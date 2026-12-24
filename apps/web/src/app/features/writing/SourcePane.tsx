import type * as Y from "yjs";
import type { WritingRole } from "@sciretriever/contracts";
import {
  type ComponentProps,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { useToast } from "../../components/index.js";
import {
  ContextMenu,
  type ContextMenuRequest,
} from "../reader/input/ContextMenu.js";
import { CiteList } from "./CiteList.js";
import { createEditor, type Editor } from "./editor.js";
import {
  bibliographyFile,
  headings,
  sectionAt,
  type Citing,
  type Heading,
} from "./latex.js";
import { markIndex } from "./marks.js";
import type { Reader } from "./NoteCard.js";
import { NoteHere, useNoteEvents } from "./NoteHere.js";
import type { OtherCursor } from "./others.js";
import { ROLES, mayWrite } from "./persons.js";
import { lastPlace, rememberPlace } from "./place-memory.js";
import {
  useSession,
  type DocFile,
  type LocatedProblem,
  type WritingSession,
} from "./session.js";

/** The source's side of the page, for what is pressed elsewhere on it. */
export type SourceHandle = Pick<Editor, "goTo" | "goToLine" | "bring">;
const OUTLINE_MS = 300,
  PLACE_MS = 400,
  /** 已保存 is said once writing has paused, not between two keys. */
  CALM_MS = 500;

const SAID = {
  stopped: "已停止保存",
  offline: "离线，改动保存在本机",
  "only-here": "离线，改动只在这一页，请勿关闭",
} as const;
/** Whether what was written is safe, and where (technical 11, 3.2); for a reader, that it is one. */
export function SaveLabel({
  session,
  role,
}: {
  session: WritingSession;
  role: WritingRole | undefined;
}) {
  const save = useSession(session, (state) =>
    state.ended ? "stopped" : state.save,
  );
  const [calm, setCalm] = useState(true);
  useEffect(() => {
    if (save !== "saved") return setCalm(false);
    const timer = setTimeout(() => setCalm(true), CALM_MS);
    return () => clearTimeout(timer);
  }, [save]);
  if (role && !mayWrite(role) && save !== "stopped")
    return <span className="writing-save">{ROLES[role]}</span>;
  return (
    <span className="writing-save" data-save={save} role="status">
      {save === "saved" || save === "saving"
        ? save === "saved" && calm
          ? "已保存"
          : "正在保存"
        : SAID[save]}
    </span>
  );
}

interface CitePlace extends Citing {
  readonly left: number;
  readonly top: number;
  readonly above: boolean;
}
/** The list stands under the words it is for, over them when there is no room. */
function placeOf(
  at: Citing,
  pane: HTMLElement,
  view: Editor["view"],
): CitePlace | null {
  const box = pane.getBoundingClientRect(),
    start = view.coordsAtPos(at.from),
    end = view.coordsAtPos(at.to) ?? start;
  if (!start || !end) return null;
  const above = box.bottom - end.bottom < 300 && start.top - box.top > 300;
  return {
    ...at,
    above,
    left: start.left - box.left,
    top: above ? box.bottom - start.top + 6 : end.bottom - box.top + 6,
  };
}

/** The source's own menu. */
function menuItems(
  editor: Editor,
  may: { readonly write: boolean; readonly note: boolean },
  showInPdf: () => void,
): ContextMenuRequest["items"] {
  const { view } = editor,
    chosen = !view.state.selection.main.empty;
  const command = (name: "cut" | "copy") => {
    view.focus();
    document.execCommand(name);
  };
  const paste = () =>
    void navigator.clipboard.readText().then((words) => {
      view.dispatch(view.state.replaceSelection(words));
      view.focus();
    });
  return [
    {
      id: "pdf",
      label: "在成稿中显示",
      shortcut: "Ctrl+Enter",
      onAction: showInPdf,
    },
    ...(may.note
      ? [
          {
            id: "note",
            label: "批注",
            shortcut: "Ctrl+Alt+M",
            disabled: !chosen,
            onAction: () => editor.annotate(),
          },
        ]
      : []),
    ...(!may.write
      ? []
      : [
          {
            id: "cite",
            label: "插入引用",
            shortcut: "Ctrl+Shift+C",
            onAction: () => editor.startCiting(),
          },
          {
            id: "cut",
            label: "剪切",
            divider: true,
            disabled: !chosen,
            onAction: () => command("cut"),
          },
        ]),
    {
      id: "copy",
      label: "复制",
      disabled: !chosen,
      onAction: () => command("copy"),
    },
    // Reading the clipboard needs HTTPS; without it Ctrl+V still pastes.
    ...(may.write && "clipboard" in navigator
      ? [{ id: "paste", label: "粘贴", onAction: paste }]
      : []),
  ];
}

type ListKeys = ComponentProps<typeof CiteList>["keys"];
/** The papers to cite, at the words they are for; says what a citation did to the `.bib`. */
function Citations({
  at,
  session,
  mainText,
  keys,
  onClose,
  onKey,
}: {
  at: CitePlace;
  session: WritingSession;
  mainText: () => string;
  keys: ListKeys;
  onClose: () => void;
  /** Puts the key in the text; false when its place is gone. */
  onKey: (key: string) => boolean;
}) {
  const toast = useToast();
  const named = bibliographyFile(mainText()),
    bibFile =
      named ??
      session.list().find((one) => /\.bib$/iu.test(one.path))?.path ??
      "refs.bib";
  return (
    <div
      className="cite-place"
      data-above={at.above || undefined}
      style={{
        // Kept inside the pane whatever the words' place on the line.
        left: `clamp(12px, ${Math.round(at.left)}px, max(12px, calc(100% - min(560px, 100% - 24px) - 12px)))`,
        [at.above ? "bottom" : "top"]: Math.round(at.top),
      }}
    >
      <CiteList
        words={at.words}
        session={session}
        bibFile={bibFile}
        keys={keys}
        onClose={onClose}
        onPick={(key, added) => {
          if (!onKey(key))
            toast(
              `已写进 ${added ?? bibFile}，引用键是 ${key}；光标已移开，没有插入正文。`,
            );
          if (added && !named)
            toast(
              `书目已写进 ${added}。正文里还没有书目命令，在文末加 \\bibliography{${added.replace(/\.bib$/iu, "")}} 才会排出参考文献。`,
            );
        }}
      />
    </div>
  );
}

/** The outline as it is written: read again once writing pauses. */
function outlining(
  tex: boolean,
  tell: (list: readonly Heading[], section: number) => void,
) {
  let list: Heading[] = [],
    section = -1,
    timer: ReturnType<typeof setTimeout> | undefined;
  const headOf = (view: Editor["view"]) => view.state.selection.main.head;
  const say = (view: Editor["view"]) => {
    section = sectionAt(list, headOf(view));
    tell(list, section);
  };
  const read = (view: Editor["view"]) => {
    list = tex ? headings(view.state.doc.toString()) : [];
    say(view);
  };
  return {
    read,
    moved(view: Editor["view"], changed: boolean) {
      if (changed) {
        clearTimeout(timer);
        timer = setTimeout(() => read(view), OUTLINE_MS);
      } else if (sectionAt(list, headOf(view)) !== section) say(view);
    },
    stop: () => clearTimeout(timer),
  };
}

interface Point {
  readonly x: number;
  readonly y: number;
}
function SourceMenu({
  at,
  items,
  onMove,
}: {
  at: Point | null;
  items: () => ContextMenuRequest["items"];
  onMove: (at: Point | null) => void;
}) {
  // Made when it opens: what is chosen then is what it acts on.
  const request = useMemo(
    () => at && { ...at, keyboard: false, label: "源码", items: items() },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [at],
  );
  return (
    <ContextMenu
      request={request}
      onClose={() => onMove(null)}
      onRetarget={({ clientX, clientY }) => onMove({ x: clientX, y: clientY })}
    />
  );
}

/** Where the editor is drawn, with its menu; what stands in its slots are its children. */
function EditorHost({
  host,
  editor,
  may,
  onShowInPdf,
  children,
}: {
  host: Ref<HTMLDivElement>;
  editor: RefObject<Editor | null>;
  may: Parameters<typeof menuItems>[1];
  onShowInPdf: (line: number) => void;
  children: ReactNode;
}) {
  const [menu, setMenu] = useState<Point | null>(null);
  return (
    <>
      <div
        className="writing-editor"
        ref={host}
        onContextMenu={(event) => {
          if (event.shiftKey) return;
          event.preventDefault();
          setMenu({ x: event.clientX, y: event.clientY });
        }}
      >
        {children}
      </div>
      <SourceMenu
        at={menu}
        items={() =>
          menuItems(editor.current!, may, () =>
            onShowInPdf(editor.current!.line()),
          )
        }
        onMove={setMenu}
      />
    </>
  );
}

/** One file's errors, where they are in its text now. */
const errorsIn = (
  problems: readonly LocatedProblem[],
  fileId: string,
  text: Y.Text,
) =>
  problems.flatMap(({ problem, file, at }) =>
    problem.severity === "error" && at && file?.id === fileId
      ? [{ problem, at: markIndex(text, at) }]
      : [],
  );

/** What the page lays over the text and asks of the editor; `made` tells one editor from the next. */
function useShown(
  editor: RefObject<Editor | null>,
  handle: Ref<SourceHandle>,
  made: readonly unknown[],
  shown: {
    mono: boolean;
    others: readonly OtherCursor[];
    problems: readonly LocatedProblem[];
    /** Those of this file, where they are by now. */
    errors: () => ReturnType<typeof errorsIn>;
  },
) {
  const { mono, others, problems, errors } = shown;
  useEffect(() => editor.current?.mono(mono), [editor, mono]);
  /* eslint-disable react-hooks/exhaustive-deps */
  useEffect(() => editor.current?.problems(errors()), [problems, ...made]);
  useEffect(() => editor.current?.others(others), [others, ...made]);
  useImperativeHandle(handle, () => editor.current!, [...made]);
  /* eslint-enable react-hooks/exhaustive-deps */
}

/** Keeps the place a moment after it changed, and at once on leaving. */
function placeKeeper(keep: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const now = () => {
    clearTimeout(timer);
    timer = undefined;
    keep();
  };
  return { now, soon: () => void (timer ??= setTimeout(now, PLACE_MS)) };
}

/** Tells the others where this person is in the file. */
const point = (
  { presence }: WritingSession,
  { id }: DocFile,
  text: Y.Text,
  { state }: Editor["view"],
) => {
  const { anchor, head } = state.selection.main;
  presence.point({ file_id: id, text, anchor, head });
};

/** A text file being written, with its errors and the papers to cite. */
export function SourcePane({
  session,
  file,
  text,
  mainText,
  readOnly,
  mono,
  problems,
  others,
  reader,
  onOutline,
  onShowInPdf,
  onGoToNote,
  handle,
}: {
  session: WritingSession;
  file: DocFile;
  /** Another object once the file was something else meanwhile: bound anew. */
  text: Y.Text;
  /** The main file's text, which says where the references are. */
  mainText: () => string;
  readOnly: boolean;
  mono: boolean;
  /** The whole manuscript's; this file's errors are written under their lines. */
  problems: readonly LocatedProblem[];
  /** The other people's cursors in this file. */
  others: readonly OtherCursor[];
  reader: Reader;
  onOutline: (outline: readonly Heading[], section: number) => void;
  onShowInPdf: (line: number) => void;
  onGoToNote: (id: string) => void;
  handle: Ref<SourceHandle>;
}): ReactNode {
  const pane = useRef<HTMLDivElement>(null),
    host = useRef<HTMLDivElement>(null),
    editor = useRef<Editor | null>(null),
    dismiss = useRef<(at: number) => void>(() => {}),
    listKeys: ListKeys = useRef(null);
  const [citing, setCiting] = useState<CitePlace | null>(null);
  const citingNow = useRef(citing);
  citingNow.current = citing;
  const noting = useNoteEvents(session, file, text, onGoToNote);
  const latest = useRef({ onOutline, onShowInPdf });
  latest.current = { onOutline, onShowInPdf };
  const tex = /\.tex$/iu.test(file.path);

  const placed = (at: Citing) =>
    placeOf(at, pane.current!, editor.current!.view);

  useLayoutEffect(() => {
    let shut = -1,
      open = false;
    const outline = outlining(tex, (list, section) =>
      latest.current.onOutline(list, section),
    );
    const place = placeKeeper(() =>
      rememberPlace(session.id, file.id, made.place()),
    );
    const made = createEditor(host.current!, readOnly, {
      moved(view, changed) {
        point(session, file, text, view);
        place.soon();
        outline.moved(view, changed);
      },
      citing(at, typed) {
        // Opens for what is typed, not for a cursor that passes by; once
        // closed it stays closed for that place.
        if (at?.from !== shut) shut = -1;
        open = !!at && shut < 0 && (open || typed);
        setCiting(open ? placed(at!) : null);
      },
      listKey: (key) => listKeys.current?.(key) ?? false,
      showInPdf: () => latest.current.onShowInPdf(made.line()),
      ...noting,
    });
    editor.current = made;
    dismiss.current = (at) => {
      shut = at;
      open = false;
      setCiting(null);
    };
    made.mono(mono);
    made.show(
      { path: file.path, text, undo: session.undoFor(text) },
      lastPlace(session.id, file.id),
    );
    point(session, file, text, made.view);
    outline.read(made.view);
    rememberPlace(session.id, file.id, null);
    const scrolled = () => {
      place.soon();
      setCiting((at) => (at ? placed(at) : at));
    };
    made.view.scrollDOM.addEventListener("scroll", scrolled, { passive: true });
    return () => {
      session.presence.point(null);
      outline.stop();
      place.now();
      editor.current = null;
      made.destroy();
      setCiting(null);
    };
    // A file by its id and kind of look; the rest is read when it is used.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, file.id, text, tex, readOnly]);
  const bound = [session, file.id, text, tex, readOnly];
  useShown(editor, handle, bound, {
    mono,
    others,
    errors: () => errorsIn(problems, file.id, text),
    problems,
  });

  return (
    <div className="writing-source" ref={pane}>
      <EditorHost
        host={host}
        editor={editor}
        may={{ write: !readOnly, note: reader.mayNote }}
        onShowInPdf={onShowInPdf}
      >
        <NoteHere
          session={session}
          file={file}
          text={text}
          editor={editor}
          made={bound}
          reader={reader}
          mono={mono}
        />
      </EditorHost>
      {citing ? (
        <Citations
          at={citing}
          session={session}
          mainText={mainText}
          keys={listKeys}
          onClose={() => dismiss.current(citing.from)}
          onKey={(key) => {
            // Where it is now: writing may have gone on meanwhile.
            const at = citingNow.current;
            if (at) editor.current?.cite(at, key);
            setCiting(null);
            return !!at;
          }}
        />
      ) : null}
    </div>
  );
}
