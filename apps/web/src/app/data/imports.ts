import {
  INTAKE_ANNOTATION_REASONS,
  INTAKE_BIBLIOGRAPHY_FORMATS,
  parseIntakeBatch,
  sha256 as bytesSha256,
  type IntakeAnnotationReason,
  type IntakeBatch,
  type IntakeBatchSummary,
  type IntakeBatchItem,
  type IntakeFileStatus,
  type IntakeItemResult,
  type IntakeLookupItem,
  type IntakeLookupSummary,
  type IntakePathFoldersSummary,
  type IntakeSummary,
} from "@sciretriever/contracts";
import { intakeStrings } from "../strings.js";
import { record, type JsonRecord } from "./wire.js";

/** The intake interface (ADR 0063): one batch from creation to report. */
export const intakeRoute = (id: string, action: string) =>
  `/api/v1/intake/batches/${encodeURIComponent(id)}/${action}`;
export const readBatch = (value: unknown): IntakeBatch =>
  parseIntakeBatch(value);

export const isActive = (batch: IntakeBatchSummary) =>
  batch.state === "collecting" ||
  batch.state === "awaiting-confirmation" ||
  batch.state === "running";

export type IntakeDisposition = IntakeItemResult["disposition"];
export type IntakeFileState = IntakeFileStatus["status"];
/** Why a PDF's own words could not be read (technical 03 6.4.10), as said to a reader. */
const UNREAD_REASONS: Readonly<Record<string, string>> = {
  "reader-unavailable": "服务器无法读取 PDF",
  "reader-timeout": "读取超时",
  "reader-failed": "读取失败",
  "encrypted-pdf": "加密",
  "invalid-pdf": "不是有效的 PDF",
  "image-only": "扫描件",
};
export interface BatchSummary {
  records: IntakeSummary["records"];
  /**
   * PDFs whose contents were not read: they enter under their file names.
   * The reasons that occurred, with their counts; empty for a batch saved
   * before the count existed.
   */
  unread: { total: number; reasons: (readonly [string, number])[] };
  files: IntakeSummary["files"];
  annotations: {
    supported: number;
    unsupported: number;
    deferred: number;
    /**
     * A `zotero-api` batch's annotations as they stand (literature
     * materials 6.4.13): the importable and imported counts, and the
     * reasons that occurred with their counts. Null for a batch without
     * them, or with no annotations at all.
     */
    detail: {
      importable: number;
      imported: number;
      reasons: (readonly [IntakeAnnotationReason, number])[];
    } | null;
  };
  excluded: { kind: string; count: number }[];
  /**
   * What was hung on papers besides their primary PDFs (ADR 0080 §4;
   * technical 03 6.4.9): files, notes, links, the PDFs that differ from a
   * primary one, and what a second import of a Zotero library left alone.
   * Null for a batch saved before it existed.
   */
  attachments: BatchAttachments | null;
  /** A `lookup` batch's line counts (literature materials 6.4.10); null otherwise. */
  lookup: IntakeLookupSummary | null;
  /** Folders built from the files' layout (technical 03 6.4.18); null when not asked. */
  path_folders: IntakePathFoldersSummary | null;
}
export interface BatchAttachments {
  files: number;
  notes: number;
  links: number;
  differs_from_primary: number;
  notes_updated: number;
  notes_kept_local: number;
  removed_not_restored: number;
  /** “与主 PDF 不同，已作为附件保存”: each file and the paper it went to. */
  differs: { file_name: string; title: string | null }[];
  /** “本地改过、未随 Zotero 更新”: each note and its paper. */
  kept: { note: string | null; title: string | null }[];
  /** “笔记过长”: each note not imported, by its first words. */
  tooLong: { external_id: string; preview: string }[];
}
export interface BatchFile {
  file_id: string;
  file_name: string;
  /** What the file becomes (ADR 0080): the paper's PDF or an attachment. */
  use: "primary-pdf" | "attachment" | null;
  size_bytes: number | null;
  action: "upload" | "hash";
  status: IntakeFileState;
  reason: string | null;
}
export interface BatchItemResult {
  sequence: number;
  record_index: number;
  external_id: string;
  disposition: IntakeDisposition;
  literature_id: string | null;
  reason: string | null;
  /** A `lookup` batch's line: its number and text as submitted. */
  line: { number: number; text: string } | null;
  /** `lookup-candidates` lines only: the possible works, at most three. */
  candidates: {
    title: string | null;
    first_author: string | null;
    publication_year: number | null;
  }[];
}

const text = (value: unknown) => (typeof value === "string" ? value : "");
const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;
const counts = <K extends string>(value: unknown, keys: readonly K[]) => {
  const item = value && typeof value === "object" ? (value as JsonRecord) : {};
  return Object.fromEntries(keys.map((key) => [key, count(item[key])])) as {
    [P in K]: number;
  };
};

const LOOKUP_COUNTS = [
  "lines",
  "recognized",
  "existing",
  "candidates",
  "unrecognized",
  "included",
  "rejected",
  "duplicates",
  "pending",
] as const;
function annotationDetail(
  value: unknown,
): BatchSummary["annotations"]["detail"] {
  const item = value && typeof value === "object" ? (value as JsonRecord) : {};
  if (!item.by_reason || typeof item.by_reason !== "object") return null;
  const byReason = counts(item.by_reason, INTAKE_ANNOTATION_REASONS);
  const detail = {
    importable: count(item.importable),
    imported: count(item.imported),
    reasons: INTAKE_ANNOTATION_REASONS.map(
      (reason) => [reason, byReason[reason]] as const,
    ).filter(([, n]) => n > 0),
  };
  return detail.importable || detail.imported || detail.reasons.length
    ? detail
    : null;
}
export function readSummary(value: unknown): BatchSummary {
  const item = record(value, "intake summary");
  const unread =
    item.records && typeof item.records === "object"
      ? (item.records as JsonRecord).clues_unread
      : undefined;
  const byReason =
    unread && typeof unread === "object"
      ? (unread as JsonRecord).by_reason
      : undefined;
  const reasons = Object.entries(UNREAD_REASONS)
    .map(
      ([reason, label]) =>
        [
          label,
          count(
            byReason && typeof byReason === "object"
              ? (byReason as JsonRecord)[reason]
              : 0,
          ),
        ] as const,
    )
    .filter(([, n]) => n > 0);
  return {
    unread: { total: reasons.reduce((sum, [, n]) => sum + n, 0), reasons },
    records: counts(item.records, [
      "created",
      "enriched",
      "matched",
      "conflicts",
      "rejected",
      "restored",
      "possible_duplicates",
      "pending_decision",
      "needs_metadata",
    ] as const),
    files: counts(item.files, [
      "upload",
      "hash",
      "uploaded",
      "existing",
      "attached",
      "conflicts",
      "missing",
      "unpaired",
    ] as const),
    attachments: readAttachments(item.attachments),
    annotations: {
      ...counts(item.annotations, [
        "supported",
        "unsupported",
        "deferred",
      ] as const),
      detail: annotationDetail(item.annotations),
    },
    excluded: (Array.isArray(item.excluded) ? item.excluded : []).map(
      (entry) => {
        const excluded = record(entry, "excluded");
        return { kind: text(excluded.kind), count: count(excluded.count) };
      },
    ),
    lookup:
      item.lookup && typeof item.lookup === "object"
        ? counts(item.lookup, LOOKUP_COUNTS)
        : null,
    path_folders:
      item.path_folders && typeof item.path_folders === "object"
        ? counts(item.path_folders, ["created", "reused", "placed"] as const)
        : null,
  };
}
function readAttachments(value: unknown): BatchAttachments | null {
  if (!value || typeof value !== "object") return null;
  const item = value as JsonRecord;
  const list = (key: string) =>
    (Array.isArray(item[key]) ? (item[key] as unknown[]) : []).map((entry) =>
      entry && typeof entry === "object" ? (entry as JsonRecord) : {},
    );
  const textOrNull = (v: unknown) =>
    typeof v === "string" && v.length ? v : null;
  return {
    ...counts(item, [
      "files",
      "notes",
      "links",
      "differs_from_primary",
      "notes_updated",
      "notes_kept_local",
      "removed_not_restored",
    ] as const),
    differs: list("differs_from_primary_items").map((entry) => ({
      file_name: text(entry.file_name),
      title: textOrNull(entry.title),
    })),
    kept: list("notes_kept_local_items").map((entry) => ({
      note: textOrNull(entry.display_title),
      title: textOrNull(entry.literature_title),
    })),
    tooLong: list("notes_too_long_items").map((entry) => ({
      external_id: text(entry.external_id),
      preview: text(entry.preview),
    })),
  };
}
const FILE_STATUS = [
  "pending",
  "uploaded",
  "existing",
  "attached",
  "conflict",
] as const;
/** A file's use as the lists write it (page specs “批次页” 2). */
export const FILE_USES = {
  "primary-pdf": "主 PDF",
  attachment: "附件",
} as const;
export function readFile(value: unknown): BatchFile {
  const item = record(value, "intake file");
  return {
    file_id: text(item.file_id),
    file_name: text(item.file_name),
    use:
      item.use === "primary-pdf" || item.use === "attachment" ? item.use : null,
    size_bytes: typeof item.size_bytes === "number" ? item.size_bytes : null,
    action: item.action === "hash" ? "hash" : "upload",
    status: (FILE_STATUS as readonly string[]).includes(text(item.status))
      ? (item.status as IntakeFileState)
      : "pending",
    reason: typeof item.reason === "string" ? item.reason : null,
  };
}
export function readResult(value: unknown): BatchItemResult {
  const item = record(value, "intake result");
  return {
    sequence: count(item.sequence),
    record_index: count(item.record_index),
    external_id: text(item.external_id),
    disposition: Object.hasOwn(DISPOSITIONS, text(item.disposition))
      ? (item.disposition as IntakeDisposition)
      : "rejected",
    literature_id:
      typeof item.literature_id === "string" ? item.literature_id : null,
    reason: typeof item.reason === "string" ? item.reason : null,
    line:
      item.line && typeof item.line === "object"
        ? {
            number: count((item.line as JsonRecord).number),
            text: text((item.line as JsonRecord).text),
          }
        : null,
    candidates: (Array.isArray(item.candidates) ? item.candidates : [])
      .slice(0, 3)
      .map((entry) => {
        const c = record(entry, "candidate");
        return {
          title: typeof c.title === "string" ? c.title : null,
          first_author:
            typeof c.first_author === "string" ? c.first_author : null,
          publication_year:
            typeof c.publication_year === "number" ? c.publication_year : null,
        };
      }),
  };
}

/** The source as the user knows it: the library's name, else the uploaded file. */
export function batchSource(batch: IntakeBatchSummary): string {
  const source = batch.source;
  const name =
    source?.name || batch.request.file_name || batch.label || "未命名来源";
  return source &&
    source.system &&
    source.identity !== "adhoc" &&
    source.system !== "file"
    ? `${name}（${systemName(source.system)}）`
    : name;
}
const SYSTEMS: Record<string, string> = {
  zotero: "Zotero",
  endnote: "EndNote",
};
const systemName = (system: string) => SYSTEMS[system] ?? system;

/**
 * Who started the batch, by name (page specs “任务”: 发起方): the person;
 * the browser extension for a saved web page; an Agent, whose own name a
 * batch does not keep; the command line; “设备” for a batch from a device
 * connection of before (ADR 0075), which are not looked up any more.
 */
export function initiator(batch: IntakeBatchSummary): string {
  const by = batch.initiated_by;
  if (by === "web-key")
    return batch.source?.system === "web-page" ||
      batch.request.format === "web-page"
      ? "浏览器扩展"
      : "Agent";
  if (by.startsWith("device:")) return "设备";
  return (
    { "local:web": "本人", "local:cli": "命令行", "local:mcp": "Agent" }[by] ??
    "本人"
  );
}

/** The formats an export may be read in, in the contract's order (literature materials 6.4.14). */
export const IMPORT_FORMATS = INTAKE_BIBLIOGRAPHY_FORMATS.map((value) => ({
  value,
  label: intakeStrings.formats[value],
}));
export const IMPORT_FILE_LIMIT = 7 * 1024 * 1024;

/** Files in a chosen folder by name; a size the source gave breaks ties. */
export function matchFile(
  folder: readonly File[],
  wanted: BatchFile,
): File | null {
  const candidates = folder.filter(
    (file) => file.name.toLowerCase() === wanted.file_name.toLowerCase(),
  );
  if (candidates.length <= 1) return candidates[0] ?? null;
  return (
    candidates.find((file) => file.size === wanted.size_bytes) ??
    candidates[0] ??
    null
  );
}

/** The shared hash, which also works on a plain-HTTP workbench (no SubtleCrypto). */
export async function sha256(file: Blob): Promise<string> {
  return bytesSha256(new Uint8Array(await file.arrayBuffer()));
}

export const DISPOSITIONS: Record<IntakeDisposition, string> = {
  created: "新增",
  enriched: "补全",
  matched: "已在文献库",
  restored: "恢复",
  conflict: "冲突",
  rejected: "未入库",
  // Kept on batches from before ADR 0079; nothing waits for one now.
  "pending-decision": "未入库",
  excluded: "不入库",
};
export const FILE_STATES: Record<IntakeFileState, string> = {
  pending: "待上传",
  uploaded: "已上传",
  existing: "已有",
  // Page specs “界面用词”: `attached`, once written 冲突.
  attached: "与主 PDF 不同，已作为附件保存",
  // Kept for batches from before ADR 0080.
  conflict: "冲突",
};
/**
 * What a batch did not import, by kind (technical 03 6.4.9; page specs
 * “批次页” 2): only what has no paper to hang on, and what is over a limit.
 * The kinds before ADR 0080 keep their names on old reports.
 */
const EXCLUDED: Record<string, string> = {
  "note-without-parent": "独立笔记",
  "trashed-item": "回收站里的条目",
  "child-without-parent": "找不到所属条目的附件",
  "invalid-file-reference": "无可用文件名的附件",
  "note-too-long": "笔记过长",
  "attachment-limit": "超出每篇 500 个附件的上限",
  "attachment-too-large": "超过单个附件大小上限",
  "standalone-file-missing": "未上传的独立文件",
  note: "笔记",
  notes: "笔记",
  "attachment-note": "附件笔记",
  "additional-file": "其他附件",
  "non-pdf-file": "非 PDF 附件",
  "extra-file": "其他附件",
  "linked-url": "链接",
  "linked-file": "链接文件",
  "annotation-standalone-file": "独立 PDF 上的批注",
  "annotation-other-file": "其他文件上的批注",
};
export const excludedName = (kind: string) => EXCLUDED[kind] ?? kind;

/** File recognition during preview (literature materials 6.4.6). */
export interface Recognition {
  state: "running" | "cancelled" | "done" | "idle";
  recognized: number;
  total: number;
}
export function readRecognition(value: unknown): Recognition | null {
  if (!value || typeof value !== "object") return null;
  const item = value as JsonRecord;
  const state = ["running", "cancelled", "done", "idle"].includes(
    text(item.state),
  )
    ? (item.state as Recognition["state"])
    : "idle";
  return {
    state,
    recognized: count(item.recognized),
    total: count(item.total),
  };
}
const list = (value: unknown) => (Array.isArray(value) ? value : []);
const nullable = (value: unknown) => (typeof value === "string" ? value : null);
const year = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) ? value : null;
/** One item of a batch (literature materials 6.4.10). */
export function readItem(value: unknown): IntakeBatchItem {
  const item = record(value, "intake item");
  const recognition =
    item.recognition && typeof item.recognition === "object"
      ? (item.recognition as JsonRecord)
      : null;
  return {
    item_id: text(item.item_id),
    origin:
      item.origin === "file" || item.origin === "page" ? item.origin : "data",
    sequence: typeof item.sequence === "number" ? item.sequence : null,
    record_index:
      typeof item.record_index === "number" ? item.record_index : null,
    external_id: nullable(item.external_id),
    title: nullable(item.title),
    file_name: nullable(item.file_name),
    recognition: recognition
      ? {
          state: ([
            "pending",
            "recognized",
            "candidates",
            "unrecognized",
            "cancelled",
          ].includes(text(recognition.state))
            ? recognition.state
            : "pending") as NonNullable<
            IntakeBatchItem["recognition"]
          >["state"],
          step: null,
          literature_id: null,
          candidates: list(recognition.candidates).map((entry) => {
            const c = record(entry, "candidate");
            return {
              candidate_id: text(c.candidate_id),
              title: nullable(c.title),
              authors: list(c.authors) as never,
              publication_year: year(c.publication_year),
              identifiers: list(c.identifiers) as never,
              source_name: text(c.source_name),
              similarity: count(c.similarity),
            };
          }),
        }
      : null,
    possible_duplicates: list(item.possible_duplicates).map((entry) => {
      const d = record(entry, "possible duplicate");
      return {
        literature_id: text(d.literature_id) as never,
        title: nullable(d.title),
        first_author: nullable(d.first_author),
        publication_year: year(d.publication_year),
        similarity: count(d.similarity),
      };
    }),
    unpaired: item.unpaired === true,
    disposition: Object.hasOwn(DISPOSITIONS, text(item.disposition))
      ? (item.disposition as IntakeDisposition)
      : null,
    ...(item.lookup && typeof item.lookup === "object"
      ? { lookup: readLookup(item.lookup as JsonRecord) }
      : {}),
  };
}
const LOOKUP_KINDS = ["doi", "arxiv", "pmid", "title"] as const;
const LOOKUP_OUTCOMES = [
  "pending",
  "recognized",
  "existing",
  "candidates",
  "unrecognized",
  "rejected",
  "duplicate",
] as const;
const LOOKUP_REFUSALS = [
  "lookup-unsupported-url",
  "lookup-too-short",
  "lookup-too-long",
  "duplicate-line",
] as const;
const oneOf = <T extends string>(values: readonly T[], value: unknown) =>
  (values as readonly unknown[]).includes(value) ? (value as T) : null;
/** One submitted line of a `lookup` batch (literature materials 6.4.10). */
function readLookup(value: JsonRecord): IntakeLookupItem {
  const found =
    value.found && typeof value.found === "object"
      ? (value.found as JsonRecord)
      : null;
  return {
    line: count(value.line),
    text: text(value.text),
    kind: oneOf(LOOKUP_KINDS, value.kind),
    reason: oneOf(LOOKUP_REFUSALS, value.reason),
    outcome: oneOf(LOOKUP_OUTCOMES, value.outcome) ?? "pending",
    found: found
      ? {
          title: nullable(found.title),
          first_author: nullable(found.first_author),
          publication_year: year(found.publication_year),
          identifiers: list(found.identifiers) as never,
        }
      : null,
  };
}
/**
 * The three kinds of item taken by a fixed rule (ADR 0079; page specs “批次
 * 页” 4): possible duplicates went in as new papers, files with several
 * possible works went in with an incomplete bibliography, unpaired files
 * did not go in.
 */
export type RuledKind = "duplicate" | "candidate" | "unpaired";
export function ruledKind(item: IntakeBatchItem): RuledKind | null {
  if (item.unpaired) return "unpaired";
  if (item.origin === "file" && item.recognition?.state === "candidates")
    return "candidate";
  if (item.possible_duplicates.length) return "duplicate";
  return null;
}
/** “Title · first author · year”, leaving out what is missing. */
export const candidateText = (c: {
  title: string | null;
  first_author?: string | null;
  authors?: readonly unknown[];
  publication_year: number | null;
}) =>
  [
    c.title ?? "无标题",
    c.first_author ?? authorName(c.authors?.[0]),
    c.publication_year ? String(c.publication_year) : "",
  ]
    .filter(Boolean)
    .join(" · ");
function authorName(author: unknown): string {
  if (!author || typeof author !== "object") return "";
  const a = author as JsonRecord;
  return text(a.display_name) || text(a.family_name);
}
export const PHASES: Record<
  NonNullable<IntakeBatch["progress"]>["phase"],
  string
> = {
  metadata: "书目入库",
  files: "等待文件",
  closing: "收尾",
};
/** “全文已取得 n / 总数 m，未取得 k（其中自动途径已试完 j）”, j left out at 0. */
export function fullTextLine(counts: IntakeBatch["full_text"]): string {
  return `全文已取得 ${counts.obtained.toLocaleString()} / 总数 ${counts.total.toLocaleString()}，未取得 ${counts.missing.toLocaleString()}${
    counts.exhausted
      ? `（其中自动途径已试完 ${counts.exhausted.toLocaleString()}）`
      : ""
  }`;
}
