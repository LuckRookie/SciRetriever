import {
  parseWorkbenchActionRecord,
  type WorkbenchActionRecord,
} from "./index.js";
import {
  ACQUISITION_ATTEMPT_RESULTS,
  ACQUISITION_STAGES,
} from "./acquisition.js";
import { parseIntakeBatchSummary, type IntakeBatchSummary } from "./intake.js";
import {
  arr,
  bool,
  discriminatedUnion,
  enumOf,
  int,
  jsonValue,
  lit,
  nullable,
  num,
  obj,
  optional,
  parseSchema,
  str,
  type Infer,
  type Schema,
} from "./schema.js";

/**
 * What the task list and the task page read (technical 02, 10.4). Codes and
 * numbers only: the page writes the sentences.
 */

/** What a task does. `import` names an intake batch where both are listed. */
export const TASK_KINDS = [
  "acquire-pdf",
  "full-text",
  "form-drafts",
  "topic-discovery",
  "citation-expansion",
  "lookup-metadata",
  "recognize-literature",
  "read-bibliography-from-text",
  "fill-abstracts",
  "duplicate-scan",
  "backfill-tags",
  "assess-article-identity",
  "run-processor",
  "import",
  "other",
] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
const OPERATION_KINDS: Readonly<Record<string, TaskKind>> = {
  "build-archive": "full-text",
  "parse-documents": "full-text",
};
const METADATA_KINDS: Readonly<Record<string, TaskKind>> = {
  topic: "topic-discovery",
  citation: "citation-expansion",
  lookup: "lookup-metadata",
};
/** The kind of a saved task, from what its selector says of itself. */
export function taskKind(selector: {
  readonly goal: unknown;
  readonly operation: unknown;
  /** `kind` of an `acquire-metadata` request. */
  readonly metadata: unknown;
}): TaskKind {
  if (selector.goal === "pdf") return "acquire-pdf";
  if (selector.goal === "parser") return "full-text";
  if (selector.goal === "draft") return "form-drafts";
  if (selector.operation === "acquire-metadata")
    return METADATA_KINDS[String(selector.metadata)] ?? "other";
  const operation = String(selector.operation);
  return (
    OPERATION_KINDS[operation] ??
    TASK_KINDS.find((kind) => kind === operation) ??
    "other"
  );
}

/** Who started a task: `name` is the Agent's, where it is known. */
export interface TaskInitiator {
  readonly kind: "person" | "agent" | "command-line" | "system" | "unknown";
  readonly name: string | null;
}
/** From the actor kept with a task, or `initiated_by` of an intake batch. */
export function taskInitiator(actor: string | null): TaskInitiator {
  const who = (actor ?? "").replace(/^account:[^/]+\//u, "");
  const agent = /^agent:(.+)$/u.exec(who)?.[1];
  if (agent)
    return {
      kind: "agent",
      name: agent.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 80),
    };
  if (/^(?:mcp:|web-key$|device:|local:mcp$)/u.test(who))
    return { kind: "agent", name: null };
  if (/^(?:cli:|local:cli$)/u.test(who))
    return { kind: "command-line", name: null };
  if (/^(?:web-session:|local:web$)/u.test(who))
    return { kind: "person", name: null };
  return { kind: who.startsWith("system:") ? "system" : "unknown", name: null };
}
/** As `initiator=` of `GET /api/tasks` takes it: `person`, `agent:Antigravity`. */
export const taskInitiatorKey = ({ kind, name }: TaskInitiator): string =>
  name === null ? kind : `${kind}:${name}`;

const id = str({ min: 1, max: 128 });
const code = str({ min: 1, max: 256 });
const at = str({ min: 1, max: 64 });
const count = int({ min: 0 });
const title = nullable(str({ max: 10_000 }));

const taskResult = discriminatedUnion("type", [
  obj({
    type: lit("pdf"),
    obtained: count,
    not_found: count,
    /** Nothing was looked for: it was there already, or no such paper is looked for. */
    skipped: count,
    failed: count,
  }),
  obj({
    type: lit("full-text"),
    /** Null for a task that only translates text that was there. */
    parsed: nullable(count),
    /** Null for a task whose steps do not end with a translation of their own. */
    translated: nullable(count),
    skipped: count,
    /** Without a text to read. */
    failed: count,
    /**
     * Counted under `parsed` too: the text is there, and a later step failed.
     * `steps` are those of all of them, in their order; “supplementary-pdf”
     * stands for a supplement that was not parsed.
     */
    unfinished: obj({ papers: count, steps: arr(code) }),
  }),
  obj({ type: lit("abstracts"), filled: count, none: count }),
  obj({
    type: lit("discovery"),
    /** Null while it runs and where it ended without a result. */
    found: nullable(count),
    new: nullable(count),
    /** The batch what it found went into; null where it made none. */
    batch_id: nullable(id),
    incomplete_sources: count,
  }),
  obj({ type: lit("duplicates"), papers: count, pairs: count }),
  obj({
    type: lit("targets"),
    completed: count,
    skipped: count,
    failed: count,
  }),
]);
export type TaskResult = Infer<typeof taskResult>;
const taskFailure = obj({
  code,
  /** The step it failed at, for a full-text task. */
  step: nullable(code),
});
export type TaskFailure = Infer<typeof taskFailure>;
const TASK_STATUSES = [
  "queued",
  "running",
  "paused",
  "cancelled",
  "completed",
  "failed",
  "interrupted",
] as const;

const taskSummary = obj({
  job_id: id,
  kind: enumOf(TASK_KINDS),
  status: enumOf(TASK_STATUSES),
  created_at: at,
  finished_at: nullable(at),
  /** When it last went on after 继续 or 重试; null when it never did, and for the ended tasks of a list. */
  run_started_at: nullable(at),
  /** What the task is about, for its name. */
  subject: obj({
    papers: nullable(count),
    first_title: title,
    /** The words a topic discovery looks for. */
    query: nullable(str({ max: 100_000 })),
    /** The name given to a processor run. */
    name: nullable(str({ max: 10_000 })),
  }),
  initiator: obj({
    kind: enumOf(["person", "agent", "command-line", "system", "unknown"]),
    name: nullable(str({ max: 80 })),
  }),
  result: taskResult,
  failure: nullable(taskFailure),
});
export type TaskSummary = Infer<typeof taskSummary>;
export const parseTaskSummary = (value: unknown): TaskSummary =>
  parseSchema(taskSummary, value);

/** A batch among the tasks (`GET /api/tasks?view=page`), at its place in time. */
export interface TaskListBatch {
  readonly at: string;
  /** Its page closed before every file was sent. */
  readonly sending_stopped: boolean;
  readonly batch: IntakeBatchSummary;
}
const listBatch = obj({ at, sending_stopped: bool(), batch: jsonValue() });
export const parseTaskListBatch = (value: unknown): TaskListBatch => {
  const row = parseSchema(listBatch, value);
  return { ...row, batch: parseIntakeBatchSummary(row.batch) };
};

const papers = arr(
  obj({ literature_id: id, title, reason: code, issue_id: nullable(id) }),
);
const waiting = { tasks: count, papers: count, job_ids: arr(id) };
const attentionItem = discriminatedUnion("kind", [
  /** The parsing service is down now; what waits goes on by itself. */
  obj({ kind: lit("service"), service: lit("parser"), ...waiting }),
  /** A key was refused: a source by its name, `model` or `parser`. */
  obj({
    kind: lit("key"),
    service: code,
    /** Which model service, by the name it has in the settings; null where not kept. */
    provider: nullable(str({ max: 200 })),
    code,
    at,
    ...waiting,
  }),
  obj({
    kind: lit("quota"),
    category: enumOf(["agents", "parsing", "source"]),
    source: nullable(code),
    /** The tasks go on by themselves once there is quota again. */
    resumes: bool(),
    ...waiting,
  }),
  /** Tasks of one kind that ended the same way. */
  obj({
    kind: lit("tasks"),
    status: enumOf(["failed", "interrupted"]),
    failure: taskFailure,
    papers: count,
    tasks: arr(taskSummary),
  }),
  obj({
    kind: lit("imports"),
    batches: arr(
      obj({
        batch_id: id,
        label: str(),
        created_at: at,
        /** `sending-stopped`: its page closed before the last file was sent. */
        reason: enumOf(["sending-stopped", "failed", "interrupted"]),
      }),
    ),
  }),
  /** Papers of the library with a PDF and no text to read. */
  obj({
    kind: lit("unreadable"),
    count,
    reasons: arr(obj({ reason: code, count })),
    /** At most 200 of them. */
    papers,
  }),
]);
export type TaskAttentionItem = Infer<typeof attentionItem>;
const taskAttention = obj({
  /** The number beside 任务: how many items there are. */
  count,
  items: arr(attentionItem),
  /** Open archive items that do not stop reading. */
  incomplete: obj({ count }),
  /** There were more failures or open items than one read goes through. */
  truncated: bool(),
});
/** `GET /api/task-attention`. */
export type TaskAttention = Infer<typeof taskAttention>;
export const parseTaskAttention = (value: unknown): TaskAttention =>
  parseSchema(taskAttention, value);
const attentionIgnore = obj({
  job_ids: optional(arr(id, { max: 200 })),
  batch_ids: optional(arr(id, { max: 200 })),
});
/** `POST /api/task-attention/ignore`. */
export type TaskAttentionIgnore = Infer<typeof attentionIgnore>;
export const parseTaskAttentionIgnore = (value: unknown): TaskAttentionIgnore =>
  parseSchema(attentionIgnore, value);

export const TASK_PAPER_CAUSES = [
  /** doi.org does not know the paper's DOI. */
  "doi-unknown",
  /** A page asked for a login or a human check, and nobody did it. */
  "login-required",
  /** The publisher knows the key and refuses this paper's full text. */
  "subscription-refused",
  "key-refused",
  "file-rejected",
  "rate-limited",
  "network",
  "browser-unavailable",
  "service-unreachable",
  /** Every source that applies was asked; none has the PDF. */
  "not-found",
  "interrupted",
  /** A step or the task failed; `detail` says how. */
  "failed",
] as const;
export const TASK_PAPER_ACTIONS = [
  "edit-doi",
  "upload-pdf",
  "open-page",
  "sign-in-and-retry",
  "retry",
  "redo",
  "check-settings",
] as const;
export type TaskPaperCause = (typeof TASK_PAPER_CAUSES)[number];
export type TaskPaperAction = (typeof TASK_PAPER_ACTIONS)[number];

const stage = enumOf(ACQUISITION_STAGES);
export const TASK_PAPER_STATES = [
  "unsuccessful",
  "running",
  "done",
  "queued",
] as const;
const taskPaper = obj({
  /** The paper's place in the task; names it in the address of its process. */
  target_id: id,
  literature_id: nullable(id),
  title,
  state: enumOf(TASK_PAPER_STATES),
  /** Done with nothing to do: it had what the task gets already. */
  skipped: bool(),
  /** The source the PDF came from. */
  via: nullable(obj({ source: code, stage })),
  cause: nullable(enumOf(TASK_PAPER_CAUSES)),
  /** Of an unsuccessful one whose text is there: the steps it lacks. */
  unfinished: nullable(arr(code)),
  started_at: nullable(at),
  finished_at: nullable(at),
  /**
   * Time at work, its sources asked or its steps done: a retry adds to it, no
   * wait does. Null where the records do not tell the two apart.
   */
  elapsed_ms: nullable(count),
});
export type TaskPaper = Infer<typeof taskPaper>;
const taskPaperPage = obj({
  items: arr(taskPaper),
  total: count,
  unsuccessful: count,
  /**
   * The time at work of the papers done or without success, in `elapsed_ms`;
   * null where it is known of fewer than two, and after the first page.
   */
  elapsed: nullable(obj({ average_ms: count, longest_ms: count })),
  next_cursor: nullable(str()),
});
/** `GET /api/tasks/:job_id/papers`. */
export type TaskPaperPage = Infer<typeof taskPaperPage>;
export const parseTaskPaperPage = (value: unknown): TaskPaperPage =>
  parseSchema(taskPaperPage, value);

const paperSource = obj({
  source: code,
  stage,
  /** Which run of the paper in this task, from 1: a retry is the next. */
  run: int({ min: 1 }),
  started_at: at,
  finished_at: at,
  elapsed_ms: count,
  result: enumOf(ACQUISITION_ATTEMPT_RESULTS),
  code: nullable(code),
  http_status: nullable(int()),
});
export const TASK_SOURCE_UNUSED = [
  "not-applicable",
  "not-enabled",
  "cooling-down",
  "not-configured",
  /** Its address had been asked already, by another source. */
  "asked-before",
  /** It was tried and stopped before a request went out. */
  "not-sent",
] as const;
const unusedSource = obj({
  source: code,
  stage,
  reason: enumOf(TASK_SOURCE_UNUSED),
  code: nullable(code),
});
/** What a step of the full text did, in numbers; only those that were kept. */
const stepNumbers = obj({
  pages: optional(count),
  removed_blocks: optional(count),
  accepted_pages: optional(count),
  corrections: optional(count),
  /** Bibliographic fields it changed. */
  fields: optional(count),
  references: optional(count),
  linked_references: optional(count),
  tags: optional(count),
  sections: optional(count),
  points: optional(count),
  paragraphs: optional(count),
  translated_paragraphs: optional(count),
  aligned_paragraphs: optional(count),
});
export type TaskStepNumbers = Infer<typeof stepNumbers>;
const paperStep = obj({
  /** The PDF it worked on; null where the task did not keep it. */
  asset_id: nullable(id),
  step: code,
  status: code,
  reason: nullable(code),
  reused: bool(),
  started_at: nullable(at),
  finished_at: nullable(at),
  elapsed_ms: count,
  /** Null where a later run has replaced what this one left. */
  numbers: nullable(stepNumbers),
});
const browserStep = obj({
  session_id: id,
  action: jsonValue(),
  /** Where its picture is read; null when none was kept. */
  frame_url: nullable(str()),
});
export const TASK_BROWSER_RECORDS = [
  /** No browser was used for this paper. */
  "none",
  "recorded",
  /** Used, and its steps were cleaned after seven days. */
  "expired",
  /** Used before steps were kept, or while they could not be. */
  "unrecorded",
] as const;
const paperProcess = obj({
  job_id: id,
  paper: taskPaper,
  cause: nullable(
    obj({
      code: enumOf(TASK_PAPER_CAUSES),
      detail: nullable(code),
      step: nullable(code),
      source: nullable(code),
      doi: nullable(str()),
      actions: arr(enumOf(TASK_PAPER_ACTIONS)),
    }),
  ),
  sources: arr(paperSource),
  unused_sources: arr(unusedSource),
  browser: obj({
    record: enumOf(TASK_BROWSER_RECORDS),
    sessions: arr(
      obj({
        session_id: id,
        status: code,
        started_at: at,
        finished_at: nullable(at),
      }),
    ),
    steps: arr(browserStep),
  }),
  steps: arr(paperStep),
  usage: obj({
    calls: count,
    input_tokens: nullable(num({ min: 0 })),
    output_tokens: nullable(num({ min: 0 })),
  }),
});
export type TaskPaperSource = Infer<typeof paperSource>;
export type TaskPaperUnusedSource = Infer<typeof unusedSource>;
export type TaskPaperStep = Infer<typeof paperStep>;
export interface TaskBrowserStep
  extends Omit<Infer<typeof browserStep>, "action"> {
  readonly action: WorkbenchActionRecord;
}
type Process = Infer<typeof paperProcess>;
/** `GET /api/tasks/:job_id/papers/:target_id`. */
export interface TaskPaperProcess extends Omit<Process, "browser"> {
  readonly browser: Omit<Process["browser"], "steps"> & {
    readonly steps: readonly TaskBrowserStep[];
  };
}
export function parseTaskPaperProcess(value: unknown): TaskPaperProcess {
  const process = parseSchema(paperProcess as Schema<Process>, value);
  return {
    ...process,
    browser: {
      ...process.browser,
      steps: process.browser.steps.map((step) => ({
        ...step,
        action: parseWorkbenchActionRecord(step.action),
      })),
    },
  };
}

/** One source of a topic discovery or citation expansion, in the task's detail. */
const discoverySource = obj({
  source: code,
  found: count,
  /** Null for tasks from before it was counted. */
  new: nullable(count),
  /** Null when it returned everything it has. */
  incomplete: nullable(
    obj({
      reason: enumOf(["scan-limit", "failed", "interrupted"]),
      code: nullable(code),
    }),
  ),
});
export type TaskDiscoverySource = Infer<typeof discoverySource>;
export const parseTaskDiscoverySources = (
  value: unknown,
): readonly TaskDiscoverySource[] => parseSchema(arr(discoverySource), value);
