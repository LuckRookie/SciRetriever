import { useEffect, useLayoutEffect, useState } from "react";
import type { TaskSummary } from "@sciretriever/contracts";
import {
  BackButton,
  Button,
  ErrorNotice,
  Skeleton,
} from "../../components/index.js";
import { navigate } from "../../data/url.js";
import { errorMessage } from "../../strings.js";
import { PaperList } from "./PaperList.js";
import { usePageKeys } from "./page-keys.js";
import { TaskHead, TaskProblem } from "./TaskHead.js";
import { TaskSources } from "./TaskSources.js";
import { usePaper } from "./use-paper.js";
import { useTask, type OpenedTask } from "./use-task.js";
import { WholeTask } from "./WholeTask.js";

/** The list with the task beside it as it was, at the paper looked at last. */
const back = () => navigate({ wide: null });

/**
 * A task on a page of its own, for a large picture (page specs “任务详情 ·
 * 大画面”): its papers, what was done for the chosen one and what the Agent
 * saw, three columns. Opened by “放大” in the panel beside the list.
 */
export function TaskWidePage({ id }: { id: string }) {
  const opened = useTask(id, { always: true }),
    { task, summary, walk } = opened;
  const [alone, setAlone] = useState(false);
  useLayoutEffect(() => {
    document.querySelector(".workspace-content")?.scrollTo({ top: 0 });
  }, []);
  usePageKeys({
    ArrowUp: () => walk.step(-1),
    ArrowDown: () => walk.step(1),
    // The picture gives the box back first.
    Escape: () => (alone ? setAlone(false) : back(), true),
  });
  return (
    <section className="task-page task-page-detail">
      <BackButton onPress={back}>任务</BackButton>
      {summary ? <TaskHead summary={summary} task={task} /> : null}
      <TaskProblem opened={opened} />
      {!summary ? null : opened.whole ? (
        <div className="task-page-whole">
          {task ? (
            <TaskSources
              summary={summary}
              task={task}
              filter={null}
              onNarrow={null}
            />
          ) : null}
          <WholeTask summary={summary} task={task} />
        </div>
      ) : (
        <>
          <div
            className="task-box"
            data-kind={summary.kind === "acquire-pdf" ? "pdf" : "steps"}
            data-single={opened.single || undefined}
            data-picture-only={alone || undefined}
          >
            {opened.single ? null : (
              <PaperList
                walk={walk}
                kind={summary.kind}
                watched={opened.watched}
              />
            )}
            {walk.query.error && !walk.query.data ? (
              <ErrorNotice
                message={errorMessage(walk.query.error)}
                onRetry={async () => {
                  await walk.query.refetch();
                }}
              />
            ) : (
              <WidePaper
                key={walk.chosen}
                opened={opened}
                summary={summary}
                alone={alone}
                onAlone={setAlone}
              />
            )}
          </div>
          <WholeTask summary={summary} task={task} beside />
        </>
      )}
    </section>
  );
}

function WidePaper({
  opened: { shown, single },
  summary,
  alone,
  onAlone,
}: {
  opened: OpenedTask;
  summary: TaskSummary;
  /** The picture has the whole box. */
  alone: boolean;
  onAlone: (alone: boolean) => void;
}) {
  const { picture, processNode, walk, settled, known } = usePaper({
    task: summary.job_id,
    summary,
    single,
    ...shown,
    follow: true,
    tools: (
      <Button
        variant="text"
        size="compact"
        className="picture-zoom"
        onPress={() => onAlone(!alone)}
      >
        {alone ? "还原" : "只看画面"}
      </Button>
    ),
  });
  usePageKeys({
    ArrowLeft: () => walk(-1),
    ArrowRight: () => walk(1),
  });
  // A paper without a picture has nothing to show alone.
  const without = !picture && settled;
  useEffect(() => {
    if (alone && without) onAlone(false);
  }, [onAlone, alone, without]);
  return (
    <>
      <section
        className="task-process"
        aria-label="过程"
        data-alone={picture || !known ? undefined : ""}
      >
        {processNode()}
      </section>
      {picture || (alone && !without) ? (
        <section className="task-picture" aria-label="画面">
          {picture ?? <Skeleton label="正在读取过程" rows={6} />}
        </section>
      ) : null}
    </>
  );
}
