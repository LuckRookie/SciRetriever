import type { DatabaseSync } from "node:sqlite";
import {
  BROWSER_STEPS_MAX,
  type BrowserStep,
  type TaskPaperProcess,
} from "@sciretriever/contracts";

/** Bounds one session's steps, apart from the 2 MiB of its conversation. */
const MAX_STEPS_PER_SESSION = 1000;
const KIND = "browser-step";
type Args = Readonly<Record<string, unknown>>;

/**
 * A step may come after its session ended: closing the page tells the outcome.
 * One of a session the library does not have is left out. The view revision
 * moves too, so an open page reads the new steps.
 */
export function appendBrowserSteps(db: DatabaseSync, r: Args) {
  const steps = r.steps as readonly {
    readonly session_id: string;
    readonly step: { readonly at: string };
  }[];
  const insert = db.prepare(
    "INSERT INTO agent_session_events(session_id,kind,payload_json,created_at,truncated) SELECT session_id,?,?,?,0 FROM agent_sessions s WHERE session_id=? AND (SELECT count(*) FROM agent_session_events WHERE session_id=s.session_id AND kind=?)<?",
  );
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const { session_id, step } of steps)
      insert.run(
        KIND,
        JSON.stringify(step),
        step.at,
        session_id,
        KIND,
        MAX_STEPS_PER_SESSION,
      );
    db.exec(
      "INSERT INTO agent_view_revision VALUES(1,1) ON CONFLICT(singleton) DO UPDATE SET revision=revision+1",
    );
    db.exec("COMMIT");
    return null;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Sessions are deleted this long after they end (review-engine `session-cleanup`). */
const KEPT_MS = 7 * 86_400_000;
/**
 * What the browser did for one paper of a task, a running session included.
 * `used_until` is when it last worked on the paper by the task's own events,
 * which outlive the sessions: without it steps that were cleaned could not be
 * told from steps that never were.
 */
export function readBrowserSteps(
  db: DatabaseSync,
  request: {
    readonly job_id: string;
    readonly literature_id: string | null;
    readonly used_until: string | null;
    readonly now: string;
  },
): Omit<TaskPaperProcess["browser"], "steps"> & {
  readonly steps: readonly BrowserStep[];
} {
  const { job_id, literature_id, used_until, now } = request;
  const sessions = db
    .prepare(
      "SELECT session_id,status,started_at,finished_at FROM agent_sessions WHERE literature_id=? AND +job_id=? AND role='browser' ORDER BY started_at,session_id",
    )
    .all(literature_id, job_id)
    .map((row) => ({
      session_id: String(row.session_id),
      status: String(row.status),
      started_at: String(row.started_at),
      finished_at: row.finished_at === null ? null : String(row.finished_at),
    }));
  const steps = db
    .prepare(
      "SELECT session_id,payload_json FROM agent_session_events WHERE session_id IN (SELECT value FROM json_each(?)) AND kind=? ORDER BY sequence LIMIT ?",
    )
    .all(
      JSON.stringify(sessions.map(({ session_id }) => session_id)),
      KIND,
      BROWSER_STEPS_MAX,
    )
    .map(
      (row): BrowserStep => ({
        ...JSON.parse(String(row.payload_json)),
        session_id: String(row.session_id),
      }),
    );
  const cleaned =
    used_until !== null &&
    !sessions.length &&
    Date.parse(now) - Date.parse(used_until) > KEPT_MS;
  return {
    record: steps.length
      ? "recorded"
      : cleaned
        ? "expired"
        : used_until === null && !sessions.length
          ? "none"
          : "unrecorded",
    sessions,
    steps,
  };
}

/** Which of these the library has, less those begun before and never ended. */
export function keptSessions(db: DatabaseSync, r: Args): string[] {
  return db
    .prepare(
      "SELECT session_id FROM agent_sessions WHERE session_id IN (SELECT value FROM json_each(?)) AND (finished_at IS NOT NULL OR started_at>?)",
    )
    .all(JSON.stringify(r.ids), String(r.before))
    .map((row) => String(row.session_id));
}
