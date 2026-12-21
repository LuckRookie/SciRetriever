import {
  globalLibraryCountScope,
  LIBRARY_COUNT_LIMIT,
  LIBRARY_MATERIAL_STATES,
  LITERATURE_STATUSES,
  resolveQueryMaterialLevels,
  type FullTextCounts,
  type LibraryCountFlags,
  type LibraryCounts,
  type LibraryQuery,
  type MaterialLevel,
} from "@sciretriever/contracts";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const { primaryDraftFactSql }: typeof import("./draft-facts.js") = await import(
  new URL("./draft-facts" + suffix, import.meta.url).href
);

type PageRow = Record<string, SQLOutputValue>;
type CountScope = NonNullable<ReturnType<typeof globalLibraryCountScope>>;

export interface MaterialLevelTotalsRow {
  readonly versions: number;
  readonly level_original: number;
  readonly level_text: number;
  readonly level_proofread: number;
}

export interface MultiLevelPlan {
  readonly levels: readonly MaterialLevel[];
  readonly predicate: string;
}

const VALID_LEVELS: ReadonlySet<MaterialLevel> = new Set([
  "none",
  "original",
  "text",
  "proofread",
]);

function levelLiteral(level: MaterialLevel): string {
  if (!VALID_LEVELS.has(level))
    throw new Error(`invalid material level: ${String(level)}`);
  return `'${level}'`;
}

export const MATERIAL_LEVEL_COUNT_COLUMNS_SQL =
  "coalesce(sum(matches.material_level IN ('original','text','proofread')),0) AS level_original,coalesce(sum(matches.material_level IN ('text','proofread')),0) AS level_text,coalesce(sum(matches.material_level='proofread'),0) AS level_proofread";

export const MATERIAL_LEVEL_BRANCH_FROM =
  "FROM library_literature_states ls INDEXED BY library_literature_states_material CROSS JOIN literatures l ON l.literature_id=ls.literature_id CROSS JOIN literature_metadata m ON m.literature_id=l.literature_id CROSS JOIN literature_intake li ON l.literature_id=li.literature_id";

export function materialLevelsFromRow(
  row: Record<string, unknown>,
): NonNullable<LibraryCounts["material_levels"]> {
  return {
    original: Number(row.level_original),
    text: Number(row.level_text),
    proofread: Number(row.level_proofread),
  };
}

export function buildMaterialLevelFilter(
  q: LibraryQuery,
  indexed: boolean,
  generation: number,
  countStatuses: boolean,
  intakeOrder: boolean,
  collectedJoin: boolean,
) {
  const allowed = resolveQueryMaterialLevels(q);
  const fallback = (
    column: "status" | "missing_step" | "material_level",
    fn: string,
  ) =>
    `CASE WHEN ls.generation=${generation} AND sd.literature_id IS NULL THEN ls.${column} ELSE ${fn}(l.literature_id) END`;
  const status = indexed ? "ls.status" : fallback("status", "sr_derive_status");
  const missing = indexed
    ? "ls.missing_step"
    : fallback("missing_step", "sr_derive_missing");
  const expr = indexed
    ? "ls.material_level"
    : fallback("material_level", "sr_derive_material_level");
  const statusNeeded =
    countStatuses ||
    !!q.statuses.length ||
    !!q.missing_steps.length ||
    q.needs_manual_pdf === true ||
    allowed !== null;
  const predicate =
    allowed === null
      ? null
      : !allowed.length
        ? "0"
        : allowed.length === 1
          ? `${expr} = ${levelLiteral(allowed[0]!)}`
          : `${expr} IN (${allowed.map(levelLiteral).join(",")})`;
  const stateOrder =
    indexed &&
    (q.statuses.length === 1
      ? "library_literature_states_status"
      : q.missing_steps.length === 1
        ? "library_literature_states_missing"
        : allowed?.length === 1
          ? "library_literature_states_material"
          : null);
  const multiLevels: MultiLevelPlan | null =
    intakeOrder &&
    indexed &&
    !collectedJoin &&
    !stateOrder &&
    allowed &&
    allowed.length > 1 &&
    predicate
      ? { levels: allowed, predicate }
      : null;
  return {
    statusNeeded,
    status,
    missing,
    expr,
    predicate,
    stateOrder,
    multiLevels,
    allowed: indexed ? allowed : null,
  };
}

export function formatLibraryCountsRow(
  row: Record<string, unknown>,
  flags: LibraryCountFlags,
  scope: CountScope | null,
  fullText: FullTextCounts,
): LibraryCounts {
  const total = Number(row.versions);
  return {
    ...flags,
    ...(row.truncated
      ? {
          count_truncated: true as const,
          material_counts: Object.fromEntries(
            LIBRARY_MATERIAL_STATES.map((s, i) => {
              const n = Number(row[`material_${i}`]);
              return [
                s,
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
    material_levels: materialLevelsFromRow(row),
    full_text: fullText,
  };
}

export function addDraftFactFilters(
  q: LibraryQuery,
  add: (sql: string, ...values: SQLInputValue[]) => void,
) {
  for (const [key, field] of [
    ["has_draft_differences", "differs_segments"],
    ["has_image_only_pages", "image_only_pages"],
    ["cited_by_results", "citing_results"],
    ["has_unfound_citations", "unfound_citations"],
  ] as const) {
    if (typeof q[key] === "boolean")
      add(`${primaryDraftFactSql(field)} ${q[key] ? ">" : "="} 0`);
  }
}

function countLevelsFromTotals(
  totals: MaterialLevelTotalsRow,
  allowed: readonly MaterialLevel[],
): number {
  const exact: Record<MaterialLevel, number> = {
    proofread: totals.level_proofread,
    text: totals.level_text - totals.level_proofread,
    original: totals.level_original - totals.level_text,
    none: totals.versions - totals.level_original,
  };
  let sum = 0;
  for (const level of allowed) sum += exact[level];
  return sum;
}

/**
 * Exact O(1) count from `library_count_totals` when only `collection_scope`
 * plus material-level / primary-pdf / text-level filters are active.
 */
export function materialLevelScopeTotal(
  query: LibraryQuery,
  ftsQuery: string | null,
  readTotals: (scope: CountScope) => MaterialLevelTotalsRow,
): number | null {
  if (ftsQuery !== null) return null;
  const scope = globalLibraryCountScope({
    ...query,
    min_material_level: null,
    has_primary_pdf: null,
    text_levels: [],
  });
  if (!scope) return null;
  const totals = readTotals(scope);
  const allowed = resolveQueryMaterialLevels(query);
  if (allowed === null) return totals.versions;
  return countLevelsFromTotals(totals, allowed);
}

/**
 * Choose the reverse-index material-level scan for `collected` + `added-desc` /
 * `collected-desc` when the target tier is bounded (`<= LIBRARY_COUNT_LIMIT`)
 * and scanning `library_literature_states_material` visits fewer rows than
 * scanning `library_collection_time_order`.
 */
export function shouldUseSparseCollectedMaterialPath(
  allowed: readonly MaterialLevel[],
  allTotals: MaterialLevelTotalsRow,
  collectedTotals: MaterialLevelTotalsRow,
  limit: number,
): boolean {
  if (!allowed.length) return true;
  const allCount = countLevelsFromTotals(allTotals, allowed);
  if (allCount > LIBRARY_COUNT_LIMIT) return false;
  const collectedCount = countLevelsFromTotals(collectedTotals, allowed);
  return (
    collectedCount === 0 ||
    allCount * collectedCount < collectedTotals.versions * (limit + 1)
  );
}

/**
 * Sparse collected page: drive from `library_literature_states_material`,
 * intersect with `library_collected` and `library_collection_times`, then sort
 * by `(collected_at DESC NULLS LAST, literature_id ASC)`. Produces identical
 * rows and cursor positions to `indexPage` on `library_collection_time_order`.
 */
export function sparseCollectedMaterialPage(
  db: DatabaseSync,
  allowed: readonly MaterialLevel[],
  where: string,
  args: readonly SQLInputValue[],
  after: {
    readonly literature_id: string;
    readonly value: string | number | null;
  } | null,
  limit: number,
): PageRow[] {
  if (!allowed.length) return [];
  const cursorArgs: SQLInputValue[] = [];
  let cursorSql = "";
  if (after) {
    if (after.value === null) {
      cursorSql = "AND ct.collected_at IS NULL AND l.literature_id > ?";
      cursorArgs.push(after.literature_id);
    } else {
      cursorSql =
        "AND (ct.collected_at IS NULL OR ct.collected_at < ? OR (ct.collected_at = ? AND l.literature_id > ?))";
      cursorArgs.push(after.value, after.value, after.literature_id);
    }
  }
  return db
    .prepare(
      `SELECT l.literature_id,NULL AS relevance,ct.collected_at AS sort_value
       FROM library_literature_states ls INDEXED BY library_literature_states_material
       CROSS JOIN library_collected lc ON lc.literature_id=ls.literature_id
       CROSS JOIN library_collection_times ct ON ct.literature_id=ls.literature_id
       CROSS JOIN literatures l ON l.literature_id=ls.literature_id
       CROSS JOIN literature_metadata m ON m.literature_id=l.literature_id
       ${where} ${cursorSql}
       ORDER BY ct.collected_at IS NULL,ct.collected_at DESC,l.literature_id ASC
       LIMIT ?`,
    )
    .all(...args, ...cursorArgs, limit + 1);
}

function compareIntakeRows(a: PageRow, b: PageRow): number {
  const av = a.sort_value === null ? null : String(a.sort_value);
  const bv = b.sort_value === null ? null : String(b.sort_value);
  if (av !== bv) {
    if (av === null) return 1;
    if (bv === null) return -1;
    return av > bv ? -1 : 1;
  }
  const aid = String(a.literature_id);
  const bid = String(b.literature_id);
  return aid < bid ? -1 : aid > bid ? 1 : 0;
}

/**
 * Merge 2-3 per-level index scans (`library_literature_states_material`) into
 * one `(intake_at DESC NULLS LAST, literature_id ASC)` page of `limit + 1` rows.
 */
export function mergeMaterialLevelPages(
  plan: MultiLevelPlan,
  where: string,
  limit: number,
  readBranch: (branchWhere: string) => PageRow[],
): PageRow[] {
  const merged: PageRow[] = [];
  for (const level of plan.levels) {
    const branchWhere = where.replace(
      plan.predicate,
      `ls.material_level = ${levelLiteral(level)}`,
    );
    for (const row of readBranch(branchWhere)) merged.push(row);
  }
  merged.sort(compareIntakeRows);
  return merged.slice(0, limit + 1);
}

export function libraryDocumentCoverageGaps(
  db: DatabaseSync,
  scopeSql: (column: string) => string,
): readonly {
  code: "material-missing" | "representation-missing";
  literature_id: null;
}[] {
  const missing = !!db
    .prepare(
      `SELECT 1 FROM literatures l WHERE ${scopeSql("l.literature_id")} AND NOT EXISTS(SELECT 1 FROM literature_assets p WHERE p.literature_id=l.literature_id AND p.role='primary-pdf') LIMIT 1`,
    )
    .get();
  const unrepresented = !!db
    .prepare(
      `SELECT 1 FROM literature_assets p WHERE ${scopeSql("p.literature_id")} AND p.role='primary-pdf' AND NOT EXISTS(SELECT 1 FROM document_versions v JOIN document_defaults d ON d.document_version_id=v.document_version_id WHERE v.literature_id=p.literature_id AND v.source_asset_id=p.asset_id) LIMIT 1`,
    )
    .get();
  return [
    ...(missing
      ? [{ code: "material-missing" as const, literature_id: null }]
      : []),
    ...(unrepresented
      ? [{ code: "representation-missing" as const, literature_id: null }]
      : []),
  ];
}
