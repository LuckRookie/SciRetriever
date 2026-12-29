import { useEffect, useMemo, useState } from "react";
import type {
  TaskSummary,
  WorkbenchArticleSession,
} from "@sciretriever/contracts";
import { Button, ErrorNotice, Skeleton } from "../../components/index.js";
import { useBrowserView } from "../../data/task-browser.js";
import { useFramesAhead, useTaskProcess } from "../../data/task-page.js";
import { navigationAllowed } from "../../data/url.js";
import { errorMessage } from "../../strings.js";
import { wordActions } from "../browser/action-text.js";
import { LiveBrowser } from "../browser/LiveBrowser.js";
import { PaperProcess, stepKey } from "./PaperProcess.js";
import { StepPicture } from "./StepPicture.js";
import { usePageKeys } from "./page-keys.js";

/**
 * One paper of a task: what was done for it, and what the Agent saw. Read on
 * its own, so that the page shows before it (page specs “任务详情”).
 */
export function PaperView({
  task,
  target,
  summary,
  session,
  running,
  single,
  skipped,
  wide,
  onWide,
}: {
  task: string;
  target: string | null;
  summary: TaskSummary;
  /** The browser the Agent has open for this paper now. */
  session: WorkbenchArticleSession | null;
  running: boolean;
  single: boolean;
  skipped: string;
  /** The picture has the whole box. */
  wide: boolean;
  onWide: (wide: boolean) => void;
}) {
  const query = useTaskProcess(task, target, running);
  const view = useBrowserView(!!session).data;
  const [chosen, setChosen] = useState<string | null>(null);
  const process = query.data;
  const steps = useMemo(
    () => wordActions(process?.browser.steps ?? [], (step) => step.action),
    [process],
  );
  const live = !!session && !!view && chosen === null;
  // Left alone, it shows the last thing the Agent saw, or the page as it is.
  const shown =
    steps.find((step) => stepKey(step) === chosen) ??
    [...steps].reverse().find(({ source }) => source.frame_url) ??
    steps.at(-1);
  const selected = live
    ? steps.length
      ? stepKey(steps.at(-1)!)
      : null
    : shown
      ? stepKey(shown)
      : null;
  /** Leaving the page as it is now gives it back to the Agent first. */
  const show = (key: string | null) => {
    if (!live) return setChosen(key);
    void navigationAllowed().then((ok) => {
      if (ok) setChosen(key);
    });
  };
  const ahead = useFramesAhead();
  const move = (by: 1 | -1) => {
    const at = steps.findIndex((step) => stepKey(step) === selected),
      next = steps[at + by];
    // Past the last step of an open browser is the page as it is now.
    if (!next) return by === 1 && !!session && (setChosen(null), true);
    show(stepKey(next));
    ahead([steps[at + 2 * by]?.source.frame_url]);
    return true;
  };
  usePageKeys({
    ArrowLeft: () => steps.length > 0 && move(-1),
    ArrowRight: () => steps.length > 0 && move(1),
  });
  const zoom = (
    <Button
      variant="text"
      size="compact"
      className="picture-zoom"
      onPress={() => onWide(!wide)}
    >
      {wide ? "还原" : "放大"}
    </Button>
  );
  const picture = live ? (
    <LiveBrowser
      key={session.session_id}
      session={session}
      view={view}
      tools={zoom}
    />
  ) : shown ? (
    <StepPicture
      step={shown}
      foot={
        <>
          <p className="browser-control-note">
            点过程中的任一步
            <span className="picture-keys">，或用 ← → 逐步</span>回看
          </p>
          {session ? (
            <Button
              variant="text"
              size="compact"
              onPress={() => setChosen(null)}
            >
              回到实时画面
            </Button>
          ) : null}
          {zoom}
        </>
      }
    />
  ) : null;
  // A paper without a picture has nothing to enlarge.
  const without = !picture && !query.isPending;
  useEffect(() => {
    if (wide && without) onWide(false);
  }, [onWide, wide, without]);
  return (
    <>
      <section
        className="task-process"
        aria-label="过程"
        data-alone={picture || !process ? undefined : ""}
      >
        {query.isPending && target ? (
          <Skeleton label="正在读取过程" rows={6} />
        ) : process ? (
          <PaperProcess
            process={process}
            summary={summary}
            single={single}
            skipped={skipped}
            steps={steps}
            selected={selected}
            onSelect={show}
          />
        ) : query.error ? (
          <ErrorNotice
            message={errorMessage(query.error)}
            onRetry={async () => {
              await query.refetch();
            }}
          />
        ) : null}
      </section>
      {picture ? (
        <section className="task-picture" aria-label="画面">
          {picture}
        </section>
      ) : wide && !without ? (
        <section className="task-picture" aria-label="画面">
          <Skeleton label="正在读取过程" rows={6} />
        </section>
      ) : null}
    </>
  );
}
