import { useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Button, ErrorNotice, Icon, Skeleton } from "../../components/index.js";
import { archiveQuery, rows } from "../../data/archive.js";
import { pacedInterval } from "../../data/polling.js";
import { useApi } from "../../data/query.js";
import { record, type JsonRecord } from "../../data/wire.js";
import { navigate } from "../../data/url.js";
import { useShell } from "../../shell/context.js";
import {
  archiveReason,
  archiveStrings,
  errorMessage,
  processorName,
  processorMapStatus,
  skipReasons,
} from "../../strings.js";
import { targetStatusLabel } from "../../data/tasks.js";
import { duration } from "./TaskSummary.js";

const ENDED = ["completed", "cancelled", "failed", "interrupted", "paused"];
const count = new Intl.NumberFormat("zh-CN");

/**
 * The task's run as the server reads it: who started it, the task-level
 * model usage and each target's steps. One query, shared by the summary's
 * usage line and the per-paper list; read again while the task runs.
 */
export function useTaskRun(id: string) {
  const api = useApi();
  return useInfiniteQuery({
    queryKey: ["tasks", "run", id],
    initialPageParam: 0,
    queryFn: async ({ pageParam, signal }) => {
      const value = await archiveQuery(
        api,
        "task-run",
        { job_id: id, offset: pageParam, limit: 50 },
        signal,
      );
      return value === null ? null : record(value, "task run");
    },
    getNextPageParam: (p) =>
      typeof p?.next_offset === "number" ? p.next_offset : undefined,
    refetchInterval: (query) => {
      const first = query.state.data?.pages[0];
      const status = first ? record(first.job, "job").status : null;
      return pacedInterval(
        query,
        status && !ENDED.includes(String(status)) ? 3000 : false,
      );
    },
  });
}

/** “模型用量 输入 a · 输出 b token” (or “模型用量 未记录” when calls had no usage); null when no model was called. */
function usageLine(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const { calls, input_tokens: i, output_tokens: o } = value as JsonRecord;
  if (typeof i !== "number" || typeof o !== "number")
    return Number(calls) > 0 ? "模型用量 未记录" : null;
  if (!(Number(calls) > 0 || i > 0 || o > 0)) return null;
  return `模型用量 输入 ${count.format(i)} · 输出 ${count.format(o)} token`;
}

/** The task-level usage line under the summary block (page specs “解析全文与加工任务的逐篇结果”). */
export function TaskUsage({ id }: { id: string }) {
  const run = useTaskRun(id);
  const line = usageLine(run.data?.pages[0]?.usage);
  return line ? <p className="task-usage">{line}</p> : null;
}

/**
 * Who started the run, then one row per paper: its result, its time and,
 * opened, each step's time (page specs “解析全文与加工任务的逐篇结果”).
 * `targets={false}` keeps only the first line, for tasks whose per-paper
 * results the summary already lists; there the line carries the usage.
 */
export function TaskRun({
  id,
  targets = true,
}: {
  id: string;
  targets?: boolean;
}) {
  const query = useTaskRun(id);
  if (query.isPending) return <Skeleton label="正在读取运行过程" />;
  if (query.error) return <ErrorNotice message={errorMessage(query.error)} />;
  const first = query.data?.pages[0];
  if (!first) return <p>未找到该次运行。</p>;
  const job = record(first.job, "job"),
    usage = targets ? null : usageLine(first.usage);
  const ended = ENDED.includes(String(job.status));
  const items = query.data!.pages.flatMap((p) => (p ? rows(p) : []));
  return (
    <section aria-label="逐篇运行过程" className="task-run">
      <p className="task-run-facts">
        由「{String(job.actor_label ?? job.actor ?? "历史记录未保存身份")}」发起
        {usage ? ` · ${usage}` : ""}
      </p>
      {targets && items.length ? (
        <section className="task-papers" aria-label="逐篇结果">
          <h3>逐篇结果</h3>
          <ul>
            {items.map((item) => (
              <RunRow
                key={String(item.target_id)}
                id={id}
                item={item}
                ended={ended}
                // One paper is shown opened.
                opened={items.length === 1 && !query.hasNextPage}
              />
            ))}
          </ul>
        </section>
      ) : null}
      {targets && query.hasNextPage ? (
        <Button
          isPending={query.isFetchingNextPage}
          onPress={() => query.fetchNextPage().then(() => {})}
        >
          继续查看文献进度
        </Button>
      ) : null}
    </section>
  );
}

const CONFIG_FAILURE = /config|unconfigured/;
function failureCode(failure: unknown): string {
  return typeof failure === "string"
    ? failure
    : failure && typeof failure === "object" && "code" in failure
      ? String(failure.code)
      : "processing-failed";
}

/** One paper: title, result, time and what can be done; opened, its steps. */
function RunRow({
  id,
  item,
  ended,
  opened,
}: {
  id: string;
  item: JsonRecord;
  ended: boolean;
  opened: boolean;
}) {
  const shell = useShell();
  const [open, setOpen] = useState(opened);
  const literatures = rows(item, "literatures"),
    sessions = rows(item, "sessions"),
    result = item.result ? record(item.result, "result") : null;
  const paper = literatures[0] ? String(literatures[0].literature_id) : null;
  const title = literatures[0]?.title
    ? String(literatures[0].title)
    : item.processor
      ? processorName(String(item.processor))
      : "文献处理";
  const parts = stepLines(item, ended);
  const ran = rows(item, "steps");
  const elapsed = ran.reduce((sum, s) => sum + (Number(s.elapsed_ms) || 0), 0);
  const failed = !!item.failure,
    code = failureCode(item.failure);
  const reused =
    !failed &&
    item.status === "completed" &&
    (result?.reused === true ||
      (parts.length > 0 &&
        parts.every((p) => p.steps.every((s) => s.text === "复用"))));
  // The step that stopped says why in its own words (“书目缺少出版形式”);
  // the task-level code (“archive-failed”) only says that something did.
  const stopped = parts.flatMap((p) => p.steps).find((s) => s.failed);
  const outcome = failed ? (
    <span className="problem-label">
      {stopped
        ? `${stopped.name} · ${stopped.text.replace(/^已停止：/u, "")}`
        : archiveReason(code)}
    </span>
  ) : typeof item.skipped_because === "string" ? (
    (skipReasons[item.skipped_because] ?? archiveReason(item.skipped_because))
  ) : reused ? (
    "复用已有结果"
  ) : item.status === "completed" || result ? (
    "完成"
  ) : (
    (targetStatusLabel(item.status) ?? "处理中")
  );
  const expandable = parts.length > 0;
  return (
    <li className="task-paper task-run-row" data-missed={failed || undefined}>
      {expandable ? (
        <button
          type="button"
          className="task-run-toggle"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <Icon name="chevron" />
          <span>{title}</span>
        </button>
      ) : (
        <span className="task-run-title">{title}</span>
      )}
      <span className="task-paper-outcome">
        {outcome}
        {Number(item.literature_count) > 1
          ? ` · ${item.literature_count} 篇文献`
          : ""}
      </span>
      <span className="task-paper-time">
        {elapsed > 0 ? duration(elapsed) : ""}
      </span>
      {open
        ? parts.map((part, index) => (
            <p
              key={part.asset}
              className="task-paper-path task-run-steps"
              aria-label={
                parts.length > 1 ? `材料 ${index + 1} 的步骤` : "各步用时"
              }
            >
              {parts.length > 1 ? `材料 ${index + 1}：` : ""}
              {part.steps.map((s, i) => (
                <span key={s.step} data-status={s.status}>
                  {i ? " · " : ""}
                  {s.name}
                  {s.text ? " " : ""}
                  {s.failed ? (
                    <span className="problem-label">{s.text}</span>
                  ) : (
                    s.text
                  )}
                </span>
              ))}
            </p>
          ))
        : null}
      {item.synthesis ? (
        <MappedPapers id={id} target={String(item.target_id)} />
      ) : null}
      <div className="task-run-actions">
        {literatures.slice(0, 1).map((l) => (
          <Button
            key={String(l.literature_id)}
            variant="text"
            size="compact"
            onPress={() =>
              shell.openPaper(String(l.literature_id), "doc", { task: id })
            }
          >
            打开阅读
          </Button>
        ))}
        {result ? (
          <Button
            variant="text"
            size="compact"
            onPress={() =>
              navigate(
                {
                  view: "ext",
                  results: "all",
                  result: String(result.result_id),
                  resultHash: String(result.content_sha256),
                  literature: null,
                },
                { clearSource: true },
              )
            }
          >
            打开结果
          </Button>
        ) : null}
        {/* A one-paper task's action is already in the summary: one action per failure. */}
        {failed && !opened ? (
          <Button
            variant="text"
            size="compact"
            onPress={() =>
              navigate(
                CONFIG_FAILURE.test(code)
                  ? { view: "set", setting: "models", literature: null }
                  : { view: "archive", literature: null },
              )
            }
          >
            {CONFIG_FAILURE.test(code) ? "前往模型设置" : "查看需处理的问题"}
          </Button>
        ) : null}
        {/* The sessions are kept 7 days after they end; without one, no link. */}
        {paper && sessions.length ? (
          <Button
            variant="text"
            size="compact"
            onPress={() =>
              navigate(
                {
                  view: "agent",
                  agentTask: id,
                  agentLiterature: paper,
                  agentStatus: "all",
                  agentSession: null,
                  literature: null,
                },
                { clearSource: true },
              )
            }
          >
            Agent 过程
          </Button>
        ) : null}
      </div>
    </li>
  );
}

/** The archive's steps in the order they run; the last three only when this task ran them. */
const STEP_ORDER = [
  "parse",
  "arrange",
  "proofread",
  "render",
  "metadata",
  "references",
  "tags",
  "layers",
  "translate",
  "align",
];
const ON_REQUEST = new Set(["layers", "translate", "align"]);
/** Steps that call a model; the rest are named without a time (page specs). */
const MODEL_STEPS = new Set([
  "arrange",
  "proofread",
  "metadata",
  "tags",
  "layers",
  "translate",
  "align",
]);
/** `translate-ja` is a translation like any other. */
const canonical = (step: unknown) =>
  String(step).replace(/^(translate|align)-.+$/u, "$1");
const SEVERITY = ["failed", "running", "pending", "unavailable", "done"];
interface StepView {
  readonly step: string;
  readonly name: string;
  readonly text: string;
  readonly status: string;
  readonly failed: boolean;
}
/**
 * Each material's steps for this task: what ran here (task steps, with the
 * time this task spent), else whether an earlier result was reused, and
 * why a step stopped. No call counts or tokens (design core rule 8).
 */
function stepLines(
  item: JsonRecord,
  ended: boolean,
): { asset: string; steps: StepView[] }[] {
  const ran = rows(item, "steps"),
    current =
      item.archive && item.status !== "skipped"
        ? rows(record(item.archive, "archive steps"), "steps")
        : [];
  const assets = [
    ...new Set([...ran, ...current].map((s) => String(s.asset_id))),
  ];
  return assets.map((asset) => {
    const mine = ran.filter((s) => String(s.asset_id) === asset),
      saved = current.filter((s) => String(s.asset_id) === asset);
    const order = item.archive
      ? STEP_ORDER
      : [...new Set(mine.map((s) => canonical(s.step)))];
    const steps: StepView[] = [];
    for (const step of order) {
      const runs = mine.filter((s) => canonical(s.step) === step),
        last = saved.find((s) => canonical(s.step) === step);
      if (ON_REQUEST.has(step) && !runs.length) continue;
      const status =
        SEVERITY.find((value) => runs.some((s) => s.status === value)) ?? null;
      const elapsed = runs.reduce(
        (sum, s) => sum + (Number(s.elapsed_ms) || 0),
        0,
      );
      const pages = last?.pages ? record(last.pages, "pages") : null;
      const stop = last?.stop ? record(last.stop, "stop") : null;
      let name: string =
        archiveStrings.steps[step as keyof typeof archiveStrings.steps] ??
        "处理";
      if (step === "proofread" && pages && Number(pages.required) > 0)
        name = `校订（${count.format(Number(pages.required))} 页）`;
      let text = "",
        failed = false;
      if (status === "failed") {
        failed = true;
        const reason = runs.find((s) => s.reason)?.reason ?? last?.reason;
        text = stop
          ? `已停止：${archiveReason(String(stop.code))}${typeof stop.page_index === "number" ? `（第 ${stop.page_index + 1} 页）` : ""}`
          : reason
            ? archiveReason(String(reason))
            : "已停止";
      } else if (status === "unavailable")
        text = last?.reason ? archiveReason(String(last.reason)) : "暂不可用";
      else if (status === "running")
        text =
          pages && Number(pages.required) > 0
            ? `进行中 ${Number(pages.accepted)} / ${Number(pages.required)} 页`
            : "进行中";
      else if (status === "pending") text = ended ? "未运行" : "等待";
      else if (status === "done")
        text =
          elapsed <= 0
            ? "复用"
            : MODEL_STEPS.has(step)
              ? duration(elapsed)
              : "";
      // Not run by this task: an earlier result is reused, or it never ran.
      else if (
        last?.status === "done" ||
        (step === "parse" && (saved.length > 0 || mine.length > 0))
      )
        text = "复用";
      else text = ended ? "未运行" : "等待";
      if (
        step === "proofread" &&
        pages &&
        Number(pages.unreviewed) > 0 &&
        !failed
      ) {
        name = "校订";
        text = `长文档，未逐页校对（${count.format(Number(pages.unreviewed))} 页）`;
      }
      steps.push({
        step,
        name,
        text,
        status: status ?? (text === "复用" ? "done" : "pending"),
        failed,
      });
    }
    return { asset, steps };
  });
}

function MappedPapers({ id, target }: { id: string; target: string }) {
  const api = useApi();
  const query = useInfiniteQuery({
    queryKey: ["tasks", "mapped-papers", id, target],
    initialPageParam: 0,
    queryFn: async ({ pageParam, signal }) => {
      const response = await archiveQuery(
        api,
        "task-run",
        {
          job_id: id,
          target_id: target,
          member_offset: pageParam,
          member_limit: 20,
        },
        signal,
      );
      return response ? (rows(response)[0] ?? null) : null;
    },
    getNextPageParam: (page) =>
      typeof page?.next_member_offset === "number"
        ? page.next_member_offset
        : undefined,
  });
  return (
    <section aria-label="综合逐篇进度" className="task-run-mapped">
      <h3>逐篇读取</h3>
      {query.isPending ? <Skeleton rows={2} /> : null}
      {query.error ? <ErrorNotice message={errorMessage(query.error)} /> : null}
      {query.data?.pages
        .flatMap((p) => (p ? rows(p, "mapped_members") : []))
        .map((p) => {
          const result = p.result ? record(p.result, "result") : null;
          return (
            <article key={String(p.literature_id)} className="mapped-paper">
              <strong>{String(p.title ?? "未命名文献")}</strong>
              <p>{processorMapStatus(String(p.status))}</p>
              <div className="form-actions">
                <Button
                  onPress={() =>
                    navigate(
                      {
                        view: "lib",
                        literature: String(p.literature_id),
                        reader: "doc",
                        task: id,
                      },
                      { clearSource: true },
                    )
                  }
                >
                  打开文献
                </Button>
                {result ? (
                  <Button
                    onPress={() =>
                      navigate(
                        {
                          view: "ext",
                          literature: null,
                          result: String(result.result_id),
                          resultHash: String(result.content_sha256),
                          focusLiterature: String(p.literature_id),
                        },
                        { clearSource: true },
                      )
                    }
                  >
                    打开单篇结果
                  </Button>
                ) : null}
              </div>
            </article>
          );
        })}
      {query.hasNextPage ? (
        <Button
          isPending={query.isFetchingNextPage}
          onPress={() => query.fetchNextPage().then(() => {})}
        >
          继续查看逐篇进度
        </Button>
      ) : null}
    </section>
  );
}
