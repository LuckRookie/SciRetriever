import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { TaskPaper, TaskSummary } from "@sciretriever/contracts";
import { BackButton, ErrorNotice, Skeleton } from "../../components/index.js";
import { useTasksBrowser } from "../../data/task-browser.js";
import {
  isUnderWay,
  listedSummary,
  useTaskPage,
  useTaskPapers,
  useTargetOf,
  type TaskPageDetail,
} from "../../data/task-page.js";
import { navigate, useUrlState } from "../../data/url.js";
import { skippedText } from "../../data/process-text.js";
import { errorMessage } from "../../strings.js";
import { PaperList } from "./PaperList.js";
import { PaperView } from "./PaperView.js";
import { usePageKeys } from "./page-keys.js";
import { TaskHead } from "./TaskHead.js";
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

/** The paper shown: the address names it, else the one a link asked for, else the first. */
function useChosenPaper(id: string, papers: readonly TaskPaper[]) {
  const { parameters } = useUrlState();
  const named = parameters.get("paper"),
    literature = parameters.get("focusLiterature");
  const target = useTargetOf(id, named ? null : literature);
  const waiting = !named && !!literature && target.isPending;
  const first = waiting
    ? null
    : (named ?? target.data ?? papers[0]?.target_id ?? null);
  // Kept in the address: the order of the list changes while the task runs.
  useEffect(() => {
    if (first && !named)
      navigate({ paper: first, focusLiterature: null }, { replace: true });
  }, [first, named]);
  return first;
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
  const only = useUrlState().parameters.get("papers") === "unsuccessful";
  const query = useTaskPapers(id, { unsuccessful: only, running });
  const papers = [
    ...new Map(
      query.data?.pages.flatMap(({ items }) =>
        items.map((paper) => [paper.target_id, paper] as const),
      ),
    ).values(),
  ];
  const chosen = useChosenPaper(id, papers);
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
  const select = (target: string) =>
    navigate({ paper: target, focusLiterature: null }, { replace: true });
  const step = (by: 1 | -1) => {
    const next =
      papers[papers.findIndex((one) => one.target_id === chosen) + by];
    if (!next) return false;
    select(next.target_id);
    // The keys go on from the paper shown.
    document
      .querySelector<HTMLElement>(
        `[data-paper="${CSS.escape(next.target_id)}"]`,
      )
      ?.focus({ preventScroll: true });
    return true;
  };
  usePageKeys({
    ArrowUp: () => step(-1),
    ArrowDown: () => step(1),
    // The picture gives the box back first.
    Escape: () => (wide ? setWide(false) : back(), true),
  });
  const total = query.data?.pages[0]?.total ?? null,
    paper = papers.find((one) => one.target_id === chosen);
  // A task as a whole: a search, a scan, papers done in one sweep. A
  // synthesis names no paper of its own either, and tells those it reads.
  if (
    total !== null &&
    summary.kind !== "run-processor" &&
    papers.every((one) => one.literature_id === null)
  )
    return <WholeTask summary={summary} task={task} />;
  const single = total !== null ? total <= 1 : summary.subject.papers === 1;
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
