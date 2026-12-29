import { ContractValidationError } from "@sciretriever/contracts";
import type { TaskPageReads } from "../entry/task-page.js";

export interface TaskHttpOptions {
  list(
    limit?: number,
    cursor?: string,
    statusGroup?: "active" | "attention" | "ended",
  ): Promise<unknown>;
  read(taskId: string): Promise<unknown>;
  create(value: unknown): Promise<unknown>;
  start(
    taskId: string,
  ): Promise<{ readonly started: boolean; readonly task: unknown }>;
  control(
    taskId: string,
    action: "pause" | "cancel" | "resume" | "retry",
  ): Promise<unknown>;
  /** The reads of the task page; absent where only tasks themselves are served. */
  readonly page?: TaskPageReads;
}
/** What only the page asks a list with. */
const PAGE_KEYS = ["status", "kind", "initiator", "q", "name_kind"] as const;
/** What `GET /api/tasks` and the reads under a task may be asked with. */
export const TASK_QUERY_KEYS: ReadonlySet<string> = new Set([
  ...PAGE_KEYS,
  "cursor",
  "status_group",
  "view",
  "unsuccessful",
]);
export const isTaskPath = (pathname: string): boolean =>
  /^\/api\/(?:tasks|task-attention)(?:\/|$)/u.test(pathname);

interface Answer {
  readonly status: number;
  readonly body: unknown;
}
const missing: Answer = { status: 404, body: { code: "endpoint-not-found" } };
const isId = (value: string | undefined): value is string =>
  value !== undefined && /^[A-Za-z0-9._:-]{1,128}$/u.test(value);
const segments = (pathname: string) =>
  pathname.split("/").filter(Boolean).slice(1);

/**
 * `view=page` asks for what the pages show. Without it a list and a task are
 * what they are for Agents, whose tools read them here when a workbench runs.
 */
function isPageView(query: URLSearchParams): boolean {
  const view = query.get("view");
  if (view !== null && view !== "page") throw new ContractValidationError();
  return view === "page";
}
async function list(
  tasks: TaskHttpOptions,
  query: URLSearchParams,
): Promise<unknown> {
  if (tasks.page && isPageView(query)) return tasks.page.list(query);
  const limit = Number(query.get("limit") ?? "100"),
    group = query.get("status_group");
  if (
    PAGE_KEYS.some((key) => query.has(key)) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 1000 ||
    (group !== null && !["active", "attention", "ended"].includes(group))
  )
    throw new ContractValidationError();
  return tasks.list(
    limit,
    query.get("cursor") ?? undefined,
    (group ?? undefined) as "active" | "attention" | "ended" | undefined,
  );
}

/** The GET routes under `/api/tasks`, and `/api/task-attention`. */
export async function readTaskRoute(
  tasks: TaskHttpOptions,
  url: URL,
  signal: AbortSignal,
): Promise<Answer> {
  const [root, id, part, target, ...rest] = segments(url.pathname);
  const { page } = tasks;
  if (root === "task-attention")
    return page && id === undefined
      ? { status: 200, body: await page.attention(signal) }
      : missing;
  if (id === undefined)
    return { status: 200, body: await list(tasks, url.searchParams) };
  if (!isId(id) || rest.length) return missing;
  if (part === undefined) {
    const task = await tasks.read(id);
    return {
      status: 200,
      body: {
        task:
          page && isPageView(url.searchParams)
            ? { ...(task as object), ...(await page.head(id, task)) }
            : task,
      },
    };
  }
  if (part !== "papers" || !page) return missing;
  if (target === undefined)
    return { status: 200, body: await page.papers(id, url.searchParams) };
  return isId(target)
    ? { status: 200, body: { process: await page.paper(id, target) } }
    : missing;
}

/** The POST routes under `/api/tasks`, and `/api/task-attention/ignore`. */
export async function writeTaskRoute(
  tasks: TaskHttpOptions,
  pathname: string,
  value: unknown,
): Promise<Answer> {
  const parts = segments(pathname);
  if (parts[0] === "task-attention")
    return tasks.page && parts.length === 2 && parts[1] === "ignore"
      ? { status: 200, body: await tasks.page.ignore(value) }
      : missing;
  if (parts.length === 1)
    return { status: 201, body: { task: await tasks.create(value) } };
  const [, id, action] = parts;
  if (
    parts.length !== 3 ||
    !isId(id) ||
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length
  )
    throw new ContractValidationError();
  if (action === "start") return { status: 202, body: await tasks.start(id) };
  if (!["pause", "cancel", "resume", "retry"].includes(action!))
    throw new ContractValidationError();
  return {
    status: 200,
    body: {
      task: await tasks.control(
        id,
        action as "pause" | "cancel" | "resume" | "retry",
      ),
    },
  };
}
