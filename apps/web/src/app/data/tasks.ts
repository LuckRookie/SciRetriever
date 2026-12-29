import {
  parseAcquisitionTaskTrace,
  parseTaskCitationSourceCooldowns,
  parseTaskSourceResults,
  type CitationSourceCooldown,
  type AcquisitionTaskTrace,
  type TaskSourceResults,
} from "@sciretriever/contracts";
import { statusLabels } from "../strings.js";
import { shownOperatorName } from "./operator-names.js";
import {
  envelopeRecord,
  jobRecord,
  jobStatus,
  listField,
  record,
  type JsonRecord as Json,
} from "./wire.js";

/**
 * A target's stage in a task's run; its plain states read as `statusLabels`.
 * The working stages have no name of their own: a paper at work says its
 * step, or “处理中” (page specs “进行中”).
 */
const targetStageLabels: Readonly<Record<string, string>> = {
  open: "待处理",
  resolved: "已处理",
};
export function targetStatusLabel(status: unknown): string | undefined {
  const value = String(status);
  return targetStageLabels[value] ?? statusLabels[value];
}
/**
 * Paused because this month's quota of a shared service is used up
 * (technical 10, 11.3): it goes on by itself when the administrator raises
 * the quota or the month turns, so a person can only cancel it.
 */
export function quotaPaused(job: {
  readonly status?: unknown;
  readonly pause_reason?: unknown;
}): boolean {
  return job.status === "paused" && job.pause_reason === "quota-exhausted";
}
/** What 额度已用完 says when hovered (page specs “任务与 Agent 会话”). */
export const QUOTA_PAUSE_NOTE = "管理员调高额度或下月初会自动继续";
/**
 * Paused because the parsing service does not answer (ADR 0089, 6): no
 * paper failed; the service looks again every minute and the task goes on
 * by itself, so a person can only cancel it.
 */
export function parserPaused(job: {
  readonly status?: unknown;
  readonly pause_reason?: unknown;
}): boolean {
  return job.status === "paused" && job.pause_reason === "parser-unavailable";
}
/** What “等待解析服务” stands for, wherever a whole sentence fits. */
export const PARSER_PAUSE_NOTE = "解析服务没有运行，恢复后自动继续";
/** A task that was saved and never asked to start: queued, not waiting its turn. */
export function taskNotStarted(job: {
  readonly status?: unknown;
  readonly start_requested?: unknown;
}): boolean {
  return job.status === "queued" && job.start_requested !== true;
}
/**
 * A task's state in the page specs' words: a queued task is “未启动” until
 * someone asked it to start, then “排队中” (page specs “界面用词”).
 */
export function taskStateLabel(job: {
  readonly status?: unknown;
  readonly start_requested?: unknown;
  readonly pause_reason?: unknown;
}): string {
  if (taskNotStarted(job)) return "未启动";
  if (quotaPaused(job)) return "额度已用完";
  if (parserPaused(job)) return "等待解析服务";
  const value = String(job.status);
  return statusLabels[value] ?? value;
}
export type TaskAction = "start" | "pause" | "resume" | "retry" | "cancel";
/**
 * The controls each state can use (page specs “任务与 Agent 会话”): 未启动
 * 启动、取消; 排队中 and 进行中 暂停、取消; 已暂停 and 已中断 继续、取消;
 * a failed task, or a finished one with skipped failures, 重试. An ended task
 * has nothing to cancel.
 */
export function taskActions(
  job: {
    readonly status?: unknown;
    readonly start_requested?: unknown;
    readonly pause_reason?: unknown;
  },
  retryFinished = false,
): TaskAction[] {
  const status = String(job.status);
  if (taskNotStarted(job)) return ["start", "cancel"];
  if (quotaPaused(job) || parserPaused(job)) return ["cancel"];
  if (status === "queued" || status === "running") return ["pause", "cancel"];
  if (status === "paused" || status === "interrupted")
    return ["resume", "cancel"];
  if (status === "failed") return ["retry"];
  if (status === "completed" && retryFinished) return ["retry"];
  return [];
}
/**
 * “n 进行中” counts the tasks actually running in an active-group answer: a
 * queued task (未启动, or 排队中 waiting for a slot) is not in progress (page specs “任务”). Lists still show both.
 */
export function runningTaskCount(answer: unknown): number {
  const tasks = (answer as { tasks?: unknown } | null | undefined)?.tasks;
  return Array.isArray(tasks)
    ? tasks.filter(
        (task: unknown) =>
          !!task &&
          typeof task === "object" &&
          (task as { status?: unknown }).status === "running",
      ).length
    : 0;
}
/** Beside 任务: “2 进行中 · 12 解析待补”, a zero left out, nothing when both are. */
export function taskCountText(running: number, issues: number): string {
  return [
    running > 0 ? `${running.toLocaleString()} 进行中` : "",
    issues > 0 ? `${issues.toLocaleString()} 解析待补` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
const RECOGNITION_OUTCOMES = [
  ["recognized", "已识别并补全书目"],
  ["title_replaced", "未识别，标题已改为 PDF 中的标题"],
  ["candidates", "仅有相近的候选，未采用"],
  ["conflicts", "已识别，但文献库中已有同一文献"],
  ["unrecognized", "未识别"],
] as const;
const RECOGNITION_UNREAD: Readonly<Record<string, string>> = {
  "reader-unavailable": "服务器无法读取 PDF",
  "reader-timeout": "读取超时",
  "reader-failed": "读取失败",
  "encrypted-pdf": "加密",
  "invalid-pdf": "不是有效的 PDF",
  "image-only": "扫描件",
};
const RECOGNITION_SKIPPED: Readonly<Record<string, string>> = {
  "not-marked": "书目已经完整",
  "no-pdf": "尚无 PDF",
  trashed: "已删除",
  withdrawn: "已撤回",
  missing: "已不存在",
};
function recognitionCounts(value: Record<string, unknown>) {
  const number = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) ? v : 0;
  const reasons = (
    group: unknown,
    labels: Readonly<Record<string, string>>,
  ) => {
    const by =
      group && typeof group === "object"
        ? ((group as Record<string, unknown>).by_reason as
            | Record<string, unknown>
            | undefined)
        : undefined;
    return Object.entries(labels)
      .map(([key, label]) => [label, number(by?.[key])] as const)
      .filter(([, n]) => n > 0);
  };
  return {
    total: number(value.total),
    processed: number(value.processed),
    // Read by key, never by the wording of its label.
    recognized: number(value.recognized),
    outcomes: RECOGNITION_OUTCOMES.map(
      ([key, label]) => [label, number(value[key])] as const,
    ).filter(([, n]) => n > 0),
    unread: reasons(value.unread, RECOGNITION_UNREAD),
    skipped: reasons(value.skipped, RECOGNITION_SKIPPED),
  };
}
export const operationLabels: Readonly<Record<string, string>> = {
  "acquire-metadata": "获取书目",
  "parse-documents": "解析 PDF",
  "assess-article-identity": "核验材料身份",
  synthesize: "集合综合",
  "run-processor": "知识处理",
  "build-archive": "解析全文",
  "backfill-tags": "标签回溯",
  "recognize-literature": "识别书目",
  "read-bibliography-from-text": "从原文识别书目",
  "duplicate-scan": "扫描疑似重复",
};

/**
 * A `parse-documents` task: “解析并翻译” or “只解析” (ADR 0089), the full
 * text formed for a scope of papers, not a paper's whole archive.
 */
export function parseTask(job: { readonly selector?: unknown }): boolean {
  const selector = job.selector as Json | null | undefined;
  return (
    !!selector &&
    typeof selector === "object" &&
    selector.goal !== "pdf" &&
    selector.parse_only === true
  );
}

/** The range a scoped PDF task fixed at creation: on the job in lists, inside its selector in detail. */
export function taskScope(job: {
  readonly scope?: unknown;
  readonly selector?: unknown;
}) {
  if (job.scope !== undefined && job.scope !== null) return job.scope;
  const selector = job.selector;
  return selector && typeof selector === "object" && "scope" in selector
    ? ((selector as { scope?: unknown }).scope ?? null)
    : null;
}
/** The one paper an operation works on, when it names exactly one. */
function operationLiterature(item: Json): string | null {
  const request =
    item.request && typeof item.request === "object"
      ? (item.request as Json)
      : null;
  if (!request) return null;
  if (
    item.operation === "build-archive" ||
    item.operation === "parse-documents" ||
    item.operation === "assess-article-identity"
  )
    return typeof request.literature_id === "string"
      ? request.literature_id
      : null;
  if (item.operation !== "run-processor" || !Array.isArray(request.inputs))
    return null;
  if (request.inputs.length !== 1) return null;
  const source = request.inputs[0] as Json | null;
  if (!source || typeof source !== "object") return null;
  if (typeof source.literature_id === "string") return source.literature_id;
  const document = source.document as Json | undefined;
  const material = document?.source_material_ref as Json | undefined;
  return typeof material?.literature_id === "string"
    ? material.literature_id
    : null;
}
/**
 * What a task works on (page specs “任务与 Agent 会话”): its kind, then the
 * one paper it names or how many. `paper` is the task's only paper, when
 * `taskPaperId` names one and its title has been read.
 */
interface TaskSubject {
  readonly name: string;
  readonly paper: string | null;
  readonly scope: string;
}
function taskSubject(job: Json): TaskSubject | string {
  const selector = record(job.selector, "task selector");
  if (selector.schema_version === 3) {
    const request = record(selector.request, "processing request");
    const operations = listField(request, "operations").map((item) =>
      record(item, "operation"),
    );
    const metadata =
      operations.length === 1 ? metadataTitle(operations[0]!) : null;
    if (metadata) return metadata;
    // The whole library, no papers named (page specs “疑似重复”).
    if (
      operations.length === 1 &&
      operations[0]!.operation === "duplicate-scan"
    )
      return operationLabels["duplicate-scan"]!;
    const name =
      request.schema_version === 2 &&
      typeof request.collection_name === "string"
        ? shownOperatorName(request.collection_name)
        : [
            ...new Set(
              operations.map(
                (item) => operationLabels[String(item.operation)] ?? "材料加工",
              ),
            ),
          ].join("、");
    const papers = operations.map(operationLiterature);
    if (operations.length && papers.every(Boolean)) {
      const distinct = new Set(papers);
      return distinct.size === 1
        ? { name, paper: papers[0]!, scope: "1 篇" }
        : { name, paper: null, scope: `${distinct.size} 篇` };
    }
    return { name, paper: null, scope: `${operations.length} 项` };
  }
  const input = record(selector.selector ?? {}, "literature selector");
  const name =
    selector.goal === "pdf"
      ? "获取 PDF"
      : parseTask(job)
        ? "解析全文"
        : "文献处理";
  let scope = "文献批次";
  if (input.kind === "query") {
    const query = record(input.query, "task query");
    scope =
      Array.isArray(query.intake_batch_ids) && query.intake_batch_ids.length
        ? "批次"
        : typeof query.text === "string" && query.text
          ? query.text
          : "按筛选";
    const fixed = taskScope(job);
    const counts = fixed ? record(fixed, "task scope").counts : null;
    if (counts) scope += ` ${record(counts, "scope counts").process} 篇`;
  } else if (
    input.kind === "literatures" &&
    Array.isArray(input.literature_ids)
  ) {
    const distinct = new Set(input.literature_ids.map(String));
    return distinct.size === 1
      ? { name, paper: [...distinct][0]!, scope: "1 篇" }
      : { name, paper: null, scope: `${distinct.size} 篇` };
  } else if (input.kind === "all-pending") scope = "待处理文献";
  return { name, paper: null, scope };
}
/** The task's only paper, whose title the task's name carries. */
export function taskPaperId(job: Json): string | null {
  const subject = taskSubject(job);
  return typeof subject === "string" ? null : subject.paper;
}
/**
 * “解析全文 · 文献标题” for one paper, “获取 PDF · 10 篇” for several; until
 * the one paper's title is read, “1 篇”.
 */
export function taskTitle(job: Json, paperTitle?: string | null): string {
  const subject = taskSubject(job);
  if (typeof subject === "string") return subject;
  return `${subject.name} · ${subject.paper && paperTitle ? paperTitle : subject.scope}`;
}

/** Only PDF acquisition and metadata tasks carry per-source results worth showing. */
export function acquisitionTask(job: Json): boolean {
  const selector = record(job.selector, "task selector");
  if (selector.schema_version !== 3) return selector.goal === "pdf";
  return listField(record(selector.request, "processing request"), "operations")
    .map((item) => record(item, "operation"))
    .some((item) => item.operation === "acquire-metadata");
}

/** Topic discovery, citation expansion and bibliography lookup read as what they are. */
function metadataTitle(operation: Json): string | null {
  if (operation.operation !== "acquire-metadata") return null;
  const request = record(operation.request, "metadata request");
  if (request.kind === "topic") return `主题发现 · “${String(request.query)}”`;
  if (request.kind === "citation")
    return `引用扩展 · ${listField(request, "seed_literature_ids").length} 篇`;
  if (request.kind === "lookup")
    return `补全书目 · ${listField(request, "literature_ids").length} 篇`;
  return null;
}

export interface TaskDetail {
  readonly acquisition_traces?: readonly AcquisitionTaskTrace[];
  readonly acquisition_traces_truncated?: boolean;
  /** Per-source counts; absent on older servers, "unrecorded" on tasks from before them. */
  readonly source_results?: TaskSourceResults;
  /** A “识别书目” task's counts (technical 03 8.4), in the words the page shows. */
  readonly literature_recognition?: {
    readonly total: number;
    readonly processed: number;
    /** Recognized and completed, read by its key. */
    readonly recognized: number;
    readonly outcomes: readonly (readonly [string, number])[];
    readonly unread: readonly (readonly [string, number])[];
    readonly skipped: readonly (readonly [string, number])[];
  };
  readonly job: Json;
  /** `{total, done, published?, translated?}` as the task list reads it; absent on older servers. */
  readonly progress?: Json;
  /** Someone asked the task to start (31.1); false on servers and tasks from before it. */
  readonly start_requested: boolean;
  readonly targets: readonly Json[];
  readonly results: readonly Json[];
  readonly partial_results: readonly Json[];
  readonly collections: readonly Json[];
  readonly skipped: readonly Json[];
  readonly failures: readonly Json[];
  readonly events: readonly Json[];
  readonly policy: Json | null;
  readonly budget: Json | null;
  readonly runtime_failure: string | null;
  readonly events_truncated: boolean;
  /** Present only once a source was rate limited (technical 02 “来源冷却”). */
  readonly citation_source_cooldowns: readonly CitationSourceCooldown[];
  readonly citation_source_cooldowns_truncated: boolean;
}

export function parseTaskDetail(value: unknown): TaskDetail {
  const task = envelopeRecord(value, "task");
  // Why it is paused comes with the detail, beside the job (technical 10,
  // 11.3); kept on the job, where the list has it too.
  const job = {
    ...jobRecord(task.job),
    ...(typeof task.pause_reason === "string"
      ? { pause_reason: task.pause_reason }
      : {}),
    ...(typeof task.pause_category === "string"
      ? { pause_category: task.pause_category }
      : {}),
  };
  jobStatus(job);
  const list = (name: string) =>
    listField(task, name).map((item) => record(item, name));
  return {
    ...(task.acquisition_traces === undefined
      ? {}
      : {
          acquisition_traces: listField(task, "acquisition_traces").map(
            parseAcquisitionTaskTrace,
          ),
          acquisition_traces_truncated:
            task.acquisition_traces_truncated === true,
        }),
    ...(task.source_results == null
      ? {}
      : { source_results: parseTaskSourceResults(task.source_results) }),
    ...(task.literature_recognition &&
    typeof task.literature_recognition === "object"
      ? {
          literature_recognition: recognitionCounts(
            task.literature_recognition as Record<string, unknown>,
          ),
        }
      : {}),
    job,
    ...(task.progress && typeof task.progress === "object"
      ? { progress: task.progress as Json }
      : {}),
    start_requested: task.start_requested === true,
    targets: list("targets"),
    results: list("results"),
    partial_results:
      task.partial_results == null ? [] : list("partial_results"),
    collections: task.collections == null ? [] : list("collections"),
    skipped: list("skipped"),
    failures: list("failures"),
    events: list("events"),
    events_truncated: task.events_truncated === true,
    policy: task.policy == null ? null : record(task.policy, "task policy"),
    budget: task.budget == null ? null : record(task.budget, "task budget"),
    runtime_failure:
      typeof task.runtime_failure === "string" ? task.runtime_failure : null,
    ...(() => {
      const cooldowns = parseTaskCitationSourceCooldowns(task);
      return {
        citation_source_cooldowns: cooldowns.citation_source_cooldowns ?? [],
        citation_source_cooldowns_truncated:
          cooldowns.citation_source_cooldowns_truncated === true,
      };
    })(),
  };
}

/** Analysis targets derive their single literature from the frozen input manifest. */
export function taskLiteratureId(job: Json, target: Json): string | null {
  if (typeof target.literature_id === "string") return target.literature_id;
  const selector = record(job.selector, "task selector");
  if (selector.schema_version !== 3) return null;
  const request = record(selector.request, "processing request");
  const operation = listField(request, "operations")[Number(target.ordinal)];
  if (!operation) return null;
  const item = record(operation, "processing operation");
  if (item.operation === "run-processor") {
    const inputs = listField(
      record(item.request, "processor invocation"),
      "inputs",
    );
    if (inputs.length !== 1) return null;
    const source = record(inputs[0], "processor input");
    if (source.kind === "missing" || source.kind === "archive-document")
      return typeof source.literature_id === "string"
        ? source.literature_id
        : null;
    if (source.kind !== "document") return null;
    const material = record(
      record(source.document, "processor document").source_material_ref,
      "processor material",
    );
    return typeof material.literature_id === "string"
      ? material.literature_id
      : null;
  }
  return null;
}
