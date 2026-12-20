import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  parseLiteratureSearchItem,
  parseReference,
  type LiteratureReferenceItem,
} from "@sciretriever/contracts";

type ReferenceDirection = "references" | "cited-by";

interface ReferenceCursorPosition {
  readonly related_literature_id: string;
  readonly publication_year: number | null;
  readonly normalized_title: string | null;
}

export interface ReferencePageRequest {
  readonly literature_id: string;
  readonly direction: ReferenceDirection;
  readonly limit: number;
  readonly after: ReferenceCursorPosition | null;
}

export interface ReferencePageSnapshot {
  readonly items: readonly LiteratureReferenceItem[];
  readonly total_count: number;
  readonly has_more: boolean;
}

interface ReferenceProviderEndpoint {
  readonly record_id: string | null;
  readonly identifiers: readonly {
    readonly namespace: string;
    readonly value: string;
  }[];
}

interface ReferenceProviderObservation {
  readonly provenance: { readonly source_name: string };
  readonly citing: ReferenceProviderEndpoint;
  readonly cited: ReferenceProviderEndpoint;
}

interface ReferenceQueryHost {
  readonly visibleLiteratureSql: (expression: string) => string;
  readonly hasVisibleLiterature: (id: string) => boolean;
  readonly primaryDocumentTexts: (ids: readonly string[]) => unknown;
  readonly searchItem: (id: string, defaultTexts: unknown) => unknown;
  readonly getProviderRelation: (
    observationId: string,
  ) => ReferenceProviderObservation | null;
  readonly archiveReferenceSupports: (
    db: DatabaseSync,
    referenceId: string,
  ) => readonly unknown[];
  readonly fail: () => never;
}

interface RawReferenceRow {
  readonly reference_id: string;
  readonly source_literature_id: string;
  readonly target_literature_id: string;
}

/**
 * Shared SQL predicate matching edges that have at least one active support
 * (provider relation, metadata reference text, or current primary-PDF archive support).
 */
export function hasReferenceSupportSql(alias = "r"): string {
  return (
    `EXISTS(SELECT 1 FROM provider_relation_reference_supports s WHERE s.reference_id=${alias}.reference_id)` +
    ` OR EXISTS(SELECT 1 FROM metadata_reference_text_supports s WHERE s.reference_id=${alias}.reference_id)` +
    ` OR EXISTS(SELECT 1 FROM archive_reference_text_supports s` +
    ` JOIN document_versions d ON d.document_version_id=s.document_version_id AND d.literature_id=${alias}.source_literature_id` +
    ` JOIN document_defaults f ON f.document_version_id=d.document_version_id` +
    ` JOIN structure_annotation_current c ON c.document_version_id=d.document_version_id AND c.annotation_id=s.annotation_id` +
    ` JOIN literature_assets la ON la.literature_id=d.literature_id AND la.asset_id=d.source_asset_id AND la.role='primary-pdf'` +
    ` WHERE s.reference_id=${alias}.reference_id)`
  );
}

/** Build the SQL COUNT(*) statement used by both detail counts and reference pagination. */
function referenceCountSql(
  direction: ReferenceDirection,
  visibleLiteratureSql: (expression: string) => string,
): string {
  const anchor =
    direction === "references"
      ? "r.source_literature_id"
      : "r.target_literature_id";
  return (
    `SELECT count(*) AS n FROM literature_references r` +
    ` WHERE ${anchor}=?` +
    ` AND ${visibleLiteratureSql("r.source_literature_id")}` +
    ` AND ${visibleLiteratureSql("r.target_literature_id")}` +
    ` AND (${hasReferenceSupportSql("r")})`
  );
}

export function countVisibleSupportedReferences(
  db: DatabaseSync,
  literatureId: string,
  direction: ReferenceDirection,
  visibleLiteratureSql: (expression: string) => string,
): number {
  const row = db
    .prepare(referenceCountSql(direction, visibleLiteratureSql))
    .get(literatureId) as { n?: unknown } | undefined;
  return Number(row?.n ?? 0);
}

function cursorFilter(after: ReferenceCursorPosition | null): {
  readonly sql: string;
  readonly args: readonly SQLInputValue[];
} {
  if (!after) return { sql: "", args: [] };
  const titleSql =
    after.normalized_title === null
      ? "(norm_title IS NULL AND related_id COLLATE BINARY > ?)"
      : "(norm_title IS NULL OR norm_title COLLATE BINARY > ? OR (norm_title COLLATE BINARY = ? AND related_id COLLATE BINARY > ?))";
  const titleArgs: SQLInputValue[] =
    after.normalized_title === null
      ? [after.related_literature_id]
      : [
          after.normalized_title,
          after.normalized_title,
          after.related_literature_id,
        ];
  if (after.publication_year === null)
    return {
      sql: `WHERE pub_year IS NULL AND ${titleSql}`,
      args: titleArgs,
    };
  return {
    sql: `WHERE (pub_year IS NULL OR pub_year < ? OR (pub_year = ? AND ${titleSql}))`,
    args: [after.publication_year, after.publication_year, ...titleArgs],
  };
}

/** Build the SQL ordered + keyset-paginated reference query (pushed down to SQLite). */
function referencePageSql(
  direction: ReferenceDirection,
  visibleLiteratureSql: (expression: string) => string,
  after: ReferenceCursorPosition | null,
): { readonly sql: string; readonly cursorArgs: readonly SQLInputValue[] } {
  const anchor =
    direction === "references"
      ? "r.source_literature_id"
      : "r.target_literature_id";
  const related =
    direction === "references"
      ? "r.target_literature_id"
      : "r.source_literature_id";
  const cursor = cursorFilter(after);
  const sql =
    `WITH ranked AS (` +
    ` SELECT r.reference_id, r.source_literature_id, r.target_literature_id,` +
    ` ${related} AS related_id, m.publication_year AS pub_year, sr_normalize(m.title) AS norm_title` +
    ` FROM literature_references r` +
    ` LEFT JOIN literature_metadata m ON m.literature_id=${related}` +
    ` WHERE ${anchor}=?` +
    ` AND ${visibleLiteratureSql("r.source_literature_id")}` +
    ` AND ${visibleLiteratureSql("r.target_literature_id")}` +
    ` AND (${hasReferenceSupportSql("r")})` +
    `) SELECT reference_id, source_literature_id, target_literature_id, related_id` +
    ` FROM ranked ${cursor.sql}` +
    ` ORDER BY (pub_year IS NULL) ASC, pub_year DESC, (norm_title IS NULL) ASC, norm_title COLLATE BINARY ASC, related_id COLLATE BINARY ASC` +
    ` LIMIT ?`;
  return { sql, cursorArgs: cursor.args };
}

function verifyReferenceSupports(
  db: DatabaseSync,
  reference: RawReferenceRow,
  host: Pick<
    ReferenceQueryHost,
    "getProviderRelation" | "archiveReferenceSupports" | "fail"
  >,
): readonly unknown[] {
  const supports: unknown[] = [];
  for (const s of db
    .prepare(
      "SELECT observation_id FROM provider_relation_reference_supports WHERE reference_id=? ORDER BY observation_id",
    )
    .all(reference.reference_id)) {
    const observationId = String(s.observation_id);
    const o = host.getProviderRelation(observationId);
    if (!o) host.fail();
    const matches = (id: string, endpoint: ReferenceProviderEndpoint) =>
      endpoint.identifiers.some((identifier) =>
        db
          .prepare(
            "SELECT 1 FROM literature_metadata_identifiers WHERE literature_id=? AND namespace=? AND value=?",
          )
          .get(id, identifier.namespace, identifier.value),
      ) ||
      (endpoint.record_id !== null &&
        db
          .prepare(
            "SELECT 1 FROM literature_metadata_observations owner JOIN metadata_observations observation ON observation.observation_id=owner.observation_id JOIN provenances p ON p.provenance_id=observation.provenance_id WHERE owner.literature_id=? AND p.source_name=? AND p.source_record_id=?",
          )
          .get(id, o.provenance.source_name, endpoint.record_id));
    if (
      !matches(reference.source_literature_id, o.citing) ||
      !matches(reference.target_literature_id, o.cited)
    )
      host.fail();
    supports.push({
      reference_id: reference.reference_id,
      source: { kind: "provider_relation", observation_id: observationId },
    });
  }
  for (const s of db
    .prepare(
      "SELECT metadata_observation_id,reference_index FROM metadata_reference_text_supports WHERE reference_id=? ORDER BY metadata_observation_id,reference_index",
    )
    .all(reference.reference_id)) {
    const metadataObservationId = String(s.metadata_observation_id);
    const referenceIndex = Number(s.reference_index);
    if (
      !db
        .prepare(
          "SELECT 1 FROM literature_metadata_observations owner JOIN metadata_observation_reference_texts text ON text.observation_id=owner.observation_id WHERE owner.literature_id=? AND owner.observation_id=? AND text.reference_index=?",
        )
        .get(
          reference.source_literature_id,
          metadataObservationId,
          referenceIndex,
        )
    )
      host.fail();
    supports.push({
      reference_id: reference.reference_id,
      source: {
        kind: "metadata_reference_text",
        metadata_observation_id: metadataObservationId,
        reference_index: referenceIndex,
      },
    });
  }
  for (const source of host.archiveReferenceSupports(
    db,
    reference.reference_id,
  ))
    supports.push({ reference_id: reference.reference_id, source });
  return supports;
}

export function readReferenceDetail(
  db: DatabaseSync,
  referenceId: string,
  host: ReferenceQueryHost,
): readonly unknown[] {
  const row = db
    .prepare(
      `SELECT reference_id,source_literature_id,target_literature_id FROM literature_references` +
        ` WHERE ${host.visibleLiteratureSql("source_literature_id")}` +
        ` AND ${host.visibleLiteratureSql("target_literature_id")}` +
        ` AND reference_id=?`,
    )
    .get(referenceId) as Record<string, unknown> | undefined;
  if (!row) return [];
  const reference: RawReferenceRow = {
    reference_id: String(row.reference_id),
    source_literature_id: String(row.source_literature_id),
    target_literature_id: String(row.target_literature_id),
  };
  if (reference.source_literature_id === reference.target_literature_id)
    host.fail();
  const defaultTexts = host.primaryDocumentTexts([
    reference.source_literature_id,
    reference.target_literature_id,
  ]);
  const source = host.searchItem(reference.source_literature_id, defaultTexts);
  const target = host.searchItem(reference.target_literature_id, defaultTexts);
  if (!source || !target) host.fail();
  const supports = verifyReferenceSupports(db, reference, host);
  return supports.length ? [{ reference, source, target, supports }] : [];
}

export function readReferencePage(
  db: DatabaseSync,
  request: ReferencePageRequest,
  host: ReferenceQueryHost,
): {
  readonly items: readonly {
    readonly reference: RawReferenceRow;
    readonly related_literature: unknown;
    readonly support_count: number;
  }[];
  readonly total_count: number;
  readonly has_more: boolean;
} | null {
  if (!host.hasVisibleLiterature(request.literature_id)) return null;
  if (
    !Number.isSafeInteger(request.limit) ||
    request.limit < 1 ||
    (request.direction !== "references" && request.direction !== "cited-by")
  )
    host.fail();
  const total_count = countVisibleSupportedReferences(
    db,
    request.literature_id,
    request.direction,
    host.visibleLiteratureSql,
  );
  if (total_count === 0) return { items: [], total_count: 0, has_more: false };
  const { sql, cursorArgs } = referencePageSql(
    request.direction,
    host.visibleLiteratureSql,
    request.after,
  );
  const rows = db
    .prepare(sql)
    .all(request.literature_id, ...cursorArgs, request.limit + 1) as Record<
    string,
    unknown
  >[];
  const has_more = rows.length > request.limit;
  const slice = rows.slice(0, request.limit);
  if (!slice.length) return { items: [], total_count, has_more: false };
  const defaultTexts = host.primaryDocumentTexts(
    slice.map((row) => String(row.related_id)),
  );
  const items = slice.map((row) => {
    const reference: RawReferenceRow = {
      reference_id: String(row.reference_id),
      source_literature_id: String(row.source_literature_id),
      target_literature_id: String(row.target_literature_id),
    };
    const relatedId = String(row.related_id);
    if (reference.source_literature_id === reference.target_literature_id)
      host.fail();
    const related_literature = host.searchItem(relatedId, defaultTexts);
    if (!related_literature) host.fail();
    const supports = verifyReferenceSupports(db, reference, host);
    if (!supports.length) host.fail();
    return {
      reference,
      related_literature,
      support_count: supports.length,
    };
  });
  return { items, total_count, has_more };
}

export function parseReferencePageSnapshot(
  value: unknown,
  onInvalid: () => Error,
): ReferencePageSnapshot {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("invalid reference page snapshot");
    const record = value as Record<string, unknown>;
    if (
      !Array.isArray(record.items) ||
      typeof record.total_count !== "number" ||
      !Number.isSafeInteger(record.total_count) ||
      record.total_count < 0 ||
      typeof record.has_more !== "boolean"
    )
      throw new Error("invalid reference page snapshot");
    const items = Object.freeze(
      record.items.map((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry))
          throw new Error("invalid reference page item");
        const item = entry as Record<string, unknown>;
        if (
          typeof item.support_count !== "number" ||
          !Number.isSafeInteger(item.support_count) ||
          item.support_count < 1
        )
          throw new Error("invalid reference support count");
        return Object.freeze({
          reference: parseReference(item.reference),
          related_literature: parseLiteratureSearchItem(
            item.related_literature,
          ),
          support_count: item.support_count,
        });
      }),
    );
    return Object.freeze({
      items,
      total_count: record.total_count,
      has_more: record.has_more,
    });
  } catch {
    throw onInvalid();
  }
}
