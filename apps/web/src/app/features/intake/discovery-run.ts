import type { QueryClient } from "@tanstack/react-query";
import type { SourceDirectory } from "@sciretriever/contracts";
import type { ConfirmOptions } from "../../components/index.js";
import type { ApiClient } from "../../data/api.js";
import { progress } from "../../data/progress.js";
import { trackTask } from "../../data/progress-tasks.js";
import { navigate } from "../../data/url.js";

/**
 * A discovery run (page specs “添加文献 · 按主题查找”), wherever it is asked
 * for: that form, or the library's 找 ball with a topic written into it. The
 * service answers with its task at once (`POST /api/discovery` →
 * `{job_id}`); the task is followed in “进行中” and gives its id, or null.
 */
export function runDiscovery(
  api: ApiClient,
  queries: QueryClient,
  name: string,
  request: Record<string, unknown>,
): Promise<string | null> {
  return trackTask(
    { title: name, stage: "排队中", kind: "discovery" },
    async () => {
      const response = await api.request("/api/discovery", request);
      return typeof response.job_id === "string" ? response.job_id : null;
    },
    {
      ending: () => {
        void queries.invalidateQueries({ queryKey: ["library"] });
        return {
          result: "已完成，结果见“以前的查找”",
          actions: [
            {
              label: "查看",
              run: () =>
                navigate(
                  {
                    view: "disc",
                    session: null,
                    literature: null,
                    way: "topic",
                  },
                  { clearSource: true },
                ),
            },
          ],
        };
      },
      store: progress,
    },
  );
}

/**
 * The sources a discovery run will ask, by name (page specs “入库”): those in
 * use for topic search, or for citations. Without a bound runtime the saved,
 * ready selection is the best answer, as in the source directory.
 */
export function discoverySources(
  directory: SourceDirectory,
  mode: "topic" | "cite",
): string[] {
  const bound = directory.runtime !== null;
  return directory.rows
    .filter((row) => {
      const cell =
        mode === "cite" ? row.uses.reference_query : row.uses.topic_search;
      return (
        cell.state === "active" ||
        (!bound &&
          cell.state === "available" &&
          cell.pending_selected &&
          cell.ready)
      );
    })
    .map((row) => row.name);
}

/** A topic run's name in “进行中”. */
export const topicRunName = (query: string) => `主题发现 · “${query.trim()}”`;

/**
 * What a run asks before it starts: its scope and, by name, the sources it
 * will ask (page specs “入库”).
 */
export function discoveryConfirm(
  mode: "topic" | "cite",
  scope: string,
  sources: readonly string[] | null,
): ConfirmOptions {
  return {
    title: "确认发现文献",
    description: "新找到的文献存入文献池，供搜索选取，不自动下载 PDF。",
    scope,
    // Known to be none: no service is named (the caller says why it cannot start).
    ...(sources?.length === 0
      ? {}
      : {
          service: sources?.length ? sources.join("、") : "已配置的文献来源",
        }),
    confirmLabel: mode === "cite" ? "开始扩展" : "开始查找",
  };
}
