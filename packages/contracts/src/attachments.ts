import {
  ContractValidationError,
  parseAssetId,
  parseIntakeFileName,
  parseLiteratureId,
  parseUtcTimestamp,
  type LiteratureId,
} from "./index.js";
import {
  parseLiteratureNoteSummary,
  type LiteratureNoteSummary,
} from "./notes.js";
import { tagInteger, tagRecord } from "./tags.js";

/**
 * Paper attachments and links (ADR 0080, literature spec 5.6).
 * Files reference immutable content-addressed Asset rows without copying bytes;
 * links store validated http/https URLs. Neither changes literature facts.
 */
export const ATTACHMENT_LIMITS = Object.freeze({
  max_per_literature: 500,
  max_file_bytes: 200 * 1024 * 1024,
  chunk_max_bytes: 192 * 1024,
  label_max_length: 255,
  url_max_length: 2048,
});

export const ATTACHMENT_EXTENSION_MEDIA_TYPES: Readonly<
  Record<string, string>
> = Object.freeze({
  ".pdf": "application/pdf",
  ".html": "text/html",
  ".htm": "text/html",
  ".xhtml": "application/xhtml+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".xml": "application/xml",
  ".epub": "application/epub+zip",
  ".zip": "application/zip",
  ".rtf": "application/rtf",
  ".doc": "application/msword",
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
});

/** Infer an attachment's declared media type from its source declaration or file name (spec 5.6.1). */
export function inferAttachmentMediaType(
  declared: string | null | undefined,
  fileName: string,
): string {
  const cleaned = declared?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (cleaned.length > 0) {
    if (cleaned === "pdf") return "application/pdf";
    if (MEDIA_TYPE_RE.test(cleaned)) return cleaned;
    const byShort = ATTACHMENT_EXTENSION_MEDIA_TYPES[`.${cleaned}`];
    if (byShort) return byShort;
  }
  const dot = fileName.lastIndexOf(".");
  if (dot >= 0) {
    const ext = fileName.slice(dot).toLowerCase();
    const mapped = ATTACHMENT_EXTENSION_MEDIA_TYPES[ext];
    if (mapped) return mapped;
  }
  return "application/octet-stream";
}

export type AttachmentSelector =
  | { readonly kind: "file"; readonly attachment_id: string }
  | { readonly kind: "link"; readonly link_id: string };

export interface AttachmentPrimaryPdf {
  readonly asset_id: string;
  /** The original file name when the catalog knows one; null otherwise (the page shows “主 PDF”). */
  readonly file_name: string | null;
  readonly byte_size: number;
  readonly sha256: string;
}

export interface AttachmentFileItem {
  readonly attachment_id: string;
  readonly literature_id: LiteratureId;
  readonly asset_id: string;
  readonly label: string;
  readonly media_type: string;
  readonly byte_size: number;
  readonly sha256: string;
  readonly source_ref: string | null;
  readonly added_at: string;
  readonly removed_at: string | null;
}

export interface AttachmentLinkItem {
  readonly link_id: string;
  readonly literature_id: LiteratureId;
  readonly url: string;
  readonly label: string;
  readonly source_ref: string | null;
  readonly added_at: string;
  readonly removed_at: string | null;
}

export interface AttachmentListResult {
  readonly primary_pdf: AttachmentPrimaryPdf | null;
  readonly notes: readonly LiteratureNoteSummary[];
  readonly files: readonly AttachmentFileItem[];
  readonly links: readonly AttachmentLinkItem[];
}

export interface AttachmentReadChunkResult {
  readonly attachment_id: string;
  readonly sha256: string;
  readonly byte_size: number;
  readonly offset: number;
  readonly bytes_base64: string;
  readonly eof: boolean;
}

export interface AttachmentUploadBeginResult {
  readonly upload_id: string;
  readonly max_chunk_bytes: number;
  readonly expires_at: string;
}

export interface AttachmentUploadAppendResult {
  readonly received_bytes: number;
}

export interface AttachmentSetPrimaryResult {
  readonly literature_id: LiteratureId;
  readonly attachment_id: string;
  readonly new_primary_asset_id: string;
  readonly previous_primary_asset_id: string | null;
  readonly previous_primary_attachment: AttachmentFileItem | null;
}

export type AttachmentOperation =
  | {
      readonly operation: "list";
      readonly request: {
        readonly literature_id: LiteratureId;
        readonly include_removed?: boolean;
      };
    }
  | {
      readonly operation: "read-chunk";
      readonly request: {
        readonly attachment_id: string;
        readonly expected_sha256: string;
        readonly offset: number;
        readonly max_bytes: number;
      };
    }
  | {
      readonly operation: "upload-begin";
      readonly request: {
        readonly literature_id: LiteratureId;
        readonly file_name: string;
        readonly sha256: string;
        readonly byte_size: number;
        readonly media_type?: string | null;
      };
    }
  | {
      readonly operation: "upload-append";
      readonly request: {
        readonly upload_id: string;
        readonly offset: number;
        readonly bytes_base64: string;
      };
    }
  | {
      readonly operation: "add-file";
      readonly request: {
        readonly upload_id: string;
        readonly label?: string | null;
      };
    }
  | {
      readonly operation: "add-link";
      readonly request: {
        readonly literature_id: LiteratureId;
        readonly url: string;
        readonly label?: string | null;
      };
    }
  | {
      readonly operation: "rename";
      readonly request: {
        readonly attachment: AttachmentSelector;
        readonly label: string;
      };
    }
  | {
      readonly operation: "update-link";
      readonly request: {
        readonly link_id: string;
        readonly url: string;
      };
    }
  | {
      readonly operation: "remove" | "restore";
      readonly request: {
        readonly attachment: AttachmentSelector;
      };
    }
  | {
      readonly operation: "set-primary";
      readonly request: {
        readonly attachment_id: string;
      };
    };

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const SHA256_RE = /^[0-9a-f]{64}$/u;
const MEDIA_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/iu;

function fail(): never {
  throw new ContractValidationError();
}

function optional(r: Record<string, unknown>, keys: readonly string[]) {
  for (const key of Object.keys(r)) if (!keys.includes(key)) fail();
}

export function parseAttachmentId(value: unknown): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) fail();
  return value;
}

export function parseAttachmentLabel(value: unknown): string {
  if (typeof value !== "string" || /[\p{Cc}\p{Cf}]/u.test(value)) fail();
  const normalized = value.trim().normalize("NFC");
  if (
    !normalized.length ||
    normalized.length > ATTACHMENT_LIMITS.label_max_length
  )
    fail();
  return normalized;
}

/**
 * Validate a link URL per spec 5.6.2:
 * http/https only, <= 2,048 chars, no username/password, no control chars or
 * whitespace; preserves trimmed raw string without rewriting.
 */
export function validateAttachmentUrl(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    !trimmed.length ||
    trimmed.length > ATTACHMENT_LIMITS.url_max_length ||
    /[\p{Cc}\p{Cf}\s]/u.test(trimmed)
  )
    return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (!parsed.hostname) return null;
  return trimmed;
}

export function parseAttachmentSelector(value: unknown): AttachmentSelector {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail();
  const kind = (value as Record<string, unknown>).kind;
  if (kind === "file") {
    const r = tagRecord(value, ["kind", "attachment_id"]);
    return Object.freeze({
      kind: "file" as const,
      attachment_id: parseAttachmentId(r.attachment_id),
    });
  }
  if (kind === "link") {
    const r = tagRecord(value, ["kind", "link_id"]);
    return Object.freeze({
      kind: "link" as const,
      link_id: parseAttachmentId(r.link_id),
    });
  }
  return fail();
}

export function parseAttachmentOperation(value: unknown): AttachmentOperation {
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
  if (op === "read-chunk") {
    tagRecord(r, ["attachment_id", "expected_sha256", "offset", "max_bytes"]);
    if (
      typeof r.expected_sha256 !== "string" ||
      !SHA256_RE.test(r.expected_sha256)
    )
      fail();
    const max_bytes = tagInteger(r.max_bytes, 1);
    if (max_bytes > ATTACHMENT_LIMITS.chunk_max_bytes) fail();
    return Object.freeze({
      operation: op,
      request: Object.freeze({
        attachment_id: parseAttachmentId(r.attachment_id),
        expected_sha256: r.expected_sha256,
        offset: tagInteger(r.offset, 0),
        max_bytes,
      }),
    });
  }
  if (op === "upload-begin") {
    optional(r, [
      "literature_id",
      "file_name",
      "sha256",
      "byte_size",
      "media_type",
    ]);
    if (
      !("literature_id" in r) ||
      !("file_name" in r) ||
      !("sha256" in r) ||
      !("byte_size" in r)
    )
      fail();
    if (typeof r.sha256 !== "string" || !SHA256_RE.test(r.sha256)) fail();
    if (
      typeof r.byte_size !== "number" ||
      !Number.isSafeInteger(r.byte_size) ||
      r.byte_size < 0
    )
      fail();
    if (
      r.media_type !== undefined &&
      r.media_type !== null &&
      (typeof r.media_type !== "string" ||
        !MEDIA_TYPE_RE.test(r.media_type.trim()))
    )
      fail();
    return Object.freeze({
      operation: op,
      request: Object.freeze({
        literature_id: parseLiteratureId(r.literature_id),
        file_name: parseIntakeFileName(r.file_name),
        sha256: r.sha256,
        byte_size: r.byte_size,
        ...(r.media_type === undefined
          ? {}
          : {
              media_type:
                r.media_type === null
                  ? null
                  : r.media_type.trim().toLowerCase(),
            }),
      }),
    });
  }
  if (op === "upload-append") {
    tagRecord(r, ["upload_id", "offset", "bytes_base64"]);
    if (typeof r.upload_id !== "string" || !UUID_RE.test(r.upload_id)) fail();
    if (typeof r.bytes_base64 !== "string") fail();
    return Object.freeze({
      operation: op,
      request: Object.freeze({
        upload_id: r.upload_id,
        offset: tagInteger(r.offset, 0),
        bytes_base64: r.bytes_base64,
      }),
    });
  }
  if (op === "add-file") {
    optional(r, ["upload_id", "label"]);
    if (typeof r.upload_id !== "string" || !UUID_RE.test(r.upload_id)) fail();
    return Object.freeze({
      operation: op,
      request: Object.freeze({
        upload_id: r.upload_id,
        ...(r.label === undefined
          ? {}
          : {
              label: r.label === null ? null : parseAttachmentLabel(r.label),
            }),
      }),
    });
  }
  if (op === "add-link") {
    optional(r, ["literature_id", "url", "label"]);
    if (!("literature_id" in r) || typeof r.url !== "string") fail();
    return Object.freeze({
      operation: op,
      request: Object.freeze({
        literature_id: parseLiteratureId(r.literature_id),
        url: r.url,
        ...(r.label === undefined
          ? {}
          : {
              label: r.label === null ? null : parseAttachmentLabel(r.label),
            }),
      }),
    });
  }
  if (op === "rename") {
    tagRecord(r, ["attachment", "label"]);
    return Object.freeze({
      operation: op,
      request: Object.freeze({
        attachment: parseAttachmentSelector(r.attachment),
        label: parseAttachmentLabel(r.label),
      }),
    });
  }
  if (op === "update-link") {
    tagRecord(r, ["link_id", "url"]);
    if (typeof r.url !== "string") fail();
    return Object.freeze({
      operation: op,
      request: Object.freeze({
        link_id: parseAttachmentId(r.link_id),
        url: r.url,
      }),
    });
  }
  if (op === "remove" || op === "restore") {
    tagRecord(r, ["attachment"]);
    return Object.freeze({
      operation: op,
      request: Object.freeze({
        attachment: parseAttachmentSelector(r.attachment),
      }),
    });
  }
  if (op === "set-primary") {
    tagRecord(r, ["attachment_id"]);
    return Object.freeze({
      operation: op,
      request: Object.freeze({
        attachment_id: parseAttachmentId(r.attachment_id),
      }),
    });
  }
  return fail();
}

export function parseAttachmentFileItem(value: unknown): AttachmentFileItem {
  const r = tagRecord(value, [
    "attachment_id",
    "literature_id",
    "asset_id",
    "label",
    "media_type",
    "byte_size",
    "sha256",
    "source_ref",
    "added_at",
    "removed_at",
  ]);
  if (typeof r.media_type !== "string" || !r.media_type.trim()) fail();
  if (typeof r.sha256 !== "string" || !SHA256_RE.test(r.sha256)) fail();
  if (r.source_ref !== null && typeof r.source_ref !== "string") fail();
  return Object.freeze({
    attachment_id: parseAttachmentId(r.attachment_id),
    literature_id: parseLiteratureId(r.literature_id),
    asset_id: parseAssetId(r.asset_id),
    label: parseAttachmentLabel(r.label),
    media_type: r.media_type,
    byte_size: tagInteger(r.byte_size, 1),
    sha256: r.sha256,
    source_ref: r.source_ref,
    added_at: parseUtcTimestamp(r.added_at),
    removed_at: r.removed_at === null ? null : parseUtcTimestamp(r.removed_at),
  });
}

export function parseAttachmentLinkItem(value: unknown): AttachmentLinkItem {
  const r = tagRecord(value, [
    "link_id",
    "literature_id",
    "url",
    "label",
    "source_ref",
    "added_at",
    "removed_at",
  ]);
  if (typeof r.url !== "string" || !r.url.length) fail();
  if (r.source_ref !== null && typeof r.source_ref !== "string") fail();
  return Object.freeze({
    link_id: parseAttachmentId(r.link_id),
    literature_id: parseLiteratureId(r.literature_id),
    url: r.url,
    label: parseAttachmentLabel(r.label),
    source_ref: r.source_ref,
    added_at: parseUtcTimestamp(r.added_at),
    removed_at: r.removed_at === null ? null : parseUtcTimestamp(r.removed_at),
  });
}

export function parseAttachmentListResult(
  value: unknown,
): AttachmentListResult {
  const r = tagRecord(value, ["primary_pdf", "notes", "files", "links"]);
  let primary_pdf: AttachmentPrimaryPdf | null = null;
  if (r.primary_pdf !== null) {
    const p = tagRecord(r.primary_pdf, [
      "asset_id",
      "file_name",
      "byte_size",
      "sha256",
    ]);
    if (
      p.file_name !== null &&
      (typeof p.file_name !== "string" || !p.file_name.length)
    )
      fail();
    if (typeof p.sha256 !== "string" || !SHA256_RE.test(p.sha256)) fail();
    primary_pdf = Object.freeze({
      asset_id: parseAssetId(p.asset_id),
      file_name: p.file_name,
      byte_size: tagInteger(p.byte_size, 1),
      sha256: p.sha256,
    });
  }
  if (
    !Array.isArray(r.notes) ||
    !Array.isArray(r.files) ||
    !Array.isArray(r.links)
  )
    fail();
  return Object.freeze({
    primary_pdf,
    notes: Object.freeze(r.notes.map(parseLiteratureNoteSummary)),
    files: Object.freeze(r.files.map(parseAttachmentFileItem)),
    links: Object.freeze(r.links.map(parseAttachmentLinkItem)),
  });
}

export function parseAttachmentSetPrimaryResult(
  value: unknown,
): AttachmentSetPrimaryResult {
  const r = tagRecord(value, [
    "literature_id",
    "attachment_id",
    "new_primary_asset_id",
    "previous_primary_asset_id",
    "previous_primary_attachment",
  ]);
  return Object.freeze({
    literature_id: parseLiteratureId(r.literature_id),
    attachment_id: parseAttachmentId(r.attachment_id),
    new_primary_asset_id: parseAssetId(r.new_primary_asset_id),
    previous_primary_asset_id:
      r.previous_primary_asset_id === null
        ? null
        : parseAssetId(r.previous_primary_asset_id),
    previous_primary_attachment:
      r.previous_primary_attachment === null
        ? null
        : parseAttachmentFileItem(r.previous_primary_attachment),
  });
}
