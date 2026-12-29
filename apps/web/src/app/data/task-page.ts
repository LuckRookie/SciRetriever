import { useEffect, useRef } from "react";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import {
  parseTaskAttention,
  parseTaskDiscoverySources,
  parseTaskListBatch,
  parseTaskPaperPage,
  parseTaskPaperProcess,
  parseTaskSummary,
  type TaskDiscoverySource,
  type TaskKind,
  type TaskListBatch,
  type TaskPaperPage,
  type TaskSummary,
} from "@sciretriever/contracts";
import type { ApiClient } from "./api.js";
import { pacedInterval } from "./polling.js";
import { useApi } from "./query.js";
import { parseTaskDetail, type TaskDetail } from "./tasks.js";
import { addressOf } from "./url.js";
import { jobRecord, record, type JsonRecord } from "./wire.js";

/** The reads of the task list and the task page (technical 02, 10.4). */

/** A task or an import among them, at its place in time. */
export type TaskEntry =
  | {
      readonly type: "task";
      readonly id: string;
      readonly at: string;
      readonly job: JsonRecord;
      readonly summary: TaskSummary;
    }
  | {
      readonly type: "batch";
      readonly id: string;
      readonly at: string;
      readonly row: TaskListBatch;
    };
type TaskPart = "current" | "past";
export interface TaskFilter {
  readonly status: string | null;
  readonly kind: TaskKind | null;
  readonly initiator: string | null;
  readonly text: string;
}
interface TaskListPage {
  readonly entries: readonly TaskEntry[];
  readonly initiators: readonly string[] | null;
  readonly cursor: string | null;
}
const list = (value: unknown): readonly unknown[] => {
  if (!Array.isArray(value))
    throw new Error("任务列表返回的数据无效，请刷新后重试");
  return value;
};
/** Tasks and batches come apart and are cut from one order of time. */
function readTaskEntries(value: JsonRecord, part: TaskPart): TaskEntry[] {
  const tasks = list(value.tasks).map((item): TaskEntry => {
    const job = jobRecord(item),
      summary = parseTaskSummary(job.summary);
    return {
      type: "task",
      id: summary.job_id,
      at:
        part === "past"
          ? (summary.finished_at ?? summary.created_at)
          : summary.created_at,
      job,
      summary,
    };
  });
  const batches = list(value.batches).map((item): TaskEntry => {
    const row = parseTaskListBatch(item);
    return { type: "batch", id: row.batch.batch_id, at: row.at, row };
  });
  return [...tasks, ...batches].sort(
    (a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id),
  );
}

const PAGE = { current: 200, past: 40 } as const;
/**
 * One part of the list. `named` are the kinds whose name holds the searched
 * words: the service knows them by code only.
 */
export function useTaskList(
  part: TaskPart,
  filter: TaskFilter,
  named: readonly TaskKind[] = [],
) {
  const api = useApi();
  const text = filter.text.trim();
  return useInfiniteQuery({
    queryKey: ["tasks", "page", part, { ...filter, text }],
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam, signal }): Promise<TaskListPage> => {
      const query = new URLSearchParams({
        view: "page",
        status_group: part,
        limit: String(PAGE[part]),
        ...(filter.status ? { status: filter.status } : {}),
        ...(filter.kind ? { kind: filter.kind } : {}),
        ...(filter.initiator ? { initiator: filter.initiator } : {}),
        ...(text ? { q: text } : {}),
        ...(text && named.length ? { name_kind: named.join(",") } : {}),
        ...(pageParam ? { cursor: pageParam } : {}),
      });
      const value = await api.read(`/api/tasks?${query.toString()}`, signal);
      return {
        entries: readTaskEntries(value, part),
        initiators: Array.isArray(value.initiators)
          ? value.initiators.map(String)
          : null,
        cursor:
          typeof value.next_cursor === "string" ? value.next_cursor : null,
      };
    },
    getNextPageParam: (page) => page.cursor,
    refetchInterval: (query) =>
      pacedInterval(query, part === "current" ? 3000 : 15_000),
    enabled: api.kind === "workspace",
  });
}

/** What needs a person, for the list and the number beside 任务. */
export function useTaskAttention() {
  const api = useApi();
  return useQuery({
    queryKey: ["tasks", "attention"],
    queryFn: async ({ signal }) =>
      parseTaskAttention(await api.read("/api/task-attention", signal)),
    enabled: api.kind === "workspace" && api.workspace.readiness === "ready",
    refetchInterval: (query) => pacedInterval(query, 15_000),
  });
}
export async function ignoreAttention(
  api: ApiClient,
  request: { job_ids?: readonly string[]; batch_ids?: readonly string[] },
): Promise<void> {
  await api.request("/api/task-attention/ignore", request);
}

export interface TaskPageDetail extends TaskDetail {
  readonly summary: TaskSummary;
  readonly discovery_sources: readonly TaskDiscoverySource[];
}
/** `GET /api/tasks/:id?view=page`. */
function readTaskPage(value: JsonRecord): TaskPageDetail {
  const task = record(value.task, "task");
  return {
    ...parseTaskDetail(value),
    summary: parseTaskSummary(task.summary),
    discovery_sources: parseTaskDiscoverySources(task.discovery_sources ?? []),
  };
}
export const isUnderWay = (status: unknown) =>
  status === "queued" || status === "running";
export function useTaskPage(id: string) {
  const api = useApi();
  return useQuery({
    queryKey: ["tasks", "detail", id, "page"],
    queryFn: async ({ signal }) =>
      readTaskPage(
        await api.read(
          `/api/tasks/${encodeURIComponent(id)}?view=page`,
          signal,
        ),
      ),
    refetchInterval: (query) => {
      const status = query.state.data?.summary.status;
      return pacedInterval(
        query,
        isUnderWay(status) ? 2000 : status === "paused" ? 10_000 : false,
      );
    },
  });
}
/** What the list last said of a task: its page opens on it at once. */
export function listedSummary(
  queries: QueryClient,
  id: string,
): TaskSummary | undefined {
  for (const [, data] of queries.getQueriesData<{ pages: TaskListPage[] }>({
    queryKey: ["tasks", "page"],
  }))
    for (const page of data?.pages ?? [])
      for (const entry of page.entries)
        if (entry.type === "task" && entry.id === id) return entry.summary;
  return undefined;
}

/** “processing-…:0” as it is: the service reads the path without decoding it. */
const inPath = (target: string) =>
  encodeURIComponent(target).replaceAll("%3A", ":");
const PAPERS_PAGE = 50;
/** Which of a task's papers are listed: all, those without success, one source's. */
export type PaperFilter =
  | null
  | { readonly unsuccessful: true }
  | { readonly via: string };
/** The filter in the address: `papers=unsuccessful`, `papers=via:sci-hub`. */
const VIA = "via:";
export const readPaperFilter = (value: string | null): PaperFilter =>
  value === "unsuccessful"
    ? { unsuccessful: true }
    : value?.startsWith(VIA)
      ? { via: value.slice(VIA.length) }
      : null;
export const writePaperFilter = (filter: PaperFilter): string | null =>
  !filter ? null : "via" in filter ? `${VIA}${filter.via}` : "unsuccessful";
export function useTaskPapers(
  id: string,
  { filter, running }: { filter: PaperFilter; running: boolean },
) {
  const api = useApi();
  return useInfiniteQuery({
    queryKey: ["tasks", "detail", id, "papers", writePaperFilter(filter)],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      readPapers(api, id, {
        limit: PAPERS_PAGE,
        cursor: pageParam,
        filter,
        signal,
      }),
    getNextPageParam: (page) => page.next_cursor,
    refetchInterval: (query) => pacedInterval(query, running ? 3000 : false),
  });
}
async function readPapers(
  api: ApiClient,
  id: string,
  options: {
    limit: number;
    cursor: string | null;
    filter: PaperFilter;
    signal?: AbortSignal;
  },
): Promise<TaskPaperPage> {
  const query = new URLSearchParams({
    limit: String(options.limit),
    ...(!options.filter
      ? {}
      : "via" in options.filter
        ? { via: options.filter.via }
        : { unsuccessful: "1" }),
    ...(options.cursor ? { cursor: options.cursor } : {}),
  });
  return parseTaskPaperPage(
    await api.read(
      `/api/tasks/${encodeURIComponent(id)}/papers?${query.toString()}`,
      options.signal,
    ),
  );
}
/** Why papers of a task have no success, counted over at most this many. */
const CAUSES_READ = 200;
export function useTaskCauses(id: string, enabled: boolean) {
  const api = useApi();
  return useQuery({
    queryKey: ["tasks", "detail", id, "causes"],
    enabled,
    queryFn: async ({ signal }) => {
      const page = await readPapers(api, id, {
        limit: CAUSES_READ,
        cursor: null,
        filter: { unsuccessful: true },
        signal,
      });
      return { papers: page.items, more: page.next_cursor !== null };
    },
  }).data;
}
/**
 * The place a paper has in a task, for a link that knows only the paper
 * (`focusLiterature`); null when the task does not have it.
 */
export function useTargetOf(id: string, literature: string | null) {
  const api = useApi();
  return useQuery({
    queryKey: ["tasks", "detail", id, "target", literature],
    enabled: !!literature,
    staleTime: Infinity,
    queryFn: async ({ signal }) => {
      let cursor: string | null = null;
      // As many as a task may have: 10,000 papers.
      for (let page = 0; page < 50; page++) {
        const value: TaskPaperPage = await readPapers(api, id, {
          limit: 200,
          cursor,
          filter: null,
          signal,
        });
        const found = value.items.find((p) => p.literature_id === literature);
        if (found) return found.target_id;
        cursor = value.next_cursor;
        if (!cursor) break;
      }
      return null;
    },
  });
}
const processKey = (id: string, target: string | null) =>
  ["tasks", "detail", id, "process", target] as const;
export function useTaskProcess(
  id: string,
  target: string | null,
  running: boolean,
) {
  const api = useApi();
  const query = useQuery({
    queryKey: processKey(id, target),
    enabled: target !== null,
    queryFn: async ({ signal }) =>
      parseTaskPaperProcess(
        (
          await api.read(
            `/api/tasks/${encodeURIComponent(id)}/papers/${inPath(target!)}`,
            signal,
          )
        ).process,
      ),
    refetchInterval: (query) => pacedInterval(query, running ? 2000 : false),
  });
  // What was written as the paper ended is read once more.
  const { refetch } = query,
    ran = useRef(running);
  useEffect(() => {
    if (ran.current && !running) void refetch();
    ran.current = running;
  }, [refetch, running]);
  return query;
}

/** What the Agent saw before a step, kept for seven days (ADR 0090). */
const frameQuery = (api: ApiClient, url: string) => ({
  queryKey: ["tasks-frame", url],
  queryFn: async ({ signal }: { signal: AbortSignal }): Promise<Blob> => {
    const response = await api.fetch(url, { signal });
    if (!response.ok) await api.json(response);
    return response.blob();
  },
  staleTime: Infinity,
  retry: false,
});
export function useFrame(url: string | null) {
  const api = useApi();
  return useQuery({ ...frameQuery(api, url ?? ""), enabled: url !== null });
}
/** The pictures beside the one looked at, so that ← → shows them at once. */
export function useFramesAhead() {
  const api = useApi(),
    queries = useQueryClient();
  return (urls: readonly (string | null | undefined)[]) => {
    for (const url of urls)
      if (url) void queries.prefetchQuery(frameQuery(api, url));
  };
}

/**
 * The list with a task open beside it, at one of its papers when it is named
 * (`first`: the first of those listed); nothing of another's. `wide=1` is the
 * same with the picture large, on a page of its own (page specs “任务详情”).
 */
export const taskPlace = (
  id: string | null,
  paper: {
    readonly target?: string;
    readonly literature?: string;
    readonly unsuccessful?: boolean;
  } = {},
) => ({
  view: "task",
  literature: null,
  session: null,
  task: id,
  paper: paper.target ?? (paper.unsuccessful ? FIRST_PAPER : null),
  papers: writePaperFilter(paper.unsuccessful ? { unsuccessful: true } : null),
  focusLiterature: paper.literature ?? null,
  step: null,
  wide: null,
});
/** In place of a paper's own name: whichever is listed first. */
export const FIRST_PAPER = "first";
/** Its address, for a tab of its own; the list's filter stays with it. */
export const taskHref = (id: string) => addressOf(taskPlace(id)).search;
