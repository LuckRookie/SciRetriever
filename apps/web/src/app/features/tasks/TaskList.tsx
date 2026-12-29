import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { TASK_KINDS, type TaskKind } from "@sciretriever/contracts";
import {
  Button,
  EmptyState,
  ErrorNotice,
  Menu,
  OutcomeList,
  PageHeader,
  SearchField,
  Skeleton,
  type MenuOption,
} from "../../components/index.js";
import { useTasksBrowser } from "../../data/task-browser.js";
import {
  useTaskAttention,
  useTaskList,
  type TaskEntry,
  type TaskFilter,
} from "../../data/task-page.js";
import {
  initiatorKeyName,
  kindsNamed,
  TASK_KIND_NAMES,
} from "../../data/task-text.js";
import { taskNotStarted } from "../../data/tasks.js";
import { navigate, useUrlState } from "../../data/url.js";
import {
  dayName,
  errorMessage,
  sectionLabels,
  statusLabels,
} from "../../strings.js";
import { Attention } from "./Attention.js";
import {
  focusRow,
  OpenTask,
  rememberList,
  returnToList,
  settleRow,
  stepRow,
} from "./list-place.js";
import { usePageKeys } from "./page-keys.js";
import { QuotaWarnings } from "./QuotaWarnings.js";
import {
  BatchEntry,
  CurrentTask,
  isHeldTask,
  MergedDiscoveries,
  PastTask,
  useShowing,
} from "./TaskRows.js";

const Incomplete = lazy(() => import("../archive/Incomplete.js"));

type TaskOf = Extract<TaskEntry, { type: "task" }>;
const isTask = (entry: TaskEntry): entry is TaskOf => entry.type === "task";
const n = (value: number) => value.toLocaleString();

/** The list's filter, kept in the address so that the way back has it. */
function useFilter(): TaskFilter {
  const { parameters } = useUrlState();
  const kind = parameters.get("taskKind");
  return {
    status: parameters.get("taskStatus"),
    kind: TASK_KINDS.find((one) => one === kind) ?? null,
    initiator: parameters.get("taskBy"),
    text: parameters.get("taskText") ?? "",
  };
}

/**
 * “任务” (page specs): what needs a person, what runs, what was done. With a
 * task open beside it (`open`) the list goes on as it was, narrower; under
 * one that covers it (`covered`), out of reach until that is closed.
 */
export function TaskList({
  open,
  covered,
}: {
  open: string | null;
  covered: boolean;
}) {
  const filter = useFilter(),
    searching = !!filter.text.trim();
  const named = kindsNamed(filter.text);
  const attention = useTaskAttention();
  const current = useTaskList(
    "current",
    { status: null, kind: null, initiator: null, text: filter.text },
    named,
  );
  const past = useTaskList("past", filter, named);
  const now = unique(current.data?.pages.flatMap((page) => page.entries)),
    ended = unique(past.data?.pages.flatMap((page) => page.entries));
  useAllCurrent(current);
  useSearchOn(past, searching, ended.length);
  useReturn(now.length + ended.length > 0, open);
  usePageKeys({
    ArrowUp: () => stepRow(-1, open),
    ArrowDown: () => stepRow(1, open),
  });
  const running = now.filter((entry) =>
    isTask(entry)
      ? entry.summary.status === "running"
      : entry.row.batch.state !== "collecting" || !entry.row.sending_stopped,
  ).length;
  const waits = attention.data?.count ?? 0;
  const filtered = !!(filter.status || filter.kind || filter.initiator);
  const loaded = !!current.data && !!past.data;
  const nothing =
    loaded && !now.length && !ended.length && !past.hasNextPage && !filtered;
  const error = current.error ?? past.error;
  return (
    <OpenTask.Provider value={open}>
      <section
        className="task-page"
        data-beside={(open && !covered) || undefined}
        inert={covered}
      >
        <PageHeader
          title="任务"
          count={
            [
              running ? `${n(running)} 个进行中` : "",
              waits ? `${n(waits)} 项需处理` : "",
            ]
              .filter(Boolean)
              .join(" · ") || undefined
          }
          action={
            <div className="task-page-tools">
              <TaskSearch value={filter.text} />
              <Menu
                label="更多"
                iconOnly
                items={[
                  {
                    id: "dups",
                    label: sectionLabels.dups,
                    onAction: () =>
                      navigate({ view: "dups" }, { clearSource: true }),
                  },
                  {
                    id: "stats",
                    label: sectionLabels.stats,
                    // The way back has the list as it is, its open task too.
                    onAction: () => {
                      rememberList();
                      navigate({ view: "stats", from: "task" });
                    },
                  },
                ]}
              />
            </div>
          }
        />
        <QuotaWarnings />
        {error ? (
          <ErrorNotice
            message={errorMessage(error)}
            retained={loaded ? "已显示的任务仍保留。" : ""}
            onRetry={async () => {
              await Promise.all([current.refetch(), past.refetch()]);
            }}
          />
        ) : null}
        {searching ? null : <Attention query={attention} />}
        {!loaded && !error ? <Skeleton label="正在读取任务" rows={6} /> : null}
        <Current entries={now} />
        {loaded && (ended.length || past.hasNextPage || filtered) ? (
          <Past
            entries={ended}
            filter={filter}
            initiators={past.data!.pages[0]?.initiators ?? []}
            more={past.hasNextPage}
            loading={past.isFetchingNextPage}
            onMore={async () => {
              await past.fetchNextPage();
            }}
          />
        ) : null}
        {nothing ? (
          <EmptyState
            title={searching ? "无符合搜索的任务" : "尚无任务"}
            {...(searching
              ? {}
              : {
                  action: (
                    <Button onPress={() => navigate({ view: "lib" })}>
                      去文献库
                    </Button>
                  ),
                })}
          />
        ) : null}
        {searching ? null : (
          <IncompleteFold count={attention.data?.incomplete.count ?? 0} />
        )}
      </section>
    </OpenTask.Provider>
  );
}

const unique = (entries: readonly TaskEntry[] | undefined): TaskEntry[] => [
  ...new Map((entries ?? []).map((entry) => [entry.id, entry])).values(),
];
type ListQuery = ReturnType<typeof useTaskList>;
/** What runs is shown whole: page after page until there is no other. */
function useAllCurrent(query: ListQuery) {
  const { hasNextPage, isFetching, isError, fetchNextPage } = query;
  useEffect(() => {
    if (hasNextPage && !isFetching && !isError) void fetchNextPage();
  }, [hasNextPage, isFetching, isError, fetchNextPage]);
}
/**
 * A search answers after a short look, with few rows or none, and says where
 * to go on: it goes on by itself until there is a screen of them.
 */
const SCREEN = 30;
function useSearchOn(query: ListQuery, searching: boolean, shown: number) {
  const { hasNextPage, isFetching, isError, fetchNextPage } = query;
  const go =
    searching && shown < SCREEN && hasNextPage && !isFetching && !isError;
  useEffect(() => {
    if (go) void fetchNextPage();
  }, [go, fetchNextPage]);
}
/**
 * The list where it was: back from a page of its own, and beside a task that
 * opens or closes; the focus goes back to the row of the one that closed.
 */
function useReturn(ready: boolean, open: string | null) {
  const done = useRef(false),
    before = useRef(open);
  useLayoutEffect(() => {
    if (ready && !done.current) done.current = returnToList(open !== null);
  });
  useLayoutEffect(() => {
    settleRow();
    if (before.current && !open) focusRow(before.current);
    before.current = open;
  }, [open]);
}

/** Words are looked for once the hand rests; the address follows. */
function TaskSearch({ value }: { value: string }) {
  const [text, setText] = useState(value);
  const sent = useRef(value);
  useEffect(() => {
    if (value === sent.current) return;
    sent.current = value;
    setText(value);
  }, [value]);
  useEffect(() => {
    if (text === sent.current) return;
    const timer = setTimeout(() => {
      sent.current = text;
      navigate({ taskText: text || null }, { replace: true });
    }, 250);
    return () => clearTimeout(timer);
  }, [text]);
  return (
    <SearchField
      label="搜索任务"
      value={text}
      onChange={setText}
      placeholder="任务名或文献标题"
    />
  );
}

function SectionHead({
  id,
  title,
  note,
  children,
}: {
  id: string;
  title: string;
  note?: string;
  children?: ReactNode;
}) {
  return (
    <header className="task-section-head">
      <h2 id={id}>{title}</h2>
      {note ? <span>{note}</span> : null}
      {children}
    </header>
  );
}

function Current({ entries }: { entries: readonly TaskEntry[] }) {
  const tasks = entries.filter(isTask);
  const held = tasks.filter(isHeldTask);
  const queued = tasks.filter(
    ({ summary, job }) => summary.status === "queued" && !taskNotStarted(job),
  );
  const [unfolded, setUnfolded] = useShowing(queued);
  const watched = useTasksBrowser(
    tasks
      .filter(
        ({ summary }) =>
          summary.kind === "acquire-pdf" && summary.status === "running",
      )
      .map(({ id }) => id),
  );
  if (!entries.length) return null;
  const active = entries.filter(
    (entry) =>
      !isTask(entry) || !(held.includes(entry) || queued.includes(entry)),
  );
  // Those that can be watched first; the rest as they began.
  const rows = [
    ...active.filter(({ id }) => watched.has(id)),
    ...active.filter(({ id }) => !watched.has(id)),
  ];
  const row = (entry: TaskEntry) =>
    isTask(entry) ? (
      <CurrentTask
        key={entry.id}
        entry={entry}
        watched={(watched.get(entry.id) ?? []).map((one) => one.article_id)}
      />
    ) : (
      <BatchEntry key={entry.id} row={entry.row} at={entry.at} />
    );
  return (
    <section className="task-section" aria-labelledby="task-current">
      <SectionHead
        id="task-current"
        title="进行中"
        {...(active.length && queued.length
          ? { note: `${n(active.length)} 个在运行，${n(queued.length)} 个排队` }
          : {})}
      />
      <OutcomeList labelledBy="task-current">
        {rows.map(row)}
        {queued.length > 1 ? (
          <li className="task-queue">
            <span>排队中 {n(queued.length)} 个</span>
            <Button
              variant="text"
              size="compact"
              aria-expanded={unfolded}
              aria-label={unfolded ? "收起排队中的任务" : "展开排队中的任务"}
              onPress={() => setUnfolded(!unfolded)}
            >
              {unfolded ? "收起" : "展开"}
            </Button>
          </li>
        ) : null}
        {unfolded || queued.length === 1 ? queued.map(row) : null}
        {held.map(row)}
      </OutcomeList>
    </section>
  );
}

/** Two topic discoveries of one initiator this close are one search. */
const TOGETHER_MS = 15 * 60_000;
type PastRow = { readonly key: string; readonly entries: readonly TaskEntry[] };
function pastDays(
  entries: readonly TaskEntry[],
): { readonly day: string; readonly rows: readonly PastRow[] }[] {
  const days: { day: string; rows: { key: string; entries: TaskEntry[] }[] }[] =
    [];
  const search = (entry: TaskEntry | undefined) =>
    entry &&
    isTask(entry) &&
    entry.summary.kind === "topic-discovery" &&
    entry.summary.status === "completed"
      ? entry.summary
      : null;
  for (const entry of entries) {
    const name = dayName(entry.at);
    let day = days.at(-1);
    if (day?.day !== name) days.push((day = { day: name, rows: [] }));
    const last = day.rows.at(-1),
      before = last?.entries.at(-1),
      one = search(entry),
      other = search(before);
    if (
      last &&
      before &&
      one &&
      other &&
      one.initiator.kind === other.initiator.kind &&
      one.initiator.name === other.initiator.name &&
      Date.parse(before.at) - Date.parse(entry.at) < TOGETHER_MS
    )
      last.entries.push(entry);
    else day.rows.push({ key: entry.id, entries: [entry] });
  }
  return days;
}
function Past({
  entries,
  filter,
  initiators,
  more,
  loading,
  onMore,
}: {
  entries: readonly TaskEntry[];
  filter: TaskFilter;
  initiators: readonly string[];
  more: boolean;
  loading: boolean;
  onMore: () => Promise<void>;
}) {
  return (
    <section className="task-section" aria-labelledby="task-past">
      <SectionHead id="task-past" title="已结束">
        <FilterMenu filter={filter} initiators={initiators} />
      </SectionHead>
      {pastDays(entries).map(({ day, rows }) => (
        <section key={day} aria-label={day}>
          <h3 className="task-day">{day}</h3>
          <OutcomeList label={`${day}结束的任务`}>
            {rows.map(({ key, entries: [first, ...others] }) =>
              !first ? null : !isTask(first) ? (
                <BatchEntry key={key} row={first.row} at={first.at} past />
              ) : others.length ? (
                <MergedDiscoveries
                  key={key}
                  entries={[first, ...others.filter(isTask)]}
                />
              ) : (
                <PastTask key={key} entry={first} />
              ),
            )}
          </OutcomeList>
        </section>
      ))}
      {!entries.length && !loading && !more ? (
        <EmptyState title="无符合筛选的任务" />
      ) : null}
      {more ? (
        <Button
          variant="text"
          size="compact"
          className="task-earlier"
          isPending={loading}
          onPress={onMore}
        >
          更早的任务
        </Button>
      ) : null}
    </section>
  );
}

const PAST_STATUSES = [
  "completed",
  "failed",
  "interrupted",
  "cancelled",
] as const;
function FilterMenu({
  filter,
  initiators,
}: {
  filter: TaskFilter;
  initiators: readonly string[];
}) {
  const choice = (
    key: string,
    label: string,
    chosen: string | null,
    values: readonly (readonly [string, string])[],
  ): MenuOption => ({
    id: key,
    label,
    onAction: () => {},
    submenu: values.map(([value, name]) => ({
      id: `${key}:${value}`,
      label: name,
      checked: chosen === value,
      onAction: () => navigate({ [key]: chosen === value ? null : value }),
    })),
  });
  const kinds = Object.entries(TASK_KIND_NAMES) as [TaskKind, string][];
  const chosen = [
    filter.status ? statusLabels[filter.status] : null,
    filter.kind ? TASK_KIND_NAMES[filter.kind] : null,
    filter.initiator ? initiatorKeyName(filter.initiator) : null,
  ].filter(Boolean);
  return (
    <Menu
      label={chosen.join(" · ") || "全部"}
      variant="text"
      indicator
      className="task-filter"
      items={[
        {
          id: "all",
          label: "全部",
          checked: !chosen.length,
          onAction: () =>
            navigate({ taskStatus: null, taskKind: null, taskBy: null }),
        },
        choice(
          "taskStatus",
          "状态",
          filter.status,
          PAST_STATUSES.map((one) => [one, statusLabels[one]!] as const),
        ),
        choice("taskKind", "种类", filter.kind, kinds),
        choice(
          "taskBy",
          "发起方",
          filter.initiator,
          initiators.map((one) => [one, initiatorKeyName(one)] as const),
        ),
      ]}
    />
  );
}

/** “整理未完成”, folded: it does not stop reading (page specs). */
function IncompleteFold({ count }: { count: number }) {
  const { parameters } = useUrlState();
  const open = parameters.get("open") === "incomplete";
  // While a task is open beside the list the name is of a paper of that task.
  const asked = parameters.get("focusLiterature"),
    kept = useRef<string | null>(null);
  if (!parameters.has("task")) kept.current = asked;
  const focus = kept.current;
  const head = useRef<HTMLElement>(null);
  // An old address of 解析待补 leads here, and “查看问题” of a paper.
  const arrived = useRef(open);
  useEffect(() => {
    if (arrived.current || focus)
      head.current?.scrollIntoView({ block: "start" });
    arrived.current = false;
  }, [focus]);
  if (!count && !open) return null;
  return (
    <section
      ref={head}
      className="task-section"
      aria-labelledby="task-incomplete"
    >
      <SectionHead
        id="task-incomplete"
        title="整理未完成"
        {...(count ? { note: `${n(count)} 项 · 不影响阅读` } : {})}
      >
        <Button
          variant="text"
          size="compact"
          aria-expanded={open}
          aria-label={open ? "收起整理未完成" : "展开整理未完成"}
          onPress={() =>
            navigate(
              { open: open ? null : "incomplete", focusLiterature: null },
              { replace: true },
            )
          }
        >
          {open ? "收起" : "展开"}
        </Button>
      </SectionHead>
      {open ? (
        <Suspense fallback={<Skeleton label="正在读取整理未完成" />}>
          <Incomplete key={focus} focus={focus} />
        </Suspense>
      ) : null}
    </section>
  );
}
