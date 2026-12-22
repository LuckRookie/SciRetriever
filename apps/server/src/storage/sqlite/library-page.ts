const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const { visibleDiscoveryRunIds }: typeof import("./discovery-publication.js") =
  await import(
    new URL("./discovery-publication" + suffix, import.meta.url).href
  );
const {
  readableLiteratureSql,
  visibleLiteratureSql,
  visibleObjectSql,
  visibleCitationSql,
}: typeof import("./intake-visibility.js") = await import(
  new URL("./intake-visibility" + suffix, import.meta.url).href
);
import type * as Tags from "./tag-engine.js";
const {
  keywordTags,
  resolveLibraryTagIds,
  TAG_DISPLAY_NAME,
  tagBackfillPending,
}: typeof Tags = await import(
  new URL("./tag-engine" + suffix, import.meta.url).href
);
import {
  LITERATURE_STATUSES,
  draftSortFields,
  globalLibraryCountScope,
  LIBRARY_COUNT_LIMIT,
  LIBRARY_MATERIAL_STATES,
  searchesFullText,
  RELEVANCE_RESULT_LIMIT,
} from "@sciretriever/contracts";
import type * as DraftFacts from "./draft-facts.js";
const { primaryDraftFactSql }: typeof DraftFacts = await import(
  new URL("./draft-facts" + suffix, import.meta.url).href
);
const {
  addDraftFactFilters,
  buildMaterialLevelFilter,
  formatLibraryCountsRow,
  MATERIAL_LEVEL_BRANCH_FROM,
  MATERIAL_LEVEL_COUNT_COLUMNS_SQL,
  materialLevelsFromRow,
  materialLevelScopeTotal,
  mergeMaterialLevelPages,
  shouldUseSparseCollectedMaterialPath,
  sparseCollectedMaterialPage,
}: typeof import("./library-material-levels.js") = await import(
  new URL("./library-material-levels" + suffix, import.meta.url).href
);
const {
  CURRENT_PARSE_SQL,
  runAcquirePdfSelection,
  runParseDocumentSelection,
}: typeof import("./library-selection.js") = await import(
  new URL("./library-selection" + suffix, import.meta.url).href
);
const {
  createLibrarySelectionSupport,
}: typeof import("./library-selection-support.js") = await import(
  new URL("./library-selection-support" + suffix, import.meta.url).href
);
export { CURRENT_PARSE_SQL };
const {
  defaultWindowLimits,
  FTS,
  FTS_OWNER,
  FTS_ROWID,
  buildHitWindowFromScan,
  hitWindowBounds,
  LibraryRelevanceCache,
  rawHitSubquery,
  rawSearchWindow,
  relevancePage,
  resolvedWindowLimits,
  indexedTitleMatch,
  invalidWindow,
  sortScopeLimit,
  countFromSample,
}: typeof import("./library-search-window.js") = await import(
  new URL("./library-search-window" + suffix, import.meta.url).href
);
type Sql = import("./library-search-window.js").Sql;
type WindowLimits = import("./library-search-window.js").WindowLimits;
type LibraryRelevanceCache =
  import("./library-search-window.js").LibraryRelevanceCache;
type Ranking = import("./library-search-window.js").Ranking;
export { LibraryRelevanceCache };
const {
  applyJudged,
  fuseRoutes,
  matchCounts,
  matchRanking,
  textRoutes,
  requireIndex,
}: typeof import("./library-text-matches.js") = await import(
  new URL("./library-text-matches" + suffix, import.meta.url).href
);
type TextMatches = import("./library-text-matches.js").TextMatches;
type TextRoutes = import("./library-text-matches.js").TextRoutes;
import type {
  ExtraSqlPredicate,
  SelectionPreviewSource,
} from "./library-selection-support.js";
import type {
  LibraryCounts,
  LibraryFacets,
  LibraryQuery,
  LibrarySearchTotal,
} from "@sciretriever/contracts";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import type { LibraryMemberPosition } from "../../literature/library-workset-order.js";
import type {
  LibraryCollectRequest,
  LibraryEffectiveSort,
  LibraryMemberWindow,
  LibraryPageQuery,
  LibrarySearchWindow,
  LibraryWindowStart,
  PassageOnlyPaper,
  Position,
} from "../../literature/query.js";
import type { LibraryCollectionTargets } from "./library-state.js";
import type { WorksetKind } from "./library-paging-schema.js";
const {
  isWorksetTimeSort,
  libraryWorksetTimeSort,
  compareLibraryMemberPositions,
}: typeof import("../../literature/library-workset-order.js") = await import(
  new URL("../../literature/library-workset-order" + suffix, import.meta.url)
    .href
);
const {
  INTAKE_SQL,
  OPENED_SQL,
  addedTimeExpr,
  canonicalWorksetScopePredicates,
  isSingleWorksetScope,
  largeScopeAllowedSorts,
  materializedSortExpr,
  mergeWorksetRows,
}: typeof import("./library-table-fields.js") = await import(
  new URL("./library-table-fields" + suffix, import.meta.url).href
);
const {
  UNIFIED_SMALL_WORKSET_LIMIT,
}: typeof import("./unified-search-scope.js") = await import(
  new URL("./unified-search-scope" + suffix, import.meta.url).href
);
const { rankLibraryMembers }: typeof import("./library-search-rank.js") =
  await import(new URL("./library-search-rank" + suffix, import.meta.url).href);
const {
  libraryPagingReady,
  orderedMembersReady,
}: typeof import("./library-paging-state.js") = await import(
  new URL("./library-paging-state" + suffix, import.meta.url).href
);
const { historicalCollectionTimeSql }: typeof import("./schema.js") =
  await import(new URL("./schema" + suffix, import.meta.url).href);
const {
  fullTextCountsFromRow,
  fullTextCountsProjection,
}: typeof import("./full-text-counts.js") = await import(
  new URL("./full-text-counts" + suffix, import.meta.url).href
);
const {
  collectedMembersSql,
  historicalCollectionSql,
  storedLibraryState,
}: typeof import("./library-state.js") = await import(
  new URL("./library-state" + suffix, import.meta.url).href
);
const {
  HAS_PRIMARY_PDF_SQL,
  HAS_EXHAUSTION_SQL,
  MATERIAL_SINGLE_PASS_SQL,
  MATERIAL_SQL,
}: typeof import("./library-count-store.js") = await import(
  new URL("./library-count-store" + suffix, import.meta.url).href
);
const recentCutoffAt = (at: number) =>
  new Date(at - 30 * 86_400_000).toISOString();
export function collectionTimeSql(id: string, ready: boolean) {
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
function orderedWorkset(
  q: LibraryQuery,
  discoveryRunIds: readonly string[] = q.discovery_run_ids,
): Workset | undefined {
  if (q.folder)
    return {
      kind: q.folder.include_descendants ? "folder-tree" : "folder",
      ids: [q.folder.id],
    };
  if (q.intake_batch_ids.length)
    return { kind: "intake", ids: q.intake_batch_ids };
  if (discoveryRunIds.length)
    return { kind: "discovery", ids: discoveryRunIds };
  return undefined;
}

type LibraryFilterOptions = {
  intakeOrder?: boolean;
  countStatuses?: boolean;
  recentCutoff?: string;
  textScope?: boolean;
  allowDeleted?: boolean;
  extraPredicate?: ExtraSqlPredicate;
};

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
    extraPredicate,
  }: LibraryFilterOptions = {},
) {
  const state = storedLibraryState(db).readPlan();
  const pagingReady = libraryPagingReady(db);
  const membersReady = orderedMembersReady(db);
  const deletedMode = q.deleted === true && allowDeleted;
  const useOrderedMembers = membersReady && !deletedMode;
  const visibleDiscoveryRuns = visibleDiscoveryRunIds(db, q.discovery_run_ids);
  const workset = useOrderedMembers
    ? orderedWorkset(q, visibleDiscoveryRuns)
    : undefined;
  const singleScope = isSingleWorksetScope(workset, textScope, ftsQuery, q);
  const collecting = q.collection_scope === "collected";
  const collectedJoin = collecting && state.collectionReady;
  const material = buildMaterialLevelFilter(
    q,
    state.indexed,
    state.generation,
    countStatuses,
    intakeOrder,
    collectedJoin,
  );
  const { statusNeeded, status, missing } = material;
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
  if (material.predicate) add(material.predicate);
  if (q.discovery_run_ids.length && !visibleDiscoveryRuns.length) add("0");
  else if (visibleDiscoveryRuns.length && useOrderedMembers)
    membership("discovery", visibleDiscoveryRuns);
  else if (visibleDiscoveryRuns.length) {
    const ids = JSON.stringify(visibleDiscoveryRuns);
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
  addDraftFactFilters(q, add);
  if (extraPredicate) {
    const e = extraPredicate(status);
    add(e.sql, ...e.args);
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
  const { stateOrder, multiLevels } = material;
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
    args:
      singleScope && workset ? [...args, workset.kind, workset.ids[0]!] : args,
    memberFrom,
    memberWhere: where,
    memberArgs: args,
    singleScope,
    workset,
    visibleDiscoveryRuns,
    orderedState,
    orderedCollection,
    tagIds,
    status,
    materialLevel: material.expr,
    allowedLevels: material.allowed,
    multiLevels,
    intakeSource,
    updating: state.updating,
    collectionReady: state.collectionReady,
    pagingReady,
    membersReady,
  };
}

type MatchOptions = LibraryFilterOptions & {
  /** What a `match_in` search found, when the caller has it already. */
  found?: TextMatches | undefined;
  /** For lists and counts. Without it a `match_in` search reads every match. */
  limits?: WindowLimits | undefined;
};

/** Of all papers found, `libraryFilter` would take the latest read again. */
const picksRecent = (q: LibraryQuery, { allowDeleted }: LibraryFilterOptions) =>
  q.recently_opened === true && !(q.deleted && allowDeleted);

/**
 * The filter of a whole query, text included. A `match_in` search beyond the
 * bibliography is resolved to its papers here and read from that list, so
 * counts, pages, selections and collecting all work on the same ones.
 */
function queryFilter(
  db: DatabaseSync,
  q: LibraryQuery,
  ftsQuery: string | null,
  { found: known, limits, extraPredicate, ...options }: MatchOptions = {},
) {
  const found =
    known ??
    (ftsQuery && searchesFullText(q)
      ? fuseRoutes(
          libraryTextRoutes(db, q, ftsQuery, { ...options, limits }),
          q.match_in!,
        )
      : undefined);
  if (!limits) requireIndex(found?.flags);
  const filtering = {
    ...options,
    ...(extraPredicate ? { extraPredicate } : {}),
  };
  if (!found)
    return {
      ...libraryFilter(db, q, ftsQuery, filtering),
      found,
      /** Orders the matches best first, ascending. */
      relevance: ftsQuery === null ? "NULL" : "bm25(literature_search_fts)",
    };
  const filter = libraryFilter(
    db,
    picksRecent(q, options) ? { ...q, recently_opened: false } : q,
    null,
    { ...filtering, textScope: true },
  );
  const trashed = q.deleted && options.allowDeleted;
  return {
    ...filter,
    found,
    relevance: "hit.key",
    from: `FROM json_each(?) hit
      ${trashed ? "CROSS JOIN library_trash lt ON lt.literature_id=hit.value" : ""}
      CROSS JOIN literatures l ON l.literature_id=hit.value
      CROSS JOIN literature_metadata m ON m.literature_id=l.literature_id
      ${filter.orderedState} ${filter.orderedCollection}`,
    args: [
      JSON.stringify(found.rows.map((row) => row.literature_id)),
      ...filter.args,
    ],
  };
}

function libraryTextRoutes(
  db: DatabaseSync,
  query: LibraryQuery,
  ftsQuery: string,
  { limits, ...options }: Omit<MatchOptions, "extraPredicate">,
  at = query.match_in!,
): TextRoutes {
  const plain: { -readonly [K in keyof LibraryQuery]: LibraryQuery[K] } = {
    ...query,
  };
  delete plain.match_in;
  const { recentCutoff: cutoff = recentCutoffAt(Date.now()) } = options;
  const recent = picksRecent(query, options);
  const scope = textScope(
    db,
    plain,
    ftsQuery,
    cutoff,
    options.countStatuses,
    options.allowDeleted === true,
  );
  const ids = ({ sql, args }: Sql) =>
    db
      .prepare(sql)
      .all(...args)
      .map((row) => String(row.literature_id));
  return textRoutes(
    db,
    { text: query.text!, ftsQuery },
    at,
    limits?.windowLimit,
    {
      recent,
      keep(papers) {
        const rows = papers.map((literature_id) => ({
          literature_id,
          relevance: 0,
        }));
        const { from, where, args } = queryFilter(db, plain, null, {
          ...options,
          found: { rows, flags: {} },
        });
        return ids({
          sql: `SELECT l.literature_id ${from}
            ${recent ? "CROSS JOIN reading_history h ON h.literature_id=l.literature_id" : ""} ${where}
            ${recent ? "AND h.last_opened_at>=? ORDER BY h.last_opened_at DESC,l.literature_id" : ""}`,
          args: [...args, ...(recent ? [cutoff] : [])],
        });
      },
      members() {
        if (!scope.source) return undefined;
        const { sql, args } = scope.source;
        const members = ids({
          sql: `SELECT literature_id FROM (${sql}) LIMIT ${UNIFIED_SMALL_WORKSET_LIMIT + 1}`,
          args,
        });
        return members.length > UNIFIED_SMALL_WORKSET_LIMIT
          ? undefined
          : JSON.stringify(members);
      },
      bibliography() {
        const read =
          scope.source &&
          readWorksetText(db, scope, plain, ftsQuery, cutoff, limits!);
        if (read?.side !== "members") return undefined;
        const ranked = rankLibraryMembers(db, read.matches(true), ftsQuery);
        return {
          ids: [
            ...ranked.rows.map((row) => row.literature_id),
            ...ids(read.matches(false)),
          ],
          flags: read.window?.scan_incomplete ? { scan_incomplete: true } : {},
        };
      },
    },
  );
}

export function librarySelectionFilter(
  db: DatabaseSync,
  q: LibraryQuery,
  ftsQuery: string | null,
) {
  return queryFilter(db, q, ftsQuery, { textScope: true });
}

type Filter = ReturnType<typeof libraryFilter>;
const HIT_COST_US = 10;
const MEMBER_COST_US = 77;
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
  const workset = orderedWorkset(q, filter.visibleDiscoveryRuns);
  if (workset && filter.membersReady) {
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
    const visible = filter.visibleDiscoveryRuns;
    if (!visible.length)
      return { sql: "SELECT NULL AS literature_id WHERE 0", args: [] };
    const ids = JSON.stringify(visible);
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

function textScope(
  db: DatabaseSync,
  query: LibraryQuery,
  ftsQuery: string,
  cutoff: string,
  countStatuses = false,
  allowDeleted = true,
  extraPredicate?: ExtraSqlPredicate,
) {
  const deleted = query.deleted === true && allowDeleted;
  const recentOnly = !deleted && query.recently_opened === true;
  const filter = libraryFilter(
    db,
    deleted ? query : { ...query, recently_opened: false },
    null,
    {
      countStatuses,
      recentCutoff: cutoff,
      textScope: true,
      allowDeleted,
      ...(extraPredicate ? { extraPredicate } : {}),
    },
  );
  const source = memberTextSource(query, filter, cutoff);
  const columns = `l.literature_id${countStatuses ? `,${filter.status} AS status,${filter.materialLevel} AS material_level` : ""}`;
  const timeSort = libraryWorksetTimeSort(query);
  const titleMatch = indexedTitleMatch(ftsQuery);
  const worksetAt =
    timeSort === "deleted-desc"
      ? { sql: "member.deleted_at", args: [] as SQLInputValue[] }
      : timeSort === "opened-desc"
        ? { sql: "member.last_opened_at", args: [] as SQLInputValue[] }
        : timeSort === "added-desc"
          ? addedTimeExpr(
              query,
              filter.pagingReady,
              filter.membersReady,
              true,
              collectionTimeSql,
            )
          : {
              sql: collectionTimeSql("l.literature_id", filter.pagingReady),
              args: [] as SQLInputValue[],
            };
  const memberProjection =
    source &&
    (({
      ordered = false,
      members = source,
    }: { ordered?: boolean; members?: Sql } = {}): Sql => {
      return {
        sql: `SELECT ${columns}, document.id AS doc
        ${ordered ? `,${worksetAt.sql} AS workset_at` : ""}
        FROM (${members.sql}) member
        CROSS JOIN literatures l ON l.literature_id=member.literature_id
        CROSS ${filter.joins}
        CROSS JOIN ${FTS_OWNER} document ON document.c0=l.literature_id
        ${titleMatch ? "" : `CROSS JOIN ${FTS} ON ${FTS_ROWID}=document.id`}
        ${filter.where} AND ${titleMatch?.sql ?? `${FTS} MATCH ?`}
        ${ordered || recentOnly ? `ORDER BY ${ordered ? "workset_at" : "member.last_opened_at"} DESC,member.literature_id` : ""}
        ${recentOnly ? "LIMIT 100" : ""}`,
        args: [
          ...(ordered ? worksetAt.args : []),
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
          ${ordered ? `,${worksetAt.sql} AS workset_at` : ""}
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
          ...(ordered ? worksetAt.args : []),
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
    (scope.timeSort === "added-desc"
      ? scope.filter.membersReady
      : scope.filter.pagingReady &&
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
  const workset = orderedWorkset(query, scope.filter.visibleDiscoveryRuns);
  if (workset && scope.filter.membersReady)
    return canonicalWorksetScopePredicates("l", workset.kind, workset.ids).map(
      (s) => ({
        from: "FROM library_ordered_members l INDEXED BY library_ordered_members_order",
        at: "l.added_at",
        where: `${visible} AND ${s.where}`,
        args: [...s.args],
      }),
    );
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
  const fallbackAt = workset
    ? addedTimeExpr(
        query,
        scope.filter.pagingReady,
        false,
        true,
        collectionTimeSql,
      )
    : {
        sql: collectionTimeSql("l.literature_id", scope.filter.pagingReady),
        args: [] as SQLInputValue[],
      };
  return [
    {
      from: `FROM (SELECT l.literature_id,${fallbackAt.sql} AS added_at FROM (${scope.source!.sql}) l) l`,
      at: "l.added_at",
      where: visible,
      args: [...fallbackAt.args, ...scope.source!.args],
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
    rows = rows.length ? mergeWorksetRows(rows, next, limit) : next;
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
  allowDeleted = true,
  found?: TextMatches,
): SelectionPreviewSource & {
  readonly filter: Filter & { readonly found?: TextMatches | undefined };
} {
  if (searchesFullText(query)) {
    if (windowStart !== undefined) invalidWindow();
    const filter = queryFilter(db, query, ftsQuery, {
      countStatuses,
      recentCutoff: cutoff,
      allowDeleted,
      limits,
      ...(found ? { found } : {}),
    });
    return {
      filter,
      matching: `SELECT l.literature_id${countStatuses ? `,${filter.status} AS status,${filter.materialLevel} AS material_level` : ""} ${filter.from} ${filter.where}`,
      args: filter.args,
      prefix: "",
      incomplete: "0",
      flags: filter.found!.flags,
    };
  }
  const scope = textScope(
    db,
    query,
    ftsQuery,
    cutoff,
    countStatuses,
    allowDeleted,
  );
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

/** Full QuerySelector scope with the same predicates as paging. */
export function libraryCollectionTargets(
  db: DatabaseSync,
  { selector, ftsQuery }: LibraryCollectRequest,
): LibraryCollectionTargets & { readonly match_index_stale?: true } {
  if (selector.kind === "literatures")
    return {
      sql: `SELECT l.literature_id FROM json_each(?) i
        CROSS JOIN literatures l ON l.literature_id=i.value
        CROSS JOIN literature_metadata m ON m.literature_id=l.literature_id
        WHERE sr_query_continue() AND ${visibleLiteratureSql("l.literature_id")}`,
      parameters: [JSON.stringify(selector.literature_ids)],
    };
  const { from, where, args, found } = queryFilter(
    db,
    selector.query,
    ftsQuery,
  );
  return {
    sql: `SELECT l.literature_id ${from} ${where}`,
    parameters: args,
    ...(found?.flags.match_index_stale
      ? { match_index_stale: true as const }
      : {}),
  };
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
    material_levels: materialLevelsFromRow(row),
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
  // Quick-filter counts ignore quick selections, but retain all other facets.
  const q = {
    ...query,
    statuses: [],
    needs_manual_pdf: null,
    min_material_level: null,
  };
  const scope = ftsQuery === null ? globalLibraryCountScope(q) : null;
  const state = storedLibraryState(db);
  const recentCutoff = recentCutoffAt(at);
  if (scope && state.countsReady())
    return countsFromTotals(db, scope, recentCutoff);
  const bounded = !exact && scope === null;
  const windows = resolvedWindowLimits(limits);
  const matchOptions = {
    recentCutoff,
    allowDeleted: true,
    limits: exact ? undefined : windows,
  };
  const routes =
    ftsQuery && q.match_in
      ? libraryTextRoutes(db, q, ftsQuery, matchOptions, "all")
      : undefined;
  const found =
    routes && searchesFullText(q) ? fuseRoutes(routes, q.match_in!) : undefined;
  const text =
    ftsQuery && !exact
      ? textAggregation(
          db,
          q,
          ftsQuery,
          recentCutoff,
          windowStart,
          true,
          windows,
          true,
          found,
        )
      : undefined;
  const filter =
    text?.filter ??
    queryFilter(db, q, ftsQuery, {
      countStatuses: true,
      recentCutoff,
      allowDeleted: true,
      found,
    });
  const {
    from,
    where,
    status,
    materialLevel,
    updating,
    collectionReady,
    args,
  } = filter;
  const matching =
    text?.matching ??
    `SELECT l.literature_id,${status} AS status,${materialLevel} AS material_level ${from} ${where}`;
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
          ${MATERIAL_LEVEL_COUNT_COLUMNS_SQL},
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
  return {
    ...formatLibraryCountsRow(
      row,
      countReadFlags(state, updating),
      scope,
      fullTextCountsFromRow({
        total: row.papers,
        obtained: row.obtained,
        exhausted: row.exhausted,
      }),
    ),
    ...found?.flags,
    ...(routes ? { match_in_counts: matchCounts(routes) } : {}),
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
  filter?: Pick<Filter, "from" | "where" | "args" | "updating"> & {
    readonly found?: TextMatches | undefined;
  },
  at = Date.now(),
  allowDeleted = true,
): LibrarySearchTotal {
  const state = storedLibraryState(db);
  const scope = ftsQuery === null ? globalLibraryCountScope(query) : null;
  const matches =
    filter ??
    queryFilter(db, query, ftsQuery, {
      recentCutoff: recentCutoffAt(at),
      allowDeleted,
    });
  const flags = {
    ...countReadFlags(state, matches.updating),
    ...matches.found?.flags,
  };
  const levelTotal = state.countsReady()
    ? materialLevelScopeTotal(query, ftsQuery, (s) => scopeTotals(db, s))
    : null;
  if (levelTotal !== null) return { total_count: levelTotal, ...flags };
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
type Page = LibrarySearchTotal & {
  readonly rows: PageRow[];
  readonly tag_backfill_pending?: number;
  readonly ranking_id?: string;
  readonly relevance_scored_count?: number;
  readonly search_window?: LibrarySearchWindow;
  readonly unjudged?: readonly PassageOnlyPaper[];
};

function searchWindowRows(
  db: DatabaseSync,
  filter: Filter,
  request: LibraryPageQuery,
  cap: number,
) {
  const { after, ftsQuery, windowStart: beforeRowid, sort } = request;
  const previous = after?.search_window;
  if (previous && "side" in previous) return invalidWindow();
  if (beforeRowid !== undefined && typeof beforeRowid !== "string")
    return invalidWindow();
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

function tagBackfillField(
  db: DatabaseSync,
  filter: Pick<Filter, "tagIds">,
  query: LibraryQuery,
) {
  return filter.tagIds.length
    ? {
        tag_backfill_pending: tagBackfillPending(
          db,
          filter.tagIds,
          query.tags!.mode,
        ),
      }
    : {};
}

type TextPageExtra = {
  readonly countStatuses?: boolean;
  readonly allowDeleted?: boolean;
  readonly extraPredicate?: ExtraSqlPredicate;
};

/**
 * One page of a `match_in` search beyond the bibliography, one row per paper.
 * A selection of the first few takes the papers it can use (`extraPredicate`)
 * in the order the list shows them.
 */
function textMatchPage(
  db: DatabaseSync,
  request: LibraryPageQuery,
  cache?: LibraryRelevanceCache,
  { extraPredicate, ...extra }: TextPageExtra = {},
): Page {
  const { query, after, limit, rankingKey, judged } = request;
  let { sort } = request;
  if (request.windowStart !== undefined || after?.search_window)
    invalidWindow();
  const options: MatchOptions = {
    allowDeleted: true,
    ...extra,
    recentCutoff: recentCutoffAt(Date.now()),
    limits: cache ?? defaultWindowLimits,
  };
  let rankingId = judged?.ranking_id ?? after?.ranking_id;
  let ranking =
    rankingId && rankingKey ? cache?.get(rankingId, rankingKey) : undefined;
  let found: TextMatches = { rows: [], flags: ranking?.flags ?? {} };
  let usable: ReadonlySet<unknown> | undefined;
  let total = after?.total ?? ranking?.counted;
  if (!ranking || !total) {
    const routes = libraryTextRoutes(db, query, request.ftsQuery!, options);
    found = fuseRoutes(routes, query.match_in!);
    if (extraPredicate) {
      const { from, where, args } = queryFilter(db, query, null, {
        ...options,
        found,
        extraPredicate,
      });
      usable = new Set(
        db
          .prepare(`SELECT l.literature_id AS id ${from} ${where}`)
          .all(...args)
          .map(({ id }) => id),
      );
    }
    total ??= countFromSample(usable?.size ?? found.rows.length);
    if (
      sort !== "relevance" &&
      (found.flags.scan_incomplete || total.count_truncated)
    ) {
      if (request.relevanceForLargeScope && !after) sort = "relevance";
      else sortScopeLimit();
    }
    if (sort === "relevance" && !ranking) {
      ranking = { ...matchRanking(routes, found), counted: total };
      rankingId = rankingKey && cache?.put(rankingKey, ranking);
    }
  }
  const filter = queryFilter(db, query, null, { ...options, found });
  const summary = {
    ...total,
    ...countReadFlags(storedLibraryState(db), filter.updating),
    ...tagBackfillField(db, filter, query),
    ...found.flags,
  };
  if (!ranking)
    return {
      ...summary,
      rows: materializedTextRows(
        db,
        sort,
        after,
        limit,
        {
          sql: "SELECT value AS literature_id FROM json_each(?)",
          args: [
            JSON.stringify(
              usable ? [...usable] : found.rows.map((row) => row.literature_id),
            ),
          ],
        },
        filter.pagingReady,
        filter.membersReady,
        query,
      ),
    };
  if (judged) applyJudged(ranking, judged.papers);
  const page = { ...summary, ...(rankingId ? { ranking_id: rankingId } : {}) };
  const ranked = usable
    ? [...ranking.rows, ...found.rows.slice(ranking.rows.length)].filter(
        (row) => usable.has(row.literature_id),
      )
    : ranking.rows;
  const shown = relevancePage(
    db,
    ranked,
    after,
    limit,
    true,
    query.deleted === true,
  );
  if (judged) {
    // Every row down to the end of this page must have its final place. What
    // is not kept is judged at once, not page by page.
    const last = rankingId && shown[limit - 1]?.literature_id;
    const end = ranking.rows.findIndex((row) => row.literature_id === last);
    const unjudged = ranking.rows
      .slice(0, end < 0 ? undefined : end + 1)
      .flatMap((row) => ranking.unjudged!.get(row.literature_id) ?? []);
    if (unjudged.length) return { ...page, rows: [], unjudged };
  }
  return { ...page, rows: shown };
}

function textLibraryPage(
  db: DatabaseSync,
  request: LibraryPageQuery,
  cache?: LibraryRelevanceCache,
  extra?: TextPageExtra,
): Page {
  if (searchesFullText(request.query))
    return textMatchPage(db, request, cache, extra);
  const { query, ftsQuery, after, limit, rankingKey, windowStart } = request;
  let { sort } = request;
  const cutoff = recentCutoffAt(Date.now());
  const scope = textScope(
    db,
    query,
    ftsQuery!,
    cutoff,
    extra?.countStatuses ?? false,
    extra?.allowDeleted ?? true,
    extra?.extraPredicate,
  );
  const { filter } = scope;
  const limits = cache ?? defaultWindowLimits;
  const flags = countReadFlags(storedLibraryState(db), filter.updating);
  const tags = tagBackfillField(db, filter, query);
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
    const memberTime =
      window && "side" in window && isWorksetTimeSort(query, sort);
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
    rows: materializedTextRows(
      db,
      sort,
      after,
      limit,
      matches!,
      filter.pagingReady,
      filter.membersReady,
      query,
    ),
  };
}

function materializedTextRows(
  db: DatabaseSync,
  sort: LibraryEffectiveSort,
  after: Position | null,
  limit: number,
  matches: Sql,
  pagingReady: boolean,
  membersReady: boolean,
  query: LibraryQuery,
): PageRow[] {
  return materializedPage(
    db,
    sort,
    after,
    limit,
    {
      from: `FROM (${matches.sql}) matched CROSS JOIN literatures l ON l.literature_id=matched.literature_id CROSS JOIN literature_metadata m ON m.literature_id=l.literature_id`,
      where: "",
      args: matches.args,
      pagingReady,
      membersReady,
    },
    "NULL",
    query,
    query.deleted === true,
  );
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

function worksetPage(
  db: DatabaseSync,
  filter: Filter,
  after: Position | null,
  limit: number,
) {
  const scans = canonicalWorksetScopePredicates(
    "om",
    filter.workset!.kind,
    filter.workset!.ids,
  );
  let page: PageRow[] = [];
  for (const s of scans) {
    const rows = indexPage(
      db,
      filter.memberFrom,
      `${filter.memberWhere} AND ${s.where}`,
      [...filter.memberArgs, ...s.args],
      "om.added_at",
      "om.literature_id",
      after,
      limit,
    );
    if (scans.length === 1) return rows;
    page = mergeWorksetRows(page, rows, limit);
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
    `SELECT l.literature_id,NULL AS relevance,om.added_at AS sort_value
     ${filter.from} ${filter.where}
     ORDER BY om.added_at DESC,om.literature_id LIMIT ?`,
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

function indexedLibraryPage(
  db: DatabaseSync,
  q: LibraryQuery,
  sort: LibraryEffectiveSort,
  plainIntakeAdded: boolean,
  allowDeleted: boolean,
  filter: Filter,
  after: Position | null,
  limit: number,
): PageRow[] | undefined {
  const { orderedFrom, where, args, intakeSource } = filter;
  if (q.deleted && allowDeleted && sort === "deleted-desc")
    return indexPage(
      db,
      filter.from,
      where,
      args,
      "lt.deleted_at",
      "lt.literature_id",
      after,
      limit,
    );
  if (q.recently_opened || q.deleted) return undefined;
  if (sort === "added-desc" && filter.workset)
    return worksetPage(db, filter, after, limit);
  if ((sort === "intake-desc" || plainIntakeAdded) && !filter.workset) {
    if (filter.multiLevels)
      return mergeMaterialLevelPages(filter.multiLevels, where, limit, (w) =>
        indexPage(
          db,
          MATERIAL_LEVEL_BRANCH_FROM,
          w,
          args,
          "ls.intake_at",
          "ls.literature_id",
          after,
          limit,
        ),
      );
    return indexPage(
      db,
      orderedFrom,
      where,
      args,
      `${intakeSource}.intake_at`,
      `${intakeSource}.literature_id`,
      after,
      limit,
    );
  }
  if (
    (sort === "collected-desc" ||
      (sort === "added-desc" && !orderedWorkset(q))) &&
    q.collection_scope === "collected" &&
    filter.collectionReady &&
    filter.pagingReady &&
    !filter.workset
  ) {
    if (
      filter.allowedLevels &&
      storedLibraryState(db).countsReady() &&
      shouldUseSparseCollectedMaterialPath(
        filter.allowedLevels,
        scopeTotals(db, "all"),
        scopeTotals(db, "collected"),
        limit,
      )
    )
      return sparseCollectedMaterialPage(
        db,
        filter.allowedLevels,
        where,
        args,
        after,
        limit,
      );
    return indexPage(
      db,
      `FROM library_collection_times ct INDEXED BY library_collection_time_order CROSS JOIN literatures l ON l.literature_id=ct.literature_id CROSS JOIN literature_metadata m ON m.literature_id=l.literature_id ${filter.orderedState} ${filter.orderedCollection}`,
      where,
      args,
      "ct.collected_at",
      "ct.literature_id",
      after,
      limit,
    );
  }
  return undefined;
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
  const workset = orderedWorkset(q);
  const plainIntakeAdded =
    sort === "added-desc" && !workset && q.collection_scope !== "collected";
  const filter = queryFilter(db, q, ftsQuery, {
    intakeOrder:
      (sort === "intake-desc" || plainIntakeAdded) &&
      ftsQuery === null &&
      !q.deleted,
    allowDeleted,
  });
  const { tagIds, updating } = filter;
  const flags = countReadFlags(storedLibraryState(db), updating);
  const tags = tagIds.length
    ? { tag_backfill_pending: tagBackfillPending(db, tagIds, q.tags!.mode) }
    : {};
  if (
    !after &&
    !request.fullRelevance &&
    sort === "added-desc" &&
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
    const allowed = largeScopeAllowedSorts(q, Boolean(workset));
    if (allowed.has("relevance") && request.relevanceForLargeScope && !after)
      sort = "relevance";
    if (!allowed.has(sort)) sortScopeLimit();
  }
  const indexed =
    ftsQuery === null
      ? indexedLibraryPage(
          db,
          q,
          sort,
          plainIntakeAdded,
          allowDeleted,
          filter,
          after,
          limit,
        )
      : undefined;
  if (indexed) return { rows: indexed, ...summary };
  return {
    rows: materializedPage(
      db,
      sort,
      after,
      limit,
      filter,
      filter.relevance,
      q,
      allowDeleted,
    ),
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
    membersReady,
  }: Pick<Filter, "from" | "where" | "args" | "pagingReady" | "membersReady">,
  relevance: string,
  query: LibraryQuery,
  allowDeleted: boolean,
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
        `WITH matches AS MATERIALIZED (SELECT l.literature_id,${primaryDraftFactSql(metrics[0]!)} AS sort_value${second ? `,${primaryDraftFactSql(metrics[1]!)} AS sort_secondary` : ""},${relevance} AS relevance ${from} ${where}) SELECT literature_id,relevance,sort_value${second ? ",sort_secondary" : ""} FROM matches ${cursor} ORDER BY sort_value IS NULL,sort_value DESC,${second ? "sort_secondary DESC," : ""}literature_id ASC LIMIT ?`,
      )
      .all(...pageArgs, limit + 1);
    return rows;
  }
  const sortExpr = materializedSortExpr(
    sort,
    query,
    pagingReady,
    membersReady,
    allowDeleted,
    collectionTimeSql,
    relevance,
  );
  const pageArgs = [...sortExpr.args, ...args];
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
  // keeps bm25 in its FTS context and computes each sort key once.
  const rows = db
    .prepare(
      `WITH matches AS MATERIALIZED (SELECT l.literature_id, ${sortExpr.sql} AS sort_value, ${relevance} AS relevance ${from} ${where}) SELECT literature_id,relevance,sort_value FROM matches ${cursor} ORDER BY sort_value IS NULL, sort_value ${sort.endsWith("desc") ? "DESC" : "ASC"}, literature_id ASC LIMIT ?`,
    )
    .all(...pageArgs, limit + 1);
  return rows;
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
    ftsQuery && !exact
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
    queryFilter(db, query, ftsQuery, { recentCutoff, allowDeleted: true });
  const { from, where, args, updating } = filter;
  const matching = text?.matching ?? `SELECT l.literature_id ${from} ${where}`;
  const sample = exact
    ? `matches AS MATERIALIZED (${matching})`
    : `window AS MATERIALIZED (SELECT * FROM (${matching}) LIMIT ${LIBRARY_COUNT_LIMIT + 1}),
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
    ...filter.found?.flags,
    total,
    coverage: {
      tags: Number(result.tags_coverage),
      keywords: Number(result.keywords_coverage),
      subject_terms: Number(result.subjects_coverage),
    },
    tags: JSON.parse(String(result.tags_json)) as LibraryFacets["tags"],
    keywords: keywordTags(
      db,
      JSON.parse(String(result.keywords_json)) as Tags.FacetWord[],
    ),
    subject_terms: JSON.parse(
      String(result.subjects_json),
    ) as LibraryFacets["subject_terms"],
  };
}
import type { PdfSelectionRequest } from "../../literature/query.js";
const selectionSupport = createLibrarySelectionSupport({
  orderedWorkset,
  libraryFilter: queryFilter,
  textAggregation,
  textLibraryPage,
  indexedLibraryPage,
  materializedPage,
  largeScopeAllowedSorts,
  sortScopeLimit,
});
export function acquirePdfSelection(
  db: DatabaseSync,
  request: PdfSelectionRequest,
) {
  return runAcquirePdfSelection(db, selectionSupport, request);
}
export function parseDocumentSelection(
  db: DatabaseSync,
  request: PdfSelectionRequest,
  profile: string,
) {
  return runParseDocumentSelection(db, selectionSupport, request, profile);
}
