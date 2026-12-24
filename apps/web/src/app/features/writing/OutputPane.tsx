import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import { useQuery } from "@tanstack/react-query";
import type {
  WritingCompileStatus,
  WritingPdfBox,
  WritingStatus,
} from "@sciretriever/contracts";
import { Button, Dialog, ErrorNotice, Menu } from "../../components/index.js";
import { download } from "../../data/download.js";
import { readPdf, writingStatusQuery } from "../../data/writing.js";
import { errorMessage, shortTime } from "../../strings.js";
import {
  createPdfView,
  pagePoint,
  type PagePoint,
  type PdfView,
} from "./pdf-view.js";
import {
  useSession,
  type LocatedProblem,
  type WritingSession,
} from "./session.js";
import "../reader/reading.css";

export interface PdfHandle {
  light(boxes: readonly WritingPdfBox[]): void;
}
/** A PDF by name: another name is another version of it, drawn before it shows. */
export function PdfPane({
  name,
  load,
  memory,
  onPoint,
  handle,
}: {
  name: string;
  load: (signal: AbortSignal) => Promise<ArrayBuffer>;
  memory: string | null;
  onPoint?: (point: PagePoint) => void;
  handle?: Ref<PdfHandle>;
}) {
  const body = useRef<HTMLDivElement>(null),
    view = useRef<PdfView | null>(null),
    latest = useRef(load);
  latest.current = load;
  const [failure, setFailure] = useState<string | null>(null),
    [turn, setTurn] = useState(0);
  useEffect(() => {
    const made = (view.current = createPdfView(body.current!, memory));
    return () => {
      view.current = null;
      made.destroy();
    };
  }, [memory]);
  useEffect(() => {
    const controller = new AbortController();
    latest
      .current(controller.signal)
      .then((bytes) => view.current?.open(bytes))
      .then((shown) => {
        if (!controller.signal.aborted)
          setFailure(shown === false ? "这个 PDF 打不开。" : null);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setFailure(errorMessage(error));
      });
    return () => controller.abort();
  }, [name, turn, memory]);
  useImperativeHandle(
    handle,
    () => ({ light: (boxes) => view.current?.light(boxes) }),
    [],
  );
  return (
    <div className="react-reader writing-pdf">
      {failure ? (
        <ErrorNotice
          message={failure}
          onRetry={() => setTurn((value) => value + 1)}
        />
      ) : null}
      <div
        ref={body}
        className="reading-scroll"
        data-mode="pdf"
        tabIndex={0}
        aria-label="PDF"
        onDoubleClick={(event) => {
          const point = onPoint && pagePoint(event);
          if (point) onPoint(point);
        }}
      />
    </div>
  );
}

const PROGRAMS: Record<WritingStatus["compile"]["missing"][number], string> = {
  latexmk: "TeX Live（latexmk）",
  bwrap: "bubblewrap（bwrap）",
  synctex: "SyncTeX（synctex）",
};
const JUST_MS = 60_000;

/** “刚刚编译 · 4 页”, “14:26 编译 · 4 页”. */
function Compiled({ at, pages }: { at: string; pages: number }) {
  const [now, setNow] = useState(() => Date.now());
  const just = now - Date.parse(at) < JUST_MS;
  useEffect(() => {
    setNow(Date.now());
    const timer = setTimeout(() => setNow(Date.now()), JUST_MS);
    return () => clearTimeout(timer);
  }, [at]);
  return (
    <span>
      {just ? "刚刚编译" : `${shortTime(at)} 编译`} · {pages} 页
    </span>
  );
}
/** Where a problem is, said from the main file. */
const placeOf = ({ problem }: LocatedProblem, mainPath: string | null) =>
  problem.line === null
    ? (problem.file ?? null)
    : `${problem.file && problem.file !== mainPath ? `${problem.file} ` : ""}第 ${problem.line} 行`;

function CompileState({
  compile,
  problems,
  mainPath,
  onProblem,
  onRecord,
}: {
  compile: WritingCompileStatus;
  problems: readonly LocatedProblem[];
  mainPath: string | null;
  onProblem: (problem: LocatedProblem) => void;
  onRecord: () => void;
}): ReactNode {
  const { latest, pdf } = compile;
  if (latest?.state === "queued" || latest?.state === "running")
    return (
      <span className="writing-running">
        <span className="ui-spinner" aria-hidden="true" />
        {latest.state === "queued" ? "排队等编译" : "正在编译"}
      </span>
    );
  if (latest?.state === "failed" || latest?.state === "timed-out") {
    const first =
      problems.find((one) => one.problem.severity === "error" && one.at) ??
      problems.find((one) => one.problem.severity === "error");
    const place = first && placeOf(first, mainPath);
    return (
      <>
        <button
          type="button"
          className="paper-status"
          data-tone="problem"
          onClick={() => (first?.at ? onProblem(first) : onRecord())}
        >
          {latest.state === "timed-out"
            ? "编译超过时限，已停下"
            : place
              ? `${place}${first.problem.line === null ? " " : ""}有错`
              : "编译没有成功"}
        </button>
        {pdf ? (
          <span className="writing-older">
            下面是 {shortTime(pdf.at)} 编译的
          </span>
        ) : null}
      </>
    );
  }
  return pdf ? <Compiled at={pdf.at} pages={pdf.pages} /> : null;
}

/** What stands where the PDF will be, before there is one. */
function notYet(
  { latest }: WritingCompileStatus,
  problems: readonly LocatedProblem[],
): string {
  if (!latest) return "还没有编译。停笔 2 秒后自动编译，也可以按 Ctrl+S。";
  if (latest.state !== "failed" && latest.state !== "timed-out")
    return "成稿出来后显示在这里。";
  // An error of no one place, such as a page with nothing on it yet, is said here.
  const errors = problems.filter((one) => one.problem.severity === "error");
  return (
    (errors.some((one) => one.at)
      ? null
      : errors.find((one) => one.problem.message)?.problem.message) ??
    "还没有编译成功过，改好标出的地方后会自动再编译。"
  );
}

function OutputMenu({
  session,
  title,
  compile,
  onRecord,
}: {
  session: WritingSession;
  title: string;
  compile: WritingCompileStatus | null;
  onRecord: () => void;
}) {
  const pdf = compile?.pdf;
  return (
    <Menu
      label="成稿的操作"
      iconOnly
      items={[
        {
          id: "record",
          label: "编译记录",
          disabled: !compile?.latest,
          onAction: onRecord,
        },
        {
          id: "download",
          label: "下载 PDF",
          disabled: !pdf,
          onAction: () =>
            void readPdf(session.id, pdf!.compile_id).then((bytes) =>
              download(
                new Blob([bytes], { type: "application/pdf" }),
                `${title.replace(/[\\/:*?"<>|]+/gu, " ").trim()}.pdf`,
              ),
            ),
        },
      ]}
    />
  );
}

/** 成稿 (page specs “稿件页”): how the compile stands, over the last PDF that came of it. */
export function OutputPane({
  session,
  title,
  mainPath,
  onCompile,
  onProblem,
  onPoint,
  handle,
  sides,
  notes,
}: {
  session: WritingSession;
  title: string;
  mainPath: string | null;
  onCompile: () => Promise<void>;
  onProblem: (problem: LocatedProblem) => void;
  onPoint: (point: PagePoint) => void;
  handle: Ref<PdfHandle>;
  /** Chooses between this and the notes. */
  sides: ReactNode;
  /** The notes, over the PDF, which stays as it is under them; null shows it. */
  notes: { readonly menu: ReactNode; readonly list: ReactNode } | null;
}) {
  const status = useQuery(writingStatusQuery);
  const compile = useSession(session, (state) => state.compile),
    problems = useSession(session, (state) => state.problems);
  const [record, setRecord] = useState(false);
  const pdf = compile?.pdf ?? null,
    cannot = status.data && !status.data.compile.available;
  const load = useCallback(
    (signal: AbortSignal) => readPdf(session.id, pdf!.compile_id, signal),
    [session, pdf],
  );
  return (
    <section className="writing-output" aria-label={notes ? "批注" : "成稿"}>
      <div className="writing-bar">
        {sides}
        {notes ? (
          notes.menu
        ) : (
          <>
            <div className="writing-compile" role="status">
              {compile && !cannot ? (
                <CompileState
                  compile={compile}
                  problems={problems}
                  mainPath={mainPath}
                  onProblem={onProblem}
                  onRecord={() => setRecord(true)}
                />
              ) : null}
            </div>
            {cannot ? null : (
              <Button
                variant="text"
                size="compact"
                className="writing-link"
                onPress={onCompile}
              >
                {compile?.latest ? "重新编译" : "编译"}
              </Button>
            )}
            <OutputMenu
              session={session}
              title={title}
              compile={compile}
              onRecord={() => setRecord(true)}
            />
          </>
        )}
      </div>
      <div className="writing-under" inert={!!notes}>
        {cannot ? (
          <p className="writing-note">
            这台服务器还不能编译，缺{" "}
            {status.data.compile.missing.map((one) => PROGRAMS[one]).join("、")}
            。请管理员安装；写作和保存不受影响。
          </p>
        ) : null}
        {pdf ? (
          <PdfPane
            name={pdf.compile_id}
            load={load}
            memory={`writing:pdf:v1:${session.id}`}
            onPoint={onPoint}
            handle={handle}
          />
        ) : cannot || !compile ? null : (
          <p className="writing-note">{notYet(compile, problems)}</p>
        )}
      </div>
      {notes?.list}
      <Dialog
        title="编译记录"
        isOpen={record}
        onOpenChange={setRecord}
        className="writing-record"
      >
        {problems.length ? (
          <ul>
            {[...problems]
              .sort(
                (a, b) =>
                  Number(a.problem.severity !== "error") -
                  Number(b.problem.severity !== "error"),
              )
              .map((one, i) => (
                <li key={i} data-severity={one.problem.severity}>
                  <span>
                    {one.problem.severity === "error" ? "错误" : "警告"}
                    {placeOf(one, mainPath) ? (
                      one.at ? (
                        <button
                          type="button"
                          className="writing-jump"
                          onClick={() => {
                            setRecord(false);
                            onProblem(one);
                          }}
                        >
                          {placeOf(one, mainPath)}
                        </button>
                      ) : (
                        ` · ${placeOf(one, mainPath)}`
                      )
                    ) : null}
                  </span>
                  {one.problem.message ? <p>{one.problem.message}</p> : null}
                  <code>{one.problem.original}</code>
                </li>
              ))}
          </ul>
        ) : (
          <p>没有错误，也没有警告。</p>
        )}
      </Dialog>
    </section>
  );
}
