import { useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { TaskAttentionItem } from "@sciretriever/contracts";
import { Button, ErrorNotice, RichTitle } from "../../components/index.js";
import { useAccount } from "../../data/accounts.js";
import { sourceName } from "../../data/acquisition-wording.js";
import { metadataTitleParts } from "../../data/library.js";
import { useApi } from "../../data/query.js";
import { useRedo } from "./use-redo.js";
import { useTaskControl } from "../../data/task-control.js";
import {
  ignoreAttention,
  type useTaskAttention,
} from "../../data/task-page.js";
import {
  failureText,
  pastReason,
  taskNameParts,
  taskNameText,
  TASK_KIND_NAMES,
} from "../../data/task-text.js";
import { taskPlace } from "../../data/task-page.js";
import { navigate } from "../../data/url.js";
import { useShell } from "../../shell/context.js";
import { errorMessage, shortTime } from "../../strings.js";
import { rememberRow } from "./list-place.js";

type Item<K extends TaskAttentionItem["kind"]> = Extract<
  TaskAttentionItem,
  { kind: K }
>;
const n = (value: number) => value.toLocaleString();
const openTask = (id: string) => {
  rememberRow(id);
  navigate(taskPlace(id));
};
const toSettings = (setting: string) => () =>
  navigate({ view: "set", setting, literature: null });

/** “需处理” (page specs “任务”): one line for one cause, and the way out. */
export function Attention({
  query,
}: {
  query: ReturnType<typeof useTaskAttention>;
}) {
  const { data, error, refetch } = query;
  if (error && !data)
    return (
      <ErrorNotice
        message={errorMessage(error)}
        onRetry={async () => {
          await refetch();
        }}
      />
    );
  if (!data?.items.length) return null;
  return (
    <section className="task-section" aria-labelledby="task-attention">
      <header className="task-section-head">
        <h2 id="task-attention">需处理</h2>
      </header>
      <ul className="task-attention">
        {data.items.map((item) => (
          <AttentionItem key={itemKey(item)} item={item} />
        ))}
      </ul>
    </section>
  );
}
function itemKey(item: TaskAttentionItem): string {
  switch (item.kind) {
    case "service":
      return `service:${item.service}`;
    case "key":
      return `key:${item.service}:${item.provider ?? ""}`;
    case "quota":
      return `quota:${item.category}:${item.source ?? ""}`;
    case "tasks":
      return `tasks:${item.status}:${item.failure.code}:${item.failure.step ?? ""}:${item.tasks[0]?.kind ?? ""}`;
    default:
      return item.kind;
  }
}
function AttentionItem({ item }: { item: TaskAttentionItem }) {
  switch (item.kind) {
    case "service":
      return <ServiceDown item={item} />;
    case "key":
      return <KeyRefused item={item} />;
    case "quota":
      return <QuotaUsed item={item} />;
    case "tasks":
      return <TasksEnded item={item} />;
    case "imports":
      return <ImportsStopped item={item} />;
    case "unreadable":
      return <Unreadable item={item} />;
  }
}

/** What happened, how much of what it stops, and what can be done. */
function Line({
  title,
  note,
  actions,
  children,
}: {
  title: string;
  note: string;
  actions: ReactNode;
  /** Opened under the line by “查看”. */
  children?: ReactNode;
}) {
  return (
    <li>
      <div className="task-attention-line">
        <div>
          <h3>{title}</h3>
          <p>{note}</p>
        </div>
        <div className="task-attention-actions">{actions}</div>
      </div>
      {children}
    </li>
  );
}
/** “查看” of several: listed under the line. */
function Look({
  open,
  onChange,
  of,
}: {
  open: boolean;
  onChange: (open: boolean) => void;
  of: string;
}) {
  return (
    <Button
      variant="text"
      aria-expanded={open}
      aria-label={`${open ? "收起" : "查看"}：${of}`}
      onPress={() => onChange(!open)}
    >
      {open ? "收起" : "查看"}
    </Button>
  );
}
/** What a line stands for, each by its name; a press opens it. */
function Named({
  label,
  items,
}: {
  label: string;
  items: readonly {
    readonly id: string;
    readonly name: ReactNode;
    readonly literature?: boolean;
    readonly note: string;
    readonly open: () => void;
  }[];
}) {
  return (
    <ul className="task-attention-list" aria-label={label}>
      {items.map(({ id, name, literature, note, open }) => (
        <li key={id} data-outcome={id}>
          <button
            type="button"
            data-literature={literature || undefined}
            onClick={open}
          >
            {name}
          </button>
          <span>{note}</span>
        </li>
      ))}
    </ul>
  );
}
const waiting = ({ tasks, papers }: { tasks: number; papers: number }) =>
  `${n(tasks)} 个任务${papers ? `共 ${n(papers)} 篇` : ""}在等待`;

/** The waiting tasks: the one there is, or the list from its running part. */
function WaitingTasks({ ids }: { ids: readonly string[] }) {
  const [id] = ids;
  if (!id) return null;
  return (
    <Button
      variant="text"
      onPress={() =>
        ids.length === 1
          ? openTask(id)
          : document
              .getElementById("task-current")
              ?.scrollIntoView({ block: "start", behavior: "smooth" })
      }
    >
      查看任务
    </Button>
  );
}
function ServiceDown({ item }: { item: Item<"service"> }) {
  const member = useAccount().data?.role === "member";
  return (
    <Line
      title="解析服务没有运行"
      note={`${waiting(item)}，恢复后自动继续${member ? "。请联系管理员" : "；已有的 PDF 与全文仍可阅读"}`}
      actions={
        <>
          <WaitingTasks ids={item.job_ids} />
          {member ? null : (
            <Button onPress={toSettings("fulltext")}>前往设置</Button>
          )}
        </>
      }
    />
  );
}
function KeyRefused({ item }: { item: Item<"key"> }) {
  const member = useAccount().data?.role === "member",
    control = useTaskControl();
  const [who, setting] =
    item.service === "model"
      ? [
          `模型服务${item.provider ? `“${item.provider.replace(/^shared:/u, "")}”` : ""}`,
          "models",
        ]
      : item.service === "parser"
        ? ["解析服务", "fulltext"]
        : [sourceName(item.service), "acquire"];
  const hit = item.papers
    ? `${n(item.papers)} 篇受影响`
    : item.tasks
      ? `${n(item.tasks)} 个任务受影响`
      : `${shortTime(item.at)} 查询时被拒绝`;
  return (
    <Line
      title={`${who}拒绝了密钥`}
      note={`${hit}${member ? "。请联系管理员" : "；更换密钥后可重试"}`}
      actions={
        <>
          {item.job_ids.length === 1 ? (
            <WaitingTasks ids={item.job_ids} />
          ) : null}
          {member ? null : (
            <Button
              {...(item.job_ids.length ? { variant: "text" as const } : {})}
              onPress={toSettings(setting!)}
            >
              前往设置
            </Button>
          )}
          {item.job_ids.length ? (
            <Button
              onPress={async () => {
                for (const id of item.job_ids) await control(id, "retry");
              }}
            >
              {item.papers
                ? `重试 ${n(item.papers)} 篇`
                : `重试 ${n(item.job_ids.length)} 个任务`}
            </Button>
          ) : null}
        </>
      }
    />
  );
}
function QuotaUsed({ item }: { item: Item<"quota"> }) {
  const control = useTaskControl();
  const title =
    item.category === "agents"
      ? "本月 Agents 额度已用完"
      : item.category === "parsing"
        ? "本月文件解析额度已用完"
        : `${item.source ? sourceName(item.source) : "文献来源"} 的额度已用完`;
  return (
    <Line
      title={title}
      note={`${waiting(item)}${item.resumes ? "，管理员调高额度或下月初会自动继续" : "；额度恢复后，请选择“继续”"}`}
      actions={
        <>
          <WaitingTasks ids={item.job_ids} />
          {item.resumes ? null : (
            <Button
              onPress={async () => {
                for (const id of item.job_ids) await control(id, "resume");
              }}
            >
              继续
            </Button>
          )}
        </>
      }
    />
  );
}

/** Read and left as it is: it stays among what has ended. */
function Ignore({
  jobs = [],
  batches = [],
}: {
  jobs?: readonly string[];
  batches?: readonly string[];
}) {
  const api = useApi(),
    queries = useQueryClient();
  return (
    <Button
      variant="text"
      onPress={async () => {
        await ignoreAttention(api, {
          ...(jobs.length ? { job_ids: jobs } : {}),
          ...(batches.length ? { batch_ids: batches } : {}),
        });
        await queries.invalidateQueries({ queryKey: ["tasks", "attention"] });
      }}
    >
      忽略
    </Button>
  );
}
function TasksEnded({ item }: { item: Item<"tasks"> }) {
  const [open, setOpen] = useState(false),
    control = useTaskControl();
  const [first] = item.tasks;
  if (!first) return null;
  const alone = item.tasks.length === 1,
    interrupted = item.status === "interrupted";
  const readable = item.tasks.every(
    ({ result }) =>
      result.type === "full-text" &&
      !result.failed &&
      result.unfinished.papers > 0,
  );
  const ended = interrupted ? "已中断" : readable ? "未完成" : "失败";
  const title = alone
    ? `${taskNameText(taskNameParts(first))} ${ended}`
    : `${item.papers ? `${n(item.papers)} 篇` : `${n(item.tasks.length)} 个`}${TASK_KIND_NAMES[first.kind]}${ended}`;
  const again = interrupted ? "继续" : "重试";
  const jobs = item.tasks.map((task) => task.job_id);
  return (
    <Line
      title={title}
      note={[
        failureText(item.failure),
        alone ? shortTime(first.finished_at ?? first.created_at) : "同一原因",
      ].join(" · ")}
      actions={
        <>
          <Ignore jobs={jobs} />
          {alone ? (
            <Button variant="text" onPress={() => openTask(first.job_id)}>
              查看
            </Button>
          ) : (
            <Look open={open} onChange={setOpen} of={title} />
          )}
          <Button
            onPress={async () => {
              for (const id of jobs)
                await control(id, interrupted ? "resume" : "retry");
            }}
          >
            {item.papers > 1
              ? `${again} ${n(item.papers)} 篇`
              : alone
                ? again
                : `${again} ${n(jobs.length)} 个任务`}
          </Button>
        </>
      }
    >
      {open ? (
        <Named
          label={title}
          items={item.tasks.map((task) => ({
            id: task.job_id,
            name: taskNameText(taskNameParts(task)),
            note: shortTime(task.finished_at ?? task.created_at),
            open: () => openTask(task.job_id),
          }))}
        />
      ) : null}
    </Line>
  );
}

const STOPPED = {
  "sending-stopped": "文件未传完，网页已关闭",
  failed: "导入失败",
  interrupted: "导入中途中断",
} as const;
function ImportsStopped({ item: { batches } }: { item: Item<"imports"> }) {
  const [open, setOpen] = useState(false);
  const [first] = batches;
  if (!first) return null;
  const show = (id: string) => () => {
    rememberRow(id);
    navigate({ view: "disc", session: id, task: null, literature: null });
  };
  const title =
    batches.length === 1
      ? `导入 · ${first.label} 未完成`
      : `${n(batches.length)} 次导入未完成`;
  const reasons = [...new Set(batches.map(({ reason }) => STOPPED[reason]))];
  return (
    <Line
      title={title}
      note={
        batches.length === 1
          ? `${reasons[0]} · ${shortTime(first.created_at)}`
          : reasons.join("；")
      }
      actions={
        <>
          <Ignore batches={batches.map(({ batch_id }) => batch_id)} />
          {batches.length === 1 ? (
            <Button onPress={show(first.batch_id)}>查看</Button>
          ) : (
            <Look open={open} onChange={setOpen} of={title} />
          )}
        </>
      }
    >
      {open ? (
        <Named
          label={title}
          items={batches.map(({ batch_id, label, reason, created_at }) => ({
            id: batch_id,
            name: label,
            note: `${STOPPED[reason]} · ${shortTime(created_at)}`,
            open: show(batch_id),
          }))}
        />
      ) : null}
    </Line>
  );
}

function Unreadable({ item }: { item: Item<"unreadable"> }) {
  const [open, setOpen] = useState(false);
  const shell = useShell(),
    redo = useRedo();
  const title = `${n(item.count)} 篇未解析，无法阅读全文`;
  // Several codes may be one reason to a person.
  const reasons = new Map<string, number>();
  for (const { reason, count } of item.reasons) {
    const words = pastReason(reason);
    reasons.set(words, (reasons.get(words) ?? 0) + count);
  }
  return (
    <Line
      title={title}
      note={[...reasons]
        .map(([words, count]) => `${words} ${n(count)} 篇`)
        .join(" · ")}
      actions={
        <>
          <Look open={open} onChange={setOpen} of={title} />
          <Button onPress={() => redo(item.papers)}>
            重做 {n(item.papers.length)} 篇
          </Button>
        </>
      }
    >
      {open ? (
        <Named
          label={title}
          items={item.papers.map(({ literature_id, title, reason }) => ({
            id: literature_id,
            name: <RichTitle parts={metadataTitleParts(title)} />,
            literature: true,
            note: pastReason(reason),
            open: () => shell.openPaper(literature_id, "pdf"),
          }))}
        />
      ) : null}
    </Line>
  );
}
