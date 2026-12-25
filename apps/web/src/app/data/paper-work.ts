import { useQuery, useQueryClient } from "@tanstack/react-query";
import { archiveQuery, rows } from "./archive.js";
import { pacedInterval } from "./polling.js";
import { useProgressOf, type ProgressItem } from "./progress.js";
import { useApi } from "./query.js";
import { parseTaskDetail } from "./tasks.js";

/** Where one paper stands in a task over several. */
interface Place {
  /** Its target, by which it is read alone from then on; null: not found. */
  readonly target: string | null;
  /** The task has nothing left to do on it. */
  readonly settled: boolean;
}
const SETTLED = new Set(["completed", "failed", "skipped"]);

/**
 * The running item of this kind while it still has work on this paper: a
 * task over several papers is done with one long before it ends. Null once
 * it is, so what the paper offers does not wait for the others.
 */
export function usePaperWork(
  literatureId: string,
  kind: string,
): ProgressItem | null {
  const api = useApi(),
    queries = useQueryClient(),
    item = useProgressOf(literatureId, kind);
  const task = item && item.literatureIds.length > 1 ? item.taskId : null;
  const queryKey = ["tasks", "paper", task, literatureId];
  const place = useQuery({
    queryKey,
    enabled: !!task,
    retry: false,
    queryFn: async ({ signal }): Promise<Place> => {
      const target = queries.getQueryData<Place>(queryKey)?.target;
      if (target) {
        const run = await archiveQuery(
          api,
          "task-run",
          { job_id: task, target_id: target },
          signal,
        );
        const at = rows(run)[0];
        return { target, settled: !at || SETTLED.has(String(at.status)) };
      }
      const { job, targets } = parseTaskDetail(
        await api.read(`/api/tasks/${encodeURIComponent(task!)}`, signal),
      );
      const own = targets.find((t) => t.literature_id === literatureId);
      return own
        ? {
            target: String(own.target_id),
            settled: SETTLED.has(String(own.stage)),
          }
        : // One that runs has all its papers: this one needed nothing.
          { target: null, settled: job.status === "running" };
    },
    refetchInterval: (query) =>
      pacedInterval(query, query.state.data?.settled ? false : 3000),
  });
  return task && place.data?.settled ? null : item;
}
