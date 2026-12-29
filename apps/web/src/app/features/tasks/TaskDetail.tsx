import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { TaskSummary } from "@sciretriever/contracts";
import { BackButton, ErrorNotice, Skeleton } from "../../components/index.js";
import { useTasksBrowser } from "../../data/task-browser.js";
import {
  isUnderWay,
  listedSummary,
  useTaskPage,
  type TaskPageDetail,
} from "../../data/task-page.js";
import { navigate } from "../../data/url.js";
import { skippedText } from "../../data/process-text.js";
import { errorMessage } from "../../strings.js";
import { PaperList } from "./PaperList.js";
import { PaperView } from "./PaperView.js";
import { usePageKeys } from "./page-keys.js";
import { TaskHead } from "./TaskHead.js";
import { useWalk } from "./use-walk.js";
import { WholeTask } from "./WholeTask.js";

const back = () =>
  navigate({ task: null, paper: null, papers: null, focusLiterature: null });

/**
 * A task on a page of its own (page specs “任务详情”): how it went, its
 * papers, and for the chosen one what was done and what the Agent saw.
 */
export function TaskDetailPage({ id }: { id: string }) {
  const queries = useQueryClient();
  const detail = useTaskPage(id),
    task = detail.data;
  const summary = task?.summary ?? listedSummary(queries, id);
  useLayoutEffect(() => {
    document.querySelector(".workspace-content")?.scrollTo({ top: 0 });
  }, []);
  return (
    <section className="task-page task-page-detail">
      <BackButton onPress={back}>任务</BackButton>
      {summary ? <TaskHead summary={summary} task={task} /> : null}
      {detail.error ? (
        <ErrorNotice
          message={errorMessage(detail.error)}
          retained={task ? "上次读取的任务详情仍然保留。" : ""}
          onRetry={async () => {
            await detail.refetch();
          }}
        />
      ) : null}
      {summary ? (
        <TaskBody id={id} summary={summary} task={task} />
      ) : detail.isPending ? (
        <Skeleton label="正在读取任务" rows={6} />
      ) : null}
    </section>
  );
}

function TaskBody({
  id,
  summary,
  task,
}: {
  id: string;
  summary: TaskSummary;
  task: TaskPageDetail | undefined;
}) {
  const queries = useQueryClient();
  const running = isUnderWay(summary.status);
  const { only, query, papers, chosen, paper, select, step } = useWalk(
    id,
    running,
  );
  const [wide, setWide] = useState(false);
  const sessions =
    useTasksBrowser(running && summary.kind === "acquire-pdf" ? [id] : []).get(
      id,
    ) ?? [];
  // What was read while it ran is read once more when it has ended.
  const ran = useRef(running);
  useEffect(() => {
    if (ran.current && !running)
      void queries.invalidateQueries({ queryKey: ["tasks"] });
    ran.current = running;
  }, [queries, running]);
  usePageKeys({
    ArrowUp: () => step(-1),
    ArrowDown: () => step(1),
    // The picture gives the box back first.
    Escape: () => (wide ? setWide(false) : back(), true),
  });
  const total = query.data?.pages[0]?.total ?? null;
  // A task as a whole: a search, a scan, papers done in one sweep. A
  // synthesis names no paper of its own either, and tells those it reads.
  if (
    total !== null &&
    summary.kind !== "run-processor" &&
    // The filter may leave none of the papers there are.
    (papers.length || !total) &&
    papers.every((one) => one.literature_id === null)
  )
    return <WholeTask summary={summary} task={task} />;
  const single =
    total !== null
      ? total <= 1 && papers.length === total
      : summary.subject.papers === 1;
  const session =
    sessions.find((one) => one.article_id === paper?.literature_id) ?? null;
  return (
    <>
      <div
        className="task-box"
        data-kind={summary.kind === "acquire-pdf" ? "pdf" : "steps"}
        data-single={single || undefined}
        data-wide={wide || undefined}
      >
        {single ? null : (
          <PaperList
            query={query}
            papers={papers}
            kind={summary.kind}
            selected={chosen}
            watched={new Set(sessions.map((one) => one.article_id))}
            only={only}
            onOnly={(value) =>
              navigate(
                { papers: value ? "unsuccessful" : null, paper: null },
                { replace: true },
              )
            }
            onSelect={select}
          />
        )}
        {query.error && !query.data ? (
          <ErrorNotice
            message={errorMessage(query.error)}
            onRetry={async () => {
              await query.refetch();
            }}
          />
        ) : (
          <PaperView
            key={chosen}
            task={id}
            target={chosen}
            summary={summary}
            session={session}
            running={running && paper?.state !== "done"}
            single={single}
            skipped={skippedText(task, chosen)}
            wide={wide}
            onWide={setWide}
          />
        )}
      </div>
      <WholeTask summary={summary} task={task} beside />
    </>
  );
}
