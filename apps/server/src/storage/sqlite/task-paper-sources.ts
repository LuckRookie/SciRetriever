import type { DatabaseSync } from "node:sqlite";
import {
  parseAcquisitionAttempt,
  type AcquisitionAttempt,
  type TaskPaperAction,
  type TaskPaperCause,
  type TaskPaperProcess,
  type TaskPaperSource,
  type TaskPaperUnusedSource,
} from "@sciretriever/contracts";

type Cause = NonNullable<TaskPaperProcess["cause"]>;
/** From one time to another, never below zero. */
export const elapsed = (from: string, to: string) =>
  Math.max(0, Date.parse(to) - Date.parse(from));

/** What helps with each cause, the most likely first. */
export const ACTIONS: Readonly<
  Record<TaskPaperCause, readonly TaskPaperAction[]>
> = {
  "doi-unknown": ["edit-doi", "upload-pdf"],
  "login-required": ["sign-in-and-retry", "open-page", "upload-pdf"],
  "subscription-refused": ["open-page", "upload-pdf"],
  "key-refused": ["check-settings", "retry"],
  "file-rejected": ["open-page", "upload-pdf"],
  "rate-limited": ["retry"],
  network: ["retry", "upload-pdf"],
  "browser-unavailable": ["check-settings", "retry"],
  "service-unreachable": ["check-settings", "retry"],
  "not-found": ["open-page", "upload-pdf"],
  interrupted: ["retry"],
  failed: ["retry"],
};
const NETWORK = new Set([
  "network-failed",
  "http-response-failed",
  "proxy-unavailable",
]);
const LIMITED = new Set([
  "rate-limited",
  "browser-rate-limited",
  "source-cooldown",
  "route-cooling-down",
]);
const NO_BROWSER = new Set([
  "browser-disabled",
  "browser-host-not-wired",
  "browser-runtime-unavailable",
  "browser-unavailable",
  "browser-model-unavailable",
  "browser-open-failed",
]);
/** What a source answered, by its latest code or the one its problem kept. */
const attemptCode = (attempt: AcquisitionAttempt) =>
  attempt.code ??
  attempt.problem?.technical_details.diagnostics[0]?.code ??
  null;
const withoutPrefix = (code: string | null) =>
  code?.startsWith("pdf-") ? code.slice(4) : code;

/** Why no PDF was got, the most telling first; the last run of the paper decides. */
export function pdfCause(
  attempts: readonly AcquisitionAttempt[],
  failure: string | null,
): Pick<Cause, "code" | "detail" | "source"> {
  const asked = attempts.filter((attempt) => attempt.requested);
  const first = (test: (attempt: AcquisitionAttempt) => boolean) =>
    attempts.find(test);
  const as = (code: TaskPaperCause, attempt?: AcquisitionAttempt) => ({
    code,
    detail: attempt ? attemptCode(attempt) : failure,
    source: attempt?.source ?? null,
  });
  const having =
    (codes: ReadonlySet<string>) => (attempt: AcquisitionAttempt) =>
      codes.has(attemptCode(attempt) ?? "");
  const display = (value: string) => (attempt: AcquisitionAttempt) =>
    attempt.problem?.display === value;
  const unknown = first(having(new Set(["doi-not-found"])));
  if (unknown) return as("doi-unknown", unknown);
  const login = first(
    having(new Set(["browser-agent-access-unavailable", "access-unavailable"])),
  );
  if (login || /assistance|access-unavailable/u.test(failure ?? ""))
    return as("login-required", login);
  const refused = first(display("no-fulltext-permission"));
  if (refused) return as("subscription-refused", refused);
  const key = first(display("credential-invalid"));
  if (key) return as("key-refused", key);
  const rejected = first(having(new Set(["candidate-download-failed"])));
  if (rejected) return as("file-rejected", rejected);
  const limited = first(having(LIMITED));
  if (limited || LIMITED.has(withoutPrefix(failure) ?? ""))
    return as("rate-limited", limited);
  const browser = first(having(NO_BROWSER));
  if (browser) return as("browser-unavailable", browser);
  if (asked.length && asked.every(having(NETWORK)))
    return as("network", asked[0]);
  return as("not-found");
}
export function stepCause(
  step: string | null,
  detail: string | null,
): Pick<Cause, "code" | "detail" | "step"> {
  const code: TaskPaperCause =
    detail === "parser-unavailable"
      ? "service-unreachable"
      : detail === "agent-auth" || detail === "parser-credential-rejected"
        ? "key-refused"
        : detail === "execution-interrupted"
          ? "interrupted"
          : "failed";
  return { code, detail, step };
}

/** Every source tried for a paper, with the run of the paper it belongs to. */
export function attemptsOf(db: DatabaseSync, job: string, target: string) {
  const runs = new Map<string, number>();
  return db
    .prepare(
      `SELECT payload_json FROM execution_events INDEXED BY task_event_target
       WHERE job_id=? AND json_extract(payload_json,'$.target_id')=? AND kind='acquisition-attempt' ORDER BY sequence LIMIT 2000`,
    )
    .all(job, target)
    .map((row) => {
      const payload = JSON.parse(String(row.payload_json)) as Record<
          string,
          unknown
        >,
        id = String(payload.attempt_id);
      if (!runs.has(id)) runs.set(id, runs.size + 1);
      return {
        run: runs.get(id)!,
        attempt: parseAcquisitionAttempt(payload.attempt),
      };
    });
}
export type Attempts = ReturnType<typeof attemptsOf>;

function unusedReason(
  attempt: AcquisitionAttempt,
): TaskPaperUnusedSource["reason"] {
  switch (attempt.result) {
    case "not-applicable":
      return "not-applicable";
    case "not-enabled":
      return "not-enabled";
    case "cooldown":
      return "cooling-down";
    case "rejected":
      return "asked-before";
    default:
      return attempt.problem?.display === "not-configured"
        ? "not-configured"
        : "not-sent";
  }
}
export function presentSources(attempts: Attempts) {
  // Resolving the DOI prepares the sources, and a browser waiting for its turn
  // has not started: neither is a source that was asked.
  const shown = attempts.filter(
    ({ attempt }) =>
      attempt.source !== "doi-resolution" && attempt.result !== "escalated",
  );
  const sources = shown
    .filter(({ attempt }) => attempt.requested)
    .map(
      ({ run, attempt }): TaskPaperSource => ({
        source: attempt.source,
        stage: attempt.stage,
        run,
        started_at: attempt.started_at,
        finished_at: attempt.finished_at,
        elapsed_ms: elapsed(attempt.started_at, attempt.finished_at),
        result: attempt.result,
        code: attemptCode(attempt),
        http_status:
          attempt.problem?.technical_details.diagnostics[0]?.http_status ??
          null,
      }),
    )
    .sort((a, b) => a.started_at.localeCompare(b.started_at));
  const used = new Set(sources.map(({ source }) => source));
  const unused = new Map<string, TaskPaperUnusedSource>();
  for (const { attempt } of shown)
    if (!used.has(attempt.source))
      unused.set(attempt.source, {
        source: attempt.source,
        stage: attempt.stage,
        reason: unusedReason(attempt),
        code: attemptCode(attempt),
      });
  return { sources, unused_sources: [...unused.values()] };
}
