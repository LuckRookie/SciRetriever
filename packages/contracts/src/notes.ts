import {
  ContractValidationError,
  parseAssetId,
  parseIdentifier,
  parseLiteratureId,
  parseUtcTimestamp,
  type Identifier,
  type LiteratureId,
} from "./index.js";
import { tagInteger, tagRecord } from "./tags.js";

/**
 * Paper-attached Markdown notes (ADR 0080, user-organization spec 5.9).
 * Notes are user knowledge rather than literature facts, and share the
 * 500-item per-paper attachment limit with files and links.
 */
export const NOTE_LIMITS = Object.freeze({
  title: 500,
  body: 200_000,
  preview: 200,
  display_title: 100,
});
export const NOTES_EXPORT_FORMAT = "sciretriever-notes";
export const NOTES_EXPORT_PAGE_LIMIT = 1000;

export const NOTE_AUTHOR_KINDS = ["human", "agent", "zotero"] as const;
export type NoteAuthorKind = (typeof NOTE_AUTHOR_KINDS)[number];

export interface LiteratureNoteSummary {
  readonly note_id: string;
  readonly literature_id: LiteratureId;
  readonly title: string | null;
  readonly display_title: string | null;
  readonly body_preview: string;
  readonly body_length: number;
  readonly revision: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly created_by_kind: NoteAuthorKind;
  readonly updated_by_kind: NoteAuthorKind;
  readonly source_ref: string | null;
  readonly removed_at: string | null;
}

export interface LiteratureNote {
  readonly note_id: string;
  readonly literature_id: LiteratureId;
  readonly title: string | null;
  readonly display_title: string | null;
  readonly body: string;
  readonly revision: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly created_by_kind: NoteAuthorKind;
  readonly updated_by_kind: NoteAuthorKind;
  readonly source_ref: string | null;
  readonly source_sha256: string | null;
  readonly removed_at: string | null;
}

export interface NoteRevisionConflictDetails {
  readonly revision: number;
  readonly updated_at: string;
  readonly updated_by_kind: NoteAuthorKind;
}

export interface NoteExportAllNote {
  readonly note_id: string;
  readonly title: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly created_by_kind: NoteAuthorKind;
  readonly updated_by_kind: NoteAuthorKind;
  readonly source_ref: string | null;
  readonly body: string;
}

export type NoteExportAllAttachment =
  | {
      readonly kind: "file";
      readonly label: string;
      readonly media_type: string;
      readonly byte_size: number;
      readonly sha256: string;
    }
  | {
      readonly kind: "link";
      readonly label: string;
      readonly url: string;
    };

export interface NoteExportAllLiterature {
  readonly literature_id: LiteratureId;
  readonly identifiers: readonly Identifier[];
  readonly title: string | null;
  readonly year: number | null;
  readonly notes: readonly NoteExportAllNote[];
  readonly attachments: readonly NoteExportAllAttachment[];
}

export interface NoteExportAllPage {
  readonly format: typeof NOTES_EXPORT_FORMAT;
  readonly version: 1;
  readonly exported_at: string;
  readonly literatures: readonly NoteExportAllLiterature[];
  readonly next_cursor: string | null;
}

export interface NoteExportAllRequest {
  readonly cursor: string | null;
  readonly limit: number;
}

export type NoteOperation =
  | {
      readonly operation: "list";
      readonly request: {
        readonly literature_id: LiteratureId;
        readonly include_removed?: boolean;
      };
    }
  | {
      readonly operation: "read";
      readonly request: { readonly note_id: string };
    }
  | {
      readonly operation: "export";
      readonly request: {
        readonly literature_id: LiteratureId;
        readonly format: "markdown" | "json";
      };
    }
  | {
      readonly operation: "export-all";
      readonly request: NoteExportAllRequest;
    }
  | {
      readonly operation: "create";
      readonly request: {
        readonly literature_id: LiteratureId;
        readonly title?: string | null;
        readonly body: string;
      };
    }
  | {
      readonly operation: "update";
      readonly request: {
        readonly note_id: string;
        readonly expected_revision: number;
        readonly title?: string | null;
        readonly body?: string;
      };
    }
  | {
      readonly operation: "remove" | "restore";
      readonly request: { readonly note_id: string };
    };

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const SHA256_RE = /^[0-9a-f]{64}$/u;
// eslint-disable-next-line no-control-regex
const BODY_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

function fail(): never {
  throw new ContractValidationError();
}

export function parseNoteId(value: unknown): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) fail();
  return value;
}

export function noteAuthorKind(actor: string): NoteAuthorKind {
  if (actor.startsWith("intake:")) return "zotero";
  if (
    /^account:[^/]+\/agent:/u.test(actor) ||
    actor.startsWith("mcp:") ||
    actor === "local:mcp" ||
    actor.startsWith("local:mcp:")
  )
    return "agent";
  return "human";
}

function parseAuthorKind(value: unknown): NoteAuthorKind {
  if (!(NOTE_AUTHOR_KINDS as readonly unknown[]).includes(value)) fail();
  return value as NoteAuthorKind;
}

/** Truncate to at most `max` UTF-16 code units without splitting a surrogate pair. */
export function truncateUtf16(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = max;
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
  }
  return value.slice(0, end);
}

export function noteDisplayTitle(
  title: string | null,
  body: string,
): string | null {
  if (title !== null && title.length > 0) return title;
  for (const rawLine of body.split("\n")) {
    const stripped = rawLine
      .trim()
      .replace(/^(?:[#>\s]+|(?:[-*+]|\d+[.)])\s+)+/u, "")
      .trim();
    if (stripped.length > 0)
      return truncateUtf16(stripped, NOTE_LIMITS.display_title);
  }
  return null;
}

export function notePreview(body: string): string {
  return truncateUtf16(body, NOTE_LIMITS.preview);
}

export type NoteTextValidationResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: "note-too-long" | "invalid" };

export function normalizeNoteBody(raw: string): NoteTextValidationResult {
  const normalized = raw.replace(/\r\n?/gu, "\n").normalize("NFC");
  if (BODY_CONTROL_RE.test(normalized)) return { ok: false, reason: "invalid" };
  if (normalized.length > NOTE_LIMITS.body)
    return { ok: false, reason: "note-too-long" };
  return { ok: true, value: normalized };
}

export function normalizeNoteTitle(
  raw: string | null | undefined,
):
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false; readonly reason: "note-too-long" | "invalid" } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (/[\r\n]/u.test(raw) || /[\p{Cc}\p{Cf}]/u.test(raw))
    return { ok: false, reason: "invalid" };
  const trimmed = raw.trim().normalize("NFC");
  if (!trimmed.length) return { ok: true, value: null };
  if (trimmed.length > NOTE_LIMITS.title)
    return { ok: false, reason: "note-too-long" };
  return { ok: true, value: trimmed };
}

function optional(r: Record<string, unknown>, keys: readonly string[]) {
  for (const key of Object.keys(r)) if (!keys.includes(key)) fail();
}

export function parseNoteExportAllRequest(
  value: unknown,
): NoteExportAllRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail();
  const raw = value as Record<string, unknown>;
  optional(raw, ["cursor", "limit"]);
  const cursor =
    raw.cursor === undefined || raw.cursor === null ? null : raw.cursor;
  if (
    cursor !== null &&
    (typeof cursor !== "string" || !cursor.length || cursor.length > 1024)
  )
    fail();
  const limit = raw.limit === undefined ? 100 : tagInteger(raw.limit, 1);
  if (limit > NOTES_EXPORT_PAGE_LIMIT) fail();
  return Object.freeze({ cursor, limit });
}

export function parseNoteOperation(value: unknown): NoteOperation {
  const e = tagRecord(value, ["operation", "request"]),
    op = e.operation;
  if (!e.request || typeof e.request !== "object" || Array.isArray(e.request))
    fail();
  const r = e.request as Record<string, unknown>;
  if (op === "list") {
    optional(r, ["literature_id", "include_removed"]);
    if (
      r.include_removed !== undefined &&
      typeof r.include_removed !== "boolean"
    )
      fail();
    return Object.freeze({
      operation: op,
      request: Object.freeze({
        literature_id: parseLiteratureId(r.literature_id),
        ...(r.include_removed === undefined
          ? {}
          : { include_removed: r.include_removed }),
      }),
    });
  }
  if (op === "read" || op === "remove" || op === "restore") {
    tagRecord(r, ["note_id"]);
    return Object.freeze({
      operation: op,
      request: Object.freeze({ note_id: parseNoteId(r.note_id) }),
    });
  }
  if (op === "export") {
    tagRecord(r, ["literature_id", "format"]);
    if (r.format !== "markdown" && r.format !== "json") fail();
    return Object.freeze({
      operation: op,
      request: Object.freeze({
        literature_id: parseLiteratureId(r.literature_id),
        format: r.format,
      }),
    });
  }
  if (op === "export-all") {
    return Object.freeze({
      operation: op,
      request: parseNoteExportAllRequest(r),
    });
  }
  if (op === "create") {
    optional(r, ["literature_id", "title", "body"]);
    if (typeof r.body !== "string") fail();
    if (
      r.title !== undefined &&
      r.title !== null &&
      typeof r.title !== "string"
    )
      fail();
    return Object.freeze({
      operation: op,
      request: Object.freeze({
        literature_id: parseLiteratureId(r.literature_id),
        ...(r.title === undefined ? {} : { title: r.title }),
        body: r.body,
      }),
    });
  }
  if (op === "update") {
    optional(r, ["note_id", "expected_revision", "title", "body"]);
    if (!("note_id" in r) || !("expected_revision" in r)) fail();
    if (r.title === undefined && r.body === undefined) fail();
    if (
      r.title !== undefined &&
      r.title !== null &&
      typeof r.title !== "string"
    )
      fail();
    if (r.body !== undefined && typeof r.body !== "string") fail();
    return Object.freeze({
      operation: op,
      request: Object.freeze({
        note_id: parseNoteId(r.note_id),
        expected_revision: tagInteger(r.expected_revision, 1),
        ...(r.title === undefined ? {} : { title: r.title }),
        ...(r.body === undefined ? {} : { body: r.body }),
      }),
    });
  }
  return fail();
}

export function parseLiteratureNoteSummary(
  value: unknown,
): LiteratureNoteSummary {
  const r = tagRecord(value, [
    "note_id",
    "literature_id",
    "title",
    "display_title",
    "body_preview",
    "body_length",
    "revision",
    "created_at",
    "updated_at",
    "created_by_kind",
    "updated_by_kind",
    "source_ref",
    "removed_at",
  ]);
  if (r.title !== null && typeof r.title !== "string") fail();
  if (r.display_title !== null && typeof r.display_title !== "string") fail();
  if (typeof r.body_preview !== "string") fail();
  if (r.source_ref !== null && typeof r.source_ref !== "string") fail();
  return Object.freeze({
    note_id: parseNoteId(r.note_id),
    literature_id: parseLiteratureId(r.literature_id),
    title: r.title,
    display_title: r.display_title,
    body_preview: r.body_preview,
    body_length: tagInteger(r.body_length),
    revision: tagInteger(r.revision, 1),
    created_at: parseUtcTimestamp(r.created_at),
    updated_at: parseUtcTimestamp(r.updated_at),
    created_by_kind: parseAuthorKind(r.created_by_kind),
    updated_by_kind: parseAuthorKind(r.updated_by_kind),
    source_ref: r.source_ref,
    removed_at: r.removed_at === null ? null : parseUtcTimestamp(r.removed_at),
  });
}

export function parseLiteratureNote(value: unknown): LiteratureNote {
  const r = tagRecord(value, [
    "note_id",
    "literature_id",
    "title",
    "display_title",
    "body",
    "revision",
    "created_at",
    "updated_at",
    "created_by_kind",
    "updated_by_kind",
    "source_ref",
    "source_sha256",
    "removed_at",
  ]);
  if (r.title !== null && typeof r.title !== "string") fail();
  if (r.display_title !== null && typeof r.display_title !== "string") fail();
  if (typeof r.body !== "string") fail();
  if (r.source_ref !== null && typeof r.source_ref !== "string") fail();
  if (
    r.source_sha256 !== null &&
    (typeof r.source_sha256 !== "string" || !SHA256_RE.test(r.source_sha256))
  )
    fail();
  return Object.freeze({
    note_id: parseNoteId(r.note_id),
    literature_id: parseLiteratureId(r.literature_id),
    title: r.title,
    display_title: r.display_title,
    body: r.body,
    revision: tagInteger(r.revision, 1),
    created_at: parseUtcTimestamp(r.created_at),
    updated_at: parseUtcTimestamp(r.updated_at),
    created_by_kind: parseAuthorKind(r.created_by_kind),
    updated_by_kind: parseAuthorKind(r.updated_by_kind),
    source_ref: r.source_ref,
    source_sha256: r.source_sha256,
    removed_at: r.removed_at === null ? null : parseUtcTimestamp(r.removed_at),
  });
}

export function parseNoteExportAllPage(value: unknown): NoteExportAllPage {
  const r = tagRecord(value, [
    "format",
    "version",
    "exported_at",
    "literatures",
    "next_cursor",
  ]);
  if (r.format !== NOTES_EXPORT_FORMAT || r.version !== 1) fail();
  if (!Array.isArray(r.literatures)) fail();
  if (
    r.next_cursor !== null &&
    (typeof r.next_cursor !== "string" || !r.next_cursor.length)
  )
    fail();
  const literatures = r.literatures.map((entry: unknown) => {
    const item = tagRecord(entry, [
      "literature_id",
      "identifiers",
      "title",
      "year",
      "notes",
      "attachments",
    ]);
    if (item.title !== null && typeof item.title !== "string") fail();
    if (
      item.year !== null &&
      (typeof item.year !== "number" || !Number.isSafeInteger(item.year))
    )
      fail();
    if (!Array.isArray(item.identifiers)) fail();
    if (!Array.isArray(item.notes)) fail();
    if (!Array.isArray(item.attachments)) fail();
    return Object.freeze({
      literature_id: parseLiteratureId(item.literature_id),
      identifiers: Object.freeze(item.identifiers.map(parseIdentifier)),
      title: item.title,
      year: item.year,
      notes: Object.freeze(
        item.notes.map((n: unknown) => {
          const note = tagRecord(n, [
            "note_id",
            "title",
            "created_at",
            "updated_at",
            "created_by_kind",
            "updated_by_kind",
            "source_ref",
            "body",
          ]);
          if (note.title !== null && typeof note.title !== "string") fail();
          if (note.source_ref !== null && typeof note.source_ref !== "string")
            fail();
          if (typeof note.body !== "string") fail();
          return Object.freeze({
            note_id: parseNoteId(note.note_id),
            title: note.title,
            created_at: parseUtcTimestamp(note.created_at),
            updated_at: parseUtcTimestamp(note.updated_at),
            created_by_kind: parseAuthorKind(note.created_by_kind),
            updated_by_kind: parseAuthorKind(note.updated_by_kind),
            source_ref: note.source_ref,
            body: note.body,
          });
        }),
      ),
      attachments: Object.freeze(
        item.attachments.map((a: unknown): NoteExportAllAttachment => {
          if (!a || typeof a !== "object" || Array.isArray(a)) fail();
          const kind = (a as Record<string, unknown>).kind;
          if (kind === "file") {
            const f = tagRecord(a, [
              "kind",
              "label",
              "media_type",
              "byte_size",
              "sha256",
            ]);
            if (
              typeof f.label !== "string" ||
              typeof f.media_type !== "string" ||
              typeof f.sha256 !== "string" ||
              !SHA256_RE.test(f.sha256)
            )
              fail();
            return Object.freeze({
              kind: "file" as const,
              label: f.label,
              media_type: f.media_type,
              byte_size: tagInteger(f.byte_size, 1),
              sha256: f.sha256,
            });
          }
          if (kind === "link") {
            const l = tagRecord(a, ["kind", "label", "url"]);
            if (typeof l.label !== "string" || typeof l.url !== "string")
              fail();
            return Object.freeze({
              kind: "link" as const,
              label: l.label,
              url: l.url,
            });
          }
          return fail();
        }),
      ),
    });
  });
  return Object.freeze({
    format: NOTES_EXPORT_FORMAT,
    version: 1 as const,
    exported_at: parseUtcTimestamp(r.exported_at),
    literatures: Object.freeze(literatures),
    next_cursor: r.next_cursor,
  });
}

function escapeMarkdownLinkLabel(label: string): string {
  return label.replace(/[\\[\]]/gu, "\\$&");
}

function escapeMarkdownLinkDestination(url: string): string {
  return url.replace(/[\\()]/gu, "\\$&");
}

export function notesMarkdown(
  header: { readonly title: string; readonly byline: string },
  notes: readonly LiteratureNote[],
  attachments: {
    readonly files: readonly {
      readonly label: string;
      readonly media_type: string;
      readonly sha256: string;
    }[];
    readonly links: readonly {
      readonly label: string;
      readonly url: string;
    }[];
  },
): string {
  const lines: string[] = [`# ${header.title}`];
  if (header.byline) lines.push("", header.byline);
  for (const note of notes) {
    const heading = note.display_title ?? "无标题笔记";
    const meta = [
      `创建 ${note.created_at}`,
      `修改 ${note.updated_at}`,
      `作者 ${note.updated_by_kind}`,
      ...(note.source_ref ? [`来源 ${note.source_ref}`] : []),
    ].join(" · ");
    lines.push("", `## ${heading}`, meta, "", note.body);
  }
  if (attachments.files.length || attachments.links.length) {
    lines.push("", "## 附件", "");
    for (const file of attachments.files)
      lines.push(`- ${file.label} (${file.media_type}, sha256:${file.sha256})`);
    for (const link of attachments.links)
      lines.push(
        `- [${escapeMarkdownLinkLabel(link.label)}](${escapeMarkdownLinkDestination(link.url)})`,
      );
  }
  return lines.join("\n") + "\n";
}

export { parseAssetId };
