import { useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  Button,
  ErrorNotice,
  Icon,
  RichTitle,
  Skeleton,
} from "../../components/index.js";
import { archiveQuery, rows } from "../../data/archive.js";
import { metadataTitleParts } from "../../data/library.js";
import { duration, livePhrase } from "../../data/live-steps.js";
import { targetPhrase } from "../../data/task-words.js";
import { pacedInterval } from "../../data/polling.js";
import { useApi } from "../../data/query.js";
import { record, type JsonRecord } from "../../data/wire.js";
import { navigate } from "../../data/url.js";
import { useShell } from "../../shell/context.js";
import {
  archiveReason,
  errorMessage,
  processorMapStatus,
  skipReasons,
} from "../../strings.js";
import { operationLabels, targetStatusLabel } from "../../data/tasks.js";
import { failureCode, failureReason } from "./failure-words.js";
import { useNow } from "./TaskSummary.js";
import {
  allReused,
  liveSteps,
  paperElapsed,
  runTitle,
  stepLines,
} from "./run-steps.js";
import { readablePhrase, useReadable } from "./RunReadable.js";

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

/**
 * “模型用量 输入 a · 输出 b token” (or “模型用量 未记录” when calls had no
 * usage), with “（进行中）” while the task runs; null when no model was called.
 */
function usageLine(page: JsonRecord | null | undefined): string | null {
  const value = page?.usage;
  if (!value || typeof value !== "object") return null;
  const { calls, input_tokens: i, output_tokens: o } = value as JsonRecord;
  if (typeof i !== "number" || typeof o !== "number")
    return Number(calls) > 0 ? "模型用量 未记录" : null;
  if (!(Number(calls) > 0 || i > 0 || o > 0)) return null;
  const status = record(page.job, "job").status;
  return `模型用量 输入 ${count.format(i)} · 输出 ${count.format(o)} token${ENDED.includes(String(status)) ? "" : "（进行中）"}`;
}

/** The task-level usage line under the summary block (page specs “解析全文与加工任务的逐篇结果”). */
export function TaskUsage({ id }: { id: string }) {
  const run = useTaskRun(id);
  const line = usageLine(run.data?.pages[0]);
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
  at,
}: {
  id: string;
  targets?: boolean;
  /** The task's targets as its detail reads them: what each is doing now. */
  at: readonly JsonRecord[];
}) {
  const query = useTaskRun(id);
  if (query.isPending) return <Skeleton label="正在读取运行过程" />;
  if (query.error) return <ErrorNotice message={errorMessage(query.error)} />;
  const first = query.data?.pages[0];
  if (!first) return <p>未找到该次运行。</p>;
  const job = record(first.job, "job"),
    usage = targets ? null : usageLine(first);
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
                now={at.find((t) => t.target_id === item.target_id)}
                ended={ended}
                // One paper is shown opened once ended; while it runs, the
                // summary block above already lists its steps.
                opened={ended && items.length === 1 && !query.hasNextPage}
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
/**
 * Whether 解析待补 holds anything for this paper (2-B6): its open issues,
 * read once; under the archive prefix, so resolving one reads it again.
 */
function useHasIssues(literature: string | null) {
  const api = useApi();
  const query = useQuery({
    queryKey: ["archive", "issues", "literature", literature],
    enabled: !!literature,
    queryFn: async ({ signal }) =>
      Number(
        record(
          await archiveQuery(
            api,
            "archive",
            {
              operation: "issues",
              request: { literature_id: literature, limit: 1 },
            },
            signal,
          ),
          "archive issues",
        ).total_count ?? 0,
      ),
  });
  return (query.data ?? 0) > 0;
}
/**
 * “查看解析待补” for one paper: 解析待补 narrowed to it; nothing when it has
 * no issue there (2-B6).
 */
export function IssuesLink({ literature }: { literature: string | null }) {
  const has = useHasIssues(literature);
  if (!literature || !has) return null;
  return (
    <Button
      variant="text"
      size="compact"
      onPress={() =>
        navigate(
          { view: "archive", literature: null, focusLiterature: literature },
          { clearSource: true },
        )
      }
    >
      查看解析待补
    </Button>
  );
}
const openResult = (result: JsonRecord) =>
  navigate(
    {
      view: "ext",
      results: "all",
      result: String(result.result_id),
      resultHash: String(result.content_sha256),
      literature: null,
    },
    { clearSource: true },
  );

/**
 * What a paper without steps of its own is at, as one parsed and translated:
 * its stage, said while it waits to be translated too, for it can be read
 * by then.
 */
const standing = (item: JsonRecord, target: JsonRecord | undefined) =>
  (target?.stage === "translating" ? targetPhrase(target) : null) ??
  targetStatusLabel(item.status) ??
  (target ? targetPhrase(target) : null) ??
  "处理中";

/** One paper: title, result, time and what can be done; opened, its steps. */
function RunRow({
  id,
  item,
  now: target,
  ended,
  opened,
}: {
  id: string;
  item: JsonRecord;
  now: JsonRecord | undefined;
  ended: boolean;
  opened: boolean;
}) {
  const shell = useShell();
  // Opened follows the task (a paper opens once it ends) until a person toggles it.
  const [chosen, setChosen] = useState<boolean | null>(null),
    open = chosen ?? opened;
  const literatures = rows(item, "literatures"),
    sessions = rows(item, "sessions"),
    result = item.result ? record(item.result, "result") : null;
  const paper = literatures[0] ? String(literatures[0].literature_id) : null;
  const title = <RichTitle parts={runTitle(item)} />;
  const parts = stepLines(item, ended),
    lives = liveSteps(parts),
    now = useNow(lives.length > 0),
    readable = useReadable(item, !ended);
  const elapsed = paperElapsed(item, now, lives.length > 0);
  const failed = !!item.failure,
    code = failureCode(item.failure);
  const reused =
    !failed &&
    item.status === "completed" &&
    (result?.reused === true || allReused(parts));
  // Where it failed and why (2-B5): the step that stopped says why in its
  // own words (“书目缺少出版形式”); otherwise the operation and the code; with
  // no reason kept, “原因未记录” and a number to find in the diagnostics.
  const stopped = parts.flatMap((p) => p.steps).find((s) => s.failed);
  const outcome = failed ? (
    <span className="problem-label">
      {stopped
        ? `${stopped.name} · ${stopped.text.replace(/^已停止：/u, "")}`
        : `${operationLabels[String(item.operation)] ?? "处理"} · ${failureReason(code, String(item.target_id))}`}
    </span>
  ) : typeof item.skipped_because === "string" ? (
    (skipReasons[item.skipped_because] ?? archiveReason(item.skipped_because))
  ) : reused ? (
    "复用已有结果"
  ) : item.status === "completed" || result ? (
    "完成"
  ) : lives.length ? (
    livePhrase(lives, now)
  ) : (
    standing(item, target)
  );
  const expandable = parts.length > 0;
  return (
    <li className="task-paper task-run-row" data-missed={failed || undefined}>
      {expandable ? (
        <button
          type="button"
          className="task-run-toggle"
          aria-expanded={open}
          onClick={() => setChosen(!open)}
        >
          <Icon name="chevron" />
          <span>{title}</span>
        </button>
      ) : (
        // One inline run, so a title's sub- and superscripts stay in its line.
        <span className="task-run-title">
          <span>{title}</span>
        </span>
      )}
      <span className="task-paper-outcome">
        {outcome}
        {readable ? ` · ${readablePhrase(readable.level)}` : ""}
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
            onPress={() => openResult(result)}
          >
            打开结果
          </Button>
        ) : null}
        {/* A one-paper task's action is already in the summary: one action per failure. */}
        {failed && !opened ? (
          code && CONFIG_FAILURE.test(code) ? (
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
            <IssuesLink literature={paper} />
          )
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
              <strong>
                <RichTitle parts={metadataTitleParts(p.title)} />
              </strong>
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
