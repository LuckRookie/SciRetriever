import { Fragment } from "react";
import { useQuery } from "@tanstack/react-query";
import { RichTitle } from "../../components/index.js";
import { archiveQuery, rows } from "../../data/archive.js";
import { activeLive, liveShort, type LiveStep } from "../../data/live-steps.js";
import { pacedInterval } from "../../data/polling.js";
import { useApi } from "../../data/query.js";
import { record } from "../../data/wire.js";

/** What a running task is at, for the whole of it (`task-run`’s `active`). */
function useActive(id: string, enabled: boolean) {
  const api = useApi();
  return useQuery({
    queryKey: ["tasks", "detail", id, "active"],
    queryFn: async ({ signal }) => {
      const run = await archiveQuery(
        api,
        "task-run",
        { job_id: id, offset: 0, limit: 1 },
        signal,
      );
      const active = run ? record(run, "task run").active : null;
      return active ? record(active, "active") : null;
    },
    enabled,
    refetchInterval: (query) => pacedInterval(query, 3000),
  }).data;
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
