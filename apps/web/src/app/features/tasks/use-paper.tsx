import { useMemo, type ReactNode } from "react";
import type {
  TaskSummary,
  WorkbenchArticleSession,
} from "@sciretriever/contracts";
import { Button, ErrorNotice, Skeleton } from "../../components/index.js";
import { useBrowserView } from "../../data/task-browser.js";
import { useFramesAhead, useTaskProcess } from "../../data/task-page.js";
import { navigate, useUrlState } from "../../data/url.js";
import { errorMessage } from "../../strings.js";
import { wordActions } from "../browser/action-text.js";
import { LiveBrowser } from "../browser/LiveBrowser.js";
import { PaperProcess, stepKey } from "./PaperProcess.js";
import { StepPicture } from "./StepPicture.js";

/**
 * One paper of a task: what was done for it, and what the Agent saw. Read on
 * its own, so that the page shows before it. The process and the picture come
 * apart: beside the list one is over the other, on the wide page they are two
 * columns (page specs “任务详情”). The step whose picture shows is in the
 * address, so that both have the same one and leaving the live picture for it
 * gives the page back to the Agent first (`navigate` asks).
 */
export function usePaper({
  task,
  target,
  summary,
  session,
  running,
  single,
  skipped,
  tools,
  follow,
}: {
  task: string;
  target: string | null;
  summary: TaskSummary;
  /** The browser the Agent has open for this paper now. */
  session: WorkbenchArticleSession | null;
  running: boolean;
  single: boolean;
  skipped: string;
  /** Beside the line under the picture. */
  tools: ReactNode;
  /** The steps have a column that goes with the one shown. */
  follow: boolean;
}) {
  const query = useTaskProcess(task, target, running);
  const view = useBrowserView(!!session).data;
  const asked = useUrlState().parameters.get("step");
  const process = query.data;
  const steps = useMemo(
    () => wordActions(process?.browser.steps ?? [], (step) => step.action),
    [process],
  );
  const chosen = steps.find((step) => stepKey(step) === asked);
  const live = !!session && !!view && !chosen;
  // Left alone, it shows the last thing the Agent saw, or the page as it is.
  const shown =
    chosen ??
    [...steps].reverse().find(({ source }) => source.frame_url) ??
    steps.at(-1);
  const at = live ? steps.at(-1) : shown,
    selected = at ? stepKey(at) : null;
  const show = (step: string | null) => navigate({ step }, { replace: true });
  const ahead = useFramesAhead();
  /** To the step before or after; false for a paper without any. */
  const walk = (by: 1 | -1): boolean => {
    if (!steps.length) return false;
    const from = steps.findIndex((step) => stepKey(step) === selected),
      next = steps[from + by];
    if (next) {
      show(stepKey(next));
      ahead([steps[from + 2 * by]?.source.frame_url]);
      return true;
    }
    // Past the last step of an open browser is the page as it is now.
    if (by < 0 || !session) return false;
    show(null);
    return true;
  };
  const picture = live ? (
    <LiveBrowser
      key={session.session_id}
      session={session}
      view={view}
      tools={tools}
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
            <Button variant="text" size="compact" onPress={() => show(null)}>
              回到实时画面
            </Button>
          ) : null}
          {tools}
        </>
      }
    />
  ) : null;
  /** `between`: what stands over the steps, after why it did not succeed. */
  const processNode = (between: ReactNode = null) =>
    query.isPending && target ? (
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
        between={between}
        follow={follow}
      />
    ) : query.error ? (
      <ErrorNotice
        message={errorMessage(query.error)}
        onRetry={async () => {
          await query.refetch();
        }}
      />
    ) : null;
  return {
    ...{ picture, live, asked },
    processNode,
    walk,
    /** Read, or known not to be readable. */
    settled: !query.isPending,
    known: !!process,
  };
}
