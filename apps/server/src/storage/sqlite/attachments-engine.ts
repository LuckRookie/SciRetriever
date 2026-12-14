import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  ATTACHMENT_LIMITS,
  noteAuthorKind,
  noteDisplayTitle,
  notePreview,
  type AttachmentFileItem,
  type AttachmentLinkItem,
  type AttachmentListResult,
  type AttachmentPrimaryPdf,
  type AttachmentSelector,
  type AttachmentSetPrimaryResult,
  type LiteratureId,
  type LiteratureNote,
  type LiteratureNoteSummary,
  type NoteExportAllAttachment,
  type NoteExportAllNote,
} from "@sciretriever/contracts";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  beginCatalogWrite,
  commitCatalogWrite,
}: typeof import("./catalog-write.js") = await import(
  new URL("./catalog-write" + suffix, import.meta.url).href
);
const {
  readableLiteratureSql,
  visibleLiteratureSql,
  visibleObjectSql,
}: typeof import("./intake-visibility.js") = await import(
  new URL("./intake-visibility" + suffix, import.meta.url).href
);
const {
  historicalCollectionSql,
  storedLibraryState,
}: typeof import("./library-state.js") = await import(
  new URL("./library-state" + suffix, import.meta.url).href
);
const { recomputeDocumentDefault }: typeof import("./document-defaults.js") =
  await import(new URL("./document-defaults" + suffix, import.meta.url).href);

export interface StoredAttachmentAsset {
  readonly attachment_id: string;
  readonly literature_id: LiteratureId;
  readonly asset_id: string;
  readonly label: string;
  readonly media_type: string;
  readonly asset_media_type: string;
  readonly sha256: string;
  readonly byte_size: number;
  readonly relative_path: string;
}

export type AttachmentAddFileStorageResult =
  | {
      readonly kind: "attachment";
      readonly attachment: AttachmentFileItem;
      readonly created: boolean;
    }
  | {
      readonly kind: "already-primary";
      readonly primary_pdf: AttachmentPrimaryPdf;
    }
  | { readonly kind: "removed-not-restored" };

export type AttachmentImportLinkStorageResult =
  | { readonly kind: "created"; readonly link: AttachmentLinkItem }
  | { readonly kind: "existing"; readonly link: AttachmentLinkItem }
  | { readonly kind: "removed-not-restored" }
  | { readonly kind: "limit" };

export interface StoredPdfAttachmentAsset {
  readonly asset_id: string;
  readonly sha256: string;
  readonly size_bytes: number;
  readonly media_type: string;
  readonly relative_path: string;
}

export type AttachmentStorageCommand =
  | {
      readonly kind: "list";
      readonly literature_id: LiteratureId;
      readonly include_removed: boolean;
    }
  | {
      readonly kind: "get-file-bytes";
      readonly attachment_id: string;
      readonly expected_sha256: string;
    }
  | {
      readonly kind: "find-pdf-by-sha256";
      readonly literature_id: LiteratureId;
      readonly sha256: string;
    }
  | {
      readonly kind: "check-intake-source-ref";
      readonly literature_id: LiteratureId;
      readonly source_ref: string;
    }
  | {
      readonly kind: "prepare-file";
      readonly literature_id: LiteratureId;
      readonly sha256: string;
      readonly byte_size: number;
      readonly source_ref?: string | null;
      readonly restore_removed?: boolean;
    }
  | {
      readonly kind: "add-file";
      readonly literature_id: LiteratureId;
      readonly sha256: string;
      readonly byte_size: number;
      readonly media_type: string;
      readonly relative_path: string;
      readonly label: string;
      readonly source_ref: string | null;
      readonly restore_removed?: boolean;
      readonly now: string;
    }
  | {
      readonly kind: "add-link";
      readonly literature_id: LiteratureId;
      readonly url: string;
      readonly label: string;
      readonly source_ref: string | null;
      readonly now: string;
    }
  | {
      readonly kind: "import-link";
      readonly literature_id: LiteratureId;
      readonly url: string;
      readonly label: string;
      readonly source_ref: string | null;
      readonly now: string;
    }
  | {
      readonly kind: "rename";
      readonly attachment: AttachmentSelector;
      readonly label: string;
    }
  | {
      readonly kind: "update-link";
      readonly link_id: string;
      readonly url: string;
    }
  | {
      readonly kind: "remove";
      readonly attachment: AttachmentSelector;
      readonly now: string;
    }
  | {
      readonly kind: "restore";
      readonly attachment: AttachmentSelector;
    }
  | {
      readonly kind: "set-primary-prepare";
      readonly attachment_id: string;
    }
  | {
      readonly kind: "set-primary-commit";
      readonly attachment_id: string;
      readonly expected_asset_id: string;
      readonly expected_sha256: string;
      readonly now: string;
    };

export type NoteStorageCommand =
  | {
      readonly kind: "list";
      readonly literature_id: LiteratureId;
      readonly include_removed: boolean;
    }
  | {
      readonly kind: "read";
      readonly note_id: string;
    }
  | {
      readonly kind: "find-by-source-ref";
      readonly literature_id: LiteratureId;
      readonly source_ref: string;
    }
  | {
      readonly kind: "export";
      readonly literature_id: LiteratureId;
    }
  | {
      readonly kind: "export-all";
      readonly after_literature_id: string | null;
      readonly resume?: NoteExportAllResume | null;
      readonly limit: number;
      readonly max_bytes?: number;
    }
  | {
      readonly kind: "create";
      readonly literature_id: LiteratureId;
      readonly title: string | null;
      readonly body: string;
      readonly actor: string;
      readonly now: string;
      readonly source_ref: string | null;
      readonly source_sha256: string | null;
    }
  | {
      readonly kind: "update";
      readonly note_id: string;
      readonly expected_revision: number;
      readonly title?: string | null;
      readonly body?: string;
      readonly source_sha256?: string;
      readonly actor: string;
      readonly now: string;
    }
  | {
      readonly kind: "remove";
      readonly note_id: string;
      readonly now: string;
    }
  | {
      readonly kind: "restore";
      readonly note_id: string;
    };

export interface NoteExportAllStorageEntry {
  readonly literature_id: LiteratureId;
  readonly identifiers: readonly {
    readonly namespace: unknown;
    readonly value: unknown;
  }[];
  readonly title: string | null;
  readonly year: number | null;
  readonly notes: readonly NoteExportAllNote[];
  readonly attachments: readonly NoteExportAllAttachment[];
}

export interface NoteExportAllResume {
  readonly literature_id: LiteratureId;
  readonly after_note_created_at: string;
  readonly after_note_id: string;
}

export interface NoteExportAllStoragePage {
  readonly items: readonly NoteExportAllStorageEntry[];
  readonly more: boolean;
  readonly next_resume?: NoteExportAllResume | null;
}

/**
 * Per-page serialized byte budget for `export-all` so one page stays safely
 * under the 4 MiB MCP response envelope even when a single paper holds many
 * maximum-length notes.
 */
export const NOTES_EXPORT_ALL_MAX_BYTES = 3 * 1024 * 1024;
const EXPORT_ALL_NOTE_CHUNK = 16;

function fail(code: string, details?: Record<string, unknown>): never {
  throw Object.assign(new Error(code), {
    code,
    ...(details ? { details } : {}),
  });
}

function read<T>(db: DatabaseSync, operation: () => T): T {
  const own = !db.isTransaction;
  if (own) db.exec("BEGIN");
  try {
    const value = operation();
    if (own) db.exec("COMMIT");
    return value;
  } catch (error) {
    if (own && db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function isLiteratureVisible(db: DatabaseSync, literatureId: string): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM literatures WHERE literature_id=? AND ${visibleLiteratureSql("literature_id")}`,
    )
    .get(literatureId);
}

function isLiteratureReadable(db: DatabaseSync, literatureId: string): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM literatures WHERE literature_id=? AND ${readableLiteratureSql("literature_id")}`,
    )
    .get(literatureId);
}

function requireVisibleLiterature(
  db: DatabaseSync,
  literatureId: string,
): void {
  if (!isLiteratureVisible(db, literatureId)) fail("literature-not-found");
}

function requireReadableLiterature(
  db: DatabaseSync,
  literatureId: string,
): void {
  if (!isLiteratureReadable(db, literatureId)) fail("literature-not-found");
}

function isCollected(db: DatabaseSync, literatureId: string): boolean {
  if (
    db
      .prepare("SELECT 1 FROM library_collected WHERE literature_id=?")
      .get(literatureId)
  )
    return true;
  if (storedLibraryState(db).readPlan().collectionReady) return false;
  return !!db
    .prepare(
      `SELECT 1 FROM literatures l WHERE l.literature_id=? AND ${historicalCollectionSql("l.literature_id")}`,
    )
    .get(literatureId);
}

function requireCollectedLiterature(
  db: DatabaseSync,
  literatureId: string,
): void {
  requireVisibleLiterature(db, literatureId);
  if (!isCollected(db, literatureId)) fail("attachment-requires-collected");
}

function activeAttachmentCount(db: DatabaseSync, literatureId: string): number {
  const row = db
    .prepare(
      `SELECT
        (SELECT count(*) FROM literature_attachments WHERE literature_id=? AND removed_at IS NULL) +
        (SELECT count(*) FROM literature_links WHERE literature_id=? AND removed_at IS NULL) +
        (SELECT count(*) FROM literature_notes WHERE literature_id=? AND removed_at IS NULL) AS total`,
    )
    .get(literatureId, literatureId, literatureId) as { total: number };
  return Number(row.total);
}

function requireUnderLimit(db: DatabaseSync, literatureId: string): void {
  if (
    activeAttachmentCount(db, literatureId) >=
    ATTACHMENT_LIMITS.max_per_literature
  )
    fail("attachment-limit");
}

function visiblePrimaryPdf(
  db: DatabaseSync,
  literatureId: string,
): (AttachmentPrimaryPdf & { readonly literature_asset_id: string }) | null {
  const row = db
    .prepare(
      `SELECT la.literature_asset_id,a.asset_id,a.size_bytes,a.sha256
       FROM literature_assets la
       JOIN assets a ON a.asset_id=la.asset_id
       WHERE la.literature_id=?
         AND la.role='primary-pdf'
         AND a.media_type='application/pdf'
         AND ${visibleObjectSql("literature-asset", "la.literature_asset_id")}
       LIMIT 1`,
    )
    .get(literatureId) as
    | {
        literature_asset_id: string;
        asset_id: string;
        size_bytes: number;
        sha256: string;
      }
    | undefined;
  if (!row) return null;
  const assetId = String(row.asset_id);
  return {
    literature_asset_id: String(row.literature_asset_id),
    asset_id: assetId,
    file_name: null,
    byte_size: Number(row.size_bytes),
    sha256: String(row.sha256),
  };
}

function mapFileRow(row: Record<string, unknown>): AttachmentFileItem {
  return {
    attachment_id: String(row.attachment_id),
    literature_id: String(row.literature_id) as LiteratureId,
    asset_id: String(row.asset_id),
    label: String(row.label),
    media_type: String(row.media_type),
    byte_size: Number(row.size_bytes),
    sha256: String(row.sha256),
    source_ref: row.source_ref === null ? null : String(row.source_ref),
    added_at: String(row.added_at),
    removed_at: row.removed_at === null ? null : String(row.removed_at),
  };
}

function mapLinkRow(row: Record<string, unknown>): AttachmentLinkItem {
  return {
    link_id: String(row.link_id),
    literature_id: String(row.literature_id) as LiteratureId,
    url: String(row.url),
    label: String(row.label),
    source_ref: row.source_ref === null ? null : String(row.source_ref),
    added_at: String(row.added_at),
    removed_at: row.removed_at === null ? null : String(row.removed_at),
  };
}

function mapNoteSummary(row: Record<string, unknown>): LiteratureNoteSummary {
  const title = row.title === null ? null : String(row.title);
  const body = String(row.body);
  return {
    note_id: String(row.note_id),
    literature_id: String(row.literature_id) as LiteratureId,
    title,
    display_title: noteDisplayTitle(title, body),
    body_preview: notePreview(body),
    body_length: body.length,
    revision: Number(row.revision),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    created_by_kind: noteAuthorKind(String(row.created_by)),
    updated_by_kind: noteAuthorKind(String(row.updated_by)),
    source_ref: row.source_ref === null ? null : String(row.source_ref),
    removed_at: row.removed_at === null ? null : String(row.removed_at),
  };
}

function mapNoteFull(row: Record<string, unknown>): LiteratureNote {
  const title = row.title === null ? null : String(row.title);
  const body = String(row.body);
  return {
    note_id: String(row.note_id),
    literature_id: String(row.literature_id) as LiteratureId,
    title,
    display_title: noteDisplayTitle(title, body),
    body,
    revision: Number(row.revision),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    created_by_kind: noteAuthorKind(String(row.created_by)),
    updated_by_kind: noteAuthorKind(String(row.updated_by)),
    source_ref: row.source_ref === null ? null : String(row.source_ref),
    source_sha256:
      row.source_sha256 === null ? null : String(row.source_sha256),
    removed_at: row.removed_at === null ? null : String(row.removed_at),
  };
}

function loadFileById(
  db: DatabaseSync,
  attachmentId: string,
): AttachmentFileItem | null {
  const row = db
    .prepare(
      `SELECT att.attachment_id,att.literature_id,att.asset_id,att.label,att.media_type,att.source_ref,att.added_at,att.removed_at,a.size_bytes,a.sha256
       FROM literature_attachments att
       JOIN assets a ON a.asset_id=att.asset_id
       WHERE att.attachment_id=?`,
    )
    .get(attachmentId) as Record<string, unknown> | undefined;
  return row ? mapFileRow(row) : null;
}

function loadLinkById(
  db: DatabaseSync,
  linkId: string,
): AttachmentLinkItem | null {
  const row = db
    .prepare(
      `SELECT link_id,literature_id,url,label,source_ref,added_at,removed_at
       FROM literature_links
       WHERE link_id=?`,
    )
    .get(linkId) as Record<string, unknown> | undefined;
  return row ? mapLinkRow(row) : null;
}

function loadNoteById(
  db: DatabaseSync,
  noteId: string,
): Record<string, unknown> | null {
  const row = db
    .prepare(
      `SELECT note_id,literature_id,title,body,revision,created_at,updated_at,created_by,updated_by,source_ref,source_sha256,removed_at
       FROM literature_notes
       WHERE note_id=?`,
    )
    .get(noteId) as Record<string, unknown> | undefined;
  return row ?? null;
}

function listAttachments(
  db: DatabaseSync,
  literatureId: LiteratureId,
  includeRemoved: boolean,
): AttachmentListResult {
  requireReadableLiterature(db, literatureId);
  const primary = visiblePrimaryPdf(db, literatureId);
  const primary_pdf: AttachmentPrimaryPdf | null = primary
    ? {
        asset_id: primary.asset_id,
        file_name: primary.file_name,
        byte_size: primary.byte_size,
        sha256: primary.sha256,
      }
    : null;
  if (!isCollected(db, literatureId))
    return { primary_pdf, notes: [], files: [], links: [] };
  const removedFilter = includeRemoved ? "" : " AND removed_at IS NULL";
  const attRemovedFilter = includeRemoved ? "" : " AND att.removed_at IS NULL";
  const notes = (
    db
      .prepare(
        `SELECT note_id,literature_id,title,body,revision,created_at,updated_at,created_by,updated_by,source_ref,source_sha256,removed_at
         FROM literature_notes
         WHERE literature_id=?${removedFilter}
         ORDER BY updated_at DESC,note_id ASC`,
      )
      .all(literatureId) as Record<string, unknown>[]
  ).map(mapNoteSummary);
  const files = (
    db
      .prepare(
        `SELECT att.attachment_id,att.literature_id,att.asset_id,att.label,att.media_type,att.source_ref,att.added_at,att.removed_at,a.size_bytes,a.sha256
         FROM literature_attachments att
         JOIN assets a ON a.asset_id=att.asset_id
         WHERE att.literature_id=?${attRemovedFilter}
         ORDER BY att.added_at DESC,att.attachment_id ASC`,
      )
      .all(literatureId) as Record<string, unknown>[]
  ).map(mapFileRow);
  const links = (
    db
      .prepare(
        `SELECT link_id,literature_id,url,label,source_ref,added_at,removed_at
         FROM literature_links
         WHERE literature_id=?${removedFilter}
         ORDER BY added_at DESC,link_id ASC`,
      )
      .all(literatureId) as Record<string, unknown>[]
  ).map(mapLinkRow);
  return { primary_pdf, notes, files, links };
}

function getFileForBytes(
  db: DatabaseSync,
  attachmentId: string,
  expectedSha256: string,
): StoredAttachmentAsset {
  const row = db
    .prepare(
      `SELECT att.attachment_id,att.literature_id,att.asset_id,att.label,att.media_type,att.removed_at,
              a.media_type AS asset_media_type,a.sha256,a.size_bytes,a.relative_path
       FROM literature_attachments att
       JOIN assets a ON a.asset_id=att.asset_id
       WHERE att.attachment_id=? AND a.sha256=?`,
    )
    .get(attachmentId, expectedSha256) as Record<string, unknown> | undefined;
  if (!row || row.removed_at !== null) fail("attachment-not-found");
  if (!isLiteratureReadable(db, String(row.literature_id)))
    fail("attachment-not-found");
  return {
    attachment_id: String(row.attachment_id),
    literature_id: String(row.literature_id) as LiteratureId,
    asset_id: String(row.asset_id),
    label: String(row.label),
    media_type: String(row.media_type),
    asset_media_type: String(row.asset_media_type),
    sha256: String(row.sha256),
    byte_size: Number(row.size_bytes),
    relative_path: String(row.relative_path),
  };
}

function hasBusyExecutionJob(db: DatabaseSync, literatureId: string): boolean {
  return !!db
    .prepare(
      `SELECT 1
       FROM execution_targets t
       JOIN execution_jobs job ON job.job_id=t.job_id
       WHERE t.literature_id=? AND job.status IN ('queued','running')
       LIMIT 1`,
    )
    .get(literatureId);
}

function prepareSetPrimary(
  db: DatabaseSync,
  attachmentId: string,
): StoredAttachmentAsset {
  const row = db
    .prepare(
      `SELECT att.attachment_id,att.literature_id,att.asset_id,att.label,att.media_type,att.removed_at,
              a.media_type AS asset_media_type,a.sha256,a.size_bytes,a.relative_path
       FROM literature_attachments att
       JOIN assets a ON a.asset_id=att.asset_id
       WHERE att.attachment_id=?`,
    )
    .get(attachmentId) as Record<string, unknown> | undefined;
  if (!row) fail("attachment-not-found");
  const literatureId = String(row.literature_id) as LiteratureId;
  requireCollectedLiterature(db, literatureId);
  if (row.removed_at !== null) fail("attachment-removed");
  if (
    row.media_type !== "application/pdf" ||
    row.asset_media_type !== "application/pdf"
  )
    fail("attachment-pdf-invalid");
  if (hasBusyExecutionJob(db, literatureId)) fail("attachment-busy");
  return {
    attachment_id: String(row.attachment_id),
    literature_id: literatureId,
    asset_id: String(row.asset_id),
    label: String(row.label),
    media_type: String(row.media_type),
    asset_media_type: String(row.asset_media_type),
    sha256: String(row.sha256),
    byte_size: Number(row.size_bytes),
    relative_path: String(row.relative_path),
  };
}

function commitSetPrimary(
  db: DatabaseSync,
  command: Extract<AttachmentStorageCommand, { kind: "set-primary-commit" }>,
): AttachmentSetPrimaryResult {
  beginCatalogWrite(db);
  try {
    const target = prepareSetPrimary(db, command.attachment_id);
    if (
      target.asset_id !== command.expected_asset_id ||
      target.sha256 !== command.expected_sha256
    )
      fail("attachment-not-found");
    const literatureId = target.literature_id;
    const oldPrimary = visiblePrimaryPdf(db, literatureId);
    // Remove old primary's document_defaults pointer without deleting parses/drafts/proofreads.
    if (oldPrimary) {
      db.prepare(
        `DELETE FROM document_defaults
         WHERE document_version_id IN (
           SELECT document_version_id FROM document_versions
           WHERE literature_id=? AND source_asset_id=?
         )`,
      ).run(literatureId, oldPrimary.asset_id);
    }
    // Remove any existing primary-pdf row (including withdrawn) to respect one_primary_pdf_per_literature.
    db.prepare(
      "DELETE FROM literature_assets WHERE literature_id=? AND role='primary-pdf'",
    ).run(literatureId);
    // Remove the promoted attachment row from literature_attachments.
    db.prepare("DELETE FROM literature_attachments WHERE attachment_id=?").run(
      command.attachment_id,
    );
    // Record provenance for the manual primary-pdf promotion.
    const provenanceId = randomUUID();
    db.prepare(
      "INSERT INTO provenances(provenance_id,source_kind,source_name,source_record_id,observed_at,input_sha256,parameters_sha256) VALUES(?,?,?,?,?,?,NULL)",
    ).run(
      provenanceId,
      "user",
      "attachment-set-primary",
      command.attachment_id,
      command.now,
      target.sha256,
    );
    db.prepare(
      "INSERT INTO literature_assets(literature_asset_id,literature_id,asset_id,role,provenance_id,source_url) VALUES(?,?,?,'primary-pdf',?,NULL)",
    ).run(randomUUID(), literatureId, target.asset_id, provenanceId);
    db.prepare(
      "DELETE FROM automatic_pdf_acquisition_exhaustions WHERE literature_id=?",
    ).run(literatureId);

    let previousPrimaryAttachment: AttachmentFileItem | null = null;
    if (oldPrimary && oldPrimary.asset_id !== target.asset_id) {
      const existingOldAtt = db
        .prepare(
          "SELECT attachment_id FROM literature_attachments WHERE literature_id=? AND asset_id=?",
        )
        .get(literatureId, oldPrimary.asset_id) as
        | { attachment_id: string }
        | undefined;
      const oldAttId = existingOldAtt?.attachment_id ?? randomUUID();
      if (existingOldAtt) {
        db.prepare(
          "UPDATE literature_attachments SET label='原主 PDF',media_type='application/pdf',added_at=?,removed_at=NULL WHERE attachment_id=?",
        ).run(command.now, oldAttId);
      } else {
        db.prepare(
          "INSERT INTO literature_attachments(attachment_id,literature_id,asset_id,label,media_type,source_ref,added_at,removed_at) VALUES(?,?,?,'原主 PDF','application/pdf',NULL,?,NULL)",
        ).run(oldAttId, literatureId, oldPrimary.asset_id, command.now);
      }
      previousPrimaryAttachment = loadFileById(db, oldAttId);
    }

    // Recompute default document for the new primary PDF (restores its default if it was previously primary).
    const currentDefault = db
      .prepare(
        `SELECT dd.revision
         FROM document_defaults dd
         JOIN document_versions d ON d.document_version_id=dd.document_version_id
         WHERE d.literature_id=? AND d.source_asset_id=? AND d.source_sha256=?`,
      )
      .get(literatureId, target.asset_id, target.sha256) as
      | { revision: number }
      | undefined;
    recomputeDocumentDefault(db, {
      literature_id: literatureId,
      asset_id: target.asset_id,
      asset_sha256: target.sha256,
      expected_default_revision:
        currentDefault === undefined ? null : Number(currentDefault.revision),
    });

    commitCatalogWrite(db);
    return {
      literature_id: literatureId,
      attachment_id: command.attachment_id,
      new_primary_asset_id: target.asset_id,
      previous_primary_asset_id: oldPrimary ? oldPrimary.asset_id : null,
      previous_primary_attachment: previousPrimaryAttachment,
    };
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function runAttachmentStorage(
  db: DatabaseSync,
  command: AttachmentStorageCommand,
): unknown {
  if (command.kind === "list")
    return read(db, () =>
      listAttachments(db, command.literature_id, command.include_removed),
    );
  if (command.kind === "get-file-bytes")
    return read(db, () =>
      getFileForBytes(db, command.attachment_id, command.expected_sha256),
    );
  if (command.kind === "find-pdf-by-sha256")
    return read(db, () => {
      if (!isLiteratureReadable(db, command.literature_id)) return null;
      const row = db
        .prepare(
          `SELECT a.asset_id,a.sha256,a.size_bytes,a.media_type,a.relative_path
           FROM literature_attachments att
           JOIN assets a ON a.asset_id=att.asset_id
           WHERE att.literature_id=?
             AND a.sha256=?
             AND att.media_type='application/pdf'
             AND att.removed_at IS NULL
           LIMIT 1`,
        )
        .get(command.literature_id, command.sha256) as
        | Record<string, unknown>
        | undefined;
      if (!row) return null;
      return {
        asset_id: String(row.asset_id),
        sha256: String(row.sha256),
        size_bytes: Number(row.size_bytes),
        media_type: String(row.media_type),
        relative_path: String(row.relative_path),
      } satisfies StoredPdfAttachmentAsset;
    });
  if (command.kind === "check-intake-source-ref")
    return read(db, () => {
      const rows = db
        .prepare(
          `SELECT att.removed_at,a.sha256
           FROM literature_attachments att
           JOIN assets a ON a.asset_id=att.asset_id
           WHERE att.literature_id=? AND att.source_ref=?`,
        )
        .all(command.literature_id, command.source_ref) as {
        removed_at: string | null;
        sha256: string;
      }[];
      return {
        removed: rows.some((r) => r.removed_at !== null),
        active_sha256s: rows
          .filter((r) => r.removed_at === null)
          .map((r) => String(r.sha256)),
      };
    });
  if (command.kind === "set-primary-prepare")
    return read(db, () => prepareSetPrimary(db, command.attachment_id));
  if (command.kind === "prepare-file")
    return read(db, () => {
      requireCollectedLiterature(db, command.literature_id);
      const restoreRemoved = command.restore_removed !== false;
      if (!restoreRemoved && command.source_ref) {
        const removedSource = db
          .prepare(
            "SELECT 1 FROM literature_attachments WHERE literature_id=? AND source_ref=? AND removed_at IS NOT NULL LIMIT 1",
          )
          .get(command.literature_id, command.source_ref);
        if (removedSource) return { status: "removed-not-restored" as const };
      }
      const primary = visiblePrimaryPdf(db, command.literature_id);
      if (primary && primary.sha256 === command.sha256) {
        return {
          status: "already-primary" as const,
          primary_pdf: {
            asset_id: primary.asset_id,
            file_name: primary.file_name,
            byte_size: primary.byte_size,
            sha256: primary.sha256,
          },
        };
      }
      const existingAsset = db
        .prepare(
          "SELECT asset_id,media_type,relative_path FROM assets WHERE sha256=? AND size_bytes=?",
        )
        .get(command.sha256, command.byte_size) as
        | { asset_id: string; media_type: string; relative_path: string }
        | undefined;
      if (existingAsset) {
        const existingAtt = db
          .prepare(
            "SELECT attachment_id,removed_at FROM literature_attachments WHERE literature_id=? AND asset_id=?",
          )
          .get(command.literature_id, existingAsset.asset_id) as
          | { attachment_id: string; removed_at: string | null }
          | undefined;
        if (existingAtt && existingAtt.removed_at === null) {
          return {
            status: "existing" as const,
            attachment: loadFileById(db, existingAtt.attachment_id)!,
          };
        }
        if (existingAtt && existingAtt.removed_at !== null && !restoreRemoved) {
          return { status: "removed-not-restored" as const };
        }
        return {
          status: "reuse-asset" as const,
          asset_id: String(existingAsset.asset_id),
          media_type: String(existingAsset.media_type),
          relative_path: String(existingAsset.relative_path),
        };
      }
      const existingArtifact = db
        .prepare(
          "SELECT relative_path,media_type FROM artifact_objects WHERE sha256=? AND byte_size=?",
        )
        .get(command.sha256, command.byte_size) as
        | { relative_path: string; media_type: string }
        | undefined;
      if (existingArtifact) {
        return {
          status: "reuse-artifact" as const,
          media_type: String(existingArtifact.media_type),
          relative_path: String(existingArtifact.relative_path),
        };
      }
      requireUnderLimit(db, command.literature_id);
      return { status: "publish" as const };
    });
  if (command.kind === "set-primary-commit")
    return commitSetPrimary(db, command);

  beginCatalogWrite(db);
  try {
    let result: unknown;
    switch (command.kind) {
      case "add-file": {
        requireCollectedLiterature(db, command.literature_id);
        const restoreRemoved = command.restore_removed !== false;
        if (!restoreRemoved && command.source_ref) {
          const removedSource = db
            .prepare(
              "SELECT 1 FROM literature_attachments WHERE literature_id=? AND source_ref=? AND removed_at IS NOT NULL LIMIT 1",
            )
            .get(command.literature_id, command.source_ref);
          if (removedSource) {
            result = {
              kind: "removed-not-restored",
            } satisfies AttachmentAddFileStorageResult;
            break;
          }
        }
        const primary = visiblePrimaryPdf(db, command.literature_id);
        if (primary && primary.sha256 === command.sha256) {
          result = {
            kind: "already-primary",
            primary_pdf: {
              asset_id: primary.asset_id,
              file_name: primary.file_name,
              byte_size: primary.byte_size,
              sha256: primary.sha256,
            },
          } satisfies AttachmentAddFileStorageResult;
          break;
        }
        let asset = db
          .prepare(
            "SELECT asset_id FROM assets WHERE sha256=? AND size_bytes=?",
          )
          .get(command.sha256, command.byte_size) as
          | { asset_id: string }
          | undefined;
        if (!asset) {
          let artifact = db
            .prepare(
              "SELECT relative_path,media_type FROM artifact_objects WHERE sha256=? AND byte_size=?",
            )
            .get(command.sha256, command.byte_size) as
            | { relative_path: string; media_type: string }
            | undefined;
          if (!artifact) {
            const artifactId = randomUUID();
            db.prepare(
              "INSERT INTO artifact_objects(artifact_id,sha256,byte_size,media_type,relative_path) VALUES(?,?,?,?,?)",
            ).run(
              artifactId,
              command.sha256,
              command.byte_size,
              command.media_type,
              command.relative_path,
            );
            artifact = {
              relative_path: command.relative_path,
              media_type: command.media_type,
            };
          }
          const assetId = randomUUID();
          db.prepare(
            "INSERT INTO assets(asset_id,sha256,size_bytes,media_type,relative_path) VALUES(?,?,?,?,?)",
          ).run(
            assetId,
            command.sha256,
            command.byte_size,
            artifact.media_type,
            artifact.relative_path,
          );
          asset = { asset_id: assetId };
        }
        const existing = db
          .prepare(
            "SELECT attachment_id,removed_at FROM literature_attachments WHERE literature_id=? AND asset_id=?",
          )
          .get(command.literature_id, asset.asset_id) as
          | { attachment_id: string; removed_at: string | null }
          | undefined;
        if (existing) {
          if (existing.removed_at !== null) {
            if (!restoreRemoved) {
              result = {
                kind: "removed-not-restored",
              } satisfies AttachmentAddFileStorageResult;
              break;
            }
            requireUnderLimit(db, command.literature_id);
            db.prepare(
              "UPDATE literature_attachments SET removed_at=NULL WHERE attachment_id=?",
            ).run(existing.attachment_id);
          }
          result = {
            kind: "attachment",
            attachment: loadFileById(db, existing.attachment_id)!,
            created: false,
          } satisfies AttachmentAddFileStorageResult;
        } else {
          requireUnderLimit(db, command.literature_id);
          const attachmentId = randomUUID();
          db.prepare(
            "INSERT INTO literature_attachments(attachment_id,literature_id,asset_id,label,media_type,source_ref,added_at,removed_at) VALUES(?,?,?,?,?,?,?,NULL)",
          ).run(
            attachmentId,
            command.literature_id,
            asset.asset_id,
            command.label,
            command.media_type,
            command.source_ref,
            command.now,
          );
          result = {
            kind: "attachment",
            attachment: loadFileById(db, attachmentId)!,
            created: true,
          } satisfies AttachmentAddFileStorageResult;
        }
        break;
      }
      case "import-link": {
        requireCollectedLiterature(db, command.literature_id);
        if (command.source_ref) {
          const bySource = db
            .prepare(
              "SELECT link_id,removed_at FROM literature_links WHERE literature_id=? AND source_ref=? LIMIT 1",
            )
            .get(command.literature_id, command.source_ref) as
            | { link_id: string; removed_at: string | null }
            | undefined;
          if (bySource) {
            result =
              bySource.removed_at !== null
                ? ({
                    kind: "removed-not-restored",
                  } satisfies AttachmentImportLinkStorageResult)
                : ({
                    kind: "existing",
                    link: loadLinkById(db, bySource.link_id)!,
                  } satisfies AttachmentImportLinkStorageResult);
            break;
          }
        }
        const byUrl = db
          .prepare(
            "SELECT link_id,removed_at FROM literature_links WHERE literature_id=? AND url=?",
          )
          .get(command.literature_id, command.url) as
          | { link_id: string; removed_at: string | null }
          | undefined;
        if (byUrl) {
          result =
            byUrl.removed_at !== null
              ? ({
                  kind: "removed-not-restored",
                } satisfies AttachmentImportLinkStorageResult)
              : ({
                  kind: "existing",
                  link: loadLinkById(db, byUrl.link_id)!,
                } satisfies AttachmentImportLinkStorageResult);
          break;
        }
        if (
          activeAttachmentCount(db, command.literature_id) >=
          ATTACHMENT_LIMITS.max_per_literature
        ) {
          result = {
            kind: "limit",
          } satisfies AttachmentImportLinkStorageResult;
          break;
        }
        const linkId = randomUUID();
        db.prepare(
          "INSERT INTO literature_links(link_id,literature_id,url,label,source_ref,added_at,removed_at) VALUES(?,?,?,?,?,?,NULL)",
        ).run(
          linkId,
          command.literature_id,
          command.url,
          command.label,
          command.source_ref,
          command.now,
        );
        result = {
          kind: "created",
          link: loadLinkById(db, linkId)!,
        } satisfies AttachmentImportLinkStorageResult;
        break;
      }
      case "add-link": {
        requireCollectedLiterature(db, command.literature_id);
        const existing = db
          .prepare(
            "SELECT link_id,removed_at FROM literature_links WHERE literature_id=? AND url=?",
          )
          .get(command.literature_id, command.url) as
          | { link_id: string; removed_at: string | null }
          | undefined;
        if (existing) {
          if (existing.removed_at !== null) {
            requireUnderLimit(db, command.literature_id);
            db.prepare(
              "UPDATE literature_links SET removed_at=NULL WHERE link_id=?",
            ).run(existing.link_id);
          }
          result = loadLinkById(db, existing.link_id)!;
        } else {
          requireUnderLimit(db, command.literature_id);
          const linkId = randomUUID();
          db.prepare(
            "INSERT INTO literature_links(link_id,literature_id,url,label,source_ref,added_at,removed_at) VALUES(?,?,?,?,?,?,NULL)",
          ).run(
            linkId,
            command.literature_id,
            command.url,
            command.label,
            command.source_ref,
            command.now,
          );
          result = loadLinkById(db, linkId)!;
        }
        break;
      }
      case "rename": {
        if (command.attachment.kind === "file") {
          const item = loadFileById(db, command.attachment.attachment_id);
          if (!item) fail("attachment-not-found");
          requireCollectedLiterature(db, item.literature_id);
          if (item.removed_at !== null) fail("attachment-removed");
          db.prepare(
            "UPDATE literature_attachments SET label=? WHERE attachment_id=?",
          ).run(command.label, item.attachment_id);
          result = loadFileById(db, item.attachment_id)!;
        } else {
          const item = loadLinkById(db, command.attachment.link_id);
          if (!item) fail("attachment-not-found");
          requireCollectedLiterature(db, item.literature_id);
          if (item.removed_at !== null) fail("attachment-removed");
          db.prepare("UPDATE literature_links SET label=? WHERE link_id=?").run(
            command.label,
            item.link_id,
          );
          result = loadLinkById(db, item.link_id)!;
        }
        break;
      }
      case "update-link": {
        const item = loadLinkById(db, command.link_id);
        if (!item) fail("attachment-not-found");
        requireCollectedLiterature(db, item.literature_id);
        if (item.removed_at !== null) fail("attachment-removed");
        if (item.url !== command.url) {
          const dup = db
            .prepare(
              "SELECT 1 FROM literature_links WHERE literature_id=? AND url=? AND link_id<>?",
            )
            .get(item.literature_id, command.url, item.link_id);
          if (dup) fail("link-invalid");
          db.prepare("UPDATE literature_links SET url=? WHERE link_id=?").run(
            command.url,
            item.link_id,
          );
        }
        result = loadLinkById(db, item.link_id)!;
        break;
      }
      case "remove": {
        if (command.attachment.kind === "file") {
          const item = loadFileById(db, command.attachment.attachment_id);
          if (!item) fail("attachment-not-found");
          requireCollectedLiterature(db, item.literature_id);
          if (item.removed_at === null)
            db.prepare(
              "UPDATE literature_attachments SET removed_at=? WHERE attachment_id=?",
            ).run(command.now, item.attachment_id);
          result = loadFileById(db, item.attachment_id)!;
        } else {
          const item = loadLinkById(db, command.attachment.link_id);
          if (!item) fail("attachment-not-found");
          requireCollectedLiterature(db, item.literature_id);
          if (item.removed_at === null)
            db.prepare(
              "UPDATE literature_links SET removed_at=? WHERE link_id=?",
            ).run(command.now, item.link_id);
          result = loadLinkById(db, item.link_id)!;
        }
        break;
      }
      case "restore": {
        if (command.attachment.kind === "file") {
          const item = loadFileById(db, command.attachment.attachment_id);
          if (!item) fail("attachment-not-found");
          requireCollectedLiterature(db, item.literature_id);
          if (item.removed_at !== null) {
            requireUnderLimit(db, item.literature_id);
            db.prepare(
              "UPDATE literature_attachments SET removed_at=NULL WHERE attachment_id=?",
            ).run(item.attachment_id);
          }
          result = loadFileById(db, item.attachment_id)!;
        } else {
          const item = loadLinkById(db, command.attachment.link_id);
          if (!item) fail("attachment-not-found");
          requireCollectedLiterature(db, item.literature_id);
          if (item.removed_at !== null) {
            requireUnderLimit(db, item.literature_id);
            db.prepare(
              "UPDATE literature_links SET removed_at=NULL WHERE link_id=?",
            ).run(item.link_id);
          }
          result = loadLinkById(db, item.link_id)!;
        }
        break;
      }
    }
    commitCatalogWrite(db);
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function exportAllNotesPage(
  db: DatabaseSync,
  afterLiteratureId: string | null,
  limit: number,
  resume: NoteExportAllResume | null = null,
  maxBytes: number = NOTES_EXPORT_ALL_MAX_BYTES,
): NoteExportAllStoragePage {
  const fetchMeta = db.prepare(
    `SELECT title,publication_year
     FROM literature_metadata
     WHERE literature_id=?`,
  );
  const fetchIdentifiers = db.prepare(
    `SELECT namespace,value
     FROM literature_metadata_identifiers
     WHERE literature_id=?
       AND namespace IN ('doi','arxiv','pmid','pmcid')
     ORDER BY ordinal`,
  );
  const fetchFileAttachments = db.prepare(
    `SELECT att.label,att.media_type,a.size_bytes,a.sha256
     FROM literature_attachments att
     JOIN assets a ON a.asset_id=att.asset_id
     WHERE att.literature_id=?
       AND att.removed_at IS NULL
     ORDER BY att.added_at DESC,att.attachment_id ASC`,
  );
  const fetchLinkAttachments = db.prepare(
    `SELECT label,url
     FROM literature_links
     WHERE literature_id=?
       AND removed_at IS NULL
     ORDER BY added_at DESC,link_id ASC`,
  );
  const notesSql = (after: string) =>
    `SELECT note_id,title,body,created_at,updated_at,created_by,updated_by,source_ref FROM literature_notes WHERE literature_id=? AND removed_at IS NULL${after} ORDER BY created_at ASC,note_id ASC LIMIT ?`;
  const fetchNotesFirst = db.prepare(notesSql(""));
  const fetchNotesAfter = db.prepare(
    notesSql(" AND (created_at,note_id)>(?,?)"),
  );
  const isVisibleLiterature = db.prepare(
    `SELECT 1 FROM literatures l
     WHERE l.literature_id=?
       AND ${visibleLiteratureSql("l.literature_id")}
     LIMIT 1`,
  );

  const loadHeader = (
    id: LiteratureId,
    includeAttachments: boolean,
  ): {
    identifiers: readonly { namespace: unknown; value: unknown }[];
    title: string | null;
    year: number | null;
    attachments: readonly NoteExportAllAttachment[];
    shellBytes: number;
  } => {
    const metaRow = fetchMeta.get(id) as
      | { title: string | null; publication_year: number | null }
      | undefined;
    const title =
      metaRow && metaRow.title !== null ? String(metaRow.title) : null;
    const year =
      metaRow && metaRow.publication_year !== null
        ? Number(metaRow.publication_year)
        : null;
    const identifiers = (
      fetchIdentifiers.all(id) as { namespace: unknown; value: unknown }[]
    ).map((r) => ({ namespace: r.namespace, value: r.value }));
    const attachments: NoteExportAllAttachment[] = [];
    if (includeAttachments) {
      for (const row of fetchFileAttachments.all(id) as Record<
        string,
        unknown
      >[]) {
        attachments.push({
          kind: "file",
          label: String(row.label),
          media_type: String(row.media_type),
          byte_size: Number(row.size_bytes),
          sha256: String(row.sha256),
        });
      }
      for (const row of fetchLinkAttachments.all(id) as Record<
        string,
        unknown
      >[]) {
        attachments.push({
          kind: "link",
          label: String(row.label),
          url: String(row.url),
        });
      }
    }
    const shellBytes =
      Buffer.byteLength(
        JSON.stringify({
          literature_id: id,
          identifiers,
          title,
          year,
          notes: [],
          attachments,
        }),
      ) + 1;
    return { identifiers, title, year, attachments, shellBytes };
  };

  const items: NoteExportAllStorageEntry[] = [];
  let usedBytes = 0;

  const packLiterature = (
    id: LiteratureId,
    startAfterNote: { created_at: string; note_id: string } | null,
  ):
    | { readonly kind: "done"; readonly added: boolean }
    | { readonly kind: "split"; readonly next_resume: NoteExportAllResume }
    | { readonly kind: "defer" } => {
    const includeAttachments = startAfterNote === null;
    const header = loadHeader(id, includeAttachments);
    if (items.length > 0 && usedBytes + header.shellBytes > maxBytes) {
      return { kind: "defer" };
    }
    const entryNotes: NoteExportAllNote[] = [];
    let entryBytes = header.shellBytes;
    let cursorCreatedAt: string | null = startAfterNote?.created_at ?? null;
    let cursorNoteId: string | null = startAfterNote?.note_id ?? null;

    while (true) {
      const chunk = (
        cursorCreatedAt === null
          ? fetchNotesFirst.all(id, EXPORT_ALL_NOTE_CHUNK)
          : fetchNotesAfter.all(
              id,
              cursorCreatedAt,
              cursorNoteId,
              EXPORT_ALL_NOTE_CHUNK,
            )
      ) as Record<string, unknown>[];
      if (!chunk.length) break;
      for (const row of chunk) {
        const note: NoteExportAllNote = {
          note_id: String(row.note_id),
          title: row.title === null ? null : String(row.title),
          created_at: String(row.created_at),
          updated_at: String(row.updated_at),
          created_by_kind: noteAuthorKind(String(row.created_by)),
          updated_by_kind: noteAuthorKind(String(row.updated_by)),
          source_ref: row.source_ref === null ? null : String(row.source_ref),
          body: String(row.body),
        };
        const noteBytes = Buffer.byteLength(JSON.stringify(note)) + 1;
        if (
          (items.length > 0 || entryNotes.length > 0) &&
          usedBytes + entryBytes + noteBytes > maxBytes
        ) {
          if (entryNotes.length > 0) {
            const lastNote = entryNotes.at(-1)!;
            items.push({
              literature_id: id,
              identifiers: header.identifiers,
              title: header.title,
              year: header.year,
              notes: entryNotes,
              attachments: header.attachments,
            });
            return {
              kind: "split",
              next_resume: {
                literature_id: id,
                after_note_created_at: lastNote.created_at,
                after_note_id: lastNote.note_id,
              },
            };
          }
          return { kind: "defer" };
        }
        entryNotes.push(note);
        entryBytes += noteBytes;
        cursorCreatedAt = note.created_at;
        cursorNoteId = note.note_id;
      }
      if (chunk.length < EXPORT_ALL_NOTE_CHUNK) break;
    }

    if (startAfterNote !== null && entryNotes.length === 0) {
      return { kind: "done", added: false };
    }
    items.push({
      literature_id: id,
      identifiers: header.identifiers,
      title: header.title,
      year: header.year,
      notes: entryNotes,
      attachments: header.attachments,
    });
    usedBytes += entryBytes;
    return { kind: "done", added: true };
  };

  let effectiveAfter = afterLiteratureId;
  if (resume) {
    if (isVisibleLiterature.get(resume.literature_id)) {
      const outcome = packLiterature(resume.literature_id, {
        created_at: resume.after_note_created_at,
        note_id: resume.after_note_id,
      });
      if (outcome.kind === "split") {
        return { items, more: true, next_resume: outcome.next_resume };
      }
    }
    effectiveAfter = resume.literature_id;
  }

  const remainingLimit = limit - items.length;
  const pageArgs =
    effectiveAfter === null
      ? [remainingLimit + 1]
      : [effectiveAfter, remainingLimit + 1];
  const rows = db
    .prepare(
      `SELECT u.literature_id FROM (
         SELECT literature_id FROM literature_notes WHERE removed_at IS NULL
         UNION SELECT literature_id FROM literature_attachments WHERE removed_at IS NULL
         UNION SELECT literature_id FROM literature_links WHERE removed_at IS NULL
       ) u
       WHERE ${visibleLiteratureSql("u.literature_id")}${effectiveAfter === null ? "" : " AND u.literature_id > ?"}
       ORDER BY u.literature_id ASC LIMIT ?`,
    )
    .all(...pageArgs) as { literature_id: string }[];

  if (remainingLimit === 0) {
    return { items, more: rows.length > 0, next_resume: null };
  }

  const candidateIds = rows
    .slice(0, remainingLimit)
    .map((r) => String(r.literature_id) as LiteratureId);
  const hasMoreAfterCandidates = rows.length > remainingLimit;

  for (const id of candidateIds) {
    const outcome = packLiterature(id, null);
    if (outcome.kind === "split") {
      return { items, more: true, next_resume: outcome.next_resume };
    }
    if (outcome.kind === "defer") {
      return { items, more: true, next_resume: null };
    }
  }

  return { items, more: hasMoreAfterCandidates, next_resume: null };
}

export function runNoteStorage(
  db: DatabaseSync,
  command: NoteStorageCommand,
): unknown {
  if (command.kind === "list")
    return read(db, () => {
      requireReadableLiterature(db, command.literature_id);
      if (!isCollected(db, command.literature_id)) return { items: [] };
      const removedFilter = command.include_removed
        ? ""
        : " AND removed_at IS NULL";
      const rows = db
        .prepare(
          `SELECT note_id,literature_id,title,body,revision,created_at,updated_at,created_by,updated_by,source_ref,source_sha256,removed_at
           FROM literature_notes
           WHERE literature_id=?${removedFilter}
           ORDER BY created_at ASC,note_id ASC`,
        )
        .all(command.literature_id) as Record<string, unknown>[];
      return { items: rows.map(mapNoteSummary) };
    });
  if (command.kind === "read")
    return read(db, () => {
      const row = loadNoteById(db, command.note_id);
      if (!row) fail("note-not-found");
      requireReadableLiterature(db, String(row.literature_id));
      return mapNoteFull(row);
    });
  if (command.kind === "find-by-source-ref")
    return read(db, () => {
      const row = db
        .prepare(
          `SELECT note_id,literature_id,title,body,revision,created_at,updated_at,created_by,updated_by,source_ref,source_sha256,removed_at
           FROM literature_notes
           WHERE literature_id=? AND source_ref=?
           LIMIT 1`,
        )
        .get(command.literature_id, command.source_ref) as
        | Record<string, unknown>
        | undefined;
      return row ? mapNoteFull(row) : null;
    });
  if (command.kind === "export")
    return read(db, () => {
      requireReadableLiterature(db, command.literature_id);
      if (!isCollected(db, command.literature_id))
        return { notes: [], files: [], links: [] };
      const notes = (
        db
          .prepare(
            `SELECT note_id,literature_id,title,body,revision,created_at,updated_at,created_by,updated_by,source_ref,source_sha256,removed_at
             FROM literature_notes
             WHERE literature_id=? AND removed_at IS NULL
             ORDER BY created_at ASC,note_id ASC`,
          )
          .all(command.literature_id) as Record<string, unknown>[]
      ).map(mapNoteFull);
      const files = (
        db
          .prepare(
            `SELECT att.attachment_id,att.literature_id,att.asset_id,att.label,att.media_type,att.source_ref,att.added_at,att.removed_at,a.size_bytes,a.sha256
             FROM literature_attachments att
             JOIN assets a ON a.asset_id=att.asset_id
             WHERE att.literature_id=? AND att.removed_at IS NULL
             ORDER BY att.added_at DESC,att.attachment_id ASC`,
          )
          .all(command.literature_id) as Record<string, unknown>[]
      ).map(mapFileRow);
      const links = (
        db
          .prepare(
            `SELECT link_id,literature_id,url,label,source_ref,added_at,removed_at
             FROM literature_links
             WHERE literature_id=? AND removed_at IS NULL
             ORDER BY added_at DESC,link_id ASC`,
          )
          .all(command.literature_id) as Record<string, unknown>[]
      ).map(mapLinkRow);
      return { notes, files, links };
    });
  if (command.kind === "export-all")
    return read(db, () =>
      exportAllNotesPage(
        db,
        command.after_literature_id,
        command.limit,
        command.resume ?? null,
        command.max_bytes ?? NOTES_EXPORT_ALL_MAX_BYTES,
      ),
    );

  beginCatalogWrite(db);
  try {
    let result: LiteratureNote;
    switch (command.kind) {
      case "create": {
        requireCollectedLiterature(db, command.literature_id);
        requireUnderLimit(db, command.literature_id);
        const noteId = randomUUID();
        db.prepare(
          `INSERT INTO literature_notes(note_id,literature_id,title,body,revision,created_at,updated_at,created_by,updated_by,source_ref,source_sha256,removed_at)
           VALUES(?,?,?,?,1,?,?,?,?,?,?,NULL)`,
        ).run(
          noteId,
          command.literature_id,
          command.title,
          command.body,
          command.now,
          command.now,
          command.actor,
          command.actor,
          command.source_ref,
          command.source_sha256,
        );
        result = mapNoteFull(loadNoteById(db, noteId)!);
        break;
      }
      case "update": {
        const row = loadNoteById(db, command.note_id);
        if (!row) fail("note-not-found");
        requireCollectedLiterature(db, String(row.literature_id));
        if (row.removed_at !== null) fail("note-removed");
        const currentRevision = Number(row.revision);
        if (currentRevision !== command.expected_revision) {
          fail("note-revision-conflict", {
            revision: currentRevision,
            updated_at: String(row.updated_at),
            updated_by_kind: noteAuthorKind(String(row.updated_by)),
          });
        }
        const currentTitle = row.title === null ? null : String(row.title);
        const currentBody = String(row.body);
        const currentSourceSha =
          row.source_sha256 === null ? null : String(row.source_sha256);
        const nextTitle =
          command.title !== undefined ? command.title : currentTitle;
        const nextBody =
          command.body !== undefined ? command.body : currentBody;
        const nextSourceSha =
          command.source_sha256 !== undefined
            ? command.source_sha256
            : currentSourceSha;
        if (
          nextTitle !== currentTitle ||
          nextBody !== currentBody ||
          nextSourceSha !== currentSourceSha
        ) {
          db.prepare(
            "UPDATE literature_notes SET title=?,body=?,source_sha256=?,revision=revision+1,updated_at=?,updated_by=? WHERE note_id=?",
          ).run(
            nextTitle,
            nextBody,
            nextSourceSha,
            command.now,
            command.actor,
            command.note_id,
          );
        }
        result = mapNoteFull(loadNoteById(db, command.note_id)!);
        break;
      }
      case "remove": {
        const row = loadNoteById(db, command.note_id);
        if (!row) fail("note-not-found");
        requireCollectedLiterature(db, String(row.literature_id));
        if (row.removed_at === null)
          db.prepare(
            "UPDATE literature_notes SET removed_at=? WHERE note_id=?",
          ).run(command.now, command.note_id);
        result = mapNoteFull(loadNoteById(db, command.note_id)!);
        break;
      }
      case "restore": {
        const row = loadNoteById(db, command.note_id);
        if (!row) fail("note-not-found");
        requireCollectedLiterature(db, String(row.literature_id));
        if (row.removed_at !== null) {
          requireUnderLimit(db, String(row.literature_id));
          db.prepare(
            "UPDATE literature_notes SET removed_at=NULL WHERE note_id=?",
          ).run(command.note_id);
        }
        result = mapNoteFull(loadNoteById(db, command.note_id)!);
        break;
      }
    }
    commitCatalogWrite(db);
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
