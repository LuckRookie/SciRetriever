import { useEffect, useRef, type ReactNode } from "react";
import type {
  TaskBrowserStep,
  TaskPaperProcess,
  TaskPaperSource,
  TaskSummary,
} from "@sciretriever/contracts";
import { Button, FoldLine, FoldList } from "../../components/index.js";
import { sourceName } from "../../data/acquisition-wording.js";
import { duration } from "../../data/live-steps.js";
import { sourceOutcome, unusedText } from "../../data/process-text.js";
import { BROWSER_WORK, stageHint } from "../../data/task-text.js";
import { useShell } from "../../shell/context.js";
import { secondTime } from "../../strings.js";
import type { WordedAction } from "../browser/action-text.js";
import { CauseBlock } from "./CauseBlock.js";
import { ModelRecord } from "./ModelRecord.js";
import { StepTable } from "./StepTable.js";

type BrowserStep = WordedAction<TaskBrowserStep>;
export const stepKey = ({ source }: BrowserStep) =>
  `${source.session_id}:${source.action.seq}`;

const span = (items: readonly { started_at: string; finished_at: string }[]) =>
  Math.max(...items.map((one) => Date.parse(one.finished_at))) -
  Math.min(...items.map((one) => Date.parse(one.started_at)));

/**
 * One stretch of the work: the sources asked in one run of the paper, or a
 * browser session's steps, in the order they happened.
 */
interface Stretch {
  readonly key: string;
  readonly at: string;
  readonly title: string;
  readonly time: string;
  readonly rows: ReactNode;
}
function sourceStretches(
  sources: readonly TaskPaperSource[],
  usedBrowser: boolean,
): Stretch[] {
  const runs = new Map<number, TaskPaperSource[]>();
  for (const source of sources)
    runs.set(source.run, [...(runs.get(source.run) ?? []), source]);
  return [...runs].map(([run, asked]) => ({
    key: `run:${run}`,
    at: asked[0]!.started_at,
    title: run > 1 ? "重新直接获取" : usedBrowser ? "先试直接获取" : "直接获取",
    time: duration(span(asked)),
    rows: asked.map((one) => {
      const hint = stageHint(one.source, one.stage);
      return (
        <li
          key={`${one.source}:${one.started_at}`}
          data-hit={one.result === "hit" || undefined}
        >
          <div className="process-row">
            <time dateTime={one.started_at}>{secondTime(one.started_at)}</time>
            <span>
              {sourceName(one.source)}
              {hint ? <small> {hint}</small> : null}
            </span>
            <small>{duration(one.elapsed_ms)}</small>
            <p>{sourceOutcome(one)}</p>
          </div>
        </li>
      );
    }),
  }));
}
function sessionStretches(
  { browser }: TaskPaperProcess,
  steps: readonly BrowserStep[],
  selected: string | null,
  onSelect: (key: string) => void,
): Stretch[] {
  const order = [...browser.sessions].sort((a, b) =>
    a.started_at.localeCompare(b.started_at),
  );
  return order.map((session) => {
    const own = steps.filter(
      ({ source }) => source.session_id === session.session_id,
    );
    const live = session.finished_at === null;
    return {
      key: session.session_id,
      at: session.started_at,
      title: BROWSER_WORK,
      time: live
        ? "进行中"
        : duration(
            Date.parse(session.finished_at!) - Date.parse(session.started_at),
          ),
      rows: own.length ? (
        own.map((step, index) => {
          const key = stepKey(step),
            { action } = step.source;
          const now = live && index === own.length - 1;
          return (
            <li key={key}>
              <button
                type="button"
                className="process-row"
                data-step={key}
                aria-current={selected === key ? "step" : undefined}
                onClick={() => onSelect(key)}
              >
                <time dateTime={action.at}>
                  {now ? "现在" : secondTime(action.at)}
                </time>
                <span>
                  {action.actor === "human" ? "你" : ""}
                  {step.text}
                </span>
                {step.note ? <p>{step.note}</p> : null}
              </button>
            </li>
          );
        })
      ) : (
        <li>
          <div className="process-row">
            <time dateTime={session.started_at}>
              {secondTime(session.started_at)}
            </time>
            <span>{live ? "正在打开网页" : "未记录到操作"}</span>
          </div>
        </li>
      ),
    };
  });
}

/** The Agent's work where its steps are no longer, or never were, kept. */
const unrecordedStretch = (
  one: TaskPaperSource,
  record: TaskPaperProcess["browser"]["record"],
): Stretch => ({
  key: `browser:${one.started_at}`,
  at: one.started_at,
  title: BROWSER_WORK,
  time: duration(one.elapsed_ms),
  rows: (
    <li>
      <div className="process-row">
        <time dateTime={one.started_at}>{secondTime(one.started_at)}</time>
        <span>{sourceOutcome(one)}</span>
        <p>
          {record === "expired"
            ? "Agent 的步骤已过期清理"
            : "Agent 的步骤未记录"}
        </p>
      </div>
    </li>
  ),
});

/** What was done for a paper, from first to last (page specs “任务详情”). */
export function PaperProcess({
  process,
  summary,
  single,
  skipped,
  steps,
  selected,
  onSelect,
  between,
  follow,
}: {
  process: TaskPaperProcess;
  summary: TaskSummary;
  /** The task's only paper: the head has the way into it. */
  single: boolean;
  /** Why it was left untouched, where it was. */
  skipped: string;
  steps: readonly BrowserStep[];
  selected: string | null;
  onSelect: (key: string) => void;
  /** The picture, where it has no column of its own. */
  between: ReactNode;
  /** The step shown is brought into sight, whoever went to it. */
  follow: boolean;
}) {
  const shell = useShell();
  const { paper, browser, unused_sources: unused, job_id } = process,
    id = paper.literature_id;
  const running = paper.state === "running",
    recorded = browser.record === "recorded";
  // The browser is told by its steps; without them it is a source like others.
  const byAgent = recorded
      ? []
      : process.sources.filter(({ stage }) => stage === "browser"),
    sources = process.sources.filter(({ stage }) => stage !== "browser");
  const usedBrowser = browser.record !== "none" || byAgent.length > 0;
  const stretches = [
    ...sourceStretches(sources, usedBrowser),
    ...(recorded ? sessionStretches(process, steps, selected, onSelect) : []),
    ...byAgent.map((one) => unrecordedStretch(one, browser.record)),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (follow)
      list.current
        ?.querySelector('[aria-current="step"]')
        ?.scrollIntoView({ block: "nearest" });
  }, [selected, follow]);
  // A processor keeps its result, not steps: the table below has it.
  const nothing =
    !stretches.length &&
    !process.steps.length &&
    !process.cause &&
    (summary.kind !== "run-processor" || paper.state === "queued");
  return (
    <div className="paper-process" ref={list}>
      <CauseBlock process={process} summary={summary} />
      {between}
      {stretches.map(({ key, title, time, rows }) => (
        <section key={key} aria-label={title}>
          <h3>
            {title} <small>{time}</small>
          </h3>
          <ol>{rows}</ol>
        </section>
      ))}
      {summary.kind === "acquire-pdf" ? null : (
        <StepTable process={process} summary={summary} />
      )}
      {nothing ? (
        <p className="process-note">
          {paper.state === "queued"
            ? "尚未开始"
            : running
              ? "正在准备"
              : paper.skipped
                ? skipped
                : "未记录处理过程"}
        </p>
      ) : null}
      {unused.length ? (
        <FoldLine summary={`另有 ${unused.length} 个来源没有用到`}>
          <FoldList groups={[{ title: null, lines: unused.map(unusedText) }]} />
        </FoldLine>
      ) : null}
      <div className="process-foot">
        {id && !single && paper.state === "done" ? (
          <Button
            variant="text"
            size="compact"
            onPress={() =>
              shell.openPaper(
                id,
                summary.kind === "acquire-pdf" ? "pdf" : "doc",
              )
            }
          >
            打开阅读
          </Button>
        ) : null}
        {id &&
        (process.usage.calls > 0 ||
          browser.record !== "none" ||
          (running && summary.kind !== "acquire-pdf")) ? (
          <ModelRecord task={job_id} paper={id} running={running} />
        ) : null}
      </div>
    </div>
  );
}
