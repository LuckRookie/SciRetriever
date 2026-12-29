import { useState, type ReactNode } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type { AgentConversationEvent } from "@sciretriever/contracts";
import {
  Button,
  ErrorNotice,
  Icon,
  LocalTime,
  Skeleton,
  Switch,
} from "../../components/index.js";
import { readAgentConversation } from "../../data/agent-conversation.js";
import { archiveQuery, rows } from "../../data/archive.js";
import { duration } from "../../data/live-steps.js";
import { pacedInterval } from "../../data/polling.js";
import { useApi } from "../../data/query.js";
import { record, type JsonRecord } from "../../data/wire.js";
import {
  agentEventName,
  agentStepName,
  errorMessage,
  secondTime,
  statusLabels,
} from "../../strings.js";
import { useNow } from "../../data/use-now.js";
import "./model-record.css";

/**
 * “模型原始记录”, the end of a paper's process, or of a task that names no
 * paper (page specs “任务详情”): the calls made for it, word for word, folded
 * until asked for.
 */
export function ModelRecord({
  task,
  paper,
  running,
}: {
  task: string;
  /** Null for all of the task's. */
  paper: string | null;
  running: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <section className="model-record" data-open={open || undefined}>
      <Button
        variant="text"
        size="compact"
        aria-expanded={open}
        onPress={() => setOpen(!open)}
      >
        模型原始记录
      </Button>
      {open ? <Sessions task={task} paper={paper} running={running} /> : null}
    </section>
  );
}
function Sessions({
  task,
  paper,
  running,
}: {
  task: string;
  paper: string | null;
  running: boolean;
}) {
  const api = useApi();
  const list = useInfiniteQuery({
    queryKey: ["agent-sessions", "list", task, paper],
    initialPageParam: null as number | null,
    queryFn: async ({ pageParam, signal }) => {
      const page = record(
        await archiveQuery(
          api,
          "agent-sessions",
          {
            operation: "list",
            request: {
              limit: 200,
              job_id: task,
              ...(paper ? { literature_id: paper } : {}),
              ...(pageParam === null ? {} : { before: pageParam }),
            },
          },
          signal,
        ),
        "page",
      );
      return {
        items: rows(page),
        before: typeof page.next_before === "number" ? page.next_before : null,
      };
    },
    getNextPageParam: (page) => page.before,
    refetchInterval: (query) => pacedInterval(query, running ? 5000 : false),
  });
  if (list.isPending) return <Skeleton label="正在读取模型记录" rows={2} />;
  if (!list.data) return <ErrorNotice message={errorMessage(list.error)} />;
  const sessions = list.data.pages.flatMap(({ items }) => items);
  if (!sessions.length)
    return (
      <p className="model-record-note">
        没有模型记录。记录在会话结束 7 天后清理。
      </p>
    );
  return (
    <>
      {list.hasNextPage ? (
        <Button
          variant="text"
          size="compact"
          className="model-record-earlier"
          isPending={list.isFetchingNextPage}
          onPress={async () => {
            await list.fetchNextPage();
          }}
        >
          更早的
        </Button>
      ) : null}
      {byStep(sessions).map(([name, items]) => (
        <StepSessions key={name} name={name} items={items} />
      ))}
    </>
  );
}
/** Those of a task as a whole; nothing where no model was asked. */
export function TaskModelRecord({
  task,
  running,
}: {
  task: string;
  running: boolean;
}) {
  const api = useApi();
  const any = useQuery({
    queryKey: ["agent-sessions", "any", task],
    queryFn: async ({ signal }) =>
      rows(
        await archiveQuery(
          api,
          "agent-sessions",
          { operation: "list", request: { limit: 1, job_id: task } },
          signal,
        ),
      ).length > 0,
    refetchInterval: (query) =>
      pacedInterval(query, running && !query.state.data ? 10_000 : false),
  });
  return any.data ? (
    <ModelRecord task={task} paper={null} running={running} />
  ) : null;
}
/** The paper's sessions by step, in the order the steps first ran. */
function byStep(sessions: readonly JsonRecord[]): [string, JsonRecord[]][] {
  const groups = new Map<string, JsonRecord[]>();
  for (const s of [...sessions].reverse()) {
    const name = agentStepName(record(s.subject, "subject").kind, s.role);
    groups.set(name, [...(groups.get(name) ?? []), s]);
  }
  return [...groups.entries()];
}
/** One step's calls; of several, each says its page (校对) or when it was. */
function StepSessions({
  name,
  items,
}: {
  name: string;
  items: readonly JsonRecord[];
}) {
  return (
    <div className="model-record-step">
      {items.map((session) => {
        const { page } = record(session.subject, "subject");
        return (
          <Session
            key={String(session.session_id)}
            session={session}
            title={
              items.length === 1
                ? name
                : `${name} · ${typeof page === "number" ? `第 ${page + 1} 页` : secondTime(String(session.started_at))}`
            }
          />
        );
      })}
    </div>
  );
}
function Session({ session, title }: { session: JsonRecord; title: string }) {
  const [open, setOpen] = useState(false);
  const running = session.finished_at == null,
    now = useNow(running);
  const tokens = Number(session.input_tokens) + Number(session.output_tokens);
  return (
    <article>
      <button
        type="button"
        className="model-record-session"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Icon name="chevron" />
        <span>{title}</span>
        <small>
          {[
            session.status === "completed"
              ? null
              : (statusLabels[String(session.status)] ?? "处理中"),
            duration(
              (running ? now : Date.parse(String(session.finished_at))) -
                Date.parse(String(session.started_at)),
            ),
            `${tokens.toLocaleString()} token`,
          ]
            .filter(Boolean)
            .join(" · ")}
        </small>
      </button>
      {open ? <Conversation id={String(session.session_id)} /> : null}
    </article>
  );
}
function Conversation({ id }: { id: string }) {
  const api = useApi();
  const [hooks, setHooks] = useState(false);
  const query = useInfiniteQuery({
    queryKey: ["agent-sessions", "detail", id],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      readAgentConversation(api, id, pageParam, signal),
    // The outer database sequence is the cursor, never the DSH message number.
    getNextPageParam: (page) => page?.next_after ?? undefined,
  });
  if (query.isPending) return <Skeleton label="正在读取模型记录" rows={2} />;
  if (!query.data) return <ErrorNotice message={errorMessage(query.error)} />;
  const [first] = query.data.pages;
  if (!first) return <p className="model-record-note">这条记录已过期清理。</p>;
  const events = query.data.pages.flatMap((page) => page?.events ?? []);
  const messages = events.filter((event) => event.message),
    timings = events.length - messages.length;
  // Sessions recorded before messages were kept only have hook events.
  const showHooks = hooks || !messages.length;
  return (
    <>
      {"truncated" in first.session && first.session.truncated ? (
        <p className="model-record-note">
          记录已达到保留上限，后续内容已截断；调用次数与 token 继续累计。
        </p>
      ) : null}
      {messages.length && timings ? (
        <Switch isSelected={hooks} onChange={setHooks}>
          显示工具耗时记录（{timings}）
        </Switch>
      ) : null}
      <ol className="agent-conversation" aria-label="会话记录">
        {events.map((event) =>
          event.message ? (
            <Message key={event.cursor} message={event.message} />
          ) : showHooks ? (
            <HookEvent
              key={event.cursor}
              kind={event.kind}
              value={event.value}
            />
          ) : null,
        )}
      </ol>
      {query.hasNextPage ? (
        <Button
          variant="text"
          size="compact"
          isPending={query.isFetchingNextPage}
          onPress={() => query.fetchNextPage().then(() => {})}
        >
          继续读取
        </Button>
      ) : null}
    </>
  );
}
const ROLE_NAMES: Record<AgentConversationEvent["role"], string> = {
  system: "系统提示词",
  user: "输入",
  assistant: "模型",
  tool: "工具返回",
  context: "SciRetriever 上下文",
};
const TOOL_STATUS: Record<string, string> = {
  success: "成功",
  error: "出错",
  rejected: "被拒绝",
  cancelled: "已取消",
};
/**
 * One DSH message, shown verbatim: no Markdown, no summary. What was handed
 * to the model is folded under its own header; what it said stays open.
 */
function Message({ message }: { message: AgentConversationEvent }) {
  const heading = (
    <>
      <strong>{ROLE_NAMES[message.role]}</strong>
      <LocalTime className="ui-description" value={message.timestamp} />
      {message.truncated ? (
        <span className="ui-description">内容过长，已截断</span>
      ) : null}
    </>
  );
  // A tool message repeats its results' text: shown once, under the result.
  const text = message.tool_results.some((r) => r.text === message.text)
    ? ""
    : message.text;
  const folded = !!text && message.role !== "assistant";
  return (
    <li className="agent-message" data-role={message.role}>
      {folded ? null : <header>{heading}</header>}
      {text ? (
        <Raw text={text} {...(folded ? { title: heading } : {})} />
      ) : null}
      {message.images_omitted ? (
        <p className="agent-image-omitted">
          图片未保存 × {message.images_omitted}
        </p>
      ) : null}
      {message.tool_calls.map((call) => (
        <Raw
          key={call.id}
          title={`调用 ${call.name} · 参数`}
          text={call.arguments}
        />
      ))}
      {message.tool_results.map((result) => (
        <Raw
          key={result.id}
          title={`${result.name} 返回 · ${TOOL_STATUS[result.status] ?? result.status}`}
          text={result.text}
        />
      ))}
    </li>
  );
}
/**
 * Prompts and a tool's arguments and return fold under one line that names
 * them and their length; what the model said folds only when it is long.
 */
function Raw({ text, title }: { text: string; title?: ReactNode }) {
  if (!title && text.length <= 1200 && text.split("\n").length <= 24)
    return <pre className="agent-text">{text}</pre>;
  return (
    <details className="agent-raw">
      <summary>
        {title ?? "完整内容"} <span>· {text.length.toLocaleString()} 字</span>
      </summary>
      <pre className="agent-text">{text}</pre>
    </details>
  );
}
function HookEvent({ kind, value }: { kind: string; value: unknown }) {
  const v = record(value, "event");
  return (
    <li className="agent-hook">
      <span>
        {agentEventName(kind)}
        {typeof v.name === "string" ? ` · ${v.name}` : ""}
        {typeof v.elapsed_ms === "number" ? ` · ${v.elapsed_ms} ms` : ""}
      </span>
      {/* The session record is shown verbatim (page specs “任务详情”):
          the hook's own record, folded like a tool's call and return. */}
      <Raw title="参数与返回摘要" text={JSON.stringify(v, null, 2)} />
    </li>
  );
}
