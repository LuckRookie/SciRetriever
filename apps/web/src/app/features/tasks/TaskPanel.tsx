import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import type { TaskSummary } from "@sciretriever/contracts";
import {
  BackButton,
  Button,
  ErrorNotice,
  Icon,
  IconButton,
  Skeleton,
} from "../../components/index.js";
import { navigate } from "../../data/url.js";
import { errorMessage } from "../../strings.js";
import { closeTask, inList, rememberList } from "./list-place.js";
import { usePageKeys } from "./page-keys.js";
import {
  usePanelPlace,
  rememberPanel,
  showStep,
  stepHead,
} from "./panel-place.js";
import { PaperList } from "./PaperList.js";
import { TaskHead, TaskProblem } from "./TaskHead.js";
import { TaskFacts, TaskSources } from "./TaskSources.js";
import { usePaper } from "./use-paper.js";
import { useTask, type OpenedTask } from "./use-task.js";
import { WholeTask } from "./WholeTask.js";

/**
 * A task beside the list (page specs “任务详情”; Owner 2026-12-29:
 * “直接在侧边栏展开信息也是最好的方式”): how it went, which way brought in how
 * much, and its papers, each unfolding in place. The list stays in reach;
 * where there is no room for both the panel lies over it.
 */
export function TaskPanel({ id, covers }: { id: string; covers: boolean }) {
  const panel = useRef<HTMLElement>(null);
  const opened = useTask(id, { always: false }),
    { task, summary, walk } = opened;
  const close = () => closeTask(id);
  usePageKeys({
    Escape: () => (close(), true),
    // In the list the arrows go from task to task.
    ArrowUp: () =>
      !inList() && (stepHead(-1) || (!!walk.chosen && walk.step(-1))),
    ArrowDown: () =>
      !inList() && (stepHead(1) || (!!walk.chosen && walk.step(1))),
  });
  useEffect(() => {
    // Under the panel the list cannot have the focus.
    if (covers) panel.current?.focus({ preventScroll: true });
  }, [covers]);
  return (
    <aside
      ref={panel}
      tabIndex={-1}
      className="task-panel"
      data-covers={covers || undefined}
      role="region"
      aria-label="任务详情"
    >
      {covers ? (
        <div className="task-panel-back">
          <BackButton onPress={close}>任务</BackButton>
        </div>
      ) : (
        <IconButton
          className="task-panel-close"
          aria-label="关闭任务详情"
          variant="text"
          icon={<Icon name="close" />}
          onPress={close}
        />
      )}
      {summary ? <TaskHead summary={summary} task={task} beside /> : null}
      <TaskProblem opened={opened} />
      {summary ? (
        <Contents opened={opened} summary={summary} panel={panel} />
      ) : null}
    </aside>
  );
}

function Contents({
  opened,
  summary,
  panel,
}: {
  opened: OpenedTask;
  summary: TaskSummary;
  panel: RefObject<HTMLElement | null>;
}) {
  const { task, walk, whole, single } = opened,
    { query, chosen, papers } = walk;
  const hold = usePanelPlace(panel, {
    task: summary.job_id,
    chosen,
    there: papers.some(({ target_id }) => target_id === chosen),
    live: !!opened.shown.session && !single,
  });
  const paper = chosen && !whole && (
    <PaperHere key={chosen} opened={opened} summary={summary} panel={panel} />
  );
  return (
    <>
      {task ? (
        <TaskSources
          summary={summary}
          task={task}
          filter={walk.filter}
          onNarrow={single || whole ? null : walk.narrow}
        />
      ) : summary.kind === "acquire-pdf" && !opened.detail.error ? (
        <Skeleton label="正在读取来源" rows={4} />
      ) : null}
      {whole || (single && summary.kind !== "acquire-pdf") ? null : (
        <TaskFacts summary={summary} query={query} />
      )}
      <WholeTask summary={summary} task={task} beside={!whole} />
      {whole ? null : query.error && !query.data ? (
        <ErrorNotice
          message={errorMessage(query.error)}
          onRetry={async () => {
            await query.refetch();
          }}
        />
      ) : single ? (
        paper || <Skeleton label="正在读取过程" rows={6} />
      ) : (
        <PaperList
          walk={walk}
          kind={summary.kind}
          watched={opened.watched}
          unfolded={paper}
          onPress={hold}
        />
      )}
    </>
  );
}

/** A paper unfolded in the panel: the picture over the steps, and stays there. */
function PaperHere({
  opened: { shown, single },
  summary,
  panel,
}: {
  opened: OpenedTask;
  summary: TaskSummary;
  panel: RefObject<HTMLElement | null>;
}) {
  const id = summary.job_id;
  const { picture, live, processNode, walk, asked } = usePaper({
    task: id,
    summary,
    single,
    ...shown,
    follow: false,
    tools: (
      <Button
        variant="text"
        size="compact"
        className="picture-zoom"
        onPress={() => {
          rememberList();
          rememberPanel(id, panel.current);
          navigate({ wide: "1", paper: shown.target });
        }}
      >
        放大
      </Button>
    ),
  });
  // From the list too, which has no use for them: the focus is still there
  // when a task was just opened from its row.
  usePageKeys({ ArrowLeft: () => walk(-1), ArrowRight: () => walk(1) });
  useLayoutEffect(() => showStep(panel.current, asked), [panel, asked]);
  const seen = picture ? (
    <section className="task-picture" aria-label="画面">
      {picture}
    </section>
  ) : null;
  return (
    <div className="paper-open">
      {/* The live one stays the same while the process is read again. */}
      {live ? seen : null}
      {processNode(live ? null : seen)}
    </div>
  );
}
