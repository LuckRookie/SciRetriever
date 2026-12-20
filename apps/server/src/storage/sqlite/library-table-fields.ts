import {
  parseIntakeBatchId,
  type DiscoveryOrigin,
  type IntakeOrigin,
  type LibraryQuery,
  type LiteratureChildCounts,
} from "@sciretriever/contracts";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import type { LibraryMemberPosition } from "../../literature/library-workset-order.js";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  compareLibraryMemberPositions,
}: typeof import("../../literature/library-workset-order.js") = await import(
  new URL("../../literature/library-workset-order" + suffix, import.meta.url)
    .href
);
const {
  visibleCitationSql,
  visibleObjectSql,
}: typeof import("./intake-visibility.js") = await import(
  new URL("./intake-visibility" + suffix, import.meta.url).href
);
const {
  VISIBLE_TOPIC_RUN_STATUS_PREDICATE,
}: typeof import("./discovery-publication.js") = await import(
  new URL("./discovery-publication" + suffix, import.meta.url).href
);
const {
  discoveryMemberAddedAtSql,
  intakeMemberAddedAtSql,
}: typeof import("./library-added-at-schema.js") = await import(
  new URL("./library-added-at-schema" + suffix, import.meta.url).href
);

export interface SqlExpr {
  readonly sql: string;
  readonly args: readonly SQLInputValue[];
}

/** Merge two ordered workset prefixes, keeping each literature's newest position. */
export function mergeWorksetRows<
  Row extends {
    readonly literature_id?: SQLOutputValue;
    readonly sort_value?: SQLOutputValue;
  },
>(page: readonly Row[], rows: readonly Row[], limit: number): Row[] {
  const pos = (r: Row): LibraryMemberPosition => ({
    workset_at:
      r.sort_value === null || r.sort_value === undefined
        ? null
        : String(r.sort_value),
    literature_id: String(r.literature_id),
  });
  const best = new Map<SQLOutputValue, Row>();
  for (const row of [...page, ...rows]) {
    const prev = best.get(row.literature_id!);
    if (!prev || compareLibraryMemberPositions(pos(row), pos(prev)) < 0)
      best.set(row.literature_id!, row);
  }
  return Array.from(best.values())
    .sort((a, b) => compareLibraryMemberPositions(pos(a), pos(b)))
    .slice(0, limit + 1);
}

/** Build per-scope predicate/args for multi-scope worksets so each paper appears once at its latest added_at. */
export function canonicalWorksetScopePredicates(
  alias: string,
  kind: string,
  ids: readonly string[],
): { readonly where: string; readonly args: readonly SQLInputValue[] }[] {
  const unique = [...new Set(ids)];
  return unique.map((scopeId) => {
    const others = unique.length > 1 ? unique.filter((o) => o !== scopeId) : [];
    const extra = others.length
      ? ` AND NOT EXISTS(SELECT 1 FROM library_ordered_members om_newer WHERE om_newer.kind=${alias}.kind AND om_newer.literature_id=${alias}.literature_id AND om_newer.scope_id IN (${others.map(() => "?").join(",")}) AND ((om_newer.added_at IS NOT NULL AND (${alias}.added_at IS NULL OR om_newer.added_at>${alias}.added_at)) OR (om_newer.added_at IS ${alias}.added_at AND om_newer.scope_id<${alias}.scope_id)))`
      : "";
    return {
      where: `${alias}.kind=? AND ${alias}.scope_id=?${extra}`,
      args: [kind, scopeId, ...others],
    };
  });
}

export const INTAKE_SQL =
  "(SELECT intake_at FROM literature_intake WHERE literature_id=l.literature_id)";
export const OPENED_SQL =
  "(SELECT last_opened_at FROM reading_history h WHERE h.literature_id=l.literature_id)";
export const DELETED_SQL =
  "(SELECT deleted_at FROM library_trash t WHERE t.literature_id=l.literature_id)";
const FIRST_AUTHOR_SQL =
  "sr_sort_key((SELECT coalesce(nullif(trim(au.family_name),''),au.display_name) FROM literature_metadata_authors au WHERE au.literature_id=l.literature_id ORDER BY au.ordinal ASC LIMIT 1))";

export function addedTimeExpr(
  query: LibraryQuery,
  pagingReady: boolean,
  membersReady: boolean,
  allowDeleted: boolean,
  collectionTimeSql: (id: string, ready: boolean) => string,
): SqlExpr {
  const useProjected =
    membersReady && !(allowDeleted && query.deleted === true);
  if (query.folder) {
    const kind = query.folder.include_descendants ? "folder-tree" : "folder";
    if (useProjected)
      return {
        sql: `(SELECT om.added_at FROM library_ordered_members om WHERE om.kind='${kind}' AND om.scope_id=? AND om.literature_id=l.literature_id)`,
        args: [query.folder.id],
      };
    if (!query.folder.include_descendants)
      return {
        sql: `(SELECT strftime('%Y-%m-%dT%H:%M:%fZ',julianday(fm.added_at)) FROM folder_members fm WHERE fm.folder_id=? AND fm.literature_id=l.literature_id AND ${visibleObjectSql("folder-member", "json_array(fm.folder_id,fm.literature_id)")} AND ${visibleObjectSql("folder", "fm.folder_id")})`,
        args: [query.folder.id],
      };
    return {
      sql: `(WITH RECURSIVE st(id) AS (SELECT folder_id FROM folders WHERE folder_id=? AND ${visibleObjectSql("folder", "folder_id")} UNION SELECT f.folder_id FROM folders f JOIN st ON f.parent_id=st.id WHERE ${visibleObjectSql("folder", "f.folder_id")}) SELECT strftime('%Y-%m-%dT%H:%M:%fZ',max(julianday(fm.added_at))) FROM st JOIN folder_members fm ON fm.folder_id=st.id WHERE fm.literature_id=l.literature_id AND ${visibleObjectSql("folder-member", "json_array(fm.folder_id,fm.literature_id)")})`,
      args: [query.folder.id],
    };
  }
  if (query.intake_batch_ids.length) {
    if (useProjected) {
      if (query.intake_batch_ids.length === 1)
        return {
          sql: "(SELECT om.added_at FROM library_ordered_members om WHERE om.kind='intake' AND om.scope_id=? AND om.literature_id=l.literature_id)",
          args: [query.intake_batch_ids[0]!],
        };
      return {
        sql: "(SELECT max(om.added_at) FROM library_ordered_members om WHERE om.kind='intake' AND om.scope_id IN (SELECT value FROM json_each(?)) AND om.literature_id=l.literature_id)",
        args: [JSON.stringify(query.intake_batch_ids)],
      };
    }
    return {
      sql: `(SELECT max(${intakeMemberAddedAtSql("m.batch_id", "m.literature_id")}) FROM intake_batch_members m WHERE m.literature_id=l.literature_id AND m.batch_id IN (SELECT value FROM json_each(?)))`,
      args: [JSON.stringify(query.intake_batch_ids)],
    };
  }
  if (query.discovery_run_ids.length) {
    const visibleRun = `NOT EXISTS(SELECT 1 FROM discovery_runs dr WHERE dr.discovery_run_id=om.scope_id AND dr.kind='topic' AND dr.status IN ('RUNNING','INTERRUPTED'))`;
    if (useProjected) {
      if (query.discovery_run_ids.length === 1)
        return {
          sql: `(SELECT om.added_at FROM library_ordered_members om WHERE om.kind='discovery' AND om.scope_id=? AND om.literature_id=l.literature_id AND ${visibleRun})`,
          args: [query.discovery_run_ids[0]!],
        };
      return {
        sql: `(SELECT max(om.added_at) FROM library_ordered_members om WHERE om.kind='discovery' AND om.scope_id IN (SELECT value FROM json_each(?)) AND om.literature_id=l.literature_id AND ${visibleRun})`,
        args: [JSON.stringify(query.discovery_run_ids)],
      };
    }
    return {
      sql: `(SELECT max(${discoveryMemberAddedAtSql("r.value", "l.literature_id")}) FROM json_each(?) r WHERE EXISTS(SELECT 1 FROM topic_discovery_causes tc JOIN discovery_runs dr ON dr.discovery_run_id=tc.discovery_run_id WHERE tc.discovery_run_id=r.value AND tc.actual_literature_id=l.literature_id AND dr.status ${VISIBLE_TOPIC_RUN_STATUS_PREDICATE}) OR EXISTS(SELECT 1 FROM citation_discovery_causes cc WHERE cc.discovery_run_id=r.value AND cc.actual_literature_id=l.literature_id AND ${visibleCitationSql("cc")}))`,
      args: [JSON.stringify(query.discovery_run_ids)],
    };
  }
  if (query.collection_scope === "collected")
    return { sql: collectionTimeSql("l.literature_id", pagingReady), args: [] };
  return { sql: INTAKE_SQL, args: [] };
}

export function materializedSortExpr(
  sort: string,
  query: LibraryQuery,
  pagingReady: boolean,
  membersReady: boolean,
  allowDeleted: boolean,
  collectionTimeSql: (id: string, ready: boolean) => string,
  relevance: string,
): SqlExpr {
  if (sort === "deleted-desc") return { sql: DELETED_SQL, args: [] };
  if (sort === "opened-desc" || sort === "opened-asc")
    return { sql: OPENED_SQL, args: [] };
  if (sort === "intake-desc") return { sql: INTAKE_SQL, args: [] };
  if (sort === "collected-desc")
    return { sql: collectionTimeSql("l.literature_id", pagingReady), args: [] };
  if (sort === "added-desc" || sort === "added-asc")
    return addedTimeExpr(
      query,
      pagingReady,
      membersReady,
      allowDeleted,
      collectionTimeSql,
    );
  if (sort.startsWith("title"))
    return { sql: "sr_normalize(m.title)", args: [] };
  if (sort.startsWith("publication-year"))
    return { sql: "m.publication_year", args: [] };
  if (sort.startsWith("author-")) return { sql: FIRST_AUTHOR_SQL, args: [] };
  if (sort.startsWith("venue-"))
    return { sql: "sr_sort_key(m.venue)", args: [] };
  if (sort.startsWith("publisher-"))
    return { sql: "sr_sort_key(m.publisher)", args: [] };
  return { sql: relevance, args: [] };
}

function classifyIntakeOrigin(
  kind: unknown,
  format: unknown,
  itemOrigin: unknown,
): IntakeOrigin | null {
  if (kind === "topic") return "topic";
  if (kind === "citation") return "citation";
  if (kind === "legacy") return "legacy";
  if (kind !== "import") return null;
  if (format === "web-page" || itemOrigin === "page") return "page";
  if (format === "file" || format === "pdf" || itemOrigin === "file")
    return "file";
  if (format === "lookup") return "manual";
  if (
    (typeof format === "string" && format.trim().length > 0) ||
    itemOrigin === "data"
  )
    return "import";
  return null;
}

function countByLiterature(
  db: DatabaseSync,
  table: "literature_notes" | "literature_attachments" | "literature_links",
  idsJson: string,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of db
    .prepare(
      `SELECT literature_id,count(*) AS n FROM ${table} WHERE literature_id IN (SELECT value FROM json_each(?)) AND removed_at IS NULL GROUP BY literature_id`,
    )
    .all(idsJson))
    counts.set(String(row.literature_id), Number(row.n));
  return counts;
}

export function isSingleWorksetScope(
  workset: { readonly ids: readonly string[] } | undefined,
  textScope: boolean,
  ftsQuery: string | null,
  q: LibraryQuery,
): boolean {
  return Boolean(
    workset &&
      !textScope &&
      new Set(workset.ids).size === 1 &&
      ftsQuery === null &&
      !q.recently_opened,
  );
}

export function largeScopeAllowedSorts(
  query: LibraryQuery,
  hasWorkset: boolean,
): ReadonlySet<string> {
  return new Set<string>(
    query.text !== null
      ? ["relevance"]
      : query.deleted
        ? ["deleted-desc"]
        : query.recently_opened
          ? ["opened-desc", "added-desc"]
          : hasWorkset
            ? ["added-desc"]
            : query.collection_scope === "collected"
              ? ["collected-desc", "added-desc"]
              : ["intake-desc", "added-desc"],
  );
}

function libraryDiscoveryOrigins(
  db: DatabaseSync,
  ids: readonly string[],
): ReadonlyMap<string, DiscoveryOrigin> {
  const origins = new Map<string, DiscoveryOrigin>();
  if (!ids.length) return origins;
  const candidates = (kind: "topic" | "citation") => `
    SELECT p.literature_id,b.kind,b.batch_id,b.created_at
    FROM page p CROSS JOIN ${kind}_discovery_causes c INDEXED BY ${kind}_discovery_cause_actual_lookup
      ON c.actual_literature_id=p.literature_id
    CROSS JOIN discovery_results r
      ON r.discovery_run_id=c.discovery_run_id AND r.meta_literature_id=c.meta_literature_id
    ${kind === "topic" ? `CROSS JOIN discovery_runs dr ON dr.discovery_run_id=c.discovery_run_id AND dr.status ${VISIBLE_TOPIC_RUN_STATUS_PREDICATE}` : ""}
    CROSS JOIN intake_batches b ON b.discovery_run_id=c.discovery_run_id AND b.kind='${kind}'
    CROSS JOIN intake_batch_members m ON m.batch_id=b.batch_id AND m.literature_id=p.literature_id
    WHERE sr_query_continue() ${kind === "citation" ? `AND ${visibleCitationSql("c")}` : ""}
  `;
  const rows = db
    .prepare(
      `WITH page(literature_id) AS MATERIALIZED (SELECT value FROM json_each(?)),
      candidates AS (${candidates("topic")} UNION ALL ${candidates("citation")}),
      ranked AS (
        SELECT literature_id,kind,batch_id,
          row_number() OVER (PARTITION BY literature_id ORDER BY created_at DESC,batch_id DESC) AS position
        FROM candidates
      )
      SELECT literature_id,kind,batch_id FROM ranked WHERE position=1`,
    )
    .all(JSON.stringify(ids));
  for (const row of rows) {
    if (row.kind !== "topic" && row.kind !== "citation")
      throw new Error("invalid discovery origin");
    origins.set(String(row.literature_id), {
      kind: row.kind,
      intake_batch_id: parseIntakeBatchId(row.batch_id),
    });
  }
  return origins;
}

/** Populate `added_at`, `intake_origin`, `child_counts`, and uncollected `discovery_origin` for only the current page rows. */
export function attachPageTableFields(
  db: DatabaseSync,
  pageRows: readonly { item: Record<string, unknown> }[],
  query: LibraryQuery,
  pagingReady: boolean,
  membersReady: boolean,
  allowDeleted: boolean,
  collectionTimeSql: (id: string, ready: boolean) => string,
): void {
  if (!pageRows.length) return;
  const ids = pageRows.map((row) =>
    String((row.item.literature as { literature_id: string }).literature_id),
  );
  const idsJson = JSON.stringify(ids);

  // 1. added_at following scope priority (folder -> batch/discovery -> collected -> intake_at).
  const isPlainIntake =
    !query.folder &&
    !query.intake_batch_ids.length &&
    !query.discovery_run_ids.length &&
    query.collection_scope !== "collected";
  // Some paths (recently opened) carry no `intake_at` on the row: read it.
  if (isPlainIntake && pageRows.every(({ item }) => "intake_at" in item)) {
    for (const { item } of pageRows)
      item.added_at = (item.intake_at as string | null | undefined) ?? null;
  } else {
    const expr = addedTimeExpr(
      query,
      pagingReady,
      membersReady,
      allowDeleted,
      collectionTimeSql,
    );
    const addedMap = new Map<string, string | null>();
    for (const row of db
      .prepare(
        `SELECT l.literature_id,${expr.sql} AS added_at FROM json_each(?) j CROSS JOIN literatures l ON l.literature_id=j.value`,
      )
      .all(...expr.args, idsJson))
      addedMap.set(
        String(row.literature_id),
        row.added_at === null ? null : String(row.added_at),
      );
    for (const { item } of pageRows) {
      const litId = String(
        (item.literature as { literature_id: string }).literature_id,
      );
      item.added_at = addedMap.get(litId) ?? null;
    }
  }

  // 2. intake_origin from earliest non-withdrawn intake batch record (by that batch's own admission time).
  const originMap = new Map<string, IntakeOrigin | null>();
  for (const row of db
    .prepare(
      `WITH page(literature_id) AS MATERIALIZED (SELECT value FROM json_each(?)),
      entries AS (
        SELECT m.literature_id,b.batch_id,b.kind,
          coalesce(s.format,json_extract(b.request_json,'$.format')) AS format,
          (SELECT ii.origin FROM intake_items ii WHERE ii.batch_id=b.batch_id AND ii.literature_id=m.literature_id AND ii.literature_id IS NOT NULL ORDER BY julianday(ii.created_at) ASC,ii.item_id ASC LIMIT 1) AS item_origin,
          coalesce((SELECT strftime('%Y-%m-%dT%H:%M:%fZ',min(julianday(ii.created_at))) FROM intake_items ii WHERE ii.batch_id=b.batch_id AND ii.literature_id=m.literature_id AND ii.literature_id IS NOT NULL),strftime('%Y-%m-%dT%H:%M:%fZ',julianday(b.created_at))) AS at
        FROM page p
        JOIN intake_batch_members m ON m.literature_id=p.literature_id
        JOIN intake_batches b ON b.batch_id=m.batch_id
        LEFT JOIN import_sessions s ON s.batch_id=b.batch_id
        WHERE b.state<>'withdrawn'
      ),
      ranked AS (
        SELECT literature_id,kind,format,item_origin,
          row_number() OVER (PARTITION BY literature_id ORDER BY at ASC,batch_id ASC) AS pos
        FROM entries
      )
      SELECT literature_id,kind,format,item_origin FROM ranked WHERE pos=1`,
    )
    .all(idsJson))
    originMap.set(
      String(row.literature_id),
      classifyIntakeOrigin(row.kind, row.format, row.item_origin),
    );
  for (const { item } of pageRows) {
    const litId = String(
      (item.literature as { literature_id: string }).literature_id,
    );
    item.intake_origin = originMap.get(litId) ?? null;
  }

  // 3. child_counts only for rows with has_children === true.
  const withChildren = pageRows.filter((row) => row.item.has_children === true);
  if (withChildren.length) {
    const childIdsJson = JSON.stringify(
      withChildren.map((row) =>
        String(
          (row.item.literature as { literature_id: string }).literature_id,
        ),
      ),
    );
    const notes = countByLiterature(db, "literature_notes", childIdsJson);
    const files = countByLiterature(db, "literature_attachments", childIdsJson);
    const links = countByLiterature(db, "literature_links", childIdsJson);
    for (const { item } of withChildren) {
      const litId = String(
        (item.literature as { literature_id: string }).literature_id,
      );
      const counts: LiteratureChildCounts = {
        notes: notes.get(litId) ?? 0,
        files: files.get(litId) ?? 0,
        links: links.get(litId) ?? 0,
      };
      item.child_counts = counts;
    }
  }

  // 4. discovery_origin only for uncollected rows (collected === false).
  const uncollected = pageRows.filter((row) => row.item.collected === false);
  if (uncollected.length) {
    const origins = libraryDiscoveryOrigins(
      db,
      uncollected.map((row) =>
        String(
          (row.item.literature as { literature_id: string }).literature_id,
        ),
      ),
    );
    for (const { item } of uncollected) {
      const litId = String(
        (item.literature as { literature_id: string }).literature_id,
      );
      item.discovery_origin = origins.get(litId) ?? null;
    }
  }
}
