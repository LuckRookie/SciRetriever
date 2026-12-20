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
 * SQL boolean expression matching the software-item predicate (spec 03 §4.5):
 * no primary PDF, empty/null publication_form, no identifiers, and at least one
 * attached `computerProgram` metadata observation.
 */
export function softwareLiteratureSql(
  literatureIdExpr: string,
  publicationFormExpr: string,
): string {
  return `(NOT ${hasPrimaryPdfSql(literatureIdExpr)} AND (${publicationFormExpr} IS NULL OR ${publicationFormExpr}='') AND NOT EXISTS(SELECT 1 FROM literature_metadata_identifiers li WHERE li.literature_id=${literatureIdExpr}) AND EXISTS(SELECT 1 FROM literature_metadata_observations lo JOIN metadata_observations o ON o.observation_id=lo.observation_id WHERE lo.literature_id=${literatureIdExpr} AND o.source_type='${SOFTWARE_SOURCE_TYPE}'))`;
}

/** SQL boolean expression for whether a literature row already has a primary PDF. */
export function hasPrimaryPdfSql(literatureIdExpr: string): string {
  return `EXISTS(SELECT 1 FROM literature_assets a WHERE a.literature_id=${literatureIdExpr} AND a.role='primary-pdf')`;
}

/** SQL boolean expression for whether automatic PDF acquisition is exhausted. */
export function exhaustedPdfSql(
  literatureIdExpr: string,
  statusExpr: string,
): string {
  return `(EXISTS(SELECT 1 FROM automatic_pdf_acquisition_exhaustions ex WHERE ex.literature_id=${literatureIdExpr}) AND COALESCE(${statusExpr}='UNREVIEWED',0))`;
}

/**
 * Shared SQL predicate matching `evaluatePdfAcquisitionEligibility` for query
 * selectors (no primary PDF, not a software item, and not exhausted).
 */
export function pdfAcquisitionEligibleSql(
  literatureIdExpr: string,
  publicationFormExpr: string,
  statusExpr: string,
): string {
  return `(NOT ${hasPrimaryPdfSql(literatureIdExpr)} AND NOT ${softwareLiteratureSql(literatureIdExpr, publicationFormExpr)} AND NOT ${exhaustedPdfSql(literatureIdExpr, statusExpr)})`;
}

export type PdfAcquisitionEligibility =
  | { readonly eligible: true }
  | {
      readonly eligible: false;
      readonly reason: "has-pdf" | "software-item" | "exhausted";
    };

/**
 * Shared PDF acquisition eligibility predicate used by preview/selection,
 * execution, and settlement so software items are excluded consistently.
 */
export function evaluatePdfAcquisitionEligibility(input: {
  readonly hasPdf: boolean;
  readonly software: boolean;
  readonly exhausted: boolean;
  readonly clearExhaustion?: boolean;
}): PdfAcquisitionEligibility {
  if (input.hasPdf) return { eligible: false, reason: "has-pdf" };
  if (input.software) return { eligible: false, reason: "software-item" };
  if (input.exhausted && !input.clearExhaustion)
    return { eligible: false, reason: "exhausted" };
  return { eligible: true };
}

/** Map a query-selector row through the shared PDF acquisition eligibility predicate. */
export function pdfSelectionSkipBucket(
  selectorKind: "query" | "literatures",
  row: {
    readonly has_pdf?: unknown;
    readonly is_software?: unknown;
    readonly unavailable?: unknown;
  },
): "skipped_has_pdf" | "skipped_unavailable" | null {
  if (selectorKind !== "query") return null;
  const result = evaluatePdfAcquisitionEligibility({
    hasPdf: Boolean(row.has_pdf),
    software: Boolean(row.is_software),
    exhausted: Boolean(row.unavailable),
  });
  return result.eligible
    ? null
    : result.reason === "has-pdf"
      ? "skipped_has_pdf"
      : "skipped_unavailable";
}

/** Shared target-level eligibility check for PDF acquisition execution. */
export async function evaluateTargetPdfEligibility(
  detail: Pick<
    LiteratureDetail,
    "literature" | "metadata_observations" | "primary_pdf"
  >,
  needsAutoPdf: boolean,
  clearExhaustion: boolean,
  isExhausted: () => Promise<boolean> | boolean | undefined,
): Promise<PdfAcquisitionEligibility> {
  if (detail.primary_pdf !== null)
    return { eligible: false, reason: "has-pdf" };
  const software = needsAutoPdf && isSoftwareDetail(detail);
  const exhausted =
    !software && !clearExhaustion && Boolean(await isExhausted());
  return evaluatePdfAcquisitionEligibility({
    hasPdf: false,
    software,
    exhausted,
    clearExhaustion,
  });
}

/** Terminal skip reasons from PDF acquisition that must not be retried automatically. */
export const NON_RETRYABLE_PDF_SKIP_REASONS: ReadonlySet<string> = new Set([
  "already-satisfied",
  "manual-pdf-required",
  "software-item",
]);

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
