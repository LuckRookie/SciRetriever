const {
  readableLiteratureSql,
  visibleLiteratureSql,
  visibleObjectSql,
  visibleCitationSql,
}: typeof import("./intake-visibility.js") = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "./intake-visibility.ts"
      : "./intake-visibility.js",
    import.meta.url,
  ).href
);
import type * as Tags from "./tag-engine.js";
const { resolveLibraryTagIds, tagBackfillPending }: typeof Tags = await import(
  new URL(
    import.meta.url.endsWith(".ts") ? "./tag-engine.ts" : "./tag-engine.js",
    import.meta.url,
  ).href
);
import {
  LITERATURE_STATUSES,
  normalizedTagName,
  draftSortFields,
  globalLibraryCountScope,
  LIBRARY_COUNT_LIMIT,
  LIBRARY_MATERIAL_STATES,
  LIBRARY_SORT_SCOPE_LIMIT,
  parseIntakeBatchId,
  RELEVANCE_RESULT_LIMIT,
} from "@sciretriever/contracts";
import type * as DraftFacts from "./draft-facts.js";
const { PRIMARY_TEXT_LEVEL_SQL, primaryDraftFactSql }: typeof DraftFacts =
  await import(
    new URL(
      import.meta.url.endsWith(".ts") ? "./draft-facts.ts" : "./draft-facts.js",
      import.meta.url,
    ).href
  );
import type {
  DiscoveryOrigin,
  LibraryCounts,
  LibraryFacets,
  LibraryQuery,
  LibrarySearchTotal,
} from "@sciretriever/contracts";
import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import type { LibraryMemberPosition } from "../../literature/library-workset-order.js";
import type {
  LibraryCollectRequest,
  LibraryEffectiveSort,
  LibraryHitWindow,
  LibraryMemberWindow,
  LibraryPageQuery,
  LibrarySearchWindow,
  LibraryWindowStart,
  Position,
} from "../../literature/query.js";
import type { LibraryCollectionTargets } from "./library-state.js";
import type { WorksetKind } from "./library-paging-schema.js";
import type { LibraryRelevanceRow } from "./library-search-rank.js";
const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  libraryWorksetTimeSort,
  compareLibraryMemberPositions,
}: typeof import("../../literature/library-workset-order.js") = await import(
  new URL("../../literature/library-workset-order" + suffix, import.meta.url)
    .href
);
const {
  rankLibraryMembers,
  LIBRARY_MEMBER_SCORE_BUDGET,
}: typeof import("./library-search-rank.js") = await import(
  new URL("./library-search-rank" + suffix, import.meta.url).href
);
const { libraryPagingReady }: typeof import("./library-paging-state.js") =
  await import(
    new URL("./library-paging-state" + suffix, import.meta.url).href
  );
const { historicalCollectionTimeSql }: typeof import("./schema.js") =
  await import(new URL("./schema" + suffix, import.meta.url).href);
const {
  fullTextCountsFromRow,
  fullTextCountsProjection,
}: typeof import("./full-text-counts.js") = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "./full-text-counts.ts"
      : "./full-text-counts.js",
    import.meta.url,
  ).href
);
const {
  collectedMembersSql,
  historicalCollectionSql,
  storedLibraryState,
}: typeof import("./library-state.js") = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "./library-state.ts"
      : "./library-state.js",
    import.meta.url,
  ).href
);

const {
  HAS_PRIMARY_PDF_SQL,
  HAS_EXHAUSTION_SQL,
}: typeof import("./library-count-store.js") = await import(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "./library-count-store.ts"
      : "./library-count-store.js",
    import.meta.url,
  ).href
);
export const OPENED_SQL =
  "(SELECT last_opened_at FROM reading_history h WHERE h.literature_id=l.literature_id)";
export const DELETED_SQL =
  "(SELECT deleted_at FROM library_trash t WHERE t.literature_id=l.literature_id)";
/** Membership of one material category, over a hit row aliased `l`. */
const MATERIAL_SQL: Record<(typeof LIBRARY_MATERIAL_STATES)[number], string> = {
  READY: "l.status='READY'",
  ASSET_READY: "l.status='ASSET_READY'",
  metadata: `l.status='UNREVIEWED' AND NOT ${HAS_EXHAUSTION_SQL}`,
  ARCHIVING: "l.status='ARCHIVING'",
  ARCHIVE_FAILED: "l.status='ARCHIVE_FAILED'",
  unavailable: `l.status='UNREVIEWED' AND ${HAS_EXHAUSTION_SQL}`,
  EXCLUDED: "l.status='EXCLUDED'",
};
/** Single-pass material category condition over `(status, exhausted)` rows. */
const MATERIAL_SINGLE_PASS_SQL: Record<
  (typeof LIBRARY_MATERIAL_STATES)[number],
  string
> = {
  READY: "status='READY'",
  ASSET_READY: "status='ASSET_READY'",
  metadata: "status='UNREVIEWED' AND NOT exhausted",
  ARCHIVING: "status='ARCHIVING'",
  ARCHIVE_FAILED: "status='ARCHIVE_FAILED'",
  unavailable: "status='UNREVIEWED' AND exhausted",
  EXCLUDED: "status='EXCLUDED'",
};
const recentCutoffAt = (at: number) =>
  new Date(at - 30 * 86_400_000).toISOString();
/** Earliest known observation, not publication date or the last metadata refresh. */
export const INTAKE_SQL =
  "(SELECT intake_at FROM literature_intake WHERE literature_id=l.literature_id)";
function collectionTimeSql(id: string, ready: boolean) {
  const stored = `(SELECT collected_at FROM library_collection_times WHERE literature_id=${id})`;
  return ready
    ? stored
    : `CASE WHEN EXISTS(SELECT 1 FROM library_collection_times WHERE literature_id=${id})
    THEN ${stored} ELSE ${historicalCollectionTimeSql(id)} END`;
}
export function collectedAt(db: DatabaseSync, id: string, ready: boolean) {
  return (
    db
      .prepare(
        `SELECT ${collectionTimeSql("l.literature_id", ready)} AS collected_at FROM literatures l WHERE l.literature_id=?`,
      )
      .get(id)?.collected_at ?? null
  );
}
export function libraryDiscoveryOrigins(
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
export function intakeAt(db: DatabaseSync, id: string): string | null {
  return (db
    .prepare(
      `SELECT ${INTAKE_SQL} AS intake_at FROM literatures l WHERE l.literature_id=?`,
    )
    .get(id)?.intake_at ?? null) as string | null;
}

type CountScope = NonNullable<ReturnType<typeof globalLibraryCountScope>>;
/** Candidates are all versions minus the library's, column by column; both
 * rows are kept by the write-time counters, so this stays constant-time. */
function scopeTotals(db: DatabaseSync, scope: CountScope) {
  const store = storedLibraryState(db).counts;
  if (scope !== "candidates") return store.read(scope);
  const all = store.read("all"),
    collected = store.read("collected");
  return Object.fromEntries(
    Object.entries(all).map(([key, value]: [string, unknown]) => [
      key,
      typeof value === "number"
        ? value - Number(collected[key as keyof typeof collected])
        : value,
    ]),
  ) as typeof all;
}
/** A candidate is a shown paper without a library row. During the first
 * collection backfill, historical selection still counts as being in it. */
const notCollectedSql = (id: string, ready: boolean) =>
  `NOT EXISTS(SELECT 1 FROM library_collected c WHERE c.literature_id=${id})${
    ready ? "" : ` AND NOT ${historicalCollectionSql(id)}`
  }`;

type Workset = { kind: WorksetKind; ids: readonly string[] };
function orderedWorkset(q: LibraryQuery): Workset | undefined {
  if (q.folder)
    return {
      kind: q.folder.include_descendants ? "folder-tree" : "folder",
      ids: [q.folder.id],
    };
  if (q.intake_batch_ids.length)
    return { kind: "intake", ids: q.intake_batch_ids };
  if (q.discovery_run_ids.length)
    return { kind: "discovery", ids: q.discovery_run_ids };
  return undefined;
}

/** SQL read projection of LibraryQuery; full domain rows are read only for this page. */
function libraryFilter(
  db: DatabaseSync,
  q: LibraryQuery,
  ftsQuery: string | null,
  {
    intakeOrder = false,
    countStatuses = false,
    recentCutoff = recentCutoffAt(Date.now()),
    textScope = false,
    allowDeleted = false,
  } = {},
) {
  const state = storedLibraryState(db).readPlan();
  const pagingReady = libraryPagingReady(db);
  const deletedMode = q.deleted === true && allowDeleted;
  const useOrderedMembers = pagingReady && !deletedMode;
  const workset = useOrderedMembers ? orderedWorkset(q) : undefined;
  const singleScope =
    workset &&
    !textScope &&
    new Set(workset.ids).size === 1 &&
    ftsQuery === null &&
    !q.recently_opened;
  const statusNeeded =
    countStatuses ||
    !!q.statuses.length ||
    !!q.missing_steps.length ||
    q.needs_manual_pdf === true;
  const fallback = (column: "status" | "missing_step", fn: string) =>
    `CASE WHEN ls.generation=${state.generation} AND sd.literature_id IS NULL THEN ls.${column}
      ELSE ${fn}(l.literature_id) END`;
  const status = state.indexed
    ? "ls.status"
    : fallback("status", "sr_derive_status");
  const missing = state.indexed
    ? "ls.missing_step"
    : fallback("missing_step", "sr_derive_missing");
  const collecting = q.collection_scope === "collected";
  const collectedJoin = collecting && state.collectionReady;
  const terms: string[] = [
      "sr_query_continue()",
      deletedMode
        ? readableLiteratureSql("l.literature_id")
        : visibleLiteratureSql("l.literature_id"),
    ],
    args: SQLInputValue[] = [];
  const add = (sql: string, ...values: SQLInputValue[]) => {
    terms.push(sql);
    args.push(...values);
  };
  if (q.deleted === true && !allowDeleted) add("0");
  const any = (field: string, values: readonly string[]) => {
    if (values.length === 1) add(`${field} = ?`, values[0]!);
    else if (values.length)
      add(
        `${field} IN (SELECT value FROM json_each(?))`,
        JSON.stringify(values),
      );
  };
  const membership = (kind: WorksetKind, ids: readonly string[]) => {
    if (workset?.kind === kind && singleScope) return;
    add(
      `EXISTS(SELECT 1 FROM library_ordered_members p WHERE p.kind='${kind}' AND
        p.scope_id IN (SELECT value FROM json_each(?)) AND p.literature_id=l.literature_id)`,
      JSON.stringify(ids),
    );
  };
  for (const field of ["title", "venue", "publisher"] as const)
    if (q[field] !== null)
      add(`instr(sr_normalize(m.${field}), sr_normalize(?)) > 0`, q[field]);
  if (q.author !== null)
    add(
      "EXISTS(SELECT 1 FROM literature_metadata_authors au WHERE au.literature_id=l.literature_id AND (instr(sr_normalize(au.display_name),sr_normalize(?))>0 OR instr(sr_normalize(au.given_name),sr_normalize(?))>0 OR instr(sr_normalize(au.family_name),sr_normalize(?))>0))",
      q.author,
      q.author,
      q.author,
    );
  if (q.author_orcids.length)
    add(
      "EXISTS(SELECT 1 FROM literature_metadata_authors au WHERE au.literature_id=l.literature_id AND au.orcid IN (SELECT value FROM json_each(?)))",
      JSON.stringify(q.author_orcids),
    );
  if (q.identifiers.length)
    add(
      "EXISTS(SELECT 1 FROM literature_metadata_identifiers i JOIN json_each(?) wanted ON i.namespace=json_extract(wanted.value,'$.namespace') AND i.value=json_extract(wanted.value,'$.value') WHERE i.literature_id=l.literature_id)",
      JSON.stringify(q.identifiers),
    );
  if (q.publication_year_from !== null)
    add("m.publication_year >= ?", q.publication_year_from);
  if (q.publication_year_to !== null)
    add("m.publication_year <= ?", q.publication_year_to);
  any("m.publication_form", q.publication_forms);
  any("m.article_kind", q.article_kinds);
  any("m.language", q.languages);
  any("l.version_role", q.version_roles);
  for (const keyword of q.keywords)
    add(
      "EXISTS(SELECT 1 FROM literature_metadata_keywords k WHERE k.literature_id=l.literature_id AND sr_normalize(k.keyword)=sr_normalize(?))",
      keyword,
    );
  for (const term of q.subject_terms ?? [])
    add(
      "EXISTS(SELECT 1 FROM literature_metadata_subject_terms s WHERE s.literature_id=l.literature_id AND s.normalized_term=sr_normalize(?))",
      term,
    );
  if (q.intake_batch_ids.length && useOrderedMembers)
    membership("intake", q.intake_batch_ids);
  else if (q.intake_batch_ids.length)
    add(
      "EXISTS(SELECT 1 FROM intake_batch_members b WHERE b.literature_id=l.literature_id AND b.batch_id IN (SELECT value FROM json_each(?)))",
      JSON.stringify(q.intake_batch_ids),
    );
  // Browsing candidates walks intake order and skips library rows by primary
  // key: a page costs at most the library's size beyond its own rows.
  if (q.collection_scope === "candidates")
    add(notCollectedSql("l.literature_id", state.collectionReady));
  if (collecting && !collectedJoin)
    add(
      `(EXISTS(SELECT 1 FROM library_collected WHERE literature_id=l.literature_id) OR ${historicalCollectionSql("l.literature_id")})`,
    );
  any(status, q.statuses);
  any(missing, q.missing_steps);
  if (q.needs_manual_pdf === true)
    add(`(${HAS_EXHAUSTION_SQL} AND ${status}='UNREVIEWED')`);
  if (q.needs_manual_pdf === false) add(`NOT ${HAS_EXHAUSTION_SQL}`);
  if (typeof q.has_primary_pdf === "boolean")
    add(`${HAS_PRIMARY_PDF_SQL} = ?`, Number(q.has_primary_pdf));
  if (q.discovery_run_ids.length && useOrderedMembers)
    membership("discovery", q.discovery_run_ids);
  else if (q.discovery_run_ids.length) {
    const ids = JSON.stringify(q.discovery_run_ids);
    add(
      `l.literature_id IN (SELECT actual_literature_id FROM topic_discovery_causes WHERE discovery_run_id IN (SELECT value FROM json_each(?)) UNION SELECT actual_literature_id FROM citation_discovery_causes WHERE ${visibleCitationSql()} AND discovery_run_id IN (SELECT value FROM json_each(?)))`,
      ids,
      ids,
    );
  }
  const tagIds = q.tags?.ids.length ? resolveLibraryTagIds(db, q.tags.ids) : [];
  if (tagIds.length)
    add(
      `EXISTS(SELECT 1 FROM literature_tag_items i WHERE i.literature_id=l.literature_id AND i.tag_id IN (SELECT value FROM json_each(?)) ${q.tags?.mode === "primary" ? "AND i.rank=1" : ""})`,
      JSON.stringify(tagIds),
    );
  if (q.folder && useOrderedMembers)
    membership(q.folder.include_descendants ? "folder-tree" : "folder", [
      q.folder.id,
    ]);
  else if (q.folder) {
    const ids = q.folder.include_descendants
      ? "WITH RECURSIVE descendants(id) AS (SELECT folder_id FROM folders WHERE folder_id=? UNION SELECT f.folder_id FROM folders f JOIN descendants d ON f.parent_id=d.id) SELECT id FROM descendants"
      : "SELECT folder_id FROM folders WHERE folder_id=?";
    add(
      `EXISTS(SELECT 1 FROM folder_members fm WHERE fm.literature_id=l.literature_id AND ${visibleObjectSql("folder-member", "json_array(fm.folder_id,fm.literature_id)")} AND ${visibleObjectSql("folder", "fm.folder_id")} AND fm.folder_id IN (${ids}))`,
      q.folder.id,
    );
  }
  if (q.recently_opened) add(`${OPENED_SQL} >= ?`, recentCutoff);
  if (typeof q.needs_metadata === "boolean")
    add(
      `EXISTS(SELECT 1 FROM literature_needs_metadata n WHERE n.literature_id=${singleScope ? "om" : "l"}.literature_id) = ?`,
      Number(q.needs_metadata),
    );
  if (q.text_levels?.length) any(PRIMARY_TEXT_LEVEL_SQL, q.text_levels);
  for (const [key, field] of [
    ["has_draft_differences", "differs_segments"],
    ["has_image_only_pages", "image_only_pages"],
    ["cited_by_results", "citing_results"],
    ["has_unfound_citations", "unfound_citations"],
  ] as const) {
    if (typeof q[key] === "boolean")
      add(`${primaryDraftFactSql(field)} ${q[key] ? ">" : "="} 0`);
  }
  const criteria = terms.join(" AND ");
  const criteriaArgs = [...args];
  if (ftsQuery === "") {
    add("0");
    ftsQuery = null;
  } else if (ftsQuery !== null) add("literature_search_fts MATCH ?", ftsQuery);
  const metadata =
    "JOIN literature_metadata m ON m.literature_id=l.literature_id";
  const stored =
    "JOIN library_literature_states ls ON ls.literature_id=l.literature_id";
  const stateJoins = !statusNeeded
    ? ""
    : state.indexed
      ? stored
      : `LEFT ${stored} LEFT JOIN library_state_dirty sd ON sd.literature_id=l.literature_id`;
  const optionalState =
    statusNeeded && state.indexed ? `LEFT ${stored}` : stateJoins;
  const collectionJoin = collectedJoin
    ? "JOIN library_collected lc ON lc.literature_id=l.literature_id"
    : "";
  const orderedCollection = collectedJoin ? "CROSS " + collectionJoin : "";
  const orderedState =
    statusNeeded && state.indexed ? "CROSS " + stateJoins : stateJoins;
  // Counting uses the same joins and duplicate check. Let SQLite walk the
  // covering ID indexes instead of forcing a lookup per row in intake order.
  const intakeJoin =
    "JOIN literature_intake li ON l.literature_id=li.literature_id";
  const from = deletedMode
    ? `FROM library_trash lt INDEXED BY library_trash_order
    CROSS JOIN literatures l ON l.literature_id=lt.literature_id
    CROSS ${metadata} ${orderedState} ${orderedCollection} ${
      ftsQuery === null
        ? ""
        : " JOIN literature_search_fts ON literature_search_fts.literature_id=l.literature_id"
    }`
    : `FROM literatures l ${metadata} ${stateJoins} ${collectionJoin} ${
        intakeOrder
          ? intakeJoin
          : ftsQuery === null
            ? ""
            : " JOIN literature_search_fts ON literature_search_fts.literature_id=l.literature_id"
      }`;
  const memberFrom = `FROM library_ordered_members om INDEXED BY library_ordered_members_order
    CROSS JOIN literatures l ON l.literature_id=om.literature_id
    CROSS ${metadata} ${intakeOrder ? "CROSS " + intakeJoin : ""} ${orderedState} ${orderedCollection}`;
  const stateOrder =
    state.indexed &&
    (q.statuses.length === 1
      ? "library_literature_states_status"
      : q.missing_steps.length === 1
        ? "library_literature_states_missing"
        : null);
  const intakeSource = collectedJoin ? "lc" : stateOrder ? "ls" : "li";
  const orderedFrom = intakeOrder
    ? intakeSource === "lc"
      ? `FROM library_collected lc INDEXED BY library_collected_order CROSS JOIN literatures l ON l.literature_id=lc.literature_id CROSS ${metadata} CROSS ${intakeJoin} ${orderedState}`
      : intakeSource === "ls"
        ? `FROM library_literature_states ls INDEXED BY ${stateOrder} CROSS JOIN literatures l ON l.literature_id=ls.literature_id CROSS ${metadata} CROSS ${intakeJoin}`
        : `FROM literature_intake li INDEXED BY literature_intake_order CROSS JOIN literatures l ON l.literature_id=li.literature_id CROSS ${metadata} ${orderedState}`
    : from;
  let where = terms.length ? `WHERE ${terms.join(" AND ")}` : "";
  if (q.recently_opened && !deletedMode) {
    const recentFrom = from.replace(
      "FROM literatures l",
      "FROM reading_history h INDEXED BY reading_history_opened CROSS JOIN literatures l ON l.literature_id=h.literature_id",
    );
    where = `WHERE l.literature_id IN (SELECT l.literature_id ${recentFrom}
      ${where.replace(`${OPENED_SQL} >= ?`, "h.last_opened_at >= ?")}
      ORDER BY h.last_opened_at DESC,h.literature_id LIMIT 100)`;
  }
  // An outer FTS join still needs a MATCH term for bm25 and must use the same query.
  if (q.recently_opened && !deletedMode && ftsQuery !== null) {
    where += " AND literature_search_fts MATCH ?";
    args.push(ftsQuery);
  }
  return {
    from: singleScope ? memberFrom : from,
    joins: `${metadata} ${stateJoins} ${collectionJoin}`,
    optionalJoins: `LEFT ${metadata} ${optionalState} ${collectedJoin ? "LEFT " + collectionJoin : ""}`,
    criteria: [
      "m.literature_id IS NOT NULL",
      ...(statusNeeded && state.indexed
        ? ["ls.literature_id IS NOT NULL"]
        : []),
      ...(collectedJoin ? ["lc.literature_id IS NOT NULL"] : []),
      criteria,
    ].join(" AND "),
    criteriaArgs,
    orderedFrom,
    where: singleScope ? `${where} AND om.kind=? AND om.scope_id=?` : where,
    args: singleScope ? [...args, workset.kind, workset.ids[0]!] : args,
    memberFrom,
    memberWhere: where,
    memberArgs: args,
    singleScope,
    workset,
    orderedState,
    orderedCollection,
    tagIds,
    status,
    intakeSource,
    updating: state.updating,
    collectionReady: state.collectionReady,
    pagingReady,
  };
}

export function librarySelectionFilter(
  db: DatabaseSync,
  q: LibraryQuery,
  ftsQuery: string | null,
) {
  return libraryFilter(db, q, ftsQuery, { textScope: true });
}

type Filter = ReturnType<typeof libraryFilter>;
type Sql = { sql: string; args: SQLInputValue[] };
const FTS = "literature_search_fts";
const FTS_ROWID = FTS + ".rowid";
const FTS_OWNER = "literature_search_fts_content";
const LIBRARY_SEARCH_WINDOW_LIMIT = 75_000;
const LIBRARY_MEMBER_WINDOW_LIMIT = 8_000;
const HIT_COST_US = 10;
const MEMBER_COST_US = 77;
type WindowLimits = {
  readonly windowLimit: number;
  readonly memberWindowLimit: number;
  readonly exactMembersLimit: number;
};
const defaultWindowLimits: WindowLimits = {
  windowLimit: LIBRARY_SEARCH_WINDOW_LIMIT,
  memberWindowLimit: LIBRARY_MEMBER_WINDOW_LIMIT,
  exactMembersLimit: LIBRARY_COUNT_LIMIT,
};
function resolvedWindowLimits(limits?: number | WindowLimits): WindowLimits {
  return typeof limits === "number"
    ? { ...defaultWindowLimits, windowLimit: limits }
    : (limits ?? defaultWindowLimits);
}

/** The limit is applied to raw FTS hits. A separate rowid seek tests one
 * earlier hit without evaluating the filters or scoring the sentinel. */
function rawSearchWindow(
  ftsQuery: string,
  limit: number,
  projection: Sql,
  beforeRowid?: string,
  previous?: LibraryHitWindow,
  legacyNewestRowid?: string,
) {
  const bounds = previous
    ? {
        sql: `AND ${FTS_ROWID} BETWEEN ? AND ?`,
        args: [BigInt(previous.oldest_rowid), BigInt(previous.newest_rowid)],
      }
    : beforeRowid !== undefined
      ? { sql: `AND ${FTS_ROWID} < ?`, args: [BigInt(beforeRowid)] }
      : legacyNewestRowid !== undefined
        ? { sql: `AND ${FTS_ROWID} <= ?`, args: [BigInt(legacyNewestRowid)] }
        : { sql: "", args: [] };
  const earlier = previous
    ? previous.scan_incomplete
      ? "1"
      : "0"
    : `CASE WHEN raw_count=? THEN EXISTS(
        SELECT 1 FROM ${FTS} WHERE ${FTS} MATCH ? AND ${FTS_ROWID}<oldest AND sr_query_continue()
        ORDER BY ${FTS_ROWID} DESC LIMIT 1
      ) ELSE 0 END`;
  return {
    sql: `raw_hits AS MATERIALIZED (
      SELECT ${FTS_ROWID} AS doc ${projection.sql}
      WHERE ${FTS} MATCH ? ${bounds.sql} AND sr_query_continue()
      ORDER BY ${FTS_ROWID} DESC LIMIT ?
    ), raw_edges AS (
      SELECT min(doc) AS oldest,max(doc) AS newest,count(*) AS raw_count FROM raw_hits
    ), scan AS (
      SELECT oldest,newest,${earlier} AS incomplete FROM raw_edges
    )`,
    args: [
      ...projection.args,
      ftsQuery,
      ...bounds.args,
      limit,
      ...(previous ? [] : [limit, ftsQuery]),
    ],
  };
}

function memberTextSource(
  q: LibraryQuery,
  filter: Filter,
  cutoff: string,
): Sql | undefined {
  if (q.deleted)
    return {
      sql: "SELECT literature_id,deleted_at FROM library_trash INDEXED BY library_trash_order",
      args: [],
    };
  if (q.recently_opened)
    return {
      sql: `SELECT literature_id,last_opened_at FROM reading_history INDEXED BY reading_history_opened WHERE last_opened_at>=?`,
      args: [cutoff],
    };
  const workset = orderedWorkset(q);
  if (workset && filter.pagingReady) {
    const ids = [...new Set(workset.ids)];
    return ids.length === 1
      ? {
          sql: "SELECT literature_id FROM library_ordered_members WHERE kind=? AND scope_id=?",
          args: [workset.kind, ids[0]!],
        }
      : {
          sql: "SELECT DISTINCT literature_id FROM library_ordered_members WHERE kind=? AND scope_id IN (SELECT value FROM json_each(?))",
          args: [workset.kind, JSON.stringify(ids)],
        };
  }
  if (q.folder) {
    const ids = q.folder.include_descendants
      ? "WITH RECURSIVE descendants(id) AS (SELECT folder_id FROM folders WHERE folder_id=? UNION SELECT f.folder_id FROM folders f JOIN descendants d ON f.parent_id=d.id) SELECT id FROM descendants"
      : "SELECT folder_id FROM folders WHERE folder_id=?";
    return {
      sql: `SELECT DISTINCT fm.literature_id FROM folder_members fm WHERE fm.folder_id IN (${ids}) AND ${visibleObjectSql("folder-member", "json_array(fm.folder_id,fm.literature_id)")} AND ${visibleObjectSql("folder", "fm.folder_id")}`,
      args: [q.folder.id],
    };
  }
  if (q.intake_batch_ids.length)
    return {
      sql: "SELECT DISTINCT literature_id FROM intake_batch_members WHERE batch_id IN (SELECT value FROM json_each(?))",
      args: [JSON.stringify(q.intake_batch_ids)],
    };
  if (q.discovery_run_ids.length) {
    const ids = JSON.stringify(q.discovery_run_ids);
    return {
      sql: `SELECT DISTINCT literature_id FROM (
        SELECT actual_literature_id AS literature_id FROM topic_discovery_causes
        WHERE discovery_run_id IN (SELECT value FROM json_each(?))
        UNION ALL SELECT actual_literature_id FROM citation_discovery_causes
        WHERE discovery_run_id IN (SELECT value FROM json_each(?)) AND ${visibleCitationSql()}
      )`,
      args: [ids, ids],
    };
  }
  if (q.collection_scope === "collected")
    return {
      sql: collectedMembersSql(filter.collectionReady),
      args: [],
    };
  return undefined;
}

function indexedTitleMatch(ftsQuery: string): Sql | undefined {
  const terms = ftsQuery.split(" AND ");
  if (terms.length > 8 || terms.some((term) => !/^"[a-z0-9]+"$/u.test(term)))
    return undefined;
  // Spaces delimit ASCII tokens in unicode61. A positive title check
  // proves the match. Other titles still need the complete FTS lookup.
  return {
    sql: `CASE WHEN instr(document.c1,char(0))=0 AND ${terms
      .map(() => "instr(' '||document.c1||' ',?)>0")
      .join(" AND ")}
      THEN 1 ELSE EXISTS(
        SELECT 1 FROM ${FTS} WHERE ${FTS_ROWID}=document.id AND ${FTS} MATCH ?
      ) END`,
    args: [...terms.map((term) => ` ${term.slice(1, -1)} `), ftsQuery],
  };
}

function textScope(
  db: DatabaseSync,
  query: LibraryQuery,
  ftsQuery: string,
  cutoff: string,
  countStatuses = false,
) {
  const deleted = query.deleted === true;
  const recentOnly = !deleted && query.recently_opened === true;
  const filter = libraryFilter(
    db,
    deleted ? query : { ...query, recently_opened: false },
    null,
    {
      countStatuses,
      recentCutoff: cutoff,
      textScope: true,
      allowDeleted: true,
    },
  );
  const source = memberTextSource(query, filter, cutoff);
  const columns = `l.literature_id${countStatuses ? `,${filter.status} AS status` : ""}`;
  const timeSort = libraryWorksetTimeSort(query);
  const titleMatch = indexedTitleMatch(ftsQuery);
  const worksetAt =
    timeSort === "deleted-desc"
      ? "member.deleted_at"
      : timeSort === "opened-desc"
        ? "member.last_opened_at"
        : timeSort === "intake-desc"
          ? INTAKE_SQL
          : collectionTimeSql("l.literature_id", filter.pagingReady);
  const memberProjection =
    source &&
    (({
      ordered = false,
      members = source,
    }: { ordered?: boolean; members?: Sql } = {}): Sql => {
      return {
        sql: `SELECT ${columns}, document.id AS doc
        ${ordered ? `,${worksetAt} AS workset_at` : ""}
        FROM (${members.sql}) member
        CROSS JOIN literatures l ON l.literature_id=member.literature_id
        CROSS ${filter.joins}
        CROSS JOIN ${FTS_OWNER} document ON document.c0=l.literature_id
        ${titleMatch ? "" : `CROSS JOIN ${FTS} ON ${FTS_ROWID}=document.id`}
        ${filter.where} AND ${titleMatch?.sql ?? `${FTS} MATCH ?`}
        ${ordered || recentOnly ? `ORDER BY ${ordered ? "workset_at" : "member.last_opened_at"} DESC,member.literature_id` : ""}
        ${recentOnly ? "LIMIT 100" : ""}`,
        args: [
          ...members.args,
          ...filter.args,
          ...(titleMatch?.args ?? [ftsQuery]),
        ],
      };
    });
  return {
    deleted,
    filter,
    source,
    timeSort,
    memberProjection,
    matchesFromHits(rawHits: Sql, ordered: boolean): Sql {
      return {
        sql: `SELECT ${columns}, document.id AS doc
          ${ordered ? `,${worksetAt} AS workset_at` : ""}
          FROM ${rawHits.sql}
          CROSS JOIN ${FTS_OWNER} document ON document.id=raw_hits.doc
          CROSS JOIN literatures l ON l.literature_id=document.c0
          CROSS ${filter.joins}
          ${query.recently_opened ? "CROSS JOIN reading_history member ON member.literature_id=l.literature_id" : ""}
          ${filter.where}
          ${query.recently_opened ? "AND member.last_opened_at>=?" : ""}
          ${ordered || query.recently_opened ? `ORDER BY ${ordered ? "workset_at" : "member.last_opened_at"} DESC,l.literature_id` : ""}
          ${query.recently_opened ? "LIMIT 100" : ""}`,
        args: [
          ...rawHits.args,
          ...filter.args,
          ...(query.recently_opened ? [cutoff] : []),
        ],
      };
    },
    windowMatches: `SELECT ${columns} FROM raw_hits
      CROSS JOIN ${FTS_OWNER} document ON document.id=raw_hits.doc
      CROSS JOIN literatures l ON l.literature_id=document.c0
      CROSS ${filter.joins}
      ${filter.where}`,
  };
}

type TextScope = ReturnType<typeof textScope>;

function hasMemberOrder(scope: TextScope) {
  return (
    scope.timeSort === "deleted-desc" ||
    scope.timeSort === "opened-desc" ||
    (scope.filter.pagingReady &&
      (scope.timeSort !== "collected-desc" || scope.filter.collectionReady))
  );
}

function worksetSize(db: DatabaseSync, scope: TextScope, limit: number) {
  const source = scope.source!;
  const visibility = scope.deleted
    ? readableLiteratureSql("workset.literature_id")
    : visibleLiteratureSql("workset.literature_id");
  return Number(
    db
      .prepare(
        `SELECT count(*) AS n FROM (
        SELECT 1 FROM (${source.sql}) workset
        WHERE sr_query_continue() AND ${visibility} LIMIT ?
      )`,
      )
      .get(...source.args, limit)!.n,
  );
}

function chooseWorksetSide(
  db: DatabaseSync,
  scope: TextScope,
  ftsQuery: string,
  limits: WindowLimits,
) {
  const { exactMembersLimit, memberWindowLimit, windowLimit } = limits;
  // Recently deleted searches only ever walk library_trash, never probing full-catalog FTS.
  if (scope.timeSort === "deleted-desc") {
    const members = worksetSize(db, scope, exactMembersLimit + 1);
    return {
      side: "members" as const,
      limit: members <= exactMembersLimit ? undefined : memberWindowLimit,
    };
  }
  const state = storedLibraryState(db);
  const knownMembers =
    scope.timeSort === "collected-desc" && state.countsReady()
      ? state.counts.read("collected").versions
      : undefined;
  // Until the ordered projection is ready, fetching the newest members
  // would sort the entire workset. Large worksets use the raw-hit index then.
  const indexedOrder = hasMemberOrder(scope);
  const cappedHitsCheaper =
    !indexedOrder ||
    windowLimit * HIT_COST_US <= memberWindowLimit * MEMBER_COST_US;
  if (
    knownMembers !== undefined &&
    knownMembers > exactMembersLimit &&
    cappedHitsCheaper
  )
    return { side: "hits" as const };

  const estimate =
    knownMembers === undefined
      ? Math.max(exactMembersLimit, memberWindowLimit)
      : knownMembers <= exactMembersLimit
        ? knownMembers
        : memberWindowLimit;

  // Compare the planned work in microseconds. Only a large workset can
  // choose an incomplete hit window. A small one scans all its members
  // when the bounded probe cannot prove that scanning all hits is cheaper.
  const breakEven = Math.floor((estimate * MEMBER_COST_US) / HIT_COST_US);
  const probeLimit = Math.min(windowLimit, breakEven);
  const { n } = db
    .prepare(
      `SELECT count(*) AS n FROM (
        SELECT 1 FROM ${FTS} WHERE ${FTS} MATCH ? AND sr_query_continue() LIMIT ?
      )`,
    )
    .get(ftsQuery, probeLimit + 1)!;
  const hits = Number(n);
  const neededMembers = Math.ceil((hits * HIT_COST_US) / MEMBER_COST_US);
  if (
    knownMembers === undefined &&
    hits <= probeLimit &&
    neededMembers <= Math.min(exactMembersLimit, memberWindowLimit)
  ) {
    // A selective query only needs a lower bound to settle the comparison.
    return !neededMembers ||
      worksetSize(db, scope, neededMembers) >= neededMembers
      ? { side: "hits" as const }
      : { side: "members" as const };
  }
  const members = knownMembers ?? worksetSize(db, scope, exactMembersLimit + 1);
  const exact = members <= exactMembersLimit;
  if (
    (hits <= probeLimit &&
      neededMembers <= (exact ? members : memberWindowLimit)) ||
    (!exact && cappedHitsCheaper)
  )
    return { side: "hits" as const };
  return {
    side: "members" as const,
    limit: exact ? undefined : memberWindowLimit,
  };
}

function rawHitSubquery(
  ftsQuery: string,
  limit: number,
  before?: string,
  previous?: LibraryHitWindow,
  legacyNewest?: string,
): Sql {
  const bounds = previous
    ? {
        sql: `AND ${FTS_ROWID} BETWEEN ? AND ?`,
        args: [BigInt(previous.oldest_rowid), BigInt(previous.newest_rowid)],
      }
    : before !== undefined
      ? { sql: `AND ${FTS_ROWID}<?`, args: [BigInt(before)] }
      : legacyNewest !== undefined
        ? { sql: `AND ${FTS_ROWID}<=?`, args: [BigInt(legacyNewest)] }
        : { sql: "", args: [] };
  return {
    sql: `(SELECT ${FTS_ROWID} AS doc FROM ${FTS}
      WHERE ${FTS} MATCH ? ${bounds.sql} AND sr_query_continue()
      ORDER BY ${FTS_ROWID} DESC LIMIT ?) raw_hits`,
    args: [ftsQuery, ...bounds.args, limit],
  };
}

function buildHitWindowFromScan(
  oldest: unknown,
  newest: unknown,
  incomplete: boolean,
  limit: number,
  before?: string,
  legacyNewest?: string,
): LibraryHitWindow | undefined {
  if (
    typeof oldest === "string" &&
    typeof newest === "string" &&
    (incomplete || before !== undefined || legacyNewest !== undefined)
  ) {
    return {
      oldest_rowid: oldest,
      newest_rowid: newest,
      limit,
      ...(incomplete ? { scan_incomplete: true as const } : {}),
    };
  }
  return undefined;
}

function hitWindowBounds(
  db: DatabaseSync,
  ftsQuery: string,
  limit: number,
  before?: string,
  legacyNewest?: string,
): LibraryHitWindow | undefined {
  const raw = rawSearchWindow(
    ftsQuery,
    limit,
    { sql: `FROM ${FTS}`, args: [] },
    before,
    undefined,
    legacyNewest,
  );
  const meta = db
    .prepare(
      `WITH ${raw.sql}
      SELECT CAST(oldest AS TEXT) AS oldest_rowid,
        CAST(newest AS TEXT) AS newest_rowid,
        incomplete
      FROM scan`,
    )
    .get(...raw.args)!;
  return buildHitWindowFromScan(
    meta.oldest_rowid,
    meta.newest_rowid,
    Number(meta.incomplete) === 1,
    limit,
    before,
    legacyNewest,
  );
}

function orderedMemberScans(
  scope: TextScope,
  query: LibraryQuery,
  cutoff: string,
) {
  if (scope.timeSort === "deleted-desc")
    return [
      {
        from: "FROM library_trash l INDEXED BY library_trash_order",
        at: "l.deleted_at",
        where: `WHERE sr_query_continue() AND ${readableLiteratureSql("l.literature_id")}`,
        args: [],
      },
    ];
  const visible = `WHERE sr_query_continue() AND ${visibleLiteratureSql("l.literature_id")}`;
  if (scope.timeSort === "opened-desc")
    return [
      {
        from: "FROM reading_history l INDEXED BY reading_history_opened",
        at: "l.last_opened_at",
        where: visible + " AND l.last_opened_at>=?",
        args: [cutoff],
      },
    ];
  const workset = orderedWorkset(query);
  if (workset && scope.filter.pagingReady)
    return [...new Set(workset.ids)].map((id) => ({
      from: "FROM library_ordered_members l INDEXED BY library_ordered_members_order",
      at: "l.intake_at",
      where: visible + " AND l.kind=? AND l.scope_id=?",
      args: [workset.kind, id],
    }));
  if (
    scope.timeSort === "collected-desc" &&
    scope.filter.pagingReady &&
    scope.filter.collectionReady
  )
    return [
      {
        from: `FROM library_collection_times l INDEXED BY library_collection_time_order
        CROSS JOIN library_collected c ON c.literature_id=l.literature_id`,
        at: "l.collected_at",
        where: visible,
        args: [],
      },
    ];
  return [
    {
      from: `FROM (${scope.source!.sql}) l`,
      at: workset
        ? INTAKE_SQL
        : collectionTimeSql("l.literature_id", scope.filter.pagingReady),
      where: visible,
      args: scope.source!.args,
    },
  ];
}

function memberWindowSource(
  db: DatabaseSync,
  scope: TextScope,
  query: LibraryQuery,
  cutoff: string,
  cap: number,
  before?: LibraryMemberPosition,
  previous?: LibraryMemberWindow,
) {
  const limit = Math.min(cap, previous?.limit ?? cap);
  const start = previous?.newest ?? before;
  const after = start && {
    literature_id: start.literature_id,
    value: start.workset_at,
  };
  let rows: PageRow[] = [];
  for (const scan of orderedMemberScans(scope, query, cutoff)) {
    const next = indexPage(
      db,
      scan.from,
      scan.where,
      scan.args,
      scan.at,
      "l.literature_id",
      after ?? null,
      limit,
      previous !== undefined,
    );
    rows = rows.length ? mergeWorksetPrefix(rows, next, limit) : next;
  }
  const incomplete = rows.length > limit;
  const positions = rows.slice(0, limit).map(memberPosition);
  const members = previous
    ? positions.filter(
        (p) => compareLibraryMemberPositions(p, previous.oldest) <= 0,
      )
    : positions;
  const window: LibraryMemberWindow | undefined =
    previous ??
    (members.length && (incomplete || before !== undefined)
      ? {
          side: "members",
          newest: members[0]!,
          oldest: members.at(-1)!,
          limit,
          ...(incomplete ? { scan_incomplete: true as const } : {}),
        }
      : undefined);
  return {
    source: {
      sql: `SELECT json_extract(value,'$.literature_id') AS literature_id,
                  json_extract(value,'$.workset_at') AS last_opened_at,
                  json_extract(value,'$.workset_at') AS deleted_at
             FROM json_each(?)`,
      args: [JSON.stringify(members)],
    },
    window,
  };
}

function readWorksetText(
  db: DatabaseSync,
  scope: TextScope,
  query: LibraryQuery,
  ftsQuery: string,
  cutoff: string,
  limits: WindowLimits,
  before?: LibraryWindowStart,
  after?: Position | null,
  options: { readonly deferHitWindow?: boolean } = {},
) {
  const previous = after?.search_window;
  if (
    query.deleted &&
    (typeof before === "string" || (previous && !("side" in previous)))
  )
    invalidWindow();
  const plan =
    (previous && "side" in previous) ||
    (before !== undefined && typeof before !== "string")
      ? { side: "members" as const, limit: limits.memberWindowLimit }
      : previous ||
          before !== undefined ||
          after?.legacy_newest_rowid !== undefined
        ? { side: "hits" as const }
        : chooseWorksetSide(db, scope, ftsQuery, limits);
  if (plan.side === "hits") {
    const prevHits = previous && !("side" in previous) ? previous : undefined;
    const beforeRowid = typeof before === "string" ? before : undefined;
    const legacyNewest = after?.legacy_newest_rowid;
    const limit = Math.min(
      limits.windowLimit,
      prevHits?.limit ?? limits.windowLimit,
    );
    if (options.deferHitWindow) {
      const raw = rawSearchWindow(
        ftsQuery,
        limit,
        { sql: `FROM ${FTS}`, args: [] },
        beforeRowid,
        prevHits,
        legacyNewest,
      );
      const hitsFromCte = (ordered: boolean) =>
        scope.matchesFromHits({ sql: "raw_hits", args: [] }, ordered);
      return {
        side: "hits" as const,
        limit,
        beforeRowid,
        legacyNewest,
        previous: prevHits,
        raw,
        matches: hitsFromCte,
        matchesWithScanMeta: (): Sql => {
          const inner = hitsFromCte(true);
          return {
            sql: `WITH ${raw.sql},
              matched AS MATERIALIZED (${inner.sql})
              SELECT 0 AS __meta, NULL AS literature_id, NULL AS doc, NULL AS workset_at,
                CAST(oldest AS TEXT) AS oldest_rowid,
                CAST(newest AS TEXT) AS newest_rowid,
                incomplete
              FROM scan
              UNION ALL
              SELECT 1, literature_id, doc, workset_at, NULL, NULL, NULL FROM matched
              ORDER BY __meta ASC, workset_at DESC, literature_id ASC`,
            args: [...raw.args, ...inner.args],
          };
        },
        window: prevHits as LibrarySearchWindow | undefined,
      };
    }
    const window =
      prevHits ??
      hitWindowBounds(db, ftsQuery, limit, beforeRowid, legacyNewest);
    const rawSubquery = rawHitSubquery(
      ftsQuery,
      limit,
      beforeRowid,
      window,
      legacyNewest,
    );
    return {
      side: "hits" as const,
      limit,
      beforeRowid,
      legacyNewest,
      previous: prevHits,
      matches: (ordered: boolean) =>
        scope.matchesFromHits(rawSubquery, ordered),
      window: window as LibrarySearchWindow | undefined,
    };
  }
  const window =
    plan.limit === undefined
      ? undefined
      : memberWindowSource(
          db,
          scope,
          query,
          cutoff,
          plan.limit,
          typeof before === "string" ? undefined : before,
          previous && "side" in previous ? previous : undefined,
        );
  return {
    side: "members" as const,
    matches: (ordered: boolean) =>
      scope.memberProjection!({
        ordered,
        ...(window ? { members: window.source } : {}),
      }),
    window: window?.window as LibrarySearchWindow | undefined,
  };
}

function textAggregation(
  db: DatabaseSync,
  query: LibraryQuery,
  ftsQuery: string,
  cutoff: string,
  windowStart?: LibraryWindowStart,
  countStatuses = false,
  limits = defaultWindowLimits,
) {
  const scope = textScope(db, query, ftsQuery, cutoff, countStatuses);
  const { filter, windowMatches } = scope;
  if (scope.source) {
    const read = readWorksetText(
      db,
      scope,
      query,
      ftsQuery,
      cutoff,
      limits,
      windowStart,
      undefined,
      { deferHitWindow: true },
    );
    const matching = read.matches(false);
    if (read.side === "hits" && read.raw) {
      return {
        filter,
        matching: matching.sql,
        args: [...read.raw.args, ...matching.args],
        prefix: read.raw.sql + ",",
        incomplete: "(SELECT incomplete FROM scan)",
      };
    }
    return {
      filter,
      matching: matching.sql,
      args: matching.args,
      prefix: "",
      incomplete: read.window?.scan_incomplete ? "1" : "0",
    };
  }
  if (windowStart !== undefined && typeof windowStart !== "string")
    invalidWindow();
  const raw = rawSearchWindow(
    ftsQuery,
    limits.windowLimit,
    {
      sql: `FROM ${FTS}`,
      args: [],
    },
    typeof windowStart === "string" ? windowStart : undefined,
  );
  return {
    filter,
    matching: windowMatches,
    args: [...raw.args, ...filter.args],
    prefix: raw.sql + ",",
    incomplete: "(SELECT incomplete FROM scan)",
  };
}

function invalidWindow(): never {
  throw Object.assign(new Error("invalid library search window"), {
    code: "literature-query",
  });
}
/** Full QuerySelector scope with the same predicates as paging. */
export function libraryCollectionTargets(
  db: DatabaseSync,
  { selector, ftsQuery }: LibraryCollectRequest,
): LibraryCollectionTargets {
  if (selector.kind === "literatures")
    return {
      sql: `SELECT l.literature_id FROM json_each(?) i
        CROSS JOIN literatures l ON l.literature_id=i.value
        CROSS JOIN literature_metadata m ON m.literature_id=l.literature_id
        WHERE sr_query_continue() AND ${visibleLiteratureSql("l.literature_id")}`,
      parameters: [JSON.stringify(selector.literature_ids)],
    };
  const { from, where, args } = libraryFilter(db, selector.query, ftsQuery);
  return { sql: `SELECT l.literature_id ${from} ${where}`, parameters: args };
}

function countsFromTotals(
  db: DatabaseSync,
  scope: CountScope,
  cutoff: string,
): LibraryCounts {
  const store = storedLibraryState(db).counts;
  const row = scopeTotals(db, scope);
  const recentlyOpened = db
    .prepare(
      `SELECT count(*) AS n FROM (
      SELECT 1 FROM reading_history h
      WHERE h.last_opened_at>=? AND sr_query_continue()
      AND ${visibleLiteratureSql("h.literature_id")}
      AND EXISTS(SELECT 1 FROM literature_metadata m WHERE m.literature_id=h.literature_id)
      ${scope === "collected" ? "AND EXISTS(SELECT 1 FROM library_collected c WHERE c.literature_id=h.literature_id)" : ""}
      ${scope === "candidates" ? `AND ${notCollectedSql("h.literature_id", true)}` : ""}
      ORDER BY h.last_opened_at DESC LIMIT 100
    )`,
    )
    .get(cutoff)!;
  const total = row.versions;
  const collected = scope === "all" ? store.read("collected").versions : total;
  return {
    total,
    ...(scope === "all"
      ? { collection_counts: { collected, discovered_only: total - collected } }
      : {}),
    recently_opened: Number(recentlyOpened.n),
    statuses: Object.fromEntries(
      LITERATURE_STATUSES.map((s) => [
        s,
        row[s.toLowerCase() as Lowercase<typeof s>],
      ]),
    ) as LibraryCounts["statuses"],
    unavailable_pdf: row.unavailable_pdf,
    with_primary_pdf: row.with_primary_pdf,
    full_text: fullTextCountsFromRow({
      total: row.papers,
      obtained: row.obtained,
      exhausted: row.exhausted,
    }),
  };
}

export function libraryCounts(
  db: DatabaseSync,
  query: LibraryQuery,
  ftsQuery: string | null,
  exact = false,
  at = Date.now(),
  windowStart?: LibraryWindowStart,
  limits?: number | WindowLimits,
): LibraryCounts {
  // Quick-filter counts ignore both quick selections, but retain all other facets.
  const q = { ...query, statuses: [], needs_manual_pdf: null };
  const scope = ftsQuery === null ? globalLibraryCountScope(q) : null;
  const state = storedLibraryState(db);
  const recentCutoff = recentCutoffAt(at);
  if (scope && state.countsReady())
    return countsFromTotals(db, scope, recentCutoff);
  const bounded = !exact && scope === null;
  const text =
    !exact && ftsQuery
      ? textAggregation(
          db,
          q,
          ftsQuery,
          recentCutoff,
          windowStart,
          true,
          resolvedWindowLimits(limits),
        )
      : undefined;
  const { from, where, status, updating, collectionReady, args } =
    text?.filter ??
    libraryFilter(db, q, ftsQuery, {
      countStatuses: true,
      recentCutoff,
      allowDeleted: true,
    });
  const matching =
    text?.matching ??
    `SELECT l.literature_id,${status} AS status ${from} ${where}`;
  // For text queries the hit window is already bounded (75k raw hits), so one
  // materialized pass computes all 7 material categories when truncated.
  // Non-text filtered queries keep per-category bounded probes over the stream.
  const singlePassMaterials = bounded && text !== undefined;
  const sample = singlePassMaterials
    ? `hits AS MATERIALIZED (${matching}),
       matches AS MATERIALIZED (SELECT * FROM hits LIMIT ${LIBRARY_COUNT_LIMIT}),
       edge AS MATERIALIZED (SELECT count(*)>${LIBRARY_COUNT_LIMIT} AS truncated FROM (SELECT 1 FROM hits LIMIT ${LIBRARY_COUNT_LIMIT + 1})),
       material_totals AS (
         SELECT ${LIBRARY_MATERIAL_STATES.map(
           (s, i) =>
             `coalesce(sum(${MATERIAL_SINGLE_PASS_SQL[s]}),0) AS material_${i}`,
         ).join(",")}
         FROM (
           SELECT l.status,
             CASE WHEN l.status='UNREVIEWED' THEN ${HAS_EXHAUSTION_SQL} ELSE 0 END AS exhausted
           FROM hits l
           WHERE (SELECT truncated FROM edge) AND sr_query_continue()
         )
       )`
    : bounded
      ? `hits AS NOT MATERIALIZED (${matching}),
         window AS MATERIALIZED (SELECT * FROM hits LIMIT ${LIBRARY_COUNT_LIMIT + 1}),
         matches AS MATERIALIZED (SELECT * FROM window LIMIT ${LIBRARY_COUNT_LIMIT}),
         edge AS MATERIALIZED (SELECT count(*)>${LIBRARY_COUNT_LIMIT} AS truncated FROM window)`
      : `matches AS MATERIALIZED (${matching})`;
  const materials = singlePassMaterials
    ? LIBRARY_MATERIAL_STATES.map((_, i) => `, m.material_${i}`).join("")
    : bounded
      ? LIBRARY_MATERIAL_STATES.map(
          (state, i) =>
            `, CASE WHEN e.truncated THEN (SELECT count(*) FROM (
              SELECT 1 FROM hits l WHERE ${MATERIAL_SQL[state]} AND sr_query_continue()
              LIMIT ${LIBRARY_COUNT_LIMIT + 1})) END AS material_${i}`,
        ).join("")
      : "";
  const paper = fullTextCountsProjection(
    "SELECT literature_id FROM matches",
    undefined,
    true,
    q.deleted === true,
  );
  const collectedSql = `EXISTS(SELECT 1 FROM library_collected c WHERE c.literature_id=l.literature_id)
    ${collectionReady ? "" : `OR ${historicalCollectionSql("l.literature_id")}`}`;
  const row = db
    .prepare(
      `WITH ${text?.prefix ?? ""} ${sample}, ${paper.cte},
      version_counts AS (
        SELECT count(*) AS versions,
          min(100,coalesce(sum(${OPENED_SQL}>=?),0)) AS recently_opened,
          coalesce(sum(matches.status='UNREVIEWED' AND ${HAS_EXHAUSTION_SQL}),0) AS unavailable_pdf,
          coalesce(sum(${HAS_PRIMARY_PDF_SQL}),0) AS with_primary_pdf,
          ${scope === "all" ? `coalesce(sum(${collectedSql}),0) AS collected,` : ""}
          ${LITERATURE_STATUSES.map((s) => `coalesce(sum(matches.status='${s}'),0) AS ${s.toLowerCase()}`).join(",")}
        FROM matches CROSS JOIN literatures l USING(literature_id) WHERE sr_query_continue()
      ), paper_counts AS (SELECT ${paper.columns})
     SELECT v.*, p.total AS papers, p.obtained, p.exhausted
       ${bounded ? `, e.truncated AS truncated ${materials}` : ""}
       ${text ? `, ${text.incomplete} AS incomplete` : ""}
     FROM version_counts v CROSS JOIN paper_counts p
       ${bounded ? "CROSS JOIN edge e" : ""}
       ${singlePassMaterials ? "CROSS JOIN material_totals m" : ""}`,
    )
    .get(...(text?.args ?? args), recentCutoff)!;
  const total = Number(row.versions);
  return {
    ...countReadFlags(state, updating),
    ...(row.truncated
      ? {
          count_truncated: true as const,
          material_counts: Object.fromEntries(
            LIBRARY_MATERIAL_STATES.map((state, i) => {
              const n = Number(row[`material_${i}`]);
              return [
                state,
                n > LIBRARY_COUNT_LIMIT
                  ? { count: LIBRARY_COUNT_LIMIT, truncated: true as const }
                  : { count: n },
              ];
            }),
          ) as NonNullable<LibraryCounts["material_counts"]>,
        }
      : {}),
    ...(row.incomplete ? { scan_incomplete: true as const } : {}),
    ...(scope === "all"
      ? {
          collection_counts: {
            collected: Number(row.collected),
            discovered_only: total - Number(row.collected),
          },
        }
      : {}),
    total,
    recently_opened: Number(row.recently_opened),
    statuses: Object.fromEntries(
      LITERATURE_STATUSES.map((s) => [s, Number(row[s.toLowerCase()])]),
    ) as LibraryCounts["statuses"],
    unavailable_pdf: Number(row.unavailable_pdf),
    with_primary_pdf: Number(row.with_primary_pdf),
    full_text: fullTextCountsFromRow({
      total: row.papers,
      obtained: row.obtained,
      exhausted: row.exhausted,
    }),
  };
}

function countReadFlags(
  state: ReturnType<typeof storedLibraryState>,
  updating: boolean,
) {
  return {
    ...(updating ? { status_updating: true as const } : {}),
    ...(state.counts.backfillPending
      ? { counts_backfill_pending: true as const }
      : {}),
  };
}

export function librarySearchTotal(
  db: DatabaseSync,
  query: LibraryQuery,
  ftsQuery: string | null,
  exact: boolean,
  filter?: ReturnType<typeof libraryFilter>,
  at = Date.now(),
  allowDeleted = true,
): LibrarySearchTotal {
  const state = storedLibraryState(db);
  const scope = ftsQuery === null ? globalLibraryCountScope(query) : null;
  const matches =
    filter ??
    libraryFilter(db, query, ftsQuery, {
      recentCutoff: recentCutoffAt(at),
      allowDeleted,
    });
  const flags = countReadFlags(state, matches.updating);
  if (scope && state.countsReady())
    return { total_count: scopeTotals(db, scope).versions, ...flags };
  const bounded = !exact && scope === null;
  const { from, where, args } = matches;
  const counts = db
    .prepare(
      `SELECT count(*) AS total,count(DISTINCT literature_id) AS unique_count
     FROM (SELECT l.literature_id ${from} ${where} ${bounded ? `LIMIT ${LIBRARY_COUNT_LIMIT + 1}` : ""})`,
    )
    .get(...args)!;
  if (counts.total !== counts.unique_count)
    throw new Error("duplicate library search rows");
  const total = Number(counts.total);
  return total > LIBRARY_COUNT_LIMIT && bounded
    ? { ...flags, total_count: LIBRARY_COUNT_LIMIT, count_truncated: true }
    : { ...flags, total_count: total };
}

type PageRow = Record<string, SQLOutputValue>;
type Ranking = {
  rows: LibraryRelevanceRow[];
  relevance_scored_count?: number;
};

/** One worker owns each text page and its continuation. Same-file reconnects keep this cache. */
export class LibraryRelevanceCache {
  private readonly windows = new Map<
    string,
    { key: string; ranking: Ranking }
  >();

  readonly windowLimit: number;
  readonly memberScoreBudget: number;
  readonly memberWindowLimit: number;
  readonly exactMembersLimit: number;

  constructor(
    windowLimit = LIBRARY_SEARCH_WINDOW_LIMIT,
    memberScoreBudget = LIBRARY_MEMBER_SCORE_BUDGET,
    memberWindowLimit = LIBRARY_MEMBER_WINDOW_LIMIT,
    exactMembersLimit = LIBRARY_COUNT_LIMIT,
  ) {
    this.windowLimit = windowLimit;
    this.memberScoreBudget = memberScoreBudget;
    this.memberWindowLimit = memberWindowLimit;
    this.exactMembersLimit = exactMembersLimit;
  }

  get(id: string, key: string) {
    const window = this.windows.get(id);
    if (!window || window.key !== key) return undefined;
    this.windows.delete(id);
    this.windows.set(id, window);
    return window.ranking;
  }

  put(key: string, ranking: Ranking) {
    const id = randomUUID();
    this.windows.set(id, { key, ranking });
    if (this.windows.size > 16)
      this.windows.delete(this.windows.keys().next().value!);
    return id;
  }

  clear() {
    this.windows.clear();
  }
}

function relevancePage(
  db: DatabaseSync,
  ranked: LibraryRelevanceRow[],
  after: Position | null,
  limit: number,
  cached: boolean,
  deleted = false,
) {
  if (
    !cached &&
    new Set(ranked.map((row) => row.literature_id)).size !== ranked.length
  )
    throw new Error("duplicate library search rows");
  let start = 0;
  if (after) {
    const at = after.workset_at;
    if (at !== undefined) {
      const next = ranked.findIndex(
        (row) =>
          row.relevance === null &&
          (row.workset_at === at
            ? row.literature_id > after.literature_id
            : at !== null && (row.workset_at === null || row.workset_at < at)),
      );
      start = next < 0 ? ranked.length : next;
    } else {
      const anchor = ranked.findIndex(
        (row) => row.literature_id === after.literature_id,
      );
      if (anchor >= 0) start = anchor + 1;
      else {
        const next = ranked.findIndex(
          (row) =>
            row.relevance === null ||
            row.relevance > Number(after.value) ||
            (row.relevance === after.value &&
              row.literature_id > after.literature_id),
        );
        start = next < 0 ? ranked.length : next;
      }
    }
  }
  const visible = cached
    ? db.prepare(
        deleted
          ? `SELECT 1 FROM library_trash t JOIN literatures l USING(literature_id) JOIN literature_metadata m USING(literature_id)
        WHERE l.literature_id=? AND sr_query_continue() AND ${readableLiteratureSql("l.literature_id")}`
          : `SELECT 1 FROM literatures l JOIN literature_metadata m USING(literature_id)
        WHERE l.literature_id=? AND sr_query_continue() AND ${visibleLiteratureSql("l.literature_id")}`,
      )
    : undefined;
  const rows: LibraryRelevanceRow[] = [];
  for (let i = start; i < ranked.length && rows.length <= limit; i++) {
    const row = ranked[i]!;
    if (!visible || visible.get(row.literature_id)) rows.push(row);
  }
  return rows;
}

type Page = LibrarySearchTotal & {
  readonly rows: PageRow[];
  readonly tag_backfill_pending?: number;
  readonly ranking_id?: string;
  readonly relevance_scored_count?: number;
  readonly search_window?: LibrarySearchWindow;
};

function sortScopeLimit(): never {
  throw Object.assign(new Error("library sort requires a smaller scope"), {
    code: LIBRARY_SORT_SCOPE_LIMIT,
  });
}

function countFromSample(total: number): LibrarySearchTotal {
  return total > LIBRARY_COUNT_LIMIT
    ? { total_count: LIBRARY_COUNT_LIMIT, count_truncated: true }
    : { total_count: total };
}

function searchWindowRows(
  db: DatabaseSync,
  filter: Filter,
  request: LibraryPageQuery,
  cap: number,
) {
  const { after, ftsQuery, windowStart: beforeRowid, sort } = request;
  const previous = after?.search_window;
  if (previous && "side" in previous) invalidWindow();
  if (beforeRowid !== undefined && typeof beforeRowid !== "string")
    invalidWindow();
  const limit = Math.min(cap, previous?.limit ?? cap);
  const maySwitch = !!request.relevanceForLargeScope && !after;
  const canRank = sort === "relevance" || maySwitch;
  const tooManyMatches = after?.total
    ? Number(
        !!after.total.count_truncated ||
          after.total.total_count > LIBRARY_COUNT_LIMIT,
      )
    : `total>${LIBRARY_COUNT_LIMIT}`;
  // A page cursor keeps its first count, even though its eligible rows are
  // read again and may have changed since that count.
  const nonRankedLimit = after?.total
    ? "(SELECT count(*) FROM raw_hits WHERE score IS NOT NULL)"
    : "total";
  // One-to-one LEFT JOINs retain every raw hit through LIMIT. A null score
  // marks an excluded hit, and BM25 runs only for matches in the FTS cursor.
  const bounded = rawSearchWindow(
    ftsQuery!,
    limit,
    {
      sql: `, l.literature_id,
      CASE WHEN ${filter.criteria}
        THEN ${canRank ? `bm25(${FTS})` : "0"} END AS score
      FROM ${FTS}
      LEFT JOIN literatures l ON l.literature_id=${FTS}.literature_id
      ${filter.optionalJoins}`,
      args: filter.criteriaArgs,
    },
    beforeRowid,
    previous,
    after?.legacy_newest_rowid,
  );
  const rows = db
    .prepare(
      `WITH ${bounded.sql},
      counted AS (
        SELECT count(*) AS total,count(DISTINCT literature_id) AS unique_count
        FROM (SELECT literature_id FROM raw_hits WHERE score IS NOT NULL LIMIT ${LIBRARY_COUNT_LIMIT + 1})
      ), ranked AS (
        SELECT literature_id,score FROM raw_hits WHERE score IS NOT NULL
        ORDER BY score,literature_id LIMIT (
          SELECT CASE WHEN ${sort === "relevance" ? "1" : "0"} THEN ${RELEVANCE_RESULT_LIMIT}
            WHEN incomplete OR ${tooManyMatches}
              THEN ${maySwitch ? RELEVANCE_RESULT_LIMIT : 0}
            ELSE ${nonRankedLimit} END FROM counted CROSS JOIN scan
        )
      )
      SELECT 0 AS type,NULL AS literature_id,NULL AS relevance,total,unique_count,
        CAST(oldest AS TEXT) AS oldest_rowid,CAST(newest AS TEXT) AS newest_rowid,incomplete
        FROM counted CROSS JOIN scan
      UNION ALL
      SELECT 1,literature_id,score,NULL,NULL,NULL,NULL,NULL FROM ranked
      ORDER BY type,relevance,literature_id`,
    )
    .all(...bounded.args);
  const meta = rows.shift()!;
  if (meta.total !== meta.unique_count)
    throw new Error("duplicate library search rows");
  const total = Number(meta.total);
  const incomplete = meta.incomplete === 1;
  const window =
    previous ??
    ((beforeRowid !== undefined ||
      after?.legacy_newest_rowid !== undefined ||
      incomplete) &&
    typeof meta.oldest_rowid === "string" &&
    typeof meta.newest_rowid === "string"
      ? {
          oldest_rowid: meta.oldest_rowid,
          newest_rowid: meta.newest_rowid,
          limit,
          ...(incomplete ? { scan_incomplete: true as const } : {}),
        }
      : undefined);
  return {
    total,
    window,
    rows: rows.map(({ literature_id, relevance }) => ({
      literature_id: String(literature_id),
      relevance: Number(relevance),
    })),
  };
}

function textLibraryPage(
  db: DatabaseSync,
  request: LibraryPageQuery,
  cache?: LibraryRelevanceCache,
): Page {
  const { query, ftsQuery, after, limit, rankingKey, windowStart } = request;
  let { sort } = request;
  const cutoff = recentCutoffAt(Date.now());
  const scope = textScope(db, query, ftsQuery!, cutoff);
  const { filter } = scope;
  const limits = cache ?? defaultWindowLimits;
  const flags = countReadFlags(storedLibraryState(db), filter.updating);
  const tags = filter.tagIds.length
    ? {
        tag_backfill_pending: tagBackfillPending(
          db,
          filter.tagIds,
          query.tags!.mode,
        ),
      }
    : {};
  const previousId = after?.ranking_id;
  const cached =
    previousId && rankingKey ? cache?.get(previousId, rankingKey) : undefined;
  if (cached && after?.total)
    return {
      ...after.total,
      ...flags,
      ...tags,
      ranking_id: previousId!,
      ...(cached.relevance_scored_count === undefined
        ? {}
        : { relevance_scored_count: cached.relevance_scored_count }),
      ...(after.search_window ? { search_window: after.search_window } : {}),
      ...(after.search_window?.scan_incomplete
        ? { scan_incomplete: true as const }
        : {}),
      rows: relevancePage(
        db,
        cached.rows,
        after,
        limit,
        true,
        query.deleted === true,
      ),
    };

  let total: LibrarySearchTotal;
  let window: LibrarySearchWindow | undefined;
  let matches: Sql | undefined;
  let ranking: Ranking | undefined;
  const restrictSort = (truncated?: true) => {
    const memberTime = window && "side" in window && sort === scope.timeSort;
    if (
      (window?.scan_incomplete || truncated) &&
      sort !== "relevance" &&
      !memberTime
    ) {
      if (request.relevanceForLargeScope && !after) sort = "relevance";
      else sortScopeLimit();
    }
  };
  const workset = scope.source
    ? readWorksetText(
        db,
        scope,
        query,
        ftsQuery!,
        cutoff,
        limits,
        windowStart,
        after,
        { deferHitWindow: sort === "relevance" },
      )
    : undefined;
  const rankMembers = () => {
    if (workset?.side === "hits" && workset.matchesWithScanMeta) {
      let scanMeta: Record<string, SQLOutputValue> | undefined;
      const ranked = rankLibraryMembers(
        db,
        workset.matchesWithScanMeta(),
        ftsQuery!,
        cache?.memberScoreBudget,
        (meta) => {
          scanMeta = meta;
        },
      );
      if (!window && scanMeta) {
        window =
          workset.previous ??
          buildHitWindowFromScan(
            scanMeta.oldest_rowid,
            scanMeta.newest_rowid,
            Number(scanMeta.incomplete) === 1,
            workset.limit,
            workset.beforeRowid,
            workset.legacyNewest,
          );
      }
      return ranked;
    }
    return rankLibraryMembers(
      db,
      workset!.matches(true),
      ftsQuery!,
      cache?.memberScoreBudget,
    );
  };
  if (workset) {
    window = workset.window;
    restrictSort();
    if (sort === "relevance") {
      const initial = rankMembers();
      ranking = initial;
      total = after?.total ?? countFromSample(initial.total);
    } else {
      matches = workset.matches(false);
      if (after?.total) total = after.total;
      else {
        const rows = db
          .prepare(
            `SELECT literature_id FROM (${matches.sql}) LIMIT ${LIBRARY_COUNT_LIMIT + 1}`,
          )
          .all(...matches.args);
        const ids = rows.map(({ literature_id }) => literature_id);
        if (ids.length !== new Set(ids).size)
          throw new Error("duplicate library search rows");
        total = countFromSample(ids.length);
        matches = {
          sql: "SELECT value AS literature_id FROM json_each(?)",
          args: [JSON.stringify(ids)],
        };
      }
    }
  } else {
    const first = searchWindowRows(db, filter, request, limits.windowLimit);
    window = first.window;
    total = after?.total ?? countFromSample(first.total);
    ranking = { rows: first.rows };
    matches = {
      sql: "SELECT value AS literature_id FROM json_each(?)",
      args: [JSON.stringify(first.rows.map((row) => row.literature_id))],
    };
  }
  restrictSort(total.count_truncated);
  const summary = {
    ...total,
    ...flags,
    ...tags,
    ...(window ? { search_window: window } : {}),
    ...(window?.scan_incomplete ? { scan_incomplete: true as const } : {}),
  };
  if (sort === "relevance") {
    if (!after && total.total_count === 0) return { rows: [], ...summary };
    ranking ??= rankMembers();
    const rankingId = rankingKey && cache?.put(rankingKey, ranking);
    return {
      ...summary,
      ...(rankingId ? { ranking_id: rankingId } : {}),
      ...(ranking.relevance_scored_count === undefined
        ? {}
        : { relevance_scored_count: ranking.relevance_scored_count }),
      rows: relevancePage(
        db,
        ranking.rows,
        after,
        limit,
        false,
        query.deleted === true,
      ),
    };
  }
  return {
    ...summary,
    rows: materializedPage(
      db,
      sort,
      after,
      limit,
      {
        from: `FROM (${matches!.sql}) matched
        CROSS JOIN literatures l ON l.literature_id=matched.literature_id
        CROSS JOIN literature_metadata m ON m.literature_id=l.literature_id`,
        where: "",
        args: matches!.args,
        pagingReady: filter.pagingReady,
      },
      "NULL",
    ),
  };
}

/** Seek in the timestamp partition, then at an earlier timestamp, then through the null tail. */
function indexPage(
  db: DatabaseSync,
  from: string,
  where: string,
  args: SQLInputValue[],
  at: string,
  id: string,
  after: Position | null,
  limit: number,
  inclusive = false,
) {
  const rows: PageRow[] = [];
  const read = (seek: string, ...values: SQLInputValue[]) => {
    if (rows.length > limit) return;
    for (const row of db
      .prepare(
        `SELECT l.literature_id,NULL AS relevance,${at} AS sort_value ${from} ${where} ${seek}
       ORDER BY ${at} DESC,${id} ASC LIMIT ?`,
      )
      .all(...args, ...values, limit + 1 - rows.length))
      rows.push(row);
  };
  const comparison = inclusive ? ">=" : ">";
  if (!after) read("");
  else if (after.value === null)
    read(`AND ${at} IS NULL AND ${id}${comparison}?`, after.literature_id);
  else {
    read(
      `AND ${at}=? AND ${id}${comparison}?`,
      after.value,
      after.literature_id,
    );
    read(`AND ${at}<?`, after.value);
    read(`AND ${at} IS NULL`);
  }
  return rows;
}

function memberPosition(row: PageRow): LibraryMemberPosition {
  return {
    workset_at: row.sort_value === null ? null : String(row.sort_value),
    literature_id: String(row.literature_id),
  };
}

function mergeWorksetPrefix(page: PageRow[], rows: PageRow[], limit: number) {
  return Array.from(
    new Map([...page, ...rows].map((row) => [row.literature_id, row])).values(),
  )
    .sort((a, b) =>
      compareLibraryMemberPositions(memberPosition(a), memberPosition(b)),
    )
    .slice(0, limit + 1);
}

function worksetPage(
  db: DatabaseSync,
  filter: Filter,
  after: Position | null,
  limit: number,
) {
  const workset = filter.workset!;
  let page: PageRow[] = [];
  for (const scope of new Set(workset.ids)) {
    const rows = indexPage(
      db,
      filter.memberFrom,
      `${filter.memberWhere} AND om.kind=? AND om.scope_id=?`,
      [...filter.memberArgs, workset.kind, scope],
      "om.intake_at",
      "om.literature_id",
      after,
      limit,
    );
    if (workset.ids.length === 1) return rows;
    // The first limit+1 distinct IDs of a union are in these prefixes.
    page = mergeWorksetPrefix(page, rows, limit);
  }
  return page;
}

/** The bounded count and the initial page share one ordered scan. */
function firstOrderedWorksetPage(
  db: DatabaseSync,
  filter: Filter,
  limit: number,
) {
  const countLimit = LIBRARY_COUNT_LIMIT + 1;
  const counted = new Set<SQLOutputValue>();
  const rows: PageRow[] = [];
  const ordered = db.prepare(
    `SELECT l.literature_id,NULL AS relevance,om.intake_at AS sort_value
     ${filter.from} ${filter.where}
     ORDER BY om.intake_at DESC,om.literature_id LIMIT ?`,
  );
  for (const row of ordered.iterate(
    ...filter.args,
    Math.max(countLimit, limit + 1),
  )) {
    if (counted.size < countLimit) {
      if (counted.has(row.literature_id!))
        throw new Error("duplicate library search rows");
      counted.add(row.literature_id!);
    }
    if (rows.length <= limit) rows.push(row);
  }
  return {
    rows,
    total_count: Math.min(counted.size, LIBRARY_COUNT_LIMIT),
    ...(counted.size > LIBRARY_COUNT_LIMIT
      ? { count_truncated: true as const }
      : {}),
  };
}

export function libraryPageIds(
  db: DatabaseSync,
  request: LibraryPageQuery,
  cache?: LibraryRelevanceCache,
): Page {
  const { query: q, after, limit, ftsQuery } = request;
  if (ftsQuery && !request.fullRelevance)
    return textLibraryPage(db, request, cache);
  let { sort } = request;
  const allowDeleted = !request.fullRelevance;
  const filter = libraryFilter(db, q, ftsQuery, {
    intakeOrder: sort === "intake-desc" && ftsQuery === null && !q.deleted,
    allowDeleted,
  });
  const { orderedFrom, where, args, tagIds, intakeSource, updating } = filter;
  const flags = countReadFlags(storedLibraryState(db), updating);
  const tags = tagIds.length
    ? { tag_backfill_pending: tagBackfillPending(db, tagIds, q.tags!.mode) }
    : {};
  if (
    !after &&
    !request.fullRelevance &&
    sort === "intake-desc" &&
    q.text === null &&
    filter.singleScope
  )
    return { ...firstOrderedWorksetPage(db, filter, limit), ...flags, ...tags };
  const summary = {
    ...(after?.total && !request.fullRelevance
      ? { ...after.total, ...flags }
      : librarySearchTotal(
          db,
          q,
          ftsQuery,
          request.fullRelevance === true,
          filter,
          undefined,
          allowDeleted,
        )),
    ...tags,
  };
  if (
    !request.fullRelevance &&
    (summary.count_truncated || summary.total_count > LIBRARY_COUNT_LIMIT)
  ) {
    const allowed =
      q.text !== null
        ? "relevance"
        : q.deleted
          ? "deleted-desc"
          : q.recently_opened
            ? "opened-desc"
            : q.collection_scope === "collected" && !orderedWorkset(q)
              ? "collected-desc"
              : "intake-desc";
    if (allowed === "relevance" && request.relevanceForLargeScope && !after)
      sort = allowed;
    if (sort !== allowed) sortScopeLimit();
  }
  const relevance = ftsQuery === null ? "NULL" : "bm25(literature_search_fts)";
  if (q.deleted && allowDeleted && sort === "deleted-desc" && ftsQuery === null)
    return {
      rows: indexPage(
        db,
        filter.from,
        where,
        args,
        "lt.deleted_at",
        "lt.literature_id",
        after,
        limit,
      ),
      ...summary,
    };
  if (
    sort === "intake-desc" &&
    ftsQuery === null &&
    filter.workset &&
    !q.recently_opened &&
    !q.deleted
  )
    return { rows: worksetPage(db, filter, after, limit), ...summary };
  if (
    sort === "intake-desc" &&
    ftsQuery === null &&
    !q.recently_opened &&
    !q.deleted
  )
    return {
      rows: indexPage(
        db,
        orderedFrom,
        where,
        args,
        `${intakeSource}.intake_at`,
        `${intakeSource}.literature_id`,
        after,
        limit,
      ),
      ...summary,
    };
  if (
    sort === "collected-desc" &&
    q.collection_scope === "collected" &&
    filter.collectionReady &&
    filter.pagingReady &&
    !filter.workset &&
    ftsQuery === null &&
    !q.recently_opened &&
    !q.deleted
  )
    return {
      rows: indexPage(
        db,
        `FROM library_collection_times ct INDEXED BY library_collection_time_order
          CROSS JOIN literatures l ON l.literature_id=ct.literature_id
          CROSS JOIN literature_metadata m ON m.literature_id=l.literature_id
          ${filter.orderedState} ${filter.orderedCollection}`,
        where,
        args,
        "ct.collected_at",
        "ct.literature_id",
        after,
        limit,
      ),
      ...summary,
    };
  return {
    rows: materializedPage(db, sort, after, limit, filter, relevance),
    ...summary,
  };
}

function materializedPage(
  db: DatabaseSync,
  sort: LibraryEffectiveSort,
  after: Position | null,
  limit: number,
  {
    from,
    where,
    args,
    pagingReady,
  }: Pick<Filter, "from" | "where" | "args" | "pagingReady">,
  relevance: string,
): PageRow[] {
  const metrics = sort === "deleted-desc" ? undefined : draftSortFields(sort);
  if (metrics) {
    const pageArgs = [...args],
      second = metrics.length === 2;
    let cursor = "";
    if (after) {
      if (after.value === null) {
        cursor = "WHERE sort_value IS NULL AND literature_id>?";
        pageArgs.push(after.literature_id);
      } else if (second) {
        cursor =
          "WHERE sort_value IS NULL OR sort_value<? OR (sort_value=? AND (sort_secondary<? OR (sort_secondary=? AND literature_id>?)))";
        pageArgs.push(
          after.value,
          after.value,
          after.secondary!,
          after.secondary!,
          after.literature_id,
        );
      } else {
        cursor =
          "WHERE sort_value IS NULL OR sort_value<? OR (sort_value=? AND literature_id>?)";
        pageArgs.push(after.value, after.value, after.literature_id);
      }
    }
    const rows = db
      .prepare(
        `WITH matches AS MATERIALIZED (SELECT l.literature_id,${primaryDraftFactSql(metrics[0]!)} AS sort_value${second ? `,${primaryDraftFactSql(metrics[1]!)} AS sort_secondary` : ""},${relevance} AS relevance ${from} ${where}) SELECT literature_id,relevance FROM matches ${cursor} ORDER BY sort_value IS NULL,sort_value DESC,${second ? "sort_secondary DESC," : ""}literature_id ASC LIMIT ?`,
      )
      .all(...pageArgs, limit + 1);
    return rows;
  }
  const value =
    sort === "deleted-desc"
      ? DELETED_SQL
      : sort === "opened-desc"
        ? OPENED_SQL
        : sort === "intake-desc"
          ? INTAKE_SQL
          : sort === "collected-desc"
            ? collectionTimeSql("l.literature_id", pagingReady)
            : sort.startsWith("title")
              ? "sr_normalize(m.title)"
              : sort.startsWith("publication-year")
                ? "m.publication_year"
                : relevance;
  const pageArgs = [...args];
  let cursor = "";
  if (after) {
    if (after.value === null) {
      cursor = "WHERE sort_value IS NULL AND literature_id > ?";
      pageArgs.push(after.literature_id);
    } else {
      cursor = `WHERE sort_value IS NULL OR sort_value ${sort.endsWith("desc") ? "<" : ">"} ? OR (sort_value = ? AND literature_id > ?)`;
      pageArgs.push(after.value, after.value, after.literature_id);
    }
  }
  // FTS candidates keep their own join order; forcing the intake index there
  // would scan the whole catalog for every matching term. Materialization also
  // keeps bm25 in its FTS context and computes each title key once.
  const rows = db
    .prepare(
      `WITH matches AS MATERIALIZED (SELECT l.literature_id, ${value} AS sort_value, ${relevance} AS relevance ${from} ${where}) SELECT literature_id,relevance FROM matches ${cursor} ORDER BY sort_value IS NULL, sort_value ${sort.endsWith("desc") ? "DESC" : "ASC"}, literature_id ASC LIMIT ?`,
    )
    .all(...pageArgs, limit + 1);
  return rows;
}

const TAG_DISPLAY_NAME =
  "coalesce(nullif(json_extract(t.row_json,'$.name_zh'),''),json_extract(t.row_json,'$.name_en'))";
type FacetWord = { value: string; count: number };

/** Resolve only the returned keyword window through the indexed alias key. */
function keywordTags(
  db: DatabaseSync,
  words: readonly FacetWord[],
): LibraryFacets["keywords"] {
  const names = [
    ...new Set(words.map((word) => normalizedTagName(word.value))),
  ];
  const links = new Map<string, { tag_id: string; name: string }>();
  if (names.length)
    for (const row of db
      .prepare(
        `SELECT a.normalized_name,t.tag_id,${TAG_DISPLAY_NAME} AS name FROM tag_aliases a JOIN tags t ON t.tag_id=a.tag_id WHERE a.normalized_name IN (SELECT value FROM json_each(?)) AND t.status='active'`,
      )
      .all(JSON.stringify(names)))
      links.set(String(row.normalized_name), {
        tag_id: String(row.tag_id),
        name: String(row.name),
      });
  return words.map((word) => ({
    ...word,
    tag: links.get(normalizedTagName(word.value)) ?? null,
  }));
}

export function libraryFacets(
  db: DatabaseSync,
  query: LibraryQuery,
  ftsQuery: string | null,
  limit: number,
  exact = false,
  at = Date.now(),
  windowStart?: LibraryWindowStart,
  limits?: number | WindowLimits,
): LibraryFacets {
  const state = storedLibraryState(db);
  const scope = ftsQuery === null ? globalLibraryCountScope(query) : null;
  const recentCutoff = recentCutoffAt(at);
  const text =
    !exact && ftsQuery
      ? textAggregation(
          db,
          query,
          ftsQuery,
          recentCutoff,
          windowStart,
          false,
          resolvedWindowLimits(limits),
        )
      : undefined;
  const filter =
    text?.filter ??
    libraryFilter(db, query, ftsQuery, { recentCutoff, allowDeleted: true });
  const { from, where, args, updating } = filter;
  const matching = text?.matching ?? `SELECT l.literature_id ${from} ${where}`;
  const sample = exact
    ? `matches AS MATERIALIZED (${matching})`
    : `window AS MATERIALIZED (${matching} LIMIT ${LIBRARY_COUNT_LIMIT + 1}),
       matches AS MATERIALIZED (SELECT * FROM window LIMIT ${LIBRARY_COUNT_LIMIT})`;
  // Share the filtered membership and layer rows between coverage and top terms.
  // All fields are read in the caller's one SQLite snapshot, without loading details.
  const result = db
    .prepare(
      `WITH ${text?.prefix ?? ""} ${sample},
      scope_tags AS MATERIALIZED (SELECT i.literature_id,i.tag_id FROM matches m CROSS JOIN literature_tag_items i USING(literature_id) WHERE sr_query_continue()),
      scope_keywords AS MATERIALIZED (SELECT k.literature_id,k.keyword FROM matches m CROSS JOIN literature_metadata_keywords k USING(literature_id) WHERE sr_query_continue()),
      scope_subjects AS MATERIALIZED (SELECT s.literature_id,s.term,s.normalized_term FROM matches m CROSS JOIN literature_metadata_subject_terms s USING(literature_id) WHERE sr_query_continue())
    SELECT
      (SELECT count(*) FROM ${exact ? "matches" : "window"}) AS window_total,
      ${text?.incomplete ?? "0"} AS incomplete,
      (SELECT count(DISTINCT literature_id) FROM scope_tags) AS tags_coverage,
      (SELECT count(DISTINCT literature_id) FROM scope_keywords) AS keywords_coverage,
      (SELECT count(DISTINCT literature_id) FROM scope_subjects) AS subjects_coverage,
      (SELECT json_group_array(json_object('tag_id',tag_id,'value',value,'count',count)) FROM (
        SELECT c.tag_id,${TAG_DISPLAY_NAME} AS value,c.count FROM (SELECT tag_id,count(DISTINCT literature_id) AS count FROM scope_tags GROUP BY tag_id) c JOIN tags t ON t.tag_id=c.tag_id WHERE t.status='active' ORDER BY c.count DESC,value COLLATE BINARY ASC,c.tag_id LIMIT ?
      )) AS tags_json,
      (SELECT json_group_array(json_object('value',value,'count',count)) FROM (
        SELECT min(keyword) AS value,count(DISTINCT literature_id) AS count FROM scope_keywords GROUP BY sr_normalize(keyword) ORDER BY count DESC,value COLLATE BINARY ASC LIMIT ?
      )) AS keywords_json,
      (SELECT json_group_array(json_object('value',value,'count',count)) FROM (
        SELECT min(term) AS value,count(DISTINCT literature_id) AS count FROM scope_subjects GROUP BY normalized_term ORDER BY count DESC,value COLLATE BINARY ASC LIMIT ?
      )) AS subjects_json`,
    )
    .get(...(text?.args ?? args), limit, limit, limit)!;
  const windowTotal = Number(result.window_total);
  const truncated = !exact && windowTotal > LIBRARY_COUNT_LIMIT;
  let total = truncated ? LIBRARY_COUNT_LIMIT : windowTotal;
  if (scope && state.countsReady()) total = scopeTotals(db, scope).versions;
  else if (scope && truncated)
    total = librarySearchTotal(db, query, ftsQuery, true, filter).total_count;
  return {
    ...countReadFlags(state, updating),
    ...(truncated ? { facets_truncated: true as const } : {}),
    ...(truncated && !scope ? { count_truncated: true as const } : {}),
    ...(result.incomplete ? { scan_incomplete: true as const } : {}),
    total,
    coverage: {
      tags: Number(result.tags_coverage),
      keywords: Number(result.keywords_coverage),
      subject_terms: Number(result.subjects_coverage),
    },
    tags: JSON.parse(String(result.tags_json)) as LibraryFacets["tags"],
    keywords: keywordTags(
      db,
      JSON.parse(String(result.keywords_json)) as FacetWord[],
    ),
    subject_terms: JSON.parse(
      String(result.subjects_json),
    ) as LibraryFacets["subject_terms"],
  };
}
import type {
  PdfSelectionRequest,
  PdfSelection,
} from "../../literature/query.js";
export function acquirePdfSelection(
  db: DatabaseSync,
  request: PdfSelectionRequest,
): PdfSelection {
  const selector = request.selector;
  const ids = selectionIds(db, request);
  const facts = db
    .prepare(
      `SELECT l.literature_id,l.version_role,EXISTS(SELECT 1 FROM literature_assets a WHERE a.literature_id=l.literature_id AND a.role='primary-pdf') AS has_pdf,CASE WHEN EXISTS(SELECT 1 FROM automatic_pdf_acquisition_exhaustions ex WHERE ex.literature_id=l.literature_id) THEN sr_status(l.literature_id)='UNREVIEWED' ELSE 0 END AS unavailable FROM literatures l WHERE ${visibleLiteratureSql("l.literature_id")} AND l.literature_id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(ids));
  if (facts.length !== ids.length)
    throw Object.assign(new Error("literature not found"), {
      code: "literature-not-found",
    });
  const byId = new Map(facts.map((r) => [r.literature_id, r]));
  const counts = {
    matched: ids.length,
    process: 0,
    skipped_has_pdf: 0,
    skipped_unavailable: 0,
    over_limit: 0,
  };
  const items: Array<PdfSelection["items"][number]> = [];
  for (const id of ids) {
    const row = byId.get(id)!;
    if (selector.kind === "query" && row.has_pdf) counts.skipped_has_pdf++;
    else if (selector.kind === "query" && row.unavailable)
      counts.skipped_unavailable++;
    else if (
      selector.kind === "query" &&
      selector.limit !== null &&
      items.length >= selector.limit
    )
      counts.over_limit++;
    else {
      items.push({
        literature_id: id as PdfSelection["items"][number]["literature_id"],
        version_role:
          row.version_role as PdfSelection["items"][number]["version_role"],
      });
      counts.process++;
    }
  }
  return { counts, items };
}
function selectionIds(
  db: DatabaseSync,
  request: PdfSelectionRequest,
): string[] {
  const selector = request.selector;
  return selector.kind === "query"
    ? libraryPageIds(db, {
        query: selector.query,
        sort: selector.sort,
        after: null,
        limit: Number.MAX_SAFE_INTEGER,
        ftsQuery: request.ftsQuery,
        fullRelevance: true,
      }).rows.map((row) => String(row.literature_id))
    : [...selector.literature_ids];
}

export const CURRENT_PARSE_SQL =
  "EXISTS(SELECT 1 FROM raw_parse_current c WHERE c.source_asset_id=a.asset_id AND c.source_sha256=a.sha256 AND c.profile=? AND c.raw_parse_id IS NOT NULL)";

export function parseDocumentSelection(
  db: DatabaseSync,
  request: PdfSelectionRequest,
  profile: string,
): import("../../literature/query.js").ParseDocumentSelection {
  const selector = request.selector,
    ids = selectionIds(db, request);
  const facts = db
    .prepare(
      `SELECT l.literature_id,l.version_role,a.asset_id AS asset_id,${CURRENT_PARSE_SQL} AS parsed FROM literatures l LEFT JOIN literature_assets la ON la.literature_id=l.literature_id AND la.role='primary-pdf' LEFT JOIN assets a ON a.asset_id=la.asset_id WHERE ${visibleLiteratureSql("l.literature_id")} AND l.literature_id IN (SELECT value FROM json_each(?))`,
    )
    .all(profile, JSON.stringify(ids));
  if (facts.length !== ids.length)
    throw Object.assign(new Error("literature not found"), {
      code: "literature-not-found",
    });
  const byId = new Map(facts.map((r) => [r.literature_id, r]));
  const counts = {
    matched: ids.length,
    process: 0,
    skipped_no_pdf: 0,
    skipped_parsed: 0,
    over_limit: 0,
  };
  const items: Array<PdfSelection["items"][number]> = [];
  for (const id of ids) {
    const row = byId.get(id)!;
    if (!row.asset_id) counts.skipped_no_pdf++;
    else if (row.parsed) counts.skipped_parsed++;
    else if (
      selector.kind === "query" &&
      selector.limit !== null &&
      items.length >= selector.limit
    )
      counts.over_limit++;
    else {
      items.push({
        literature_id: id as PdfSelection["items"][number]["literature_id"],
        version_role:
          row.version_role as PdfSelection["items"][number]["version_role"],
      });
      counts.process++;
    }
  }
  return { counts, items };
}
