import { useInfiniteQuery, useQueries } from "@tanstack/react-query";
import {
  Badge,
  Button,
  EmptyState,
  ErrorNotice,
  Skeleton,
} from "../../components/index.js";
import { archiveQuery, rows } from "../../data/archive.js";
import {
  readProcessorResult,
  resultReference,
} from "../../data/processor-results.js";
import { useApi } from "../../data/query.js";
import { record } from "../../data/wire.js";
import { navigate } from "../../data/url.js";
import { useShell } from "../../shell/context.js";
import { processorName, errorMessage } from "../../strings.js";
import { resultAddress, resultTime, summaryAngle } from "./result-rows.js";
export function PaperResults({ id }: { id: string }) {
  const api = useApi(),
    shell = useShell();
  const list = useInfiniteQuery({
    queryKey: ["processors", "paper-results", id],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      archiveQuery(
        api,
        "literature-results",
        { literature_id: id, offset: pageParam, limit: 30 },
        signal,
      ).then((v) => record(v, "paper results")),
    getNextPageParam: (p) =>
      typeof p.next_offset === "number" ? p.next_offset : undefined,
  });
  const shown = (list.data?.pages ?? [])
    .flatMap((p) => rows(p))
    .sort(
      (a, b) =>
        Number(b.processor_id === "summary") -
        Number(a.processor_id === "summary"),
    );
  const summaries = shown.filter((r) => r.processor_id === "summary");
  // A summary's angle is in its stored spec; a stored result never changes.
  const angles = useQueries({
    queries: summaries.map((r) => ({
      queryKey: ["processors", "summary-angle", r.result_id, r.content_sha256],
      staleTime: Infinity,
      queryFn: async ({ signal }: { signal: AbortSignal }) =>
        summaryAngle(
          (await readProcessorResult(api, resultReference(r), signal)).result
            .invocation.spec,
        ),
    })),
  });
  // The default summary view shows the newest one: opening that row without
  // an address keeps the place read in it (the position follows the address).
  const newest = summaries.reduce<(typeof summaries)[number] | null>(
    (a, b) => (!a || String(b.created_at) > String(a.created_at) ? b : a),
    null,
  );
  const angle = new Map(
    summaries.map((r, index) => [r.result_id, angles[index]?.data ?? null]),
  );
  const times = shown.map((r) => r.created_at);
  return (
    <section aria-label="文献参与的全部结果" className="paper-results">
      <h2>结果</h2>
      {list.isPending ? <Skeleton /> : null}
      {list.error ? <ErrorNotice message={errorMessage(list.error)} /> : null}
      {list.data && rows(list.data.pages[0]).length ? (
        <ul className="paper-result-list">
          {shown.map((r) => (
            <li key={String(r.result_id)} className="paper-result">
              <div>
                <h3>
                  {processorName(String(r.processor_id))}
                  {angle.get(r.result_id) ? ` · ${angle.get(r.result_id)}` : ""}
                  {r.freshness === "stale" ? <Badge status="stale" /> : null}
                </h3>
                <p>
                  {resultTime(r.created_at, times)} ·{" "}
                  {Number(r.complete) ? "完整" : "部分完成"} ·{" "}
                  {Number(r.literature_count) > 1
                    ? `${r.literature_count} 篇共同参与`
                    : "单篇"}
                </p>
              </div>
              {r.processor_id === "summary" ? (
                <Button
                  // This row's summary, not the latest (reading-experience 1.3 “加工结果”).
                  onPress={() =>
                    shell.openPaper(
                      id,
                      "know",
                      r === newest
                        ? undefined
                        : resultAddress(resultReference(r)),
                    )
                  }
                >
                  阅读总结
                </Button>
              ) : null}
              <Button
                variant="text"
                onPress={() =>
                  navigate(
                    {
                      view: "ext",
                      literature: null,
                      ...resultAddress(resultReference(r)),
                      focusLiterature: id,
                      results: "all",
                    },
                    { clearSource: true },
                  )
                }
              >
                结果详情
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {list.data && !rows(list.data.pages[0]).length ? (
        <EmptyState
          title="本文献尚无算子结果"
          description="总结、提取、标注和综合完成后，结果将显示在此处。"
        />
      ) : null}
      {list.hasNextPage ? (
        <Button
          isPending={list.isFetchingNextPage}
          onPress={() => list.fetchNextPage().then(() => {})}
        >
          继续查看结果
        </Button>
      ) : null}
    </section>
  );
}
