import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type {
  AcquisitionAttempt,
  AcquisitionTaskTrace,
} from "@sciretriever/contracts";
import { Button, RichTitle } from "../../components/index.js";
import {
  attemptsDetail,
  attemptsLine,
  sourceName,
} from "../../data/acquisition-wording.js";
import { paperTitleParts, readLiterature } from "../../data/library.js";
import { duration } from "../../data/live-steps.js";
import { taskCount, targetPhrase } from "../../data/task-words.js";
import { useApi } from "../../data/query.js";
import { navigate } from "../../data/url.js";
import { record, type JsonRecord } from "../../data/wire.js";
import {
  acquisitionTask,
  parserPaused,
  parseTask,
  taskLiteratureId,
  taskNotStarted,
  taskScope,
  type TaskDetail,
} from "../../data/tasks.js";
import { useShell } from "../../shell/context.js";
import {
  localTime,
  problemPhrase,
  shortTime,
  skipReasons,
} from "../../strings.js";
import { IssuesLink, TaskUsage } from "./TaskRun.js";
import { problemText } from "../sources/problem.js";
import { CitationScope, TaskScope } from "./TaskScope.js";
import { CitationSources } from "./CitationSources.js";
import { PaperNow, PapersNow } from "./RunNow.js";

const count = new Intl.NumberFormat("zh-CN");
const TERMINAL = ["completed", "cancelled", "failed", "interrupted"];

const time = (value: string) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? null
    : date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
};
/**
 * “11月19日 13:27 – 13:31” by rule 6, with the date written once when both
 * ends share it; the full times on hover.
 */
function span(start: string, end: string | null) {
  const a = new Date(start),
    b = end ? new Date(end) : null;
  if (Number.isNaN(a.getTime())) return null;
  if (!b || Number.isNaN(b.getTime()))
    return { text: `${shortTime(start)} 开始`, full: localTime(start) };
  return {
    text:
      a.toDateString() === b.toDateString()
        ? `${shortTime(start)} – ${time(end!)}`
        : `${shortTime(start)} – ${shortTime(end)}`,
    full: `${localTime(start)} – ${localTime(end)}`,
  };
}
/** A running task's elapsed time moves once a second; a finished one stays still. */
export function useNow(running: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return now;
}

interface PaperOutcome {
  readonly trace: AcquisitionTaskTrace;
  readonly source: string | null;
  readonly reason: string | null;
  readonly ms: number;
}
/** What one paper ended with: the source that delivered it, or why nothing did. */
function outcome(trace: AcquisitionTaskTrace): PaperOutcome {
  const attempts = trace.attempts;
  const hit = attempts.find((a) => a.result === "hit");
  const started = Math.min(...attempts.map((a) => Date.parse(a.started_at))),
    finished = Math.max(...attempts.map((a) => Date.parse(a.finished_at)));
  const failure = [...attempts]
    .reverse()
    .find(
      (a: AcquisitionAttempt) => a.problem && a.problem.display !== "error",
    );
  return {
    trace,
    source: hit ? hit.source : null,
    reason: hit
      ? null
      : failure?.problem
        ? problemText(failure.problem.display)
        : attempts.length
          ? "各渠道均未获取"
          : "未记录到尝试",
    ms: attempts.length ? finished - started : NaN,
  };
}
/**
 * The papers a PDF task skipped as software items (literature materials
 * 4.5): settled before any channel, so they have no trace and are no part of
 * the split or of the reasons (page specs “获取任务详情”).
 */
function softwareTargets(task: TaskDetail): ReadonlySet<string> {
  return new Set(
    task.skipped
      .filter((s) => s.skipped_reason === "software-item")
      .map((s) => String(s.target_id)),
  );
}
/** Those papers' ids, in the task's order. */
function softwareSkipped(task: TaskDetail): string[] {
  const targets = softwareTargets(task);
  return task.targets
    .filter((t) => targets.has(String(t.target_id)))
    .map((t) => taskLiteratureId(task.job, t))
    .filter((id): id is string => id !== null);
}
/** “跳过 2 篇（代码）”, or nothing. */
const softwareLine = (n: number) =>
  n ? `跳过 ${count.format(n)} 篇（代码）` : null;
/** Channels as ink shades, darkest for the one that delivered most. */
const SHADES = [0.72, 0.52, 0.38, 0.28, 0.2];

/** One paper parsed, and translated: where it is (ADR 0089). */
function ParseNow({ task }: { task: TaskDetail }) {
  const target = task.targets[0];
  return (
    <p className="task-summary-headline">
      {parserPaused(task.job)
        ? "尚未解析"
        : ((target && targetPhrase(target)) ?? "排队中")}
    </p>
  );
}
function SummaryBar({ share }: { share: number }) {
  return (
    <span className="task-summary-progress" aria-hidden="true">
      <i style={{ width: `${share * 100}%` }} />
    </span>
  );
}

/**
 * The first thing a task's details answer: how it went, how long it took and
 * where the results came from. Process detail follows below it.
 */
export function TaskSummary({ task }: { task: TaskDetail }) {
  const status = String(task.job.status),
    // A task nobody started has not used any time yet (page specs “任务”).
    idle = taskNotStarted({ status, start_requested: task.start_requested }),
    running = !idle && !TERMINAL.includes(status);
  const now = useNow(running);
  const created = String(task.job.created_at ?? ""),
    finished =
      typeof task.job.finished_at === "string" ? task.job.finished_at : null;
  const elapsed = (finished ? Date.parse(finished) : now) - Date.parse(created);
  const when = created ? span(created, finished) : null;
  const pdf =
    task.source_results?.availability !== "unrecorded"
      ? task.source_results?.pdf
      : undefined;
  const papers = (task.acquisition_traces ?? []).map(outcome),
    software = softwareSkipped(task);
  const done = task.targets.filter((t) => t.stage === "completed").length,
    failed = task.targets.filter((t) => t.stage === "failed").length,
    skipped = task.targets.filter((t) => t.stage === "skipped").length,
    dealt = done + failed + skipped,
    total = task.targets.length;
  // Over many papers, the published full texts after the count, left out
  // when they are the count, or both lanes of a parse that translates (page
  // specs “任务”, as in the task row).
  const counted = taskCount({ ...task.job, progress: task.progress });
  // Papers when every item is one; otherwise items.
  const unit =
    total > 0 && task.targets.every((t) => taskLiteratureId(task.job, t))
      ? "篇"
      : "项";
  const ended = endedReasons(task);
  return (
    <section className="task-summary" aria-label="本次任务">
      <p className="task-summary-time">
        {idle ? (
          <>
            未启动
            {created ? (
              <span title={localTime(created)}>
                {" "}
                · {shortTime(created)} 创建
              </span>
            ) : null}
          </>
        ) : (
          <>
            {`${running ? "已" : ""}用时 ${duration(elapsed)}`}
            {when ? <span title={when.full}> · {when.text}</span> : null}
          </>
        )}
      </p>
      <TaskScope value={taskScope(task.job)} />
      <CitationScope selector={task.job.selector} />
      <div className="ui-block task-summary-block">
        {pdf ? (
          <PdfSummary
            pdf={pdf}
            papers={papers}
            running={running}
            software={software.length}
          />
        ) : running && total <= 1 && parseTask(task.job) ? (
          <ParseNow task={task} />
        ) : running && total <= 1 && !acquisitionTask(task.job) ? (
          <PaperNow id={String(task.job.job_id)} now={now} />
        ) : (
          <p className="task-summary-headline">
            {idle
              ? total > 1
                ? `共 ${count.format(total)} ${unit}，尚未开始`
                : "尚未开始"
              : running && total <= 1
                ? "正在处理"
                : running && counted?.text
                  ? counted.text
                  : running
                    ? `已处理 ${count.format(dealt)} / ${count.format(total)} ${unit}`
                    : [
                        done || !(failed || skipped)
                          ? `${count.format(done)} ${unit}完成`
                          : null,
                        ...ended.groups.map(
                          ([phrase, n]) =>
                            `${count.format(n)} ${unit}${phrase}`,
                        ),
                        softwareLine(software.length),
                      ]
                        .filter(Boolean)
                        .join("，")}
            {!idle && counted?.published !== undefined
              ? ` · 全文 ${count.format(counted.published)}`
              : null}
          </p>
        )}
        {!pdf && !running && ended.action ? (
          <div className="task-summary-actions">
            {ended.action === "models" ? (
              <Button
                variant="text"
                size="compact"
                onPress={() =>
                  navigate({ view: "set", setting: "models", literature: null })
                }
              >
                前往模型设置
              </Button>
            ) : (
              <IssuesLink literature={ended.paper} />
            )}
          </div>
        ) : null}
        {running && total > 1 ? (
          <SummaryBar
            share={counted?.text ? counted.done / counted.total : dealt / total}
          />
        ) : null}
        {running && total > 1 && !pdf ? (
          <PapersNow id={String(task.job.job_id)} />
        ) : null}
      </div>
      {task.acquisition_traces?.length ? null : (
        <TaskUsage id={String(task.job.job_id)} />
      )}
      <CitationSources
        sources={task.citation_source_cooldowns}
        truncated={task.citation_source_cooldowns_truncated}
        now={now}
      />
      {papers.length ? (
        <section className="task-papers" aria-label="逐篇结果">
          <h3>
            逐篇结果
            {task.acquisition_traces_truncated ? (
              <span className="task-papers-note">较早的记录已省略</span>
            ) : null}
          </h3>
          <ul>
            {papers.map((paper) => (
              <PaperRow key={paper.trace.attempt_id} paper={paper} />
            ))}
            {software.map((id) => (
              <SoftwareRow key={id} id={id} />
            ))}
          </ul>
        </section>
      ) : null}
    </section>
  );
}

const CONFIG_CODES = [
  "knowledge-unconfigured",
  "agent-role-unconfigured",
  "agent-unconfigured",
  "agent-configuration",
];
/** A failure's stable code, wherever the event keeps it. */
function failureCode(value: JsonRecord): string | null {
  const failure = value.failure;
  if (typeof failure === "string") return failure;
  if (failure && typeof failure === "object" && "code" in failure)
    return String(failure.code);
  return typeof value.code === "string" ? value.code : null;
}
/**
 * Why the failed and unhandled items ended, grouped by a short phrase
 * (“1 篇书目缺少必填项”), and the one thing a person can do about them
 * (page specs “解析全文与加工任务的逐篇结果”). 解析待补 is narrowed to the
 * one paper that failed (2-B6); with several, each paper's row carries it.
 */
function endedReasons(task: TaskDetail): {
  groups: [string, number][];
  action: "models" | "issues" | null;
  paper: string | null;
} {
  const groups = new Map<string, number>();
  const add = (phrase: string) =>
    groups.set(phrase, (groups.get(phrase) ?? 0) + 1);
  let action: "models" | "issues" | null = null;
  const archive = (() => {
    try {
      const selector = record(task.job.selector, "selector");
      const operations = record(selector.request ?? {}, "request").operations;
      return (
        Array.isArray(operations) &&
        operations.some(
          (o) => (o as JsonRecord | null)?.operation === "build-archive",
        )
      );
    } catch {
      return false;
    }
  })();
  for (const target of task.targets.filter((t) => t.stage === "failed")) {
    const value = [...task.failures]
      .reverse()
      .find((f) => f.target_id === target.target_id);
    const code = value ? failureCode(value) : null;
    add((code && problemPhrase(code)) ?? "失败");
    if (
      value &&
      CONFIG_CODES.some((c) => JSON.stringify(value).includes(`"${c}"`))
    )
      action = "models";
    else if (archive && action === null) action = "issues";
  }
  // Software items are written apart (“跳过 n 篇（代码）”).
  const software = softwareTargets(task);
  for (const target of task.targets.filter(
    (t) => t.stage === "skipped" && !software.has(String(t.target_id)),
  )) {
    const receipt = task.results.find((r) => r.target_id === target.target_id),
      outcome =
        receipt?.result &&
        typeof receipt.result === "object" &&
        "outcome" in receipt.result
          ? String(receipt.result.outcome)
          : null;
    add((outcome && problemPhrase(outcome)) ?? "未处理");
  }
  const failed = task.targets.filter((t) => t.stage === "failed");
  return {
    groups: [...groups.entries()],
    action,
    paper: failed.length === 1 ? taskLiteratureId(task.job, failed[0]!) : null,
  };
}

function PdfSummary({
  pdf,
  papers,
  running,
  software,
}: {
  pdf: NonNullable<NonNullable<TaskDetail["source_results"]>["pdf"]>;
  papers: readonly PaperOutcome[];
  running: boolean;
  /** Papers skipped as software items: written apart, outside the split. */
  software: number;
}) {
  const channels = pdf.sources
    .filter((s) => s.obtained > 0)
    .sort((a, b) => b.obtained - a.obtained);
  const total = Math.max(1, pdf.obtained + pdf.not_obtained);
  const timed = papers.filter((p) => Number.isFinite(p.ms));
  const average = timed.length
    ? timed.reduce((sum, p) => sum + p.ms, 0) / timed.length
    : null;
  const slowest = timed.reduce<PaperOutcome | null>(
    (worst, p) => (!worst || p.ms > worst.ms ? p : worst),
    null,
  );
  const reasons = new Map<string, number>();
  for (const p of papers)
    if (p.reason) reasons.set(p.reason, (reasons.get(p.reason) ?? 0) + 1);
  return (
    <>
      <p className="task-summary-headline">
        {running ? "目前" : ""}已获取 {count.format(pdf.obtained)} 篇 PDF
        {pdf.not_obtained
          ? `，未获取 ${count.format(pdf.not_obtained)} 篇`
          : ""}
        {pdf.unknown ? `，${count.format(pdf.unknown)} 篇未核实` : ""}
        {software ? `，${softwareLine(software)}` : ""}
      </p>
      <div
        className="task-split"
        role="img"
        aria-label={[
          ...channels.map((c) => `${sourceName(c.source)} ${c.obtained} 篇`),
          pdf.not_obtained ? `未获取 ${pdf.not_obtained} 篇` : null,
        ]
          .filter(Boolean)
          .join("，")}
      >
        {channels.map((c, i) => (
          <i
            key={c.source}
            style={{
              width: `${(c.obtained / total) * 100}%`,
              opacity: SHADES[Math.min(i, SHADES.length - 1)],
            }}
          />
        ))}
        {pdf.not_obtained ? (
          <i
            data-missed=""
            style={{ width: `${(pdf.not_obtained / total) * 100}%` }}
          />
        ) : null}
      </div>
      <ul className="task-split-legend">
        {channels.map((c, i) => (
          <li key={c.source}>
            <i style={{ opacity: SHADES[Math.min(i, SHADES.length - 1)] }} />
            {sourceName(c.source)} <span>{count.format(c.obtained)}</span>
          </li>
        ))}
        {pdf.not_obtained ? (
          <li>
            <i data-missed="" />
            未获取 <span>{count.format(pdf.not_obtained)}</span>
          </li>
        ) : null}
      </ul>
      {average !== null || reasons.size ? (
        <dl className="task-summary-facts">
          {average !== null ? (
            <>
              <dt>平均每篇</dt>
              <dd>{duration(average)}</dd>
            </>
          ) : null}
          {slowest && timed.length > 1 ? (
            <>
              <dt>最慢一篇</dt>
              <dd>
                {duration(slowest.ms)}
                {slowest.source ? ` · ${sourceName(slowest.source)}` : ""}
              </dd>
            </>
          ) : null}
          {reasons.size ? (
            <>
              <dt>未获取的原因</dt>
              <dd>
                {[...reasons.entries()]
                  .sort((a, b) => b[1] - a[1])
                  .map(([reason, n]) => `${reason} ${n} 篇`)
                  .join("，")}
              </dd>
            </>
          ) : null}
        </dl>
      ) : null}
    </>
  );
}

/** A paper's title, which opens it. */
function PaperTitle({ id }: { id: string }) {
  const api = useApi(),
    shell = useShell();
  const detail = useQuery({
    queryKey: ["literature", id],
    queryFn: ({ signal }) => readLiterature(api, id, signal),
  });
  return (
    <Button
      variant="text"
      className="task-paper-title"
      onPress={() => shell.openPaper(id, "pdf")}
    >
      {detail.data ? (
        <RichTitle parts={paperTitleParts(detail.data)} />
      ) : (
        "正在读取标题…"
      )}
    </Button>
  );
}
/** A software item: skipped before any channel, so no path line under it. */
function SoftwareRow({ id }: { id: string }) {
  return (
    <li className="task-paper">
      <PaperTitle id={id} />
      <span className="task-paper-outcome">{skipReasons["software-item"]}</span>
      <span className="task-paper-time" />
    </li>
  );
}
function PaperRow({ paper }: { paper: PaperOutcome }) {
  return (
    <li className="task-paper" data-missed={paper.source ? undefined : ""}>
      <PaperTitle id={paper.trace.literature_id} />
      <span className="task-paper-outcome">
        {paper.source ? (
          <>已获取 · {sourceName(paper.source)}</>
        ) : (
          <span className="problem-label">未获取 · {paper.reason}</span>
        )}
      </span>
      <span className="task-paper-time">
        {Number.isFinite(paper.ms) ? duration(paper.ms) : ""}
      </span>
      <p
        className="task-paper-path"
        title={attemptsDetail(paper.trace.attempts)}
      >
        {attemptsLine(paper.trace.attempts) || "未记录到来源尝试"}
        {paper.trace.truncated ? " · 更早的尝试已省略" : ""}
      </p>
    </li>
  );
}
