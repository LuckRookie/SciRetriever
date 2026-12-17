import {
  validateAttachmentUrl,
  type IntakeLink,
  type LiteratureDetail,
} from "@sciretriever/contracts";

const SOFTWARE_SOURCE_TYPE = "computerProgram";

interface SoftwareMetadataView {
  readonly publication_form: string | null;
  readonly identifiers: readonly unknown[];
}

interface SqlitePreparedLike {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface SqliteLike {
  prepare(sql: string): SqlitePreparedLike;
}

function isSoftwareMetadata(metadata: SoftwareMetadataView): boolean {
  return (
    (metadata.publication_form === null || metadata.publication_form === "") &&
    metadata.identifiers.length === 0
  );
}

/**
 * Software-item predicate shared by PDF acquisition and query (spec 03 §4.5):
 * derived on read when unified metadata has no publication_form, no identifiers,
 * no primary PDF, and at least one attached `computerProgram` observation.
 */
export function isSoftwareDetail(
  detail: Pick<
    LiteratureDetail,
    "literature" | "metadata_observations" | "primary_pdf"
  >,
): boolean {
  return (
    detail.primary_pdf === null &&
    isSoftwareMetadata(detail.literature.metadata) &&
    detail.metadata_observations.some(
      (obs) => obs.source_type === SOFTWARE_SOURCE_TYPE,
    )
  );
}

export function isSoftwareLiteratureRow(
  db: SqliteLike,
  literatureId: string,
  metadata: SoftwareMetadataView,
  visibleAssetSql: string,
): boolean {
  if (!isSoftwareMetadata(metadata)) return false;
  return !!db
    .prepare(
      `SELECT 1 FROM literature_metadata_observations lo
       JOIN metadata_observations o ON o.observation_id=lo.observation_id
       WHERE lo.literature_id=? AND o.source_type=?
         AND NOT EXISTS(
           SELECT 1 FROM literature_assets la
           WHERE la.literature_id=lo.literature_id AND la.role='primary-pdf'
             AND ${visibleAssetSql}
         )
       LIMIT 1`,
    )
    .get(literatureId, SOFTWARE_SOURCE_TYPE);
}

export function readSoftwareLiteratureIds(
  db: SqliteLike,
  rows: readonly {
    readonly literature_id: string;
    readonly metadata: SoftwareMetadataView;
  }[],
  visibleAssetSql: string,
): ReadonlySet<string> {
  const candidates = rows
    .filter((row) => isSoftwareMetadata(row.metadata))
    .map((row) => row.literature_id);
  if (!candidates.length) return new Set();
  const found = db
    .prepare(
      `SELECT DISTINCT lo.literature_id FROM literature_metadata_observations lo
       JOIN metadata_observations o ON o.observation_id=lo.observation_id
       WHERE lo.literature_id IN (SELECT value FROM json_each(?))
         AND o.source_type=?
         AND NOT EXISTS(
           SELECT 1 FROM literature_assets la
           WHERE la.literature_id=lo.literature_id AND la.role='primary-pdf'
             AND ${visibleAssetSql}
         )`,
    )
    .all(JSON.stringify(candidates), SOFTWARE_SOURCE_TYPE) as {
    literature_id: string;
  }[];
  return new Set(found.map((row) => String(row.literature_id)));
}

/**
 * Zotero `computerProgram` parent items export their own `data.url` as a link
 * (`label: null`, `external_id: "<key>:url"` -> `source_ref: zotero:<lib>:<key>:url`).
 */
export function computerProgramLink(
  key: string,
  data: Record<string, unknown>,
): IntakeLink | null {
  if (
    typeof data.itemType !== "string" ||
    data.itemType.trim() !== SOFTWARE_SOURCE_TYPE ||
    typeof data.url !== "string"
  )
    return null;
  const url = validateAttachmentUrl(data.url);
  if (!url) return null;
  return { external_id: `${key}:url`, url, label: null };
}
