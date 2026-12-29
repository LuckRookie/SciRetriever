import type { DatabaseSync } from "node:sqlite";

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

/** Null for a task this library does not have, as `task-run` answers. */
export function readBrowserSteps(db: DatabaseSync, r: Args) {
  const job = String(r.job_id),
    limit = Number(r.limit);
  if (!db.prepare("SELECT 1 FROM execution_jobs WHERE job_id=?").get(job))
    return null;
  const rows = db
    .prepare(
      "SELECT e.session_id,e.payload_json FROM agent_sessions s JOIN agent_session_events e USING(session_id) WHERE s.job_id=? AND s.literature_id=? AND e.kind=? ORDER BY e.sequence LIMIT ?",
    )
    .all(job, String(r.literature_id), KIND, limit + 1);
  return {
    steps: rows.slice(0, limit).map((row) => ({
      ...JSON.parse(String(row.payload_json)),
      session_id: String(row.session_id),
    })),
    truncated: rows.length > limit,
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
