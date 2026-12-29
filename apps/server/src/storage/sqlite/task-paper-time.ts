import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { AcquisitionAttempt, TaskKind } from "@sciretriever/contracts";

/**
 * How long a paper was worked on in a task (page specs “任务详情 · 文献”). A run
 * of a paper is longer: it waits there for a place in the browser, for the
 * second lane, for the others of its batch; and when the service stops in the
 * middle, its end is only when the service came back. So the time is that of
 * the sources asked or the steps done, by what they told of themselves; null
 * where that does not say it.
 */

type Span = readonly [from: number, to: number];
const together = (spans: readonly Span[]) => {
  let sum = 0,
    until = -Infinity;
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    sum += Math.max(0, to - Math.max(from, until));
    until = Math.max(until, to);
  }
  return sum;
};
const time = (value: unknown) => Date.parse(String(value));

/** One paper of a task, as its target says it. */
export interface TimedPaper {
  readonly job_id: string;
  readonly target_id: string;
  readonly literature_id: string | null;
  readonly kind: TaskKind;
  readonly running: boolean;
  readonly now: string;
}
interface Run {
  readonly from: number;
  /** Null while it goes on. */
  readonly to: number | null;
  readonly interrupted: boolean;
}

/** A task may have thousands of papers: each statement is prepared once. */
const prepared = new WeakMap<DatabaseSync, Map<string, StatementSync>>();
function statement(db: DatabaseSync, sql: string): StatementSync {
  let all = prepared.get(db);
  if (!all) prepared.set(db, (all = new Map()));
  let one = all.get(sql);
  if (!one) all.set(sql, (one = db.prepare(sql)));
  return one;
}

/** These ended a run that had to wait, before anything was done in it. */
const WAITED = new Set(["quota-exhausted", "parser-unavailable"]);
/** Null when one of them stopped with the service: nobody saw its end. */
function runsOf(db: DatabaseSync, target: string): readonly Run[] | null {
  const rows = statement(
    db,
    "SELECT status,started_at,finished_at,failure_code FROM execution_attempts WHERE target_id=? ORDER BY started_at,attempt_id",
  ).all(target);
  if (rows.some(({ status }) => status === "unknown")) return null;
  return rows
    .filter(({ failure_code }) => !WAITED.has(String(failure_code)))
    .map(({ status, started_at, finished_at }) => ({
      from: time(started_at),
      to: finished_at === null ? null : time(finished_at),
      interrupted: status === "interrupted",
    }));
}

/** When the browser worked on the paper, by its Agent's sessions, as kept. */
const sessionsOf = (db: DatabaseSync, paper: TimedPaper) =>
  statement(
    db,
    "SELECT started_at,finished_at FROM agent_sessions WHERE literature_id=? AND +job_id=? AND role='browser' ORDER BY started_at",
  )
    .all(paper.literature_id, paper.job_id)
    .map(({ started_at, finished_at }) => ({
      from: time(started_at),
      to: finished_at === null ? null : time(finished_at),
    }));

function asked(
  db: DatabaseSync,
  paper: TimedPaper,
  runs: readonly Run[],
): number | null {
  const sources = statement(
    db,
    `SELECT json_extract(payload_json,'$.attempt') AS attempt
       FROM execution_events INDEXED BY task_event_target
       WHERE job_id=? AND json_extract(payload_json,'$.target_id')=? AND kind='acquisition-attempt' ORDER BY sequence LIMIT 2000`,
  )
    .all(paper.job_id, paper.target_id)
    .map(
      ({ attempt }) =>
        JSON.parse(String(attempt)) as Pick<
          AcquisitionAttempt,
          "stage" | "result" | "requested" | "started_at" | "finished_at"
        >,
    );
  const spans: Span[] = [];
  /** Since when it stands in line for the browser. */
  let queued: number | null = null;
  for (const one of sources) {
    const from = time(one.started_at),
      to = time(one.finished_at),
      browser = one.stage === "browser";
    if (browser && one.result === "escalated") {
      queued = to;
      continue;
    }
    const waited = browser && queued !== null && from <= queued;
    if (browser) queued = null;
    if (!one.requested) continue;
    if (!waited) {
      spans.push([from, to]);
      continue;
    }
    // Recorded from its place in the line on, as it was until 2026-12-29.
    const sessions = sessionsOf(db, paper).filter(
      (session) => session.from <= to && (session.to ?? to) >= from,
    );
    if (!sessions.length) return null;
    for (const session of sessions)
      spans.push([
        Math.max(from, session.from),
        Math.min(to, session.to ?? to),
      ]);
  }
  const run = runs.at(-1),
    now = time(paper.now);
  if (paper.running && run?.to === null) {
    if (queued !== null) {
      const session = sessionsOf(db, paper).find(({ to }) => to === null);
      if (!session) return null;
      spans.push([session.from, now]);
    } else spans.push([Math.max(run.from, ...spans.map(([, to]) => to)), now]);
  } else if (!sources.length) return null;
  return together(spans);
}

function worked(
  db: DatabaseSync,
  paper: TimedPaper,
  runs: readonly Run[],
): number | null {
  const { job_id, target_id, literature_id, kind, running } = paper,
    now = time(paper.now);
  const steps =
    kind === "full-text" && literature_id !== null
      ? statement(
          db,
          "SELECT step,status,elapsed_ms,updated_at FROM task_steps WHERE job_id=? AND literature_id=?",
        ).all(job_id, literature_id)
      : [];
  // Its text was there then: the parsing ended, a wait for a place may follow.
  const published =
    kind === "full-text"
      ? statement(
          db,
          `SELECT created_at FROM execution_events INDEXED BY task_event_target
             WHERE job_id=? AND json_extract(payload_json,'$.target_id')=? AND kind='archive-lane1-published' ORDER BY sequence DESC LIMIT 1`,
        ).get(job_id, target_id)?.created_at
      : undefined;
  const text = published === undefined ? null : time(published);
  const whole = runs.reduce((sum, { from, to }) => sum + (to ?? now) - from, 0);
  const parsed = ({ from, to }: Run) =>
    text !== null && text >= from && text <= (to ?? now) ? text - from : null;
  const last = runs.at(-1);
  if (!steps.length) {
    if (running && last && parsed(last) !== null) return null;
    return runs.reduce(
      (sum, run) =>
        sum +
        ((run.interrupted ? parsed(run) : null) ?? (run.to ?? now) - run.from),
      0,
    );
  }
  const own = steps.some(({ step }) => step === "parse")
    ? 0
    : runs.reduce((sum, run) => sum + (parsed(run) ?? 0), 0);
  const live = running
    ? steps
        .filter(({ status }) => status === "running")
        .map((step): Span => [time(step.updated_at), now])
    : [];
  if (running && !live.length) return null;
  // Two steps at a time add up to more than it took; the runs bound it then.
  return Math.min(
    whole,
    own +
      steps.reduce((sum, { elapsed_ms }) => sum + Number(elapsed_ms), 0) +
      together(live),
  );
}

export function paperTime(db: DatabaseSync, paper: TimedPaper): number | null {
  const runs = runsOf(db, paper.target_id);
  if (!runs) return null;
  const ms = (paper.kind === "acquire-pdf" ? asked : worked)(db, paper, runs);
  return ms === null ? null : Math.round(ms);
}

/** A paper that is over keeps its time until it is run again. */
const known = new WeakMap<
  DatabaseSync,
  Map<
    string,
    Map<string, { readonly runs: string; readonly ms: number | null }>
  >
>();
/** The average and the longest of papers that are over, of those it is known of. */
export function papersTime(
  db: DatabaseSync,
  job: {
    readonly job_id: string;
    readonly kind: TaskKind;
    readonly now: string;
  },
  papers: readonly {
    readonly target_id: string;
    readonly literature_id: string | null;
    readonly runs: string;
  }[],
) {
  let jobs = known.get(db);
  if (!jobs || jobs.size > 100) known.set(db, (jobs = new Map()));
  let kept = jobs.get(job.job_id);
  if (!kept) jobs.set(job.job_id, (kept = new Map()));
  const times: number[] = [];
  for (const { target_id, literature_id, runs } of papers) {
    let one = kept.get(target_id);
    if (one?.runs !== runs) {
      const ms = paperTime(db, {
        ...{ ...job, target_id, literature_id, running: false },
      });
      kept.set(target_id, (one = { runs, ms }));
    }
    if (one.ms !== null) times.push(one.ms);
  }
  return times.length > 1
    ? {
        average_ms: Math.round(
          times.reduce((sum, ms) => sum + ms, 0) / times.length,
        ),
        longest_ms: times.reduce((most, ms) => Math.max(most, ms), 0),
      }
    : null;
}
