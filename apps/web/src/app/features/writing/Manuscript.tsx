import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  WritingRole,
  WritingUpdateRequest,
} from "@sciretriever/contracts";
import {
  Icon,
  IconButton,
  SegmentedControl,
  SplitPane,
  useToast,
} from "../../components/index.js";
import { preferences } from "../../data/preferences.js";
import { useApi } from "../../data/query.js";
import {
  compileNow,
  manuscriptQuery,
  updateManuscript,
  writingKeys,
} from "../../data/writing.js";
import { errorMessage } from "../../strings.js";
import { AssetPane } from "./AssetPane.js";
import { FilePane } from "./FilePane.js";
import { HistoryFiles, HistoryList } from "./HistoryList.js";
import { HistoryText } from "./HistoryText.js";
import type { Heading } from "./latex.js";
import { useLayout } from "./layout.js";
import { ManuscriptTools } from "./ManuscriptTools.js";
import { Notices } from "./Notices.js";
import { NotesList, useNotesFilter } from "./NotesList.js";
import { dropSession, sessionOf, useFiles } from "./open-sessions.js";
import { OutputPane, type PdfHandle } from "./OutputPane.js";
import type { Present } from "./People.js";
import { accountOf, mayWrite } from "./persons.js";
import { lastFile } from "./place-memory.js";
import { useSession, type DocFile, type WritingSession } from "./session.js";
import { SaveLabel, SourcePane, type SourceHandle } from "./SourcePane.js";
import { useTravel } from "./travel.js";
import { useHistory } from "./use-history.js";
import { useNotes, type Notes } from "./use-notes.js";
import { useDeletedOnScreen, usePeople, useRoleChange } from "./use-people.js";

const MONO_KEY = "writing:mono:v1";

/** What is open on the page, where, and the ways between its parts. */
function usePage(id: string) {
  const opened = useOpen(id),
    { me, session, about, files } = opened;
  const canWrite = !!about && mayWrite(about.role) && !opened.ended;
  const over: ComponentProps<typeof Notices>["over"] =
    opened.ended ??
    (opened.unread && !opened.ready && !opened.offline ? "unread" : null);
  const [file, setWanted] = useFileShown(
    id,
    files,
    about?.main_file ?? null,
    !!about || opened.unread,
  );
  const [outline, setOutline] = useState<{
    list: readonly Heading[];
    section: number;
  }>({ list: [], section: -1 });
  const root = useRef<HTMLDivElement>(null),
    source = useRef<SourceHandle>(null),
    pdf = useRef<PdfHandle>(null),
    showPdf = useRef(() => {});
  const layout = useLayout(root),
    { turnTo } = layout;
  const travel = useTravel({
    session,
    file,
    source,
    pdf,
    turnTo: (to) => {
      if (to === "pdf") showPdf.current();
      turnTo(to);
    },
    open: (target) => setWanted({ id: target }),
  });
  const people = usePeople(session, about, files, file, me);
  const notes = useNotes({
    session,
    about,
    ended: !!opened.ended,
    persons: { ...people, me },
    goTo: travel.goTo,
  });
  showPdf.current = () => notes.setBeside("pdf");
  useRoleChange(about);
  useDeletedOnScreen(session, about, file, me);
  const [past, setPast] = useHistoryOpen(turnTo),
    history = useHistory(session, past);
  return {
    ...opened,
    /** Why it is over, or null. */
    over,
    canWrite,
    file,
    setWanted,
    outline,
    setOutline,
    root,
    source,
    pdf,
    layout,
    travel,
    people,
    notes,
    past,
    setPast,
    history,
    goToPerson: (person: Present) => {
      setPast(false);
      people.goTo(person, travel.goTo);
    },
  };
}

export default function Manuscript({ id }: { id: string }) {
  const page = usePage(id),
    { session, about, files, file, ready, ended, unsent, over } = page,
    { canWrite, people, notes, past, setPast, history, setWanted, outline } =
      page,
    { narrow, filesOpen, toggleFiles, turnTo, side, split } = page.layout,
    { goTo, toProblem, toPdf, toSource } = page.travel;
  const [mono, setMono] = useMono();
  const compile = useCompile(session);
  const mainId = about?.main_file ?? null;
  return (
    <div
      ref={page.root}
      className="writing-manuscript"
      data-narrow={narrow || undefined}
    >
      {about ? (
        <ManuscriptTools
          about={about}
          me={page.me}
          present={people.present}
          colourOf={people.colourOf}
          onGo={page.goToPerson}
          history={past}
          onHistory={() => setPast(!past)}
          mono={mono}
          onMono={setMono}
          onChange={page.change}
        />
      ) : null}
      <Notices
        session={session}
        about={about}
        over={over}
        // Without the text there is nothing to copy.
        unsent={unsent && ready}
        error={page.failure}
        onReload={page.restart}
      />
      {over && !(unsent && ready) ? null : !ready ? (
        <p className="writing-opening" role="status">
          {page.offline ? "连不上写作服务，正在重试…" : "正在打开…"}
        </p>
      ) : (
        <div className="writing-panes" data-files={filesOpen || undefined}>
          {!filesOpen ? null : past ? (
            <HistoryFiles history={history} onOpen={() => turnTo("source")} />
          ) : (
            <FilePane
              manuscriptId={id}
              files={files}
              deleted={about?.deleted_files ?? []}
              readersOf={people.readersOf}
              mainFile={mainId}
              current={file?.id ?? null}
              readOnly={!canWrite}
              outline={file?.kind === "text" ? outline.list : []}
              section={outline.section}
              onOpen={(one) => {
                setWanted(one);
                turnTo("source");
              }}
              onMain={(main) => page.change({ main_file: main })}
              onHeading={({ at }) => file && goTo(file.id, (to) => to.goTo(at))}
            />
          )}
          <SplitPane
            label="源码与成稿的宽度"
            edge="left"
            {...split}
            side={
              <Beside
                page={page}
                mono={mono}
                session={session}
                title={about?.title ?? "成稿"}
                mainPath={files.find((one) => one.id === mainId)?.path ?? null}
                onCompile={compile}
                onProblem={toProblem}
                onPoint={(point) => void toSource(point)}
                handle={page.pdf}
              />
            }
          >
            <section className="writing-text" aria-label="源码">
              <div className="writing-under" inert={past}>
                <SourceBar
                  session={session}
                  role={about?.role}
                  path={file?.path}
                  filesOpen={filesOpen}
                  onFiles={toggleFiles}
                />
                <OpenFile
                  session={session}
                  file={file}
                  // Until it is known whether it may be written in, nothing is typed in vain.
                  settled={!!about || page.unread}
                  empty={!files.length}
                  mainText={() =>
                    (mainId && session.text(mainId)?.toString()) || ""
                  }
                  readOnly={!!ended || (!!about && !canWrite)}
                  mono={mono}
                  others={people.cursors}
                  reader={notes.reader}
                  onOutline={(next, section) =>
                    page.setOutline({ list: next, section })
                  }
                  onShowInPdf={(line) => void toPdf(line)}
                  onGoToNote={notes.go}
                  handle={page.source}
                />
              </div>
              {past ? (
                <HistoryText
                  manuscriptId={id}
                  history={history}
                  persons={people}
                  canWrite={canWrite}
                  mono={mono}
                  filesOpen={filesOpen}
                  onFiles={toggleFiles}
                />
              ) : null}
            </section>
          </SplitPane>
          {narrow ? (
            <NarrowSwitch
              side={side}
              past={past}
              notes={notes}
              turnTo={turnTo}
              {...(filesOpen ? { onFilesAway: toggleFiles } : {})}
            />
          ) : null}
        </div>
      )}
    </div>
  );
}

const notesLabel = ({ waiting }: Notes) =>
  `批注${waiting ? ` ${waiting}` : ""}`;

/** 成稿, or 批注 or 历史 over it, which leave it where it was. */
function Beside({
  page: { files, notes, layout, people, past, setPast, history, canWrite },
  mono,
  ...output
}: Omit<ComponentProps<typeof OutputPane>, "sides" | "notes"> & {
  page: ReturnType<typeof usePage>;
  mono: boolean;
}) {
  const { filter, menu } = useNotesFilter();
  return (
    <>
      <div className="writing-under" inert={past}>
        <OutputPane
          {...output}
          sides={
            // The switch over the page chooses then.
            layout.narrow ? null : (
              <SegmentedControl
                label="成稿或批注"
                value={notes.beside}
                onChange={(value) => notes.setBeside(value as Notes["beside"])}
                items={[
                  { id: "pdf", label: "成稿" },
                  { id: "notes", label: notesLabel(notes) },
                ]}
              />
            )
          }
          notes={
            notes.beside === "notes"
              ? {
                  menu,
                  list: (
                    <NotesList
                      session={output.session}
                      files={files}
                      filter={filter}
                      reader={notes.reader}
                      mono={mono}
                      onGo={notes.go}
                    />
                  ),
                }
              : null
          }
        />
      </div>
      {past ? (
        <HistoryList
          history={history}
          persons={people}
          canWrite={canWrite}
          onPick={() => layout.turnTo("source")}
          onClose={() => setPast(false)}
        />
      ) : null}
    </>
  );
}

/** What is open: a text being written, or a figure. */
function OpenFile({
  file,
  settled,
  empty,
  ...source
}: Omit<ComponentProps<typeof SourcePane>, "file" | "text" | "problems"> & {
  file: DocFile | null;
  /** Whether it is known what this person may do. */
  settled: boolean;
  /** The manuscript has no file at all. */
  empty: boolean;
}) {
  const { session } = source,
    problems = useSession(session, (state) => state.problems);
  if (!file)
    return (
      <p className="writing-note">
        {empty ? "这份稿件还没有文件。点左边的“＋”新建或上传。" : "正在打开…"}
      </p>
    );
  if (file.kind === "asset")
    return (
      <AssetPane
        key={`${file.id}:${file.sha256}`}
        manuscriptId={session.id}
        file={file}
      />
    );
  const text = settled ? session.text(file.id) : null;
  return text ? (
    <SourcePane {...source} file={file} text={text} problems={problems} />
  ) : null;
}

/** The manuscript, over its line to the server and as the service tells of it. */
function useOpen(id: string) {
  const api = useApi(),
    toast = useToast(),
    queries = useQueryClient();
  const me = accountOf(api.actor);
  const open = () => sessionOf(id, me, queries);
  const [session, setSession] = useState(open);
  const manuscript = useQuery(manuscriptQuery(id));
  return {
    me,
    session,
    /** From the server's text again, without what it refused. */
    restart: () => void dropSession(session).then(() => setSession(open())),
    about: manuscript.data ?? null,
    unread: manuscript.isError,
    failure: manuscript.error,
    files: useFiles(session, () => void manuscript.refetch()),
    change: (request: WritingUpdateRequest) =>
      void updateManuscript(id, request)
        .then((value) =>
          queries.setQueryData(writingKeys.manuscript(id), value),
        )
        .catch((error: unknown) => toast(errorMessage(error))),
    ready: useSession(session, (state) => state.ready),
    ended: useSession(session, (state) => state.ended),
    unsent: useSession(session, (state) => state.unsent),
    offline: useSession(
      session,
      ({ save }) => save === "offline" || save === "only-here",
    ),
  };
}

/** The file on screen: the one last written in, else the main one. */
function useFileShown(
  id: string,
  files: readonly DocFile[],
  mainId: string | null,
  /** Whether it is known by now which file is the main one. */
  settled: boolean,
) {
  const [wanted, setWanted] = useState<{ id?: string; path?: string }>(() => {
    const last = lastFile(id);
    return last ? { id: last } : {};
  });
  const file =
    files.find((one) => one.id === wanted.id) ??
    files.find((one) => one.path === wanted.path) ??
    files.find((one) => one.id === mainId) ??
    (settled
      ? (files.find((one) => one.kind === "text") ?? files[0])
      : undefined) ??
    null;
  return [file, setWanted] as const;
}

/** 全部等宽, kept in this browser. */
function useMono() {
  const [mono, setMono] = useState(() => preferences.read(MONO_KEY) === "on");
  const set = (on: boolean) => {
    preferences.write(MONO_KEY, on ? "on" : "off");
    setMono(on);
  };
  return [mono, set] as const;
}

/** 历史 open or not; Esc closes it. On a narrow screen its list comes first. */
function useHistoryOpen(turnTo: (side: "source" | "pdf") => void) {
  const [past, setPast] = useState(false);
  useEffect(() => {
    if (!past) return;
    // Menus, dialogs and the find panel take their own Escape before this.
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) setPast(false);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [past]);
  const set = (open: boolean) => {
    setPast(open);
    if (open !== past) turnTo(open ? "pdf" : "source");
  };
  return [past, set] as const;
}

/** 重新编译, and Ctrl+S anywhere on the page. */
function useCompile(session: WritingSession): () => Promise<void> {
  const toast = useToast();
  const compile = useCallback(async () => {
    try {
      // What was just typed is part of it.
      await session.whenSaved(3000);
      session.compiled(await compileNow(session.id));
    } catch (error) {
      toast(errorMessage(error));
    }
  }, [session, toast]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (
        !(event.ctrlKey || event.metaKey) ||
        event.altKey ||
        event.shiftKey ||
        event.key.toLowerCase() !== "s"
      )
        return;
      event.preventDefault();
      if (!event.repeat) void compile();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [compile]);
  return compile;
}

/** Over the source: the files' switch, the file's name and whether it is saved. */
function SourceBar({
  session,
  role,
  path,
  filesOpen,
  onFiles,
}: {
  session: WritingSession;
  role: WritingRole | undefined;
  path: string | undefined;
  filesOpen: boolean;
  onFiles: () => void;
}) {
  return (
    <div className="writing-bar">
      <IconButton
        variant="text"
        size="inline"
        aria-label={filesOpen ? "收起文件栏" : "展开文件栏"}
        aria-expanded={filesOpen}
        icon={<Icon name="outline" />}
        onPress={onFiles}
      />
      <span className="writing-name">{path}</span>
      <SaveLabel session={session} role={role} />
    </div>
  );
}

/** One pane at a time: which, and the files put away by a press beside them. */
function NarrowSwitch({
  side,
  past,
  notes,
  turnTo,
  onFilesAway,
}: {
  side: "source" | "pdf";
  /** The history is open: what changed, and the list of it. */
  past: boolean;
  notes: Notes;
  turnTo: (side: "source" | "pdf") => void;
  onFilesAway?: () => void;
}) {
  return (
    <>
      {onFilesAway ? (
        <button
          type="button"
          className="writing-shade"
          aria-label="收起文件栏"
          onClick={onFilesAway}
        />
      ) : null}
      <div className="writing-switch">
        <SegmentedControl
          label="看哪一边"
          value={past || side === "source" ? side : notes.beside}
          onChange={(value) => {
            if (!past && value !== "source")
              notes.setBeside(value as Notes["beside"]);
            turnTo(value === "source" ? "source" : "pdf");
          }}
          items={
            past
              ? [
                  { id: "source", label: "改动" },
                  { id: "pdf", label: "历史" },
                ]
              : [
                  { id: "source", label: "源码" },
                  { id: "pdf", label: "成稿" },
                  { id: "notes", label: notesLabel(notes) },
                ]
          }
        />
      </div>
    </>
  );
}
