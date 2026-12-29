import type { DatabaseSync } from "node:sqlite";
import type { TaskPaperProcess } from "@sciretriever/contracts";

/** Sessions are deleted this long after they end (review-engine `session-cleanup`). */
const KEPT_MS = 7 * 86_400_000;
/** A paper's sessions take at most a few hundred steps each. */
const STEP_LIMIT = 2_000;
type Browser = TaskPaperProcess["browser"];

/** Where the picture an Agent looked at before a step is read. */
const browserFrameUrl = (session: string, frame: string) =>
  `/api/v1/query/browser-frames/${encodeURIComponent(session)}/${encodeURIComponent(frame)}`;

/**
 * What an Agent did in the browser for one paper of a task. A `browser-step`
 * event of a session holds a `WorkbenchActionRecord` and, where a picture was
 * kept, its `frame` (ADR 0090). `used_until` is when a browser last worked on
 * the paper by the task's own events, which outlive the sessions: without it
 * steps that were cleaned could not be told from steps that never were.
 */
export function readBrowserSteps(
  db: DatabaseSync,
  request: {
    readonly job_id: string;
    readonly literature_id: string | null;
    readonly used_until: string | null;
    readonly now: string;
  },
): Browser {
  const { job_id, literature_id, used_until, now } = request;
  const sessions =
    literature_id === null
      ? []
      : db
          .prepare(
            "SELECT session_id,status,started_at,finished_at FROM agent_sessions WHERE job_id=? AND literature_id=? AND role='browser' ORDER BY started_at,session_id",
          )
          .all(job_id, literature_id)
          .map((row) => ({
            session_id: String(row.session_id),
            status: String(row.status),
            started_at: String(row.started_at),
            finished_at:
              row.finished_at === null ? null : String(row.finished_at),
          }));
  const steps = db
    .prepare(
      `SELECT session_id,payload_json FROM agent_session_events WHERE session_id IN (SELECT value FROM json_each(?)) AND kind='browser-step' ORDER BY sequence LIMIT ?`,
    )
    .all(JSON.stringify(sessions.map((s) => s.session_id)), STEP_LIMIT)
    .map((row) => {
      const { frame, ...action } = JSON.parse(
        String(row.payload_json),
      ) as Browser["steps"][number]["action"] & { frame?: unknown };
      const session_id = String(row.session_id);
      return {
        session_id,
        action,
        frame_url:
          frame === undefined || frame === null
            ? null
            : browserFrameUrl(session_id, String(frame)),
      };
    });
  return {
    record: steps.length
      ? "recorded"
      : used_until === null && !sessions.length
        ? "none"
        : !sessions.length &&
            Date.parse(now) - Date.parse(used_until!) > KEPT_MS
          ? "expired"
          : "unrecorded",
    sessions,
    steps,
  };
}
