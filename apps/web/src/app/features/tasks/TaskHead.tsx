import { initiatorName } from "../../data/initiator.js";
import { useState } from "react";
import type { TaskSummary } from "@sciretriever/contracts";
import {
  Button,
  Dialog,
  ErrorNotice,
  Menu,
  Skeleton,
  useCopyDiagnostics,
} from "../../components/index.js";
import { useAccount } from "../../data/accounts.js";
import { livePhrase, duration } from "../../data/live-steps.js";
import {
  ACTION_NAMES,
  STOP_CONFIRM,
  useTaskControl,
} from "../../data/task-control.js";
import type { TaskPageDetail } from "../../data/task-page.js";
import {
  BROWSER_WORK,
  taskNameText,
  taskNameParts,
} from "../../data/task-text.js";
import { taskCount, taskStage, targetPhrase } from "../../data/task-words.js";
import {
  parserPaused,
  QUOTA_PAUSE_NOTE,
  quotaPaused,
  taskActions,
  taskLiteratureId,
  taskNotStarted,
  taskScope,
  taskStateLabel,
  type TaskAction,
} from "../../data/tasks.js";
import { useTasksBrowser } from "../../data/task-browser.js";
import { navigate } from "../../data/url.js";
import { useNow } from "../../data/use-now.js";
import type { JsonRecord } from "../../data/wire.js";
import { useShell } from "../../shell/context.js";
import { errorMessage, localTime, shortTime } from "../../strings.js";
import { PapersNow, useRunNow } from "./RunNow.js";
import { TaskName, TaskResult } from "./TaskNames.js";
import { CitationScope, TaskScope } from "./TaskScope.js";
import type { OpenedTask } from "./use-task.js";

/** What of the task could not be read, or is not there yet. */
export function TaskProblem({
  opened: { detail, task, summary },
}: {
  opened: OpenedTask;
}) {
  if (detail.error)
    return (
      <ErrorNotice
        message={errorMessage(detail.error)}
        retained={task ? "上次读取的任务详情仍然保留。" : ""}
        onRetry={async () => {
          await detail.refetch();
        }}
      />
    );
  return summary ? null : <Skeleton label="正在读取任务" rows={6} />;
}

/** What it is, how it went or goes, and what can be done with all of it. */
export function TaskHead({
  summary,
  task,
  beside = false,
}: {
  summary: TaskSummary;
  task: TaskPageDetail | undefined;
  /** In the panel: under the page's own heading, one thing under the other. */
  beside?: boolean;
}) {
  const Title = beside ? "h2" : "h1";
  const running = summary.status === "running",
    now = useNow(running);
  const { created_at } = summary,
    // A task taken up again: this time, not the hours it lay still.
    spent =
      (summary.finished_at ? Date.parse(summary.finished_at) : now) -
      Date.parse(summary.run_started_at ?? created_at);
  const idle = !!task && taskNotStarted(jobOf(task));
  const label = taskNameText(taskNameParts(summary, true));
  return (
    <header className="task-head" data-beside={beside || undefined}>
      <div>
        <Title aria-label={label}>
          <TaskName summary={summary} counted />
        </Title>
        <p className="task-head-line">
          <span className="ui-outcome-result">
            {summary.finished_at ? (
              <TaskResult summary={summary} />
            ) : (
              <Now summary={summary} task={task} now={now} />
            )}
          </span>
          <small
            title={[created_at, summary.finished_at]
              .flatMap((time) => (time ? [localTime(time)] : []))
              .join(" – ")}
          >
            {[
              `${initiatorName(summary.initiator)}发起`.replace(
                /([a-z])发/iu,
                "$1 发",
              ),
              ...(running ? [] : [shortTime(created_at)]),
              ...(idle || !(spent >= 0) || (!running && !summary.finished_at)
                ? []
                : [`${running ? "已用" : "用时"} ${duration(spent)}`]),
            ].join(" · ")}
          </small>
        </p>
        {running && (summary.subject.papers ?? 0) > 1 ? (
          <PapersNow id={summary.job_id} />
        ) : null}
      </div>
      <Actions summary={summary} task={task} />
    </header>
  );
}
const jobOf = (task: TaskPageDetail): JsonRecord => ({
  ...task.job,
  start_requested: task.start_requested,
});

/** Where a task is that has not ended (page specs “任务详情 · 进行中”). */
function Now({
  summary,
  task,
  now,
}: {
  summary: TaskSummary;
  task: TaskPageDetail | undefined;
  now: number;
}) {
  const id = summary.job_id,
    running = summary.status === "running";
  const lives = useRunNow(
    id,
    running && summary.kind === "full-text" && summary.subject.papers === 1,
  );
  const watched =
    useTasksBrowser(running && summary.kind === "acquire-pdf" ? [id] : []).get(
      id,
    )?.length ?? 0;
  const member = useAccount().data?.role === "member";
  if (!task) return <>{taskStage({ status: summary.status })}</>;
  const job: JsonRecord = { ...jobOf(task), progress: task.progress };
  if (quotaPaused(job)) return <>额度已用完，{QUOTA_PAUSE_NOTE}</>;
  if (!running)
    return (
      <>
        {taskNotStarted(job) ? taskStateLabel(job) : taskStage(job)}
        {parserPaused(job) && !member ? (
          <Button
            variant="text"
            size="inline"
            onPress={() =>
              navigate({ view: "set", setting: "fulltext", literature: null })
            }
          >
            前往设置
          </Button>
        ) : null}
      </>
    );
  const count = taskCount(job);
  const target = task.targets.find((one) => targetPhrase(one) !== null);
  const at = count
    ? (count.text ??
      `${count.done.toLocaleString()} / ${count.total.toLocaleString()}${count.published === undefined ? "" : ` · 全文 ${count.published.toLocaleString()}`}`)
    : livePhrase(lives, now) ||
      (target && targetPhrase(target)) ||
      taskStage(job);
  return (
    <>
      {[
        at,
        watched
          ? `${count ? `${watched.toLocaleString()} 篇正由 ` : "正由 "}${BROWSER_WORK}`
          : null,
      ]
        .filter(Boolean)
        .join(" · ")}
    </>
  );
}

/** Only the controls that can be used now. */
function Actions({
  summary,
  task,
}: {
  summary: TaskSummary;
  task: TaskPageDetail | undefined;
}) {
  const control = useTaskControl(),
    shell = useShell(),
    copy = useCopyDiagnostics();
  const [scope, setScope] = useState(false);
  if (!task) return null;
  const { result } = summary;
  const actions = taskActions(
    { ...jobOf(task), status: summary.status },
    task.failures.length > 0 &&
      task.targets.some((target) => target.stage === "skipped"),
  );
  const undone =
    result.type === "pdf"
      ? result.not_found + result.failed
      : result.type === "full-text"
        ? result.failed + result.unfinished.papers
        : "failed" in result
          ? result.failed
          : 0;
  const name = (action: TaskAction) =>
    action === "retry" && undone > 0 && (summary.subject.papers ?? 0) > 1
      ? `重试 ${undone.toLocaleString()} 篇`
      : ACTION_NAMES[action];
  const [only, ...others] = task.targets,
    paper = only && !others.length ? taskLiteratureId(task.job, only) : null;
  const got =
    result.type === "pdf"
      ? result.obtained > 0
      : result.type === "full-text" &&
        (result.parsed ?? result.translated ?? 0) > 0;
  const citation = summary.kind === "citation-expansion",
    scoped = taskScope(task.job);
  return (
    <div className="task-head-actions">
      {paper && got ? (
        <Button
          onPress={() =>
            shell.openPaper(paper, result.type === "pdf" ? "pdf" : "doc")
          }
        >
          打开阅读
        </Button>
      ) : null}
      {actions.map((action) => (
        <Button
          key={action}
          {...(action === "cancel" ? { confirm: STOP_CONFIRM } : {})}
          onPress={async () => {
            const notice = await control(summary.job_id, action);
            if (notice) shell.notify(notice);
          }}
        >
          {name(action)}
        </Button>
      ))}
      <Menu
        label="更多"
        iconOnly
        items={[
          ...(scoped || citation
            ? [
                {
                  id: "scope",
                  label: "范围",
                  onAction: () => setScope(true),
                },
              ]
            : []),
          {
            id: "diagnostics",
            label: "复制诊断信息",
            onAction: () => void copy(diagnostics(summary, task)),
          },
        ]}
      />
      {scope ? (
        <Dialog title="范围" isOpen onOpenChange={setScope}>
          <TaskScope value={scoped} />
          <CitationScope selector={task.job.selector} />
        </Dialog>
      ) : null}
    </div>
  );
}

/**
 * What a bug report needs and the page does not show (design core rule 8):
 * the task's number, retry policy and attempt budget, its raw results,
 * failures and event log, as JSON, from the detail already read.
 */
const diagnostics = (summary: TaskSummary, task: TaskPageDetail): string =>
  JSON.stringify(
    {
      task_id: summary.job_id,
      status: summary.status,
      failure: summary.failure,
      // Every target by id: the number “原因未记录” gives is the end of one.
      targets: task.targets,
      policy: task.policy,
      budget: task.budget,
      runtime_failure: task.runtime_failure,
      results: task.results,
      partial_results: task.partial_results,
      skipped: task.skipped,
      failures: task.failures,
      events: task.events,
      events_truncated: task.events_truncated,
    },
    null,
    2,
  );
