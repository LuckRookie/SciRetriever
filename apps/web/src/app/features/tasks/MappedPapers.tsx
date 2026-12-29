import { useInfiniteQuery } from "@tanstack/react-query";
import {
  Button,
  ErrorNotice,
  RichTitle,
  Skeleton,
} from "../../components/index.js";
import { archiveQuery, rows } from "../../data/archive.js";
import { metadataTitleParts } from "../../data/library.js";
import { pacedInterval } from "../../data/polling.js";
import { useApi } from "../../data/query.js";
import { navigate } from "../../data/url.js";
import { record } from "../../data/wire.js";
import { errorMessage, processorMapStatus } from "../../strings.js";

/** The papers a synthesis reads, one after another. */
export function MappedPapers({
  id,
  target,
  running,
}: {
  id: string;
  target: string;
  running: boolean;
}) {
  const api = useApi();
  const query = useInfiniteQuery({
    queryKey: ["tasks", "detail", id, "mapped-papers", target],
    initialPageParam: 0,
    queryFn: async ({ pageParam, signal }) => {
      const response = await archiveQuery(
        api,
        "task-run",
        {
          job_id: id,
          target_id: target,
          member_offset: pageParam,
          member_limit: 20,
        },
        signal,
      );
      return response ? (rows(response)[0] ?? null) : null;
    },
    getNextPageParam: (page) =>
      typeof page?.next_member_offset === "number"
        ? page.next_member_offset
        : undefined,
    refetchInterval: (query) => pacedInterval(query, running ? 3000 : false),
  });
  return (
    <section aria-label="综合逐篇进度" className="task-run-mapped">
      <h3>逐篇读取</h3>
      {query.isPending ? <Skeleton rows={2} /> : null}
      {query.error ? <ErrorNotice message={errorMessage(query.error)} /> : null}
      {query.data?.pages
        .flatMap((p) => (p ? rows(p, "mapped_members") : []))
        .map((p) => {
          const result = p.result ? record(p.result, "result") : null;
          return (
            <article key={String(p.literature_id)} className="mapped-paper">
              <strong>
                <RichTitle parts={metadataTitleParts(p.title)} />
              </strong>
              <p>{processorMapStatus(String(p.status))}</p>
              <div className="form-actions">
                <Button
                  onPress={() =>
                    navigate(
                      {
                        view: "lib",
                        literature: String(p.literature_id),
                        reader: "doc",
                        task: id,
                      },
                      { clearSource: true },
                    )
                  }
                >
                  打开文献
                </Button>
                {result ? (
                  <Button
                    onPress={() =>
                      navigate(
                        {
                          view: "ext",
                          literature: null,
                          result: String(result.result_id),
                          resultHash: String(result.content_sha256),
                          focusLiterature: String(p.literature_id),
                        },
                        { clearSource: true },
                      )
                    }
                  >
                    打开单篇结果
                  </Button>
                ) : null}
              </div>
            </article>
          );
        })}
      {query.hasNextPage ? (
        <Button
          isPending={query.isFetchingNextPage}
          onPress={() => query.fetchNextPage().then(() => {})}
        >
          继续查看逐篇进度
        </Button>
      ) : null}
    </section>
  );
}
