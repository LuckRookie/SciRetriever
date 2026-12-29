import { useQueries, useQuery } from "@tanstack/react-query";
import type {
  WorkbenchArticleSession,
  WorkbenchView,
} from "@sciretriever/contracts";
import { useApi } from "./query.js";
import { pacedInterval } from "./polling.js";
import { parseTaskDetail, taskLiteratureId } from "./tasks.js";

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
/** The sessions with a page to look at now. */
function openSessions(
  view: WorkbenchView | undefined,
): readonly WorkbenchArticleSession[] {
  if (!view) return [];
  // An older workbench of one article reports no list.
  const sessions: readonly WorkbenchArticleSession[] =
    view.sessions ??
    (view.article_id &&
    !["finished", "failed", "cancelled"].includes(view.state)
      ? [
          {
            session_id: view.session_id,
            article_id: view.article_id,
            generation: 0,
            phase: "ready",
          },
        ]
      : []);
  return sessions.filter((session) => !WITHOUT_PICTURE.includes(session.phase));
}

/**
 * The papers of each running 获取 PDF task the Agent has open in the Browser
 * now (page specs “任务”), the one that waits for the page or a person first.
 * A session names its paper, not its task, so it is matched with the tasks'
 * targets, read only while there is a session to match.
 */
export function useTasksBrowser(
  tasks: readonly string[],
): ReadonlyMap<string, readonly WorkbenchArticleSession[]> {
  const api = useApi();
  const open = openSessions(useBrowserView(tasks.length > 0).data);
  const papers = useQueries({
    queries: tasks.map((task) => ({
      queryKey: ["tasks", "detail", task, "targets"],
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const { job, targets } = parseTaskDetail(
          await api.read(`/api/tasks/${encodeURIComponent(task)}`, signal),
        );
        return targets.map((target) => taskLiteratureId(job, target));
      },
      enabled: open.length > 0,
      // A task's papers are fixed when it is made.
      staleTime: Infinity,
    })),
  });
  return new Map(
    tasks.flatMap((task, index) => {
      const own = new Set(papers[index]?.data);
      const mine = open
        .filter((session) => own.has(session.article_id))
        .sort(
          (a, b) =>
            Number(b.phase === "waiting") - Number(a.phase === "waiting"),
        );
      return mine.length ? [[task, mine] as const] : [];
    }),
  );
}
