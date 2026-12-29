import { useContext, useLayoutEffect, useRef, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { TaskListBatch } from "@sciretriever/contracts";
import { Button, OutcomeRow, RichTitle } from "../../components/index.js";
import { useApi } from "../../data/query.js";
import { initiator, intakeRoute } from "../../data/imports.js";
import { batchLine, isUnderWay, takenIn } from "../../data/intake-result.js";
import { metadataTitleParts } from "../../data/library.js";
import { elapsedText, isEnded, useProgress } from "../../data/progress.js";
import {
  ACTION_NAMES,
  STOP_CONFIRM,
  useTaskControl,
} from "../../data/task-control.js";
import { taskHref, type TaskEntry } from "../../data/task-page.js";
import { PHASE_WORDS } from "../../data/intake-words.js";
import { initiatorName } from "../../data/initiator.js";
import {
  taskNameParts,
  taskNameText,
  TASK_KIND_NAMES,
} from "../../data/task-text.js";
import { taskCount, taskStage } from "../../data/task-words.js";
import {
  parserPaused,
  quotaPaused,
  QUOTA_PAUSE_NOTE,
  taskActions,
  taskNotStarted,
  taskPaperId,
  taskStateLabel,
  type TaskAction,
} from "../../data/tasks.js";
import { addressOf, navigate } from "../../data/url.js";
import { useNow } from "../../data/use-now.js";
import { useShell } from "../../shell/context.js";
import { clockTime, localTime, shortTime } from "../../strings.js";
import { cancelConfirm, useWhere } from "../intake/BatchRow.js";
import { openBatch } from "../library/Folders.js";
import { titleText } from "../../../reading/title.js";
import {
  closeTask,
  OpenTask,
  openTask,
  rememberList,
  useUnfolded,
} from "./list-place.js";
import { TaskName, TaskResult } from "./TaskNames.js";

type TaskOf = Extract<TaskEntry, { type: "task" }>;

/** A text button of a row, named with its row for assistive tools. */
function RowButton({
  children,
  of,
  ...props
}: {
  children: string;
  of: string;
  onPress: () => void | Promise<void>;
  confirm?: typeof STOP_CONFIRM;
}) {
  return (
    <Button
      variant="text"
      size="compact"
      aria-label={`${children}：${of}`}
      {...props}
    >
      {children}
    </Button>
  );
}
function useRowControl(id: string) {
  const control = useTaskControl(),
    shell = useShell();
  return async (action: TaskAction) => {
    const notice = await control(id, action);
    if (notice) shell.notify(notice);
  };
}
/** A press on the row opens its task beside the list; on the open one, closes it. */
function useBeside(id: string) {
  const current = useContext(OpenTask) === id;
  return {
    current,
    href: taskHref(id),
    onOpen: () => (current ? closeTask(id) : openTask(id)),
  };
}
const rowName = (
  { summary }: TaskOf,
  counted: boolean,
): Pick<Parameters<typeof OutcomeRow>[0], "name" | "label" | "tail"> => {
  const parts = taskNameParts(summary, counted);
  return {
    name: <TaskName summary={summary} counted={counted} />,
    label: taskNameText(parts),
    ...(parts.title && parts.rest ? { tail: parts.rest } : {}),
  };
};

/** A task that runs, waits its turn or is held (page specs “任务 · 进行中”). */
export function CurrentTask({
  entry,
  watched,
}: {
  entry: TaskOf;
  /** The papers its Agent has open in the browser now. */
  watched: readonly string[];
}) {
  const { id, job, summary } = entry;
  const act = useRowControl(id),
    beside = useBeside(id);
  const running = summary.status === "running",
    now = useNow(running);
  // The step of a task over one paper is read by “进行中”, once for all.
  const item = useProgress().items.find(
    (one) => one.taskId === id && !isEnded(one),
  );
  const count = taskCount(job);
  const stage = !running
    ? (quotaPaused(job) && `${taskStateLabel(job)}，${QUOTA_PAUSE_NOTE}`) ||
      taskStage(job)
    : count
      ? (count.text ??
        `${count.done.toLocaleString()} / ${count.total.toLocaleString()}${count.published === undefined ? "" : ` · 全文 ${count.published.toLocaleString()}`}`)
      : summary.result.type === "discovery"
        ? PHASE_WORDS.discovering
        : (item?.stage ?? taskStage(job));
  const started = Date.parse(
    String(summary.run_started_at ?? summary.created_at),
  );
  const name = rowName(entry, true);
  const actions = taskActions({
    status: summary.status,
    start_requested: job.start_requested,
    pause_reason: job.pause_reason,
  }).filter((action) => action !== "pause");
  return (
    <OutcomeRow
      item={id}
      {...name}
      {...beside}
      result={
        taskNotStarted(job)
          ? taskStateLabel(job)
          : watched.length
            ? `${stage} · 浏览器中 ${watched.length.toLocaleString()} 篇`
            : stage
      }
      progress={running ? (count ?? item?.count ?? null) : null}
      by={initiatorName(summary.initiator)}
      at={running ? elapsedText(now - started) : shortTime(summary.created_at)}
      atTitle={localTime(summary.created_at)}
      actions={
        <>
          {watched.length ? (
            <RowButton
              of={name.label}
              onPress={() => openTask(id, { literature: watched[0]! })}
            >
              观看 Agent
            </RowButton>
          ) : null}
          {actions.map((action) => (
            <RowButton
              key={action}
              of={name.label}
              {...(action === "cancel" ? { confirm: STOP_CONFIRM } : {})}
              onPress={() => act(action)}
            >
              {ACTION_NAMES[action]}
            </RowButton>
          ))}
        </>
      }
    />
  );
}
/** Held by a person, a quota or a service: after what runs. */
export const isHeldTask = ({ summary, job }: TaskOf) =>
  summary.status === "paused" || parserPaused(job) || taskNotStarted(job);

/** What can be done about a task that has ended; mostly nothing. */
function pastAction(entry: TaskOf): ReactNode {
  const { id, job, summary } = entry,
    { result, status } = summary;
  const label = rowName(entry, false).label;
  if (result.type === "pdf" && result.not_found > 0)
    return (
      <RowButton
        of={label}
        onPress={() => openTask(id, { unsuccessful: true })}
      >
        补 PDF
      </RowButton>
    );
  if (status === "failed" || status === "interrupted")
    return <Again id={id} of={label} interrupted={status === "interrupted"} />;
  if (result.type === "duplicates" && result.pairs > 0)
    return (
      <RowButton
        of={label}
        onPress={() =>
          navigate({ view: "dups", task: null }, { clearSource: true })
        }
      >
        查看
      </RowButton>
    );
  if (result.type === "discovery" && result.batch_id && result.found)
    return (
      <RowButton of={label} onPress={() => openBatch(result.batch_id!)}>
        查看
      </RowButton>
    );
  const paper = taskPaperId(job);
  if (paper && status === "completed" && summary.kind === "full-text")
    return <Read paper={paper} of={label} />;
  return null;
}
function Again({
  id,
  of,
  interrupted,
}: {
  id: string;
  of: string;
  interrupted: boolean;
}) {
  const act = useRowControl(id);
  return (
    <RowButton of={of} onPress={() => act(interrupted ? "resume" : "retry")}>
      {interrupted ? "继续" : "重试"}
    </RowButton>
  );
}
function Read({ paper, of }: { paper: string; of: string }) {
  const shell = useShell();
  return (
    <RowButton of={of} onPress={() => shell.openPaper(paper, "doc")}>
      打开阅读
    </RowButton>
  );
}
/** A task that has ended, by what came of it. */
export function PastTask({ entry }: { entry: TaskOf }) {
  const { id, summary, at } = entry,
    beside = useBeside(id);
  return (
    <OutcomeRow
      item={id}
      {...rowName(entry, false)}
      {...beside}
      result={<TaskResult summary={summary} />}
      by={initiatorName(summary.initiator)}
      at={clockTime(at)}
      atTitle={localTime(at)}
      actions={pastAction(entry)}
    />
  );
}

/** Rows folded into one line: unfolded for the task among them that is open. */
export function useShowing(rows: readonly { readonly id: string }[]) {
  const open = useContext(OpenTask),
    among = rows.some(({ id }) => id === open);
  const [shown, setShown] = useUnfolded(rows.map(({ id }) => id));
  const show = useRef(setShown);
  show.current = setShown;
  useLayoutEffect(() => {
    if (among) show.current(true);
  }, [among]);
  return [shown, setShown] as const;
}
/** Topic discoveries one after another, folded into one line. */
export function MergedDiscoveries({ entries }: { entries: readonly TaskOf[] }) {
  const [shown, setShown] = useShowing(entries);
  const [first] = entries,
    last = entries.at(-1);
  if (!first || !last) return null;
  // Named by the words searched first; the list is newest first.
  const query = last.summary.subject.query ?? "";
  const found = entries.reduce(
    (sum, { summary: { result } }) =>
      sum + (result.type === "discovery" ? (result.new ?? 0) : 0),
    0,
  );
  const label = `${TASK_KIND_NAMES["topic-discovery"]} · “${query}”`;
  return (
    <>
      <OutcomeRow
        item={`group:${last.id}`}
        name={label}
        label={`${label} 等 ${entries.length} 次`}
        tail={`等 ${entries.length} 次`}
        href={taskHref(last.id)}
        onOpen={() => setShown(!shown)}
        result={
          found ? `文献池新增 ${found.toLocaleString()} 篇` : "文献池无新增"
        }
        by={initiatorName(first.summary.initiator)}
        at={clockTime(first.at)}
        atTitle={localTime(first.at)}
        actions={
          <Button
            variant="text"
            size="compact"
            aria-expanded={shown}
            aria-label={`${shown ? "收起" : "展开"}：${label}`}
            onPress={() => setShown(!shown)}
          >
            {shown ? "收起" : "展开"}
          </Button>
        }
      />
      {shown
        ? entries.map((entry) => <PastTask key={entry.id} entry={entry} />)
        : null}
    </>
  );
}

/** An import among the tasks; it opens its own page. */
export function BatchEntry({
  row: { batch, sending_stopped },
  at,
  past = false,
}: {
  row: TaskListBatch;
  at: string;
  past?: boolean;
}) {
  const api = useApi(),
    queries = useQueryClient();
  const own = useProgress().items.find(
    (one) => one.batch === batch.batch_id && !isEnded(one),
  );
  const line = batchLine(batch, {
    here: !!own || !sending_stopped,
    sent: own?.count ?? null,
  });
  const running = isUnderWay(line),
    now = useNow(running),
    where = useWhere(batch.folder_ids);
  const kind = TASK_KIND_NAMES.import,
    title = line.literature ? metadataTitleParts(line.name) : [line.name],
    label = `${kind} · ${titleText(title)}`;
  const place = {
    view: "disc",
    session: batch.batch_id,
    literature: null,
    task: null,
  };
  const stops = line.phase === "importing";
  const cancel = async () => {
    await api.call(intakeRoute(batch.batch_id, "cancel"), {});
    for (const key of ["library", "tasks", "intake"])
      void queries.invalidateQueries({ queryKey: [key] });
  };
  return (
    <OutcomeRow
      item={batch.batch_id}
      name={
        <>
          {`${kind} · `}
          {line.literature ? (
            <span data-literature="">
              <RichTitle parts={title} />
            </span>
          ) : (
            line.name
          )}
        </>
      }
      label={label}
      tail={line.tail}
      note={line.note ?? where}
      href={addressOf(place).search}
      onOpen={() => {
        rememberList(batch.batch_id);
        navigate(place);
      }}
      result={line.result}
      problem={line.problem}
      aside={line.aside}
      progress={line.progress}
      by={initiator(batch)}
      at={
        running
          ? elapsedText(now - Date.parse(batch.created_at))
          : past
            ? clockTime(at)
            : shortTime(batch.created_at)
      }
      atTitle={localTime(past ? at : batch.created_at)}
      actions={
        !past ? (
          <RowButton
            of={label}
            confirm={cancelConfirm(stops, label)}
            onPress={cancel}
          >
            {stops ? "停止" : "取消"}
          </RowButton>
        ) : takenIn(batch) > 0 ? (
          <RowButton of={label} onPress={() => openBatch(batch.batch_id)}>
            查看
          </RowButton>
        ) : null
      }
    />
  );
}
