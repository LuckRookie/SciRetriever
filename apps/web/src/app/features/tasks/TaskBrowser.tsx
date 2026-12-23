import { Button } from "../../components/index.js";
import { useTaskBrowser, watchSession } from "../../data/task-browser.js";
import type { JsonRecord } from "../../data/wire.js";
import { PhaseBadge, useSessionTitle } from "../browser/session-parts.js";

type Session = ReturnType<typeof useTaskBrowser>[number];

/**
 * “观看 Agent” on the row of a task that has the Browser open (page specs
 * “任务与 Agent 会话”): the picture at once, first of the paper that waits
 * for the page or a person.
 */
export function WatchTask({ job }: { job: JsonRecord }) {
  const open = useTaskBrowser(job);
  const first = open.find((item) => item.phase === "waiting") ?? open[0];
  if (!first) return null;
  return (
    // A press here is the button's, not the row's.
    <span onClick={(event) => event.stopPropagation()}>
      <Button
        variant="text"
        size="compact"
        onPress={() => watchSession(first.session_id, String(job.job_id))}
      >
        观看 Agent
      </Button>
    </span>
  );
}

/** The task's papers in the Browser now, each with its picture. */
export function TaskBrowser({ job }: { job: JsonRecord }) {
  const open = useTaskBrowser(job);
  if (!open.length) return null;
  return (
    <section className="task-papers" aria-label="正在使用浏览器">
      <h3>正在使用浏览器</h3>
      <ul>
        {open.map((session) => (
          <BrowserPaper
            key={session.session_id}
            session={session}
            task={String(job.job_id)}
          />
        ))}
      </ul>
    </section>
  );
}
function BrowserPaper({ session, task }: { session: Session; task: string }) {
  const title = useSessionTitle(session);
  return (
    <li className="task-paper">
      <span className="task-run-title">{title}</span>
      <PhaseBadge session={session} />
      <Button
        variant="text"
        size="compact"
        onPress={() => watchSession(session.session_id, task)}
      >
        观看 Agent
      </Button>
    </li>
  );
}
