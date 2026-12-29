import { Fragment } from "react";
import { useQuery } from "@tanstack/react-query";
import { RichTitle } from "../../components/index.js";
import { archiveQuery, rows } from "../../data/archive.js";
import { activeLive, liveShort, type LiveStep } from "../../data/live-steps.js";
import { pacedInterval } from "../../data/polling.js";
import { usageText } from "../../data/process-text.js";
import { useApi } from "../../data/query.js";
import { record } from "../../data/wire.js";

/** The task's run as a whole: what it is at, and the models' use so far. */
function useRun(id: string, enabled: boolean, running: boolean) {
  const api = useApi();
  return useQuery({
    queryKey: ["tasks", "detail", id, "run"],
    queryFn: async ({ signal }) => {
      const run = await archiveQuery(
        api,
        "task-run",
        { job_id: id, offset: 0, limit: 1 },
        signal,
      );
      return run ? record(run, "task run") : null;
    },
    enabled,
    refetchInterval: (query) => pacedInterval(query, running ? 3000 : false),
  }).data;
}
/** What a running task is at, for the whole of it (`task-run`’s `active`). */
function useActive(id: string, enabled: boolean) {
  const active = useRun(id, enabled, true)?.active;
  return active ? record(active, "active") : null;
}
/** What the whole task used of the models, in words; empty for nothing. */
export function useTaskUsage(id: string, running: boolean): string {
  const usage = useRun(id, true, running)?.usage;
  if (!usage) return "";
  const { calls, input_tokens, output_tokens } = record(usage, "usage");
  const tokens = (value: unknown) => (typeof value === "number" ? value : null);
  return usageText(
    {
      calls: Number(calls) || 0,
      input_tokens: tokens(input_tokens),
      output_tokens: tokens(output_tokens),
    },
    running,
  );
}
/** The steps a task over one paper is on. */
export function useRunNow(id: string, enabled: boolean): LiveStep[] {
  const active = useActive(id, enabled);
  const first = enabled && active ? rows(active)[0] : undefined;
  return first ? activeLive(first).lives : [];
}

/**
 * “正在：《标题》 校对 5 / 18 页 · 《标题》 翻译、对应译文 · 等 2 篇” for a task over many
 * papers: at most three, whichever page of the papers is loaded.
 */
export function PapersNow({ id }: { id: string }) {
  const active = useActive(id, true);
  const named = active ? rows(active).slice(0, 3).map(activeLive) : [];
  if (!active || !named.length) return null;
  const rest = Number(active.count) - named.length;
  return (
    <p className="task-doing">
      正在：
      {named.map(({ title, lives }, i) => (
        <Fragment key={i}>
          {i ? " · " : null}《<RichTitle parts={title} />》{" "}
          {lives.map(liveShort).join("、")}
        </Fragment>
      ))}
      {rest > 0 ? ` · 等 ${rest.toLocaleString()} 篇` : null}
    </p>
  );
}
