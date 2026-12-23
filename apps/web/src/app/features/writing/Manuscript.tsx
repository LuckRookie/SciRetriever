import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { WritingUpdateRequest } from "@sciretriever/contracts";
import {
  Button,
  ErrorNotice,
  Icon,
  IconButton,
  SegmentedControl,
  SplitPane,
  useToast,
} from "../../components/index.js";
import { preferences } from "../../data/preferences.js";
import { useApi } from "../../data/query.js";
import { navigate } from "../../data/url.js";
import {
  compileNow,
  manuscriptQuery,
  updateManuscript,
  writingKeys,
} from "../../data/writing.js";
import { tabsOwner } from "../../shell/paper-tabs.js";
import { errorMessage } from "../../strings.js";
import { AssetPane } from "./AssetPane.js";
import { FilePane } from "./FilePane.js";
import type { Heading } from "./latex.js";
import { useLayout } from "./layout.js";
import { ManuscriptTools } from "./ManuscriptTools.js";
import { dropSession, sessionOf, useFiles } from "./open-sessions.js";
import { OutputPane, type PdfHandle } from "./OutputPane.js";
import { lastFile } from "./place-memory.js";
import { useSession, type DocFile, type WritingSession } from "./session.js";
import { SaveLabel, SourcePane, type SourceHandle } from "./SourcePane.js";
import { useTravel } from "./travel.js";

const MONO_KEY = "writing:mono:v1";

export default function Manuscript({ id }: { id: string }) {
  const {
    session,
    restart,
    about,
    unread,
    failure,
    files,
    change,
    ready,
    ended,
    offline,
  } = useOpen(id);
  const problems = useSession(session, (state) => state.problems);
  const mainId = about?.main_file ?? null,
    mainPath = files.find((file) => file.id === mainId)?.path ?? null,
    readOnly = about?.role === "viewer";
  const [file, setWanted] = useFileShown(id, files, mainId, !!about || unread);
  const [outline, setOutline] = useState<{
    list: readonly Heading[];
    section: number;
  }>({ list: [], section: -1 });
  const [mono, setMono] = useMono();
  const root = useRef<HTMLDivElement>(null),
    source = useRef<SourceHandle>(null),
    pdf = useRef<PdfHandle>(null);
  const { narrow, filesOpen, toggleFiles, turnTo, side, split } =
    useLayout(root);

  const { goTo, toProblem, toPdf, toSource } = useTravel({
    session,
    file,
    source,
    pdf,
    turnTo,
    open: (target) => setWanted({ id: target }),
  });
  const compile = useCompile(session);
  const over = ended ?? (unread && !ready && !offline ? "unread" : null);
  const text = file?.kind === "text" && ready ? session.text(file.id) : null;
  return (
    <div
      ref={root}
      className="writing-manuscript"
      data-narrow={narrow || undefined}
    >
      {about ? (
        <ManuscriptTools
          about={about}
          mono={mono}
          onMono={setMono}
          onChange={change}
        />
      ) : null}
      {over ? <Over why={over} error={failure} onReload={restart} /> : null}
      <SignedOut session={session} />
      {over && over !== "refused" ? null : !ready ? (
        <p className="writing-opening" role="status">
          {offline ? "连不上写作服务，正在重试…" : "正在打开…"}
        </p>
      ) : (
        <div className="writing-panes" data-files={filesOpen || undefined}>
          {filesOpen ? (
            <FilePane
              manuscriptId={id}
              files={files}
              mainFile={mainId}
              current={file?.id ?? null}
              readOnly={readOnly}
              outline={file?.kind === "text" ? outline.list : []}
              section={outline.section}
              onOpen={(one) => {
                setWanted(one);
                turnTo("source");
              }}
              onMain={(main) => change({ main_file: main })}
              onHeading={({ at }) => file && goTo(file.id, (to) => to.goTo(at))}
            />
          ) : null}
          <SplitPane
            label="源码与成稿的宽度"
            edge="left"
            {...split}
            side={
              <OutputPane
                session={session}
                title={about?.title ?? "成稿"}
                mainPath={mainPath}
                onCompile={compile}
                onProblem={toProblem}
                onPoint={(point) => void toSource(point)}
                handle={pdf}
              />
            }
          >
            <section className="writing-text" aria-label="源码">
              <SourceBar
                session={session}
                path={file?.path}
                filesOpen={filesOpen}
                onFiles={toggleFiles}
              />
              {!file ? (
                <p className="writing-note">
                  {files.length
                    ? "正在打开…"
                    : "这份稿件还没有文件。点左边的“＋”新建或上传。"}
                </p>
              ) : text ? (
                <SourcePane
                  session={session}
                  file={file}
                  text={text}
                  mainText={() =>
                    (mainId && session.text(mainId)?.toString()) || ""
                  }
                  readOnly={readOnly || ended === "refused"}
                  mono={mono}
                  problems={problems}
                  onOutline={(next, section) =>
                    setOutline({ list: next, section })
                  }
                  onShowInPdf={(line) => void toPdf(line)}
                  handle={source}
                />
              ) : (
                <AssetPane
                  key={`${file.id}:${file.sha256}`}
                  manuscriptId={id}
                  file={file}
                />
              )}
            </section>
          </SplitPane>
          {narrow ? (
            <NarrowSwitch
              side={side}
              turnTo={turnTo}
              {...(filesOpen ? { onFilesAway: toggleFiles } : {})}
            />
          ) : null}
        </div>
      )}
    </div>
  );
}

/** The manuscript, over its line to the server and as the service tells of it. */
function useOpen(id: string) {
  const api = useApi(),
    toast = useToast(),
    queries = useQueryClient();
  const open = () =>
    sessionOf(id, tabsOwner(api.actor, api.accounts) ?? api.actor, queries);
  const [session, setSession] = useState(open);
  const manuscript = useQuery(manuscriptQuery(id));
  return {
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

/** A manuscript that cannot be written any more, and why. */
function Over({
  why,
  error,
  onReload,
}: {
  why: "gone" | "refused" | "unread";
  error: unknown;
  onReload: () => void;
}) {
  if (why === "refused")
    return (
      <div className="page-recovery">
        <ErrorNotice
          message="服务器没有接受刚才的改动，已停止保存。"
          retained="重新载入后，没有保存的改动会丢掉；需要的话先从下面的源码里复制出来。"
        />
        <Button onPress={onReload}>重新载入</Button>
      </div>
    );
  return (
    <div className="page-recovery">
      <p>
        {why === "gone"
          ? "这份稿件已删除，或你不能再打开它。"
          : errorMessage(error)}
      </p>
      <Button
        onPress={() =>
          navigate({ view: "write", literature: null }, { clearSource: true })
        }
      >
        返回写作
      </Button>
    </div>
  );
}

/** The login ended, and leaving for its page would lose what was written. */
function SignedOut({ session }: { session: WritingSession }) {
  if (!useSession(session, (state) => state.signedOut)) return null;
  return (
    <div className="page-recovery">
      <ErrorNotice
        message="登录已过期，刚写的改动只在这一页。"
        retained="请不要关闭这一页。在新标签页登录后，这里会自动接着保存。"
      />
      <a href="/auth" target="_blank" rel="noreferrer">
        在新标签页登录
      </a>
    </div>
  );
}

/** Over the source: the files' switch, the file's name and whether it is saved. */
function SourceBar({
  session,
  path,
  filesOpen,
  onFiles,
}: {
  session: WritingSession;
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
      <SaveLabel session={session} />
    </div>
  );
}

/** One pane at a time: which, and the files put away by a press beside them. */
function NarrowSwitch({
  side,
  turnTo,
  onFilesAway,
}: {
  side: "source" | "pdf";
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
          value={side}
          onChange={(value) => turnTo(value as "source" | "pdf")}
          items={[
            { id: "source", label: "源码" },
            { id: "pdf", label: "成稿" },
          ]}
        />
      </div>
    </>
  );
}
