import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/** One registered stored translation (ADR 0068, ADR 0076); the text lives in the file only. */
export interface DocumentTranslationRow {
  readonly literature_id: string;
  readonly asset_id: string;
  readonly content_version: string;
  readonly target_language: string;
  readonly document_version_id: string;
  readonly annotation_id: string;
  readonly artifact_reference: string;
  readonly sha256: string;
  readonly byte_size: number;
  readonly media_type: "application/json";
  readonly unit_count: number;
  readonly translated_count: number;
  readonly status: "complete" | "partial" | "same-language";
  readonly alignment_sha256: string | null;
  readonly alignment_state: "complete" | "partial" | null;
  /** Resolved from `artifact_objects` when `alignment_sha256` is registered. */
  readonly alignment_reference: string | null;
  /** Resolved from `artifact_objects` when `alignment_sha256` is registered. */
  readonly alignment_byte_size: number | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const BASE_COLUMNS =
  "literature_id,asset_id,content_version,target_language,document_version_id,annotation_id,artifact_reference,sha256,byte_size,media_type,unit_count,translated_count,status,created_at,updated_at";
const BASE_SELECT =
  "t.literature_id,t.asset_id,t.content_version,t.target_language,t.document_version_id,t.annotation_id,t.artifact_reference,t.sha256,t.byte_size,t.media_type,t.unit_count,t.translated_count,t.status,t.created_at,t.updated_at";
const ALIGNED_SELECT = `${BASE_SELECT},t.alignment_sha256,t.alignment_state,ao.relative_path AS alignment_reference,ao.byte_size AS alignment_byte_size`;

function hasAlignmentColumns(db: DatabaseSync): boolean {
  const columns = db
    .prepare("SELECT name FROM pragma_table_info('document_translations')")
    .all() as { name: string }[];
  return (
    columns.some((c) => c.name === "alignment_sha256") &&
    columns.some((c) => c.name === "alignment_state")
  );
}

function fail(code: string): never {
  throw Object.assign(new Error("document translation storage refused"), {
    code,
  });
}

const row = (value: Record<string, unknown> | undefined) =>
  value
    ? ({
        ...value,
        byte_size: Number(value.byte_size),
        unit_count: Number(value.unit_count),
        translated_count: Number(value.translated_count),
        alignment_sha256:
          typeof value.alignment_sha256 === "string"
            ? value.alignment_sha256
            : null,
        alignment_state:
          value.alignment_state === "complete" ||
          value.alignment_state === "partial"
            ? value.alignment_state
            : null,
        alignment_reference:
          typeof value.alignment_reference === "string"
            ? value.alignment_reference
            : null,
        alignment_byte_size:
          value.alignment_byte_size === null ||
          value.alignment_byte_size === undefined
            ? null
            : Number(value.alignment_byte_size),
      } as unknown as DocumentTranslationRow)
    : null;

function registerArtifactObject(
  db: DatabaseSync,
  artifact: {
    readonly sha256: string;
    readonly byte_size: number;
    readonly media_type: string;
    readonly relative_path: string;
  },
  conflictCode: string,
) {
  const old = db
    .prepare(
      "SELECT sha256,byte_size,media_type,relative_path FROM artifact_objects WHERE sha256=? OR relative_path=?",
    )
    .get(artifact.sha256, artifact.relative_path);
  if (old) {
    if (
      old.sha256 !== artifact.sha256 ||
      old.relative_path !== artifact.relative_path ||
      Number(old.byte_size) !== artifact.byte_size ||
      old.media_type !== artifact.media_type
    )
      fail(conflictCode);
  } else {
    db.prepare(
      "INSERT INTO artifact_objects(artifact_id,sha256,byte_size,media_type,relative_path) VALUES(?,?,?,?,?)",
    ).run(
      randomUUID(),
      artifact.sha256,
      artifact.byte_size,
      artifact.media_type,
      artifact.relative_path,
    );
  }
}

/** The translation of exactly this content version, or null. */
export function readDocumentTranslation(
  db: DatabaseSync,
  r: Record<string, unknown>,
): DocumentTranslationRow | null {
  const aligned = hasAlignmentColumns(db);
  const sql = aligned
    ? `SELECT ${ALIGNED_SELECT} FROM document_translations t LEFT JOIN artifact_objects ao ON ao.sha256=t.alignment_sha256 WHERE t.document_version_id=? AND t.target_language=? AND t.content_version=?`
    : `SELECT ${BASE_SELECT} FROM document_translations t WHERE t.document_version_id=? AND t.target_language=? AND t.content_version=?`;
  return row(
    db
      .prepare(sql)
      .get(
        String(r.document_version_id),
        String(r.target_language),
        String(r.content_version),
      ),
  );
}

/**
 * Languages a content version of a fixed version has a translation in, sorted
 * by code (ADR 0072). The version index is ordered by language; the content
 * version filters its few rows.
 */
export function readDocumentTranslationLanguages(
  db: DatabaseSync,
  r: Record<string, unknown>,
): string[] {
  return db
    .prepare(
      "SELECT target_language FROM document_translations INDEXED BY document_translations_version WHERE document_version_id=? AND content_version=? ORDER BY target_language",
    )
    .all(String(r.document_version_id), String(r.content_version))
    .map((entry) => String(entry.target_language));
}

/** The most recent translation of the literature in a language (reuse and `stale`). */
export function readLatestDocumentTranslation(
  db: DatabaseSync,
  r: Record<string, unknown>,
): DocumentTranslationRow | null {
  const aligned = hasAlignmentColumns(db);
  const sql = aligned
    ? `SELECT ${ALIGNED_SELECT} FROM document_translations t INDEXED BY document_translations_latest LEFT JOIN artifact_objects ao ON ao.sha256=t.alignment_sha256 WHERE t.literature_id=? AND t.target_language=? ORDER BY t.updated_at DESC LIMIT 1`
    : `SELECT ${BASE_SELECT} FROM document_translations t INDEXED BY document_translations_latest WHERE t.literature_id=? AND t.target_language=? ORDER BY t.updated_at DESC LIMIT 1`;
  return row(
    db.prepare(sql).get(String(r.literature_id), String(r.target_language)),
  );
}

/**
 * The most recent stored translation row of the literature in a language that
 * already has a registered alignment file (ADR 0076, spec 9.9 reuse).
 */
export function readLatestDocumentAlignment(
  db: DatabaseSync,
  r: Record<string, unknown>,
): DocumentTranslationRow | null {
  if (!hasAlignmentColumns(db)) return null;
  return row(
    db
      .prepare(
        `SELECT ${ALIGNED_SELECT} FROM document_translations t INDEXED BY document_translations_latest LEFT JOIN artifact_objects ao ON ao.sha256=t.alignment_sha256 WHERE t.literature_id=? AND t.target_language=? AND t.alignment_sha256 IS NOT NULL ORDER BY t.updated_at DESC LIMIT 1`,
      )
      .get(String(r.literature_id), String(r.target_language)),
  );
}

/**
 * Register a written file and replace the row for its combination. The
 * replaced file stays registered as an artifact object, as other superseded
 * immutable files do; nothing here deletes bytes.
 */
export function publishDocumentTranslation(
  db: DatabaseSync,
  r: Record<string, unknown>,
): DocumentTranslationRow {
  const v = r.row as DocumentTranslationRow;
  const document = db
    .prepare(
      "SELECT literature_id,source_asset_id FROM document_versions WHERE document_version_id=?",
    )
    .get(v.document_version_id);
  const primary = db
    .prepare(
      "SELECT 1 FROM literature_assets WHERE literature_id=? AND asset_id=? AND role='primary-pdf'",
    )
    .get(v.literature_id, v.asset_id);
  if (
    !document ||
    document.literature_id !== v.literature_id ||
    document.source_asset_id !== v.asset_id ||
    !primary
  )
    fail("translation-document-stale");
  registerArtifactObject(
    db,
    {
      sha256: v.sha256,
      byte_size: v.byte_size,
      media_type: v.media_type,
      relative_path: v.artifact_reference,
    },
    "translation-artifact-conflict",
  );
  const now = new Date().toISOString();
  const clearStaleAlignment = hasAlignmentColumns(db)
    ? ",alignment_sha256=CASE WHEN document_translations.sha256=excluded.sha256 THEN document_translations.alignment_sha256 ELSE NULL END,alignment_state=CASE WHEN document_translations.sha256=excluded.sha256 THEN document_translations.alignment_state ELSE NULL END"
    : "";
  db.prepare(
    `INSERT INTO document_translations(${BASE_COLUMNS}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(literature_id,asset_id,content_version,target_language) DO UPDATE SET document_version_id=excluded.document_version_id,annotation_id=excluded.annotation_id,artifact_reference=excluded.artifact_reference,sha256=excluded.sha256,byte_size=excluded.byte_size,media_type=excluded.media_type,unit_count=excluded.unit_count,translated_count=excluded.translated_count,status=excluded.status,updated_at=excluded.updated_at${clearStaleAlignment}`,
  ).run(
    v.literature_id,
    v.asset_id,
    v.content_version,
    v.target_language,
    v.document_version_id,
    v.annotation_id,
    v.artifact_reference,
    v.sha256,
    v.byte_size,
    v.media_type,
    v.unit_count,
    v.translated_count,
    v.status,
    now,
    now,
  );
  return readDocumentTranslation(db, v as unknown as Record<string, unknown>)!;
}

/**
 * Register a written chunk-alignment file and record its sha256 and state on
 * the matching `document_translations` row (ADR 0076, spec 9.9).
 */
export function publishDocumentAlignment(
  db: DatabaseSync,
  r: Record<string, unknown>,
): DocumentTranslationRow {
  if (!hasAlignmentColumns(db)) fail("alignment-schema-unavailable");
  const v = r.row as {
    readonly literature_id: string;
    readonly asset_id: string;
    readonly content_version: string;
    readonly target_language: string;
    readonly document_version_id: string;
    readonly translation_sha256: string;
    readonly alignment_sha256: string;
    readonly alignment_state: "complete" | "partial";
    readonly artifact_reference: string;
    readonly byte_size: number;
    readonly media_type: "application/json";
  };
  const existing = db
    .prepare(
      "SELECT sha256,document_version_id FROM document_translations WHERE literature_id=? AND asset_id=? AND content_version=? AND target_language=?",
    )
    .get(v.literature_id, v.asset_id, v.content_version, v.target_language);
  if (
    !existing ||
    existing.sha256 !== v.translation_sha256 ||
    existing.document_version_id !== v.document_version_id
  )
    fail("alignment-translation-stale");
  registerArtifactObject(
    db,
    {
      sha256: v.alignment_sha256,
      byte_size: v.byte_size,
      media_type: v.media_type,
      relative_path: v.artifact_reference,
    },
    "alignment-artifact-conflict",
  );
  const now = new Date().toISOString();
  const updated = db
    .prepare(
      "UPDATE document_translations SET alignment_sha256=?,alignment_state=?,updated_at=? WHERE literature_id=? AND asset_id=? AND content_version=? AND target_language=? AND sha256=?",
    )
    .run(
      v.alignment_sha256,
      v.alignment_state,
      now,
      v.literature_id,
      v.asset_id,
      v.content_version,
      v.target_language,
      v.translation_sha256,
    );
  if (!updated.changes) fail("alignment-translation-stale");
  return readDocumentTranslation(db, v as unknown as Record<string, unknown>)!;
}
