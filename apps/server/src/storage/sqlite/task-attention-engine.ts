import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type {
  TaskAttentionItem,
  TaskFailure,
  TaskSummary,
} from "@sciretriever/contracts";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const { stoppedBatches }: typeof import("./task-list-engine.js") = await import(
  new URL("./task-list-engine" + suffix, import.meta.url).href
);
const {
  lastTargetEvents,
  readJobsById,
  rowTaskKind,
  summarizeTask,
  taskKindColumnsSql,
  visibleTargetSql,
}: typeof import("./task-summary-engine.js") = await import(
  new URL("./task-summary-engine" + suffix, import.meta.url).href
);
const { abstractFillProgress }: typeof import("./abstract-fill-engine.js") =
  await import(
    new URL("./abstract-fill-engine" + suffix, import.meta.url).href
  );
const {
  countReadableIssues,
  hasPdfSql,
  hasTextSql,
  inLibrarySql,
  stopsReadingSql,
}: typeof import("./archive-issue-rules.js") = await import(
  new URL("./archive-issue-rules" + suffix, import.meta.url).href
);

type Row = Record<string, SQLInputValue>;
type Item<K extends TaskAttentionItem["kind"]> = Extract<
  TaskAttentionItem,
  { kind: K }
>;
export interface TaskAttentionFacts {
  /** Paused until the parsing service answers; whether it does now is asked elsewhere. */
  readonly parser: Omit<Item<"service">, "kind" | "service">;
  readonly items: readonly TaskAttentionItem[];
  readonly incomplete: number;
  readonly truncated: boolean;
}

/** One read goes through this many failed tasks, newest first, and open items. */
const TASK_LIMIT = 200;
const TARGET_LIMIT = 2_000;
const ISSUE_LIMIT = 10_000;
const NAMED_PAPERS = 200;
const DAY_MS = 86_400_000;
/** A refusal older than this says nothing of the key as it is today. */
const REFUSAL_DAYS = 7;

/** A task or an import that ended longer ago than this waits for nobody. */
const ENDED_DAYS = 14;
const daysBefore = (now: string, days: number) =>
  new Date(Date.parse(now) - days * DAY_MS).toISOString();

/** What a refused key is recorded as, and whose key it is. */
const REFUSED: Readonly<Record<string, string>> = {
  "agent-auth": "model",
  "parser-credential-rejected": "parser",
};
/** Tasks that give the same thing: one makes good what another did not get. */
const FAMILY = (job: string) =>
  `CASE json_extract(${job}.selector_json,'$.goal') WHEN 'pdf' THEN 'pdf' WHEN 'parser' THEN 'text' WHEN 'draft' THEN 'text'
    ELSE CASE json_extract(${job}.selector_json,'$.request.operations[0].operation') WHEN 'build-archive' THEN 'text' WHEN 'parse-documents' THEN 'text'
    ELSE json_extract(${job}.selector_json,'$.request.operations[0].operation') END END`;
/** What a task without a target for each paper is about. */
const ABOUT = (job: string) =>
  `COALESCE(json_extract(${job}.selector_json,'$.request.operations[0].request.query'),json_extract(${job}.selector_json,'$.request.operations[0].request.seed_literature_ids'),json_extract(${job}.selector_json,'$.request.operations[0].request.literature_ids'),'')`;

/** Ignored by a person, and nothing happened to it since. */
function ignoredAt(db: DatabaseSync, now: string) {
  const at = new Map<string, string>();
  for (const row of db
    .prepare(
      "SELECT COALESCE(json_extract(scope_json,'$.job_id'),json_extract(scope_json,'$.batch_id')) AS id,created_at FROM operation_records WHERE operation='task-ignore' AND status='completed' AND created_at<=? ORDER BY sequence",
    )
    .all(now))
    at.set(String(row.id), String(row.created_at));
  return (id: string, ended: string) => (at.get(id) ?? "") >= ended;
}

interface Candidate {
  readonly job_id: string;
  readonly ended: string;
  readonly family: string;
}
interface Unreadable {
  readonly literature_id: string;
  readonly title: string | null;
  readonly reason: string;
  readonly issue_id: string | null;
}

/** At work again, or about to be: a person has done what was to be done. */
const UNDER_WAY = "k.status IN ('queued','running')";

/** What a failed task still owes, the papers that cannot be read put aside. */
function owed(
  db: DatabaseSync,
  job: Candidate,
  unreadable: Map<string, Unreadable>,
) {
  const rows = db
    .prepare(
      `SELECT t.literature_id,m.title,t.literature_id IS NOT NULL AND ${hasPdfSql("t.literature_id")} AS has_pdf,
         t.literature_id IS NOT NULL AND ${hasTextSql("t.literature_id")} AS has_text,
         t.literature_id IS NOT NULL AND ${inLibrarySql("t.literature_id")} AS in_library,
         EXISTS(SELECT 1 FROM archive_issues i WHERE i.literature_id=t.literature_id AND i.updated_at>=j.created_at) AS has_issue,
         COALESCE((SELECT s.reason FROM task_steps s WHERE s.job_id=j.job_id AND s.literature_id=t.literature_id AND s.status IN ('failed','unavailable') ORDER BY s.updated_at LIMIT 1),
           (SELECT a.failure_code FROM execution_attempts a WHERE a.target_id=t.target_id ORDER BY a.started_at DESC LIMIT 1),'processing-failed') AS reason,
         CASE WHEN t.literature_id IS NULL
           THEN EXISTS(SELECT 1 FROM execution_jobs k WHERE (k.status='completed' OR ${UNDER_WAY}) AND k.created_at>j.created_at AND ${FAMILY("k")}=? AND ${ABOUT("k")}=${ABOUT("j")})
           ELSE EXISTS(SELECT 1 FROM execution_targets o JOIN execution_jobs k ON k.job_id=o.job_id
             WHERE o.literature_id=t.literature_id AND (o.disposition='completed' OR ${UNDER_WAY}) AND k.created_at>j.created_at AND ${FAMILY("k")}=?) END AS made_good
       FROM execution_jobs j JOIN execution_targets t ON t.job_id=j.job_id LEFT JOIN literature_metadata m ON m.literature_id=t.literature_id
       WHERE j.job_id=? AND COALESCE(t.disposition,'pending') NOT IN ('completed','skipped') AND ${visibleTargetSql("t")} ORDER BY t.ordinal LIMIT ?`,
    )
    .all(job.family, job.family, job.job_id, TARGET_LIMIT) as Row[];
  const left = rows.filter((row) => {
    if (row.made_good) return false;
    if (row.literature_id === null) return true;
    if (job.family === "pdf") return !row.has_pdf;
    if (job.family !== "text") return true;
    if (!row.has_pdf) return false;
    // Its open item says which step is missing, under “整理未完成”.
    if (row.has_text) return !row.has_issue;
    const literature_id = String(row.literature_id);
    if (row.in_library && !unreadable.has(literature_id))
      unreadable.set(literature_id, {
        literature_id,
        title: row.title === null ? null : String(row.title),
        reason: String(row.reason),
        issue_id: null,
      });
    return false;
  });
  return {
    any: left.length > 0,
    papers: left.filter((row) => row.literature_id !== null).length,
  };
}

/** Tasks that failed or broke off, one item for each way they ended. */
function endedTasks(
  db: DatabaseSync,
  ignored: ReturnType<typeof ignoredAt>,
  unreadable: Map<string, Unreadable>,
  since: string,
) {
  const found = (
    db
      .prepare(
        // An older one is still gone through for papers without a text.
        `SELECT j.job_id,COALESCE(j.finished_at,j.created_at) AS ended,${FAMILY("j")} AS family,
           (SELECT count(*) FROM execution_targets t WHERE t.job_id=j.job_id AND t.disposition IN ('failed','interrupted')) AS failed
         FROM execution_jobs j WHERE j.status IN ('failed','interrupted') AND COALESCE(json_extract(j.selector_json,'$.freezing'),0)<>1 AND (ended>=? OR family='text')
         ORDER BY ended DESC,j.job_id DESC LIMIT ?`,
      )
      .all(since, TASK_LIMIT + 1) as Row[]
  ).map((row) => ({
    job_id: String(row.job_id),
    ended: String(row.ended),
    family: String(row.family),
    whole: row.failed === 0,
  }));
  const tasks: { summary: TaskSummary; papers: number; ended: string }[] = [];
  for (const job of found.slice(0, TASK_LIMIT)) {
    if (ignored(job.job_id, job.ended)) continue;
    const [listed] = readJobsById(db, [job.job_id]);
    if (!listed) continue;
    const { any, papers } = owed(db, job, unreadable);
    // One that failed before it got to any paper has none to make good.
    if (job.ended < since) continue;
    if (any || (job.whole && listed.progress.done === listed.progress.total))
      tasks.push({
        summary: summarizeTask(db, listed, true),
        papers,
        ended: job.ended,
      });
  }
  return { tasks, truncated: found.length > TASK_LIMIT };
}

/** Open archive items because of which a paper cannot be read. */
function unreadableIssues(
  db: DatabaseSync,
  unreadable: Map<string, Unreadable>,
) {
  for (const row of db
    .prepare(
      `SELECT i.issue_id,i.literature_id,i.reason,m.title FROM (SELECT * FROM archive_issues INDEXED BY archive_issues_unresolved WHERE resolution IS NULL LIMIT ?) i
       JOIN literature_metadata m ON m.literature_id=i.literature_id WHERE ${stopsReadingSql("i")}
         AND NOT EXISTS(SELECT 1 FROM execution_targets o JOIN execution_jobs k ON k.job_id=o.job_id WHERE o.literature_id=i.literature_id AND ${UNDER_WAY} AND ${FAMILY("k")}='text')
       ORDER BY i.updated_at DESC`,
    )
    .all(ISSUE_LIMIT) as Row[]) {
    const literature_id = String(row.literature_id);
    if (!unreadable.get(literature_id)?.issue_id)
      unreadable.set(literature_id, {
        literature_id,
        title: String(row.title),
        reason: String(row.reason),
        issue_id: String(row.issue_id),
      });
  }
}

/** Tasks that wait: for the parsing service, for quota, for a source. */
function waitingTasks(db: DatabaseSync) {
  const groups = new Map<
    string,
    {
      category: string;
      source: string | null;
      papers: number;
      job_ids: string[];
    }
  >();
  const paused = db
    .prepare(
      `SELECT j.job_id,(SELECT payload_json FROM execution_events e WHERE e.job_id=j.job_id AND e.sequence=(
           SELECT max(p.sequence) FROM (SELECT sequence,kind FROM execution_events WHERE job_id=j.job_id ORDER BY sequence DESC LIMIT 200) p
           WHERE p.kind IN ('attempt-paused-for-assistance','task-control-requested'))) AS payload,
         (SELECT count(*) FROM execution_targets t WHERE t.job_id=j.job_id AND COALESCE(t.disposition,'pending')='pending' AND ${visibleTargetSql("t")}) AS papers
       FROM execution_jobs j WHERE j.status='paused' ORDER BY j.created_at`,
    )
    .all() as Row[];
  for (const row of paused) {
    if (row.payload === null) continue;
    const payload = JSON.parse(String(row.payload)) as {
        failure?: { code?: unknown } | null;
        category?: unknown;
      },
      job_id = String(row.job_id),
      code = payload.failure?.code;
    const category =
      code === "parser-unavailable"
        ? "parser"
        : code === "quota-exhausted"
          ? payload.category === "parsing"
            ? "parsing"
            : "agents"
          : code === "abstract-source-waiting"
            ? "source"
            : null;
    if (!category) continue;
    const source =
      category === "source"
        ? (abstractFillProgress(db, job_id)?.waiting?.source ?? null)
        : null;
    const key = `${category}:${source ?? ""}`;
    const group = groups.get(key) ?? {
      category,
      source,
      papers: 0,
      job_ids: [],
    };
    group.papers += Number(row.papers);
    group.job_ids.push(job_id);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/**
 * Sources whose key was refused the last time they were asked, from what the
 * newest tasks recorded: nothing is asked now, a request may cost money.
 */
function refusedSources(db: DatabaseSync, since: string) {
  const last = new Map<string, { at: string; refused: boolean }>();
  const note = (source: unknown, at: string, problem: unknown) => {
    const known = last.get(String(source));
    if (!known || known.at < at)
      last.set(String(source), {
        at,
        refused:
          (problem as { display?: unknown } | null)?.display ===
          "credential-invalid",
      });
  };
  const recent = db
    .prepare(
      `SELECT j.job_id,COALESCE(j.finished_at,j.created_at) AS at,${taskKindColumnsSql("j")} FROM execution_jobs j WHERE COALESCE(j.finished_at,j.created_at)>=? ORDER BY at DESC LIMIT 50`,
    )
    .all(since) as Row[];
  const left = { discovery: 5, pdf: 5 };
  for (const job of recent) {
    const id = String(job.job_id);
    switch (rowTaskKind(job)) {
      case "topic-discovery":
      case "citation-expansion": {
        if (left.discovery-- <= 0) break;
        const result = lastTargetEvents(db, id, `${id}:0`, [
          "processing-result",
        ])[0]?.payload.result as
          | { source_results?: { provider_name: string; problem: unknown }[] }
          | undefined;
        for (const source of result?.source_results ?? [])
          note(source.provider_name, String(job.at), source.problem);
        break;
      }
      case "acquire-pdf":
        if (left.pdf-- <= 0) break;
        for (const row of db
          .prepare(
            `SELECT created_at,json_extract(payload_json,'$.attempt') AS attempt FROM (SELECT kind,payload_json,created_at,sequence FROM execution_events WHERE job_id=? ORDER BY sequence DESC LIMIT 300)
             WHERE kind='acquisition-attempt' AND json_extract(payload_json,'$.attempt.requested')`,
          )
          .all(id)) {
          const attempt = JSON.parse(String(row.attempt)) as Record<
            string,
            unknown
          >;
          note(attempt.source, String(row.created_at), attempt.problem);
        }
        break;
      default:
    }
  }
  return [...last]
    .filter(([, { refused }]) => refused)
    .map(([source, { at }]) => ({ source, at }));
}

/** Whether the model service has answered since: then its key is good again. */
const modelAnsweredSince = (
  db: DatabaseSync,
  provider: string | null,
  at: string,
) =>
  !!db
    .prepare(
      "SELECT 1 FROM agent_sessions WHERE status='completed' AND calls>0 AND started_at>? AND (? IS NULL OR provider=?) LIMIT 1",
    )
    .get(at, provider, provider);
/** The model service last asked in vain, by the name it has in the settings. */
const failedProviderSql = (where: string) =>
  `(SELECT s.provider FROM agent_sessions s WHERE ${where} AND s.status='failed' ORDER BY s.started_at DESC LIMIT 1)`;

function refusedKeys(
  db: DatabaseSync,
  tasks: ReturnType<typeof endedTasks>["tasks"],
  now: string,
) {
  const since = daysBefore(now, REFUSAL_DAYS);
  const items = new Map<
    string,
    { -readonly [K in keyof Item<"key">]: Item<"key">[K] } & {
      job_ids: string[];
    }
  >();
  const add = (
    service: string,
    provider: string | null,
    code: string,
    at: string,
  ) => {
    const key = `${service}:${provider ?? ""}`;
    const item = items.get(key) ?? {
      kind: "key" as const,
      service,
      provider,
      code,
      at,
      tasks: 0,
      papers: 0,
      job_ids: [],
    };
    items.set(key, item);
    return item;
  };
  for (const { source, at } of refusedSources(db, since))
    add(source, null, "credential-invalid", at);
  const others = tasks.filter(({ summary, papers, ended }) => {
    const code = summary.failure?.code ?? "",
      service = REFUSED[code];
    if (!service || ended < since) return true;
    const provider =
      service === "model"
        ? ((db
            .prepare(`SELECT ${failedProviderSql("s.job_id=?")} AS provider`)
            .get(summary.job_id)?.provider as string | null | undefined) ??
          null)
        : null;
    if (service === "model" && modelAnsweredSince(db, provider, ended))
      return true;
    const item = add(service, provider, code, ended);
    item.tasks++;
    item.papers += papers;
    item.job_ids.push(summary.job_id);
    return false;
  });
  // A paper's step that met the refusal is an open archive item, not a failed task.
  for (const row of db
    .prepare(
      `SELECT i.reason,${failedProviderSql("s.literature_id=i.literature_id AND s.started_at<=i.updated_at")} AS provider,count(DISTINCT i.literature_id) AS papers,max(i.updated_at) AS at
       FROM (SELECT * FROM archive_issues INDEXED BY archive_issues_unresolved WHERE resolution IS NULL LIMIT ?) i
       WHERE i.updated_at>=? AND i.reason IN (SELECT value FROM json_each(?)) GROUP BY 1,2`,
    )
    .all(ISSUE_LIMIT, since, JSON.stringify(Object.keys(REFUSED))) as Row[]) {
    const reason = String(row.reason),
      service = REFUSED[reason]!,
      at = String(row.at);
    const provider =
      service === "model" ? (row.provider as string | null) : null;
    if (service === "model" && modelAnsweredSince(db, provider, at)) continue;
    add(service, provider, reason, at).papers += Number(row.papers);
  }
  return { keys: [...items.values()], others };
}

function brokenImports(
  db: DatabaseSync,
  ignored: ReturnType<typeof ignoredAt>,
  now: string,
  since: string,
): Item<"imports">["batches"] {
  const stopped = stoppedBatches(db, now);
  return (
    db
      .prepare(
        `SELECT b.batch_id,COALESCE(b.label,b.default_label) AS label,b.created_at,COALESCE(b.finished_at,s.updated_at,b.created_at) AS ended,
           CASE WHEN b.state='finished' THEN b.result ELSE 'sending-stopped' END AS reason
         FROM intake_batches b LEFT JOIN import_sessions s ON s.batch_id=b.batch_id
         WHERE b.kind='import' AND (b.batch_id IN (SELECT value FROM json_each(?)) OR (b.state='finished' AND b.result IN ('failed','interrupted')))
         ORDER BY b.created_at DESC LIMIT ?`,
      )
      .all(JSON.stringify(stopped), TASK_LIMIT) as Row[]
  )
    .filter(
      (row) =>
        String(row.ended) >= since &&
        !ignored(String(row.batch_id), String(row.ended)),
    )
    .map((row) => ({
      batch_id: String(row.batch_id),
      label: String(row.label),
      created_at: String(row.created_at),
      reason: row.reason as Item<"imports">["batches"][number]["reason"],
    }));
}

const sameEnd = ({ status, kind, failure }: TaskSummary) =>
  JSON.stringify([status, kind, failure]);

/** Everything the read needs from the catalog, in one snapshot. */
export function readTaskAttention(
  db: DatabaseSync,
  now: string,
): TaskAttentionFacts {
  const since = daysBefore(now, ENDED_DAYS),
    ignored = ignoredAt(db, now),
    unreadable = new Map<string, Unreadable>(),
    ended = endedTasks(db, ignored, unreadable, since),
    incomplete = countReadableIssues(db, ISSUE_LIMIT + 1),
    { keys, others } = refusedKeys(db, ended.tasks, now),
    waiting = waitingTasks(db),
    batches = brokenImports(db, ignored, now, since);
  unreadableIssues(db, unreadable);
  const count = (group: (typeof waiting)[number] | undefined) => ({
    tasks: group?.job_ids.length ?? 0,
    papers: group?.papers ?? 0,
    job_ids: group?.job_ids ?? [],
  });
  const groups = new Map<string, typeof others>();
  for (const task of others) {
    const key = sameEnd(task.summary);
    groups.set(key, [...(groups.get(key) ?? []), task]);
  }
  const reasons = new Map<string, number>();
  for (const { reason } of unreadable.values())
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  return {
    parser: count(waiting.find((group) => group.category === "parser")),
    items: [
      ...keys,
      ...waiting
        .filter((group) => group.category !== "parser")
        .map((group) => ({
          kind: "quota" as const,
          category: group.category as Item<"quota">["category"],
          source: group.source,
          resumes: group.category !== "source",
          ...count(group),
        })),
      ...(unreadable.size
        ? [
            {
              kind: "unreadable" as const,
              count: unreadable.size,
              reasons: [...reasons]
                .map(([reason, n]) => ({ reason, count: n }))
                .sort((a, b) => b.count - a.count),
              papers: [...unreadable.values()].slice(0, NAMED_PAPERS),
            },
          ]
        : []),
      ...[...groups.values()].map((group) => ({
        kind: "tasks" as const,
        status: group[0]!.summary.status as "failed" | "interrupted",
        failure: group[0]!.summary.failure as TaskFailure,
        papers: group.reduce((sum, { papers }) => sum + papers, 0),
        tasks: group.map(({ summary }) => summary),
      })),
      ...(batches.length ? [{ kind: "imports" as const, batches }] : []),
    ],
    incomplete,
    truncated: ended.truncated || incomplete > ISSUE_LIMIT,
  };
}
