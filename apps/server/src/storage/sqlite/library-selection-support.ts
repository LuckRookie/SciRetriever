import {
  LIBRARY_COUNT_LIMIT,
  RELEVANCE_RESULT_LIMIT,
  searchesFullText,
  type LibraryQuery,
  type LibrarySort,
} from "@sciretriever/contracts";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import type {
  LibraryPageQuery,
  LibrarySearchWindow,
  PassageOnlyPaper,
  Position,
} from "../../literature/query.js";
import type { MatchFlags } from "./library-text-matches.js";

export type ExtraSqlPredicate = (statusExpr: string) => {
  readonly sql: string;
  readonly args: readonly SQLInputValue[];
};

export interface SelectionPreviewSource {
  readonly prefix: string;
  readonly matching: string;
  readonly args: readonly SQLInputValue[];
  readonly incomplete: string;
  readonly flags?: MatchFlags;
}

export interface SelectionPageResult {
  readonly rows: readonly Record<string, SQLOutputValue>[];
  readonly search_window?: LibrarySearchWindow;
  readonly unjudged?: readonly PassageOnlyPaper[];
  readonly match_index_unavailable?: true;
  readonly fallback_order?: "fts-rowid" | "primary-key";
}

interface FilterLike {
  readonly from: string;
  readonly joins: string;
  readonly criteria: string;
  readonly criteriaArgs: SQLInputValue[];
  readonly orderedFrom: string;
  readonly where: string;
  readonly args: SQLInputValue[];
  readonly singleScope: boolean;
  readonly workset: unknown;
  readonly orderedState: string;
  readonly orderedCollection: string;
  readonly status: string;
  readonly intakeSource: string;
  readonly collectionReady: boolean;
  readonly pagingReady: boolean;
  readonly membersReady: boolean;
}

export interface LibrarySelectionPrimitives<TFilter extends FilterLike> {
  readonly orderedWorkset: (
    q: LibraryQuery,
  ) => { readonly kind: string; readonly ids: readonly string[] } | undefined;
  readonly libraryFilter: (
    db: DatabaseSync,
    q: LibraryQuery,
    ftsQuery: string | null,
    options?: {
      intakeOrder?: boolean;
      countStatuses?: boolean;
      textScope?: boolean;
      allowDeleted?: boolean;
      extraPredicate?: ExtraSqlPredicate;
    },
  ) => TFilter;
  readonly textAggregation: (
    db: DatabaseSync,
    query: LibraryQuery,
    ftsQuery: string,
    cutoff: string,
    windowStart: undefined,
    countStatuses: boolean,
    limits: undefined,
    allowDeleted: boolean,
  ) => SelectionPreviewSource;
  readonly textLibraryPage: (
    db: DatabaseSync,
    request: {
      readonly query: LibraryQuery;
      readonly sort: LibrarySort;
      readonly after: Position | null;
      readonly limit: number;
      readonly ftsQuery: string | null;
      readonly judged?: NonNullable<LibraryPageQuery["judged"]>;
    },
    cache: undefined,
    extra: {
      readonly countStatuses: boolean;
      readonly allowDeleted: boolean;
      readonly extraPredicate: ExtraSqlPredicate;
    },
  ) => SelectionPageResult;
  readonly indexedLibraryPage: (
    db: DatabaseSync,
    q: LibraryQuery,
    sort: LibrarySort,
    plainIntakeAdded: boolean,
    allowDeleted: boolean,
    filter: TFilter,
    after: Position | null,
    limit: number,
  ) => Record<string, SQLOutputValue>[] | undefined;
  readonly materializedPage: (
    db: DatabaseSync,
    sort: LibrarySort,
    after: Position | null,
    limit: number,
    filter: TFilter,
    relevance: string,
    query: LibraryQuery,
    allowDeleted: boolean,
  ) => Record<string, SQLOutputValue>[];
  readonly largeScopeAllowedSorts: (
    query: LibraryQuery,
    hasWorkset: boolean,
  ) => ReadonlySet<string>;
  readonly sortScopeLimit: () => never;
}

export interface EligiblePageRequest {
  readonly query: LibraryQuery;
  readonly sort: LibrarySort;
  readonly ftsQuery: string | null;
  readonly after: Position | null;
  readonly limit: number;
  readonly needStatus: boolean;
  readonly extraPredicate: ExtraSqlPredicate;
  readonly exhaustive: boolean;
  readonly judged?: LibraryPageQuery["judged"] | undefined;
}

interface SortCheckRequest {
  readonly query: LibraryQuery;
  readonly sort: LibrarySort;
  readonly ftsQuery: string | null;
  readonly selectorLimit: number | null;
  readonly needStatus: boolean;
  readonly extraPredicate: ExtraSqlPredicate;
  readonly previewEligible: number;
  readonly previewTruncated: boolean;
  readonly previewIncomplete: boolean;
}

interface CountEligibleRequest {
  readonly query: LibraryQuery;
  readonly ftsQuery: string | null;
  readonly needStatus: boolean;
  readonly extraPredicate: ExtraSqlPredicate;
}

export interface LibrarySelectionSupport {
  previewSource(
    db: DatabaseSync,
    query: LibraryQuery,
    ftsQuery: string | null,
    sort: LibrarySort,
    needStatus: boolean,
  ): SelectionPreviewSource | null;
  checkSortAllowed(db: DatabaseSync, request: SortCheckRequest): void;
  countEligibleBounded(
    db: DatabaseSync,
    request: CountEligibleRequest,
    cap: number,
  ): number;
  eligiblePage(
    db: DatabaseSync,
    request: EligiblePageRequest,
  ): SelectionPageResult;
}

function exhaustiveFtsPage(
  db: DatabaseSync,
  ftsQuery: string,
  filter: FilterLike,
  after: Position | null,
  limit: number,
): SelectionPageResult {
  const hasAfter = after !== null && after.value !== null;
  const seek = hasAfter ? "AND literature_search_fts.rowid>?" : "";
  const afterArgs = hasAfter ? [BigInt(String(after.value))] : [];
  const rows = db
    .prepare(
      `SELECT literature_search_fts.rowid AS sort_value, l.literature_id, NULL AS relevance
       FROM literature_search_fts
       CROSS JOIN literatures l ON l.literature_id=literature_search_fts.literature_id
       CROSS ${filter.joins}
       WHERE literature_search_fts MATCH ? ${seek} AND ${filter.criteria}
       ORDER BY literature_search_fts.rowid ASC LIMIT ?`,
    )
    .all(ftsQuery, ...afterArgs, ...filter.criteriaArgs, limit + 1);
  return { rows };
}

function exhaustivePrimaryKeyPage(
  db: DatabaseSync,
  filter: FilterLike,
  after: Position | null,
  limit: number,
): SelectionPageResult {
  const seek = after ? "AND l.literature_id>?" : "";
  const rows = db
    .prepare(
      `SELECT l.literature_id, NULL AS relevance, NULL AS sort_value
       ${filter.from} ${filter.where} ${seek}
       ORDER BY l.literature_id ASC LIMIT ?`,
    )
    .all(...filter.args, ...(after ? [after.literature_id] : []), limit + 1);
  return { rows };
}

function countEligibleRows<TFilter extends FilterLike>(
  p: LibrarySelectionPrimitives<TFilter>,
  db: DatabaseSync,
  req: CountEligibleRequest,
  cap: number,
): number {
  if (
    req.ftsQuery !== null &&
    !req.query.recently_opened &&
    !searchesFullText(req.query)
  ) {
    const filter = p.libraryFilter(db, req.query, null, {
      countStatuses: req.needStatus,
      textScope: true,
      allowDeleted: false,
      extraPredicate: req.extraPredicate,
    });
    const row = db
      .prepare(
        `SELECT count(*) AS n FROM (
          SELECT 1 FROM literature_search_fts
          CROSS JOIN literatures l ON l.literature_id=literature_search_fts.literature_id
          CROSS ${filter.joins}
          WHERE literature_search_fts MATCH ? AND ${filter.criteria}
          LIMIT ?
        )`,
      )
      .get(req.ftsQuery, ...filter.criteriaArgs, cap + 1)!;
    return Number(row.n);
  }
  const filter = p.libraryFilter(db, req.query, req.ftsQuery, {
    countStatuses: req.needStatus,
    allowDeleted: false,
    extraPredicate: req.extraPredicate,
  });
  const row = db
    .prepare(
      `SELECT count(*) AS n FROM (SELECT 1 ${filter.from} ${filter.where} LIMIT ?)`,
    )
    .get(...filter.args, cap + 1)!;
  return Number(row.n);
}

function buildPreviewSource<TFilter extends FilterLike>(
  p: LibrarySelectionPrimitives<TFilter>,
  db: DatabaseSync,
  query: LibraryQuery,
  ftsQuery: string | null,
  sort: LibrarySort,
  needStatus: boolean,
): SelectionPreviewSource | null {
  if (query.deleted === true) return null;
  if (ftsQuery !== null)
    return p.textAggregation(
      db,
      query,
      ftsQuery,
      new Date(Date.now() - 30 * 86_400_000).toISOString(),
      undefined,
      needStatus,
      undefined,
      false,
    );
  const workset = p.orderedWorkset(query);
  const plainIntakeAdded =
    sort === "added-desc" && !workset && query.collection_scope !== "collected";
  const filter = p.libraryFilter(db, query, null, {
    intakeOrder:
      (sort === "intake-desc" || plainIntakeAdded) && !query.recently_opened,
    countStatuses: needStatus,
    allowDeleted: false,
  });
  const cols = `l.literature_id${needStatus ? `,${filter.status} AS status` : ""}`;
  let matching = `SELECT ${cols} ${filter.from} ${filter.where}`;
  if (!query.recently_opened) {
    if (sort === "added-desc" && filter.singleScope)
      matching = `SELECT ${cols} ${filter.from} ${filter.where} ORDER BY om.added_at DESC,om.literature_id ASC`;
    else if ((sort === "intake-desc" || plainIntakeAdded) && !filter.workset)
      matching = `SELECT ${cols} ${filter.orderedFrom} ${filter.where} ORDER BY ${filter.intakeSource}.intake_at DESC,${filter.intakeSource}.literature_id ASC`;
    else if (
      (sort === "collected-desc" || (sort === "added-desc" && !workset)) &&
      query.collection_scope === "collected" &&
      filter.collectionReady &&
      filter.pagingReady &&
      !filter.workset
    )
      matching = `SELECT ${cols} FROM library_collection_times ct INDEXED BY library_collection_time_order CROSS JOIN literatures l ON l.literature_id=ct.literature_id CROSS JOIN literature_metadata m ON m.literature_id=l.literature_id ${filter.orderedState} ${filter.orderedCollection} ${filter.where} ORDER BY ct.collected_at DESC,ct.literature_id ASC`;
    else if (sort === "relevance")
      matching = `SELECT ${cols} ${filter.from} ${filter.where} ORDER BY l.literature_id ASC`;
  }
  return { prefix: "", matching, args: filter.args, incomplete: "0" };
}

function checkSelectionSort<TFilter extends FilterLike>(
  p: LibrarySelectionPrimitives<TFilter>,
  db: DatabaseSync,
  req: SortCheckRequest,
): void {
  if (req.selectorLimit === null) return;
  if (req.ftsQuery !== null) {
    if (req.sort === "relevance") {
      if (req.selectorLimit <= RELEVANCE_RESULT_LIMIT) return;
      if (
        req.previewIncomplete ||
        req.previewEligible > RELEVANCE_RESULT_LIMIT ||
        (req.previewTruncated &&
          countEligibleRows(p, db, req, RELEVANCE_RESULT_LIMIT) >
            RELEVANCE_RESULT_LIMIT)
      )
        p.sortScopeLimit();
      return;
    }
    if (req.previewTruncated || req.previewIncomplete) {
      // Run the exact same bounded text-page sort guard used by freezing.
      p.textLibraryPage(
        db,
        {
          query: req.query,
          sort: req.sort,
          after: null,
          limit: 1,
          ftsQuery: req.ftsQuery,
        },
        undefined,
        {
          countStatuses: req.needStatus,
          allowDeleted: false,
          extraPredicate: req.extraPredicate,
        },
      );
    }
    return;
  }
  if (req.sort === "relevance" || !req.previewTruncated) return;
  const workset = p.orderedWorkset(req.query);
  if (p.largeScopeAllowedSorts(req.query, Boolean(workset)).has(req.sort))
    return;
  if (countEligibleRows(p, db, req, LIBRARY_COUNT_LIMIT) > LIBRARY_COUNT_LIMIT)
    p.sortScopeLimit();
}

function readEligiblePage<TFilter extends FilterLike>(
  p: LibrarySelectionPrimitives<TFilter>,
  db: DatabaseSync,
  req: EligiblePageRequest,
): SelectionPageResult {
  const {
    query: q,
    sort,
    ftsQuery,
    after,
    limit,
    needStatus,
    extraPredicate,
    exhaustive,
  } = req;
  if (ftsQuery !== null) {
    if (exhaustive && searchesFullText(q)) {
      const filter = p.libraryFilter(db, q, ftsQuery, {
        countStatuses: needStatus,
        allowDeleted: false,
        extraPredicate,
      });
      return {
        ...exhaustivePrimaryKeyPage(db, filter, after, limit),
        fallback_order: "primary-key",
      };
    }
    if (exhaustive && !q.recently_opened) {
      const filter = p.libraryFilter(db, q, null, {
        countStatuses: needStatus,
        textScope: true,
        allowDeleted: false,
        extraPredicate,
      });
      return {
        ...exhaustiveFtsPage(db, ftsQuery, filter, after, limit),
        fallback_order: "fts-rowid",
      };
    }
    const page = p.textLibraryPage(
      db,
      {
        query: q,
        sort,
        after,
        limit,
        ftsQuery,
        ...(req.judged ? { judged: req.judged } : {}),
      },
      undefined,
      { countStatuses: needStatus, allowDeleted: false, extraPredicate },
    );
    return {
      rows: page.rows,
      ...(page.unjudged ? { unjudged: page.unjudged } : {}),
      ...(page.match_index_unavailable
        ? { match_index_unavailable: true }
        : {}),
      ...(page.search_window ? { search_window: page.search_window } : {}),
    };
  }
  const workset = p.orderedWorkset(q);
  const plainIntakeAdded =
    sort === "added-desc" && !workset && q.collection_scope !== "collected";
  const filter = p.libraryFilter(db, q, null, {
    intakeOrder:
      (sort === "intake-desc" || plainIntakeAdded) && !q.recently_opened,
    countStatuses: needStatus,
    allowDeleted: false,
    extraPredicate,
  });
  if (sort === "relevance" && !q.recently_opened && !q.deleted)
    return {
      ...exhaustivePrimaryKeyPage(db, filter, after, limit),
      fallback_order: "primary-key",
    };
  const indexed = p.indexedLibraryPage(
    db,
    q,
    sort,
    plainIntakeAdded,
    false,
    filter,
    after,
    limit,
  );
  if (indexed) return { rows: indexed };
  if (exhaustive && !q.recently_opened && !q.deleted)
    return {
      ...exhaustivePrimaryKeyPage(db, filter, after, limit),
      fallback_order: "primary-key",
    };
  if (!after && !exhaustive) {
    const n = countEligibleRows(p, db, req, LIBRARY_COUNT_LIMIT);
    if (
      n > LIBRARY_COUNT_LIMIT &&
      !p.largeScopeAllowedSorts(q, Boolean(workset)).has(sort)
    )
      p.sortScopeLimit();
  }
  return {
    rows: p.materializedPage(db, sort, after, limit, filter, "NULL", q, false),
  };
}

export function createLibrarySelectionSupport<TFilter extends FilterLike>(
  p: LibrarySelectionPrimitives<TFilter>,
): LibrarySelectionSupport {
  return {
    previewSource: (db, query, ftsQuery, sort, needStatus) =>
      buildPreviewSource(p, db, query, ftsQuery, sort, needStatus),
    checkSortAllowed: (db, req) => checkSelectionSort(p, db, req),
    countEligibleBounded: (db, req, cap) => countEligibleRows(p, db, req, cap),
    eligiblePage: (db, req) => readEligiblePage(p, db, req),
  };
}
