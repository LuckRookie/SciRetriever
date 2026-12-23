import { useQuery } from "@tanstack/react-query";
import type { WorkbenchArticleSession } from "@sciretriever/contracts";
import { useApi } from "./query.js";
import { pacedInterval } from "./polling.js";
import { parseTaskDetail, taskLiteratureId } from "./tasks.js";
import { navigate } from "./url.js";
import { record, type JsonRecord } from "./wire.js";

/** The Browser as this service holds it, one read for every page that shows it. */
export function useBrowserView(enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: ["browser", "view"],
    queryFn: ({ signal }) => api.refreshView(signal),
    initialData: api.view ?? undefined,
    refetchInterval: (query) => pacedInterval(query, 5000),
    enabled: enabled && api.kind === "workspace",
  });
}
/** Phases without a picture: still waiting for the Browser, or done with it. */
const WITHOUT_PICTURE: readonly string[] = ["queued", "closing", "closed"];

/**
 * The papers of a running 获取 PDF task the Agent has open in the Browser
 * now (page specs “任务与 Agent 会话”). A session names its paper, not its
 * task, so it is matched with the task's targets, read only while there is
 * a session to match.
 */
export function useTaskBrowser(
  job: JsonRecord,
): readonly WorkbenchArticleSession[] {
  const api = useApi(),
    id = String(job.job_id);
  const fetching =
    job.status === "running" &&
    record(job.selector, "task selector").goal === "pdf";
  const open = (useBrowserView(fetching).data?.sessions ?? []).filter(
    (session) => !WITHOUT_PICTURE.includes(session.phase),
  );
  const task = useQuery({
    queryKey: ["tasks", "detail", id],
    queryFn: async ({ signal }) =>
      parseTaskDetail(
        await api.read(`/api/tasks/${encodeURIComponent(id)}`, signal),
      ),
    enabled: fetching && open.length > 0,
    // A task's papers are fixed when it is made.
    staleTime: Infinity,
  });
  if (!fetching || !open.length || !task.data) return [];
  const papers = new Set(
    task.data.targets.map((target) => taskLiteratureId(task.data.job, target)),
  );
  return open.filter((session) => papers.has(session.article_id));
}
/** The session's picture, with the way back to the task it was opened from. */
export const watchSession = (session: string, task: string) =>
  navigate(
    { view: "web", literature: null, article: null, session, task },
    { clearSource: true },
  );
