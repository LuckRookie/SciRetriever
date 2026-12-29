import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { skippedText } from "../../data/process-text.js";
import { useTasksBrowser } from "../../data/task-browser.js";
import {
  isUnderWay,
  listedSummary,
  useTaskPage,
} from "../../data/task-page.js";
import { useWalk } from "./use-walk.js";

/**
 * A task as both its places show it, beside the list and on the wide page:
 * its detail, its papers with the chosen one, and the browser open for that.
 */
export function useTask(id: string, options: { always: boolean }) {
  const queries = useQueryClient();
  const detail = useTaskPage(id),
    task = detail.data,
    // What the list said of it, until its own is read.
    summary = task?.summary ?? listedSummary(queries, id);
  const running = !!summary && isUnderWay(summary.status);
  const walk = useWalk(id, running, options),
    { papers, paper, chosen, total } = walk;
  const sessions =
    useTasksBrowser(running && summary.kind === "acquire-pdf" ? [id] : []).get(
      id,
    ) ?? [];
  // What was read while it ran is read once more when it has ended.
  const ran = useRef(running);
  useEffect(() => {
    if (ran.current && !running && summary)
      void queries.invalidateQueries({ queryKey: ["tasks"] });
    ran.current = running;
  }, [queries, running, summary]);
  return {
    ...{ detail, task, summary, walk },
    watched: new Set(sessions.map((one) => one.article_id)),
    /**
     * Of a task as a whole there is nothing by paper: a search, a scan, papers
     * done in one sweep. A synthesis names no paper of its own either, and
     * tells those it reads.
     */
    whole:
      total !== null &&
      summary?.kind !== "run-processor" &&
      // The filter may leave none of the papers there are.
      (papers.length > 0 || !total) &&
      papers.every((one) => one.literature_id === null),
    /** Its only paper; told by the head, without a list of one. */
    single: total === null ? summary?.subject.papers === 1 : walk.single,
    /** For `usePaper`, of the chosen one. */
    shown: {
      target: chosen,
      session:
        sessions.find((one) => one.article_id === paper?.literature_id) ?? null,
      running: running && paper?.state !== "done",
      skipped: skippedText(task, chosen),
    },
  };
}
export type OpenedTask = ReturnType<typeof useTask>;
