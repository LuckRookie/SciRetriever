import {
  LIBRARY_COUNT_LIMIT,
  type AcquirePdfCounts,
  type AcquirePdfSelector,
  type LibrarySort,
  type ParseDocumentCounts,
} from "@sciretriever/contracts";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type {
  LibraryPageWindow,
  PassageOnlyPaper,
  ParseDocumentSelection,
  PdfSelection,
  PdfSelectionRequest,
  Position,
} from "../../literature/query.js";
import type {
  ExtraSqlPredicate,
  LibrarySelectionSupport,
  SelectionPageResult,
} from "./library-selection-support.js";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const { visibleLiteratureSql }: typeof import("./intake-visibility.js") =
  await import(new URL("./intake-visibility" + suffix, import.meta.url).href);
const {
  exhaustedPdfSql,
  hasPrimaryPdfSql,
  pdfAcquisitionEligibleSql,
  softwareLiteratureSql,
}: typeof import("../../literature/software-item.js") = await import(
  new URL("../../literature/software-item" + suffix, import.meta.url).href
);

const { requireIndex }: typeof import("./library-text-matches.js") =
  await import(
    new URL("./library-text-matches" + suffix, import.meta.url).href
  );

export const CURRENT_PARSE_SQL =
  "EXISTS(SELECT 1 FROM raw_parse_current c WHERE c.source_asset_id=a.asset_id AND c.source_sha256=a.sha256 AND c.profile=? AND c.raw_parse_id IS NOT NULL)";

/** A primary PDF (`a`) a selection has nothing left to do for: parsed, or translated too. */
interface ReadyDocument {
  readonly sql: string;
  readonly args: readonly string[];
}
/**
 * With a language, a paper is ready once its default text has the whole
 * translation (spec 9.11): one that is only parsed is still to be translated.
 * A proofread text of the old format, without an arrangement, cannot be.
 */
const readyDocument = (
  profile: string,
  language: string | undefined,
): ReadyDocument =>
  language === undefined
    ? { sql: CURRENT_PARSE_SQL, args: [profile] }
    : {
        sql: `EXISTS(SELECT 1 FROM document_versions d JOIN document_defaults dd ON dd.document_version_id=d.document_version_id LEFT JOIN document_translations t ON t.document_version_id=d.document_version_id AND t.target_language=? AND t.status IN ('complete','same-language') WHERE d.source_asset_id=a.asset_id AND d.source_sha256=a.sha256 AND (d.schema_version=2 AND NOT EXISTS(SELECT 1 FROM archive_steps s WHERE s.literature_id=la.literature_id AND s.asset_id=a.asset_id AND s.step='arrange') OR t.document_version_id IS NOT NULL AND d.schema_version=3 OR t.annotation_id=(SELECT s.annotation_id FROM structure_annotation_current s WHERE s.document_version_id=d.document_version_id)))`,
        args: [language],
      };

/** Maximum targets allowed for a single frozen selection task (matches execution_budgets.max_attempts). */
const MAX_SELECTION_TARGETS = 100_000;

function buildNextCursor(
  sort: LibrarySort,
  ftsQuery: string | null,
  fallbackOrder: SelectionPageResult["fallback_order"],
  row: Record<string, SQLOutputValue>,
  window?: LibraryPageWindow,
): Position {
  const literature_id = String(row.literature_id);
  if (fallbackOrder === "fts-rowid")
    return { value: String(row.sort_value), literature_id };
  if (fallbackOrder === "primary-key") return { value: null, literature_id };
  const wf = window && "limit" in window ? { search_window: window } : {};
  if (sort === "relevance") {
    if (ftsQuery === null) return { value: null, literature_id };
    if (row.relevance === null || row.relevance === undefined)
      return {
        value: null,
        workset_at:
          row.workset_at === null || row.workset_at === undefined
            ? null
            : String(row.workset_at),
        literature_id,
        ...wf,
      };
    return { value: Number(row.relevance), literature_id, ...wf };
  }
  const raw = row.sort_value;
  const value =
    raw === null || raw === undefined
      ? null
      : typeof raw === "number"
        ? raw
        : String(raw);
  const sec = row.sort_secondary;
  return {
    value,
    ...(sec !== undefined
      ? { secondary: sec === null ? null : Number(sec) }
      : {}),
    literature_id,
    ...wf,
  };
}

function sliceExplicitPage(
  items: PdfSelection["items"],
  request: PdfSelectionRequest,
): {
  readonly items: PdfSelection["items"];
  readonly next_cursor?: Position | null;
} {
  if (request.previewOnly) return { items: [] };
  if (request.pageSize === undefined) return { items };
  const start = request.after
    ? items.findIndex((i) => i.literature_id === request.after!.literature_id) +
      1
    : 0;
  const page = items.slice(start, start + request.pageSize);
  const hasMore = start + page.length < items.length;
  return {
    items: page,
    next_cursor:
      hasMore && page.length
        ? { value: null, literature_id: page.at(-1)!.literature_id }
        : null,
  };
}

function hydrateItems(
  db: DatabaseSync,
  ids: readonly string[],
): PdfSelection["items"] {
  if (!ids.length) return [];
  const rows = db
    .prepare(
      "SELECT literature_id, version_role FROM literatures WHERE literature_id IN (SELECT value FROM json_each(?))",
    )
    .all(JSON.stringify(ids));
  const roles = new Map(
    rows.map((r) => [String(r.literature_id), String(r.version_role)]),
  );
  return ids.map((id) => ({
    literature_id: id as PdfSelection["items"][number]["literature_id"],
    version_role: roles.get(
      id,
    )! as PdfSelection["items"][number]["version_role"],
  }));
}

function explicitSelection<TCounts>(
  db: DatabaseSync,
  ids: readonly string[],
  request: PdfSelectionRequest,
  ready: ReadyDocument | null,
): {
  readonly counts: TCounts;
  readonly items: PdfSelection["items"];
  readonly next_cursor?: Position | null;
} {
  const sql =
    ready === null
      ? `SELECT l.literature_id,l.version_role FROM literatures l WHERE ${visibleLiteratureSql("l.literature_id")} AND l.literature_id IN (SELECT value FROM json_each(?))`
      : `SELECT l.literature_id,l.version_role,a.asset_id AS asset_id,${ready.sql} AS parsed FROM literatures l LEFT JOIN literature_assets la ON la.literature_id=l.literature_id AND la.role='primary-pdf' LEFT JOIN assets a ON a.asset_id=la.asset_id WHERE ${visibleLiteratureSql("l.literature_id")} AND l.literature_id IN (SELECT value FROM json_each(?))`;
  const facts =
    ready === null
      ? db.prepare(sql).all(JSON.stringify(ids))
      : db.prepare(sql).all(...ready.args, JSON.stringify(ids));
  if (facts.length !== ids.length)
    throw Object.assign(new Error("literature not found"), {
      code: "literature-not-found",
    });
  const byId = new Map(facts.map((r) => [String(r.literature_id), r]));
  if (ready === null) {
    const counts: AcquirePdfCounts = {
      matched: ids.length,
      process: ids.length,
      skipped_has_pdf: 0,
      skipped_unavailable: 0,
      over_limit: 0,
    };
    const items = ids.map((id) => ({
      literature_id: id as PdfSelection["items"][number]["literature_id"],
      version_role: String(
        byId.get(id)!.version_role,
      ) as PdfSelection["items"][number]["version_role"],
    }));
    return {
      counts: counts as unknown as TCounts,
      ...sliceExplicitPage(items, request),
    };
  }
  let skipped_no_pdf = 0;
  let skipped_parsed = 0;
  const eligible: Array<PdfSelection["items"][number]> = [];
  for (const id of ids) {
    const row = byId.get(id)!;
    if (!row.asset_id) skipped_no_pdf++;
    else if (row.parsed) skipped_parsed++;
    else
      eligible.push({
        literature_id: id as PdfSelection["items"][number]["literature_id"],
        version_role: String(
          row.version_role,
        ) as PdfSelection["items"][number]["version_role"],
      });
  }
  const counts: ParseDocumentCounts = {
    matched: ids.length,
    process: eligible.length,
    skipped_no_pdf,
    skipped_parsed,
    over_limit: 0,
  };
  return {
    counts: counts as unknown as TCounts,
    ...sliceExplicitPage(eligible, request),
  };
}

function previewCounts(
  db: DatabaseSync,
  support: LibrarySelectionSupport,
  selector: Extract<AcquirePdfSelector, { kind: "query" }>,
  ftsQuery: string | null,
  ready: ReadyDocument | null,
): AcquirePdfCounts | ParseDocumentCounts {
  const isPdf = ready === null;
  const empty = isPdf
    ? {
        matched: 0,
        process: 0,
        skipped_has_pdf: 0,
        skipped_unavailable: 0,
        over_limit: 0,
      }
    : {
        matched: 0,
        process: 0,
        skipped_no_pdf: 0,
        skipped_parsed: 0,
        over_limit: 0,
      };
  const source = support.previewSource(
    db,
    selector.query,
    ftsQuery,
    selector.sort,
    isPdf,
  );
  if (!source) return empty;
  const hasPdf = hasPrimaryPdfSql("s.literature_id");
  const software = softwareLiteratureSql(
    "s.literature_id",
    "m.publication_form",
  );
  const exhausted = exhaustedPdfSql("s.literature_id", "s.status");
  const row = isPdf
    ? db
        .prepare(
          `WITH ${source.prefix}
           window AS MATERIALIZED (SELECT * FROM (${source.matching}) LIMIT ${LIBRARY_COUNT_LIMIT + 1}),
           sample AS (SELECT * FROM window LIMIT ${LIBRARY_COUNT_LIMIT})
           SELECT (SELECT count(*) FROM window) AS window_total, ${source.incomplete} AS incomplete,
             count(*) AS matched,
             coalesce(sum(${hasPdf}), 0) AS skip_a,
             coalesce(sum(NOT ${hasPdf} AND (${software} OR ${exhausted})), 0) AS skip_b
           FROM sample s LEFT JOIN literature_metadata m ON m.literature_id=s.literature_id`,
        )
        .get(...source.args)!
    : db
        .prepare(
          `WITH ${source.prefix}
           window AS MATERIALIZED (SELECT * FROM (${source.matching}) LIMIT ${LIBRARY_COUNT_LIMIT + 1}),
           sample AS (SELECT * FROM window LIMIT ${LIBRARY_COUNT_LIMIT})
           SELECT (SELECT count(*) FROM window) AS window_total, ${source.incomplete} AS incomplete,
             count(*) AS matched,
             coalesce(sum(a.asset_id IS NULL), 0) AS skip_a,
             coalesce(sum(a.asset_id IS NOT NULL AND ${ready.sql}), 0) AS skip_b
           FROM sample s
           LEFT JOIN literature_assets la ON la.literature_id=s.literature_id AND la.role='primary-pdf'
           LEFT JOIN assets a ON a.asset_id=la.asset_id`,
        )
        .get(...source.args, ...ready.args)!;
  const matched = Number(row.matched);
  const skipA = Number(row.skip_a);
  const skipB = Number(row.skip_b);
  const eligible = matched - skipA - skipB;
  const process =
    selector.limit === null ? eligible : Math.min(eligible, selector.limit);
  const over_limit = eligible - process;
  const flags = {
    ...(Number(row.window_total) > LIBRARY_COUNT_LIMIT
      ? { count_truncated: true as const }
      : {}),
    ...(Number(row.incomplete) === 1 ? { scan_incomplete: true as const } : {}),
    ...source.flags,
  };
  return isPdf
    ? {
        matched,
        process,
        skipped_has_pdf: skipA,
        skipped_unavailable: skipB,
        over_limit,
        ...flags,
      }
    : {
        matched,
        process,
        skipped_no_pdf: skipA,
        skipped_parsed: skipB,
        over_limit,
        ...flags,
      };
}

function alignCounts<T extends AcquirePdfCounts | ParseDocumentCounts>(
  counts: T,
  itemCount: number,
): T {
  if (itemCount <= counts.process) return counts;
  const extra = itemCount - counts.process;
  const over_limit = Math.max(0, counts.over_limit - extra);
  const skipped =
    "skipped_no_pdf" in counts
      ? counts.skipped_no_pdf + counts.skipped_parsed
      : counts.skipped_has_pdf + counts.skipped_unavailable;
  return {
    ...counts,
    matched: itemCount + skipped + over_limit,
    process: itemCount,
    over_limit,
  };
}

function eligibilityPredicate(ready: ReadyDocument | null): ExtraSqlPredicate {
  if (ready === null)
    return (statusExpr) => ({
      sql: pdfAcquisitionEligibleSql(
        "l.literature_id",
        "m.publication_form",
        statusExpr,
      ),
      args: [],
    });
  return () => ({
    sql: `EXISTS(SELECT 1 FROM literature_assets la JOIN assets a ON a.asset_id=la.asset_id WHERE la.literature_id=l.literature_id AND la.role='primary-pdf' AND NOT ${ready.sql})`,
    args: ready.args,
  });
}

function runQuerySelection<T extends AcquirePdfCounts | ParseDocumentCounts>(
  db: DatabaseSync,
  support: LibrarySelectionSupport,
  request: PdfSelectionRequest,
  ready: ReadyDocument | null,
): {
  readonly counts: T;
  readonly items: PdfSelection["items"];
  readonly next_cursor?: Position | null;
  readonly unjudged?: readonly PassageOnlyPaper[];
} {
  const { selector } = request;
  if (selector.kind === "literatures")
    return explicitSelection<T>(db, selector.literature_ids, request, ready);
  const isPdf = ready === null;
  const paged = request.pageSize !== undefined;
  const isContinuation = Boolean(request.after && paged);
  const extraPredicate = eligibilityPredicate(ready);
  const counts = (
    isContinuation
      ? isPdf
        ? {
            matched: 0,
            process: 0,
            skipped_has_pdf: 0,
            skipped_unavailable: 0,
            over_limit: 0,
          }
        : {
            matched: 0,
            process: 0,
            skipped_no_pdf: 0,
            skipped_parsed: 0,
            over_limit: 0,
          }
      : previewCounts(db, support, selector, request.ftsQuery, ready)
  ) as T;
  if (!isContinuation && selector.query.deleted !== true) {
    support.checkSortAllowed(db, {
      query: selector.query,
      sort: selector.sort,
      ftsQuery: request.ftsQuery,
      selectorLimit: selector.limit,
      needStatus: isPdf,
      extraPredicate,
      previewEligible: counts.process + counts.over_limit,
      previewTruncated: Boolean(counts.count_truncated),
      previewIncomplete: Boolean(counts.scan_incomplete),
    });
  }
  if (request.previewOnly) return { counts, items: [] };
  requireIndex(counts);
  if (
    selector.query.deleted === true ||
    (!isContinuation &&
      !counts.count_truncated &&
      !counts.scan_incomplete &&
      counts.process === 0)
  )
    return { counts, items: [], ...(paged ? { next_cursor: null } : {}) };
  if (
    paged &&
    !isContinuation &&
    selector.limit === null &&
    (counts.count_truncated || counts.scan_incomplete)
  ) {
    const eligible = support.countEligibleBounded(
      db,
      {
        query: selector.query,
        ftsQuery: request.ftsQuery,
        needStatus: isPdf,
        extraPredicate,
      },
      MAX_SELECTION_TARGETS,
    );
    if (eligible > MAX_SELECTION_TARGETS)
      throw Object.assign(new Error("execution selector is too large"), {
        code: "execution-selector-too-large",
      });
  }
  const wanted = paged
    ? request.pageSize!
    : selector.limit !== null
      ? Math.min(selector.limit, MAX_SELECTION_TARGETS)
      : MAX_SELECTION_TARGETS;
  if (wanted <= 0)
    return { counts, items: [], ...(paged ? { next_cursor: null } : {}) };
  const exhaustive = selector.limit === null;
  const page = support.eligiblePage(db, {
    query: selector.query,
    sort: selector.sort,
    ftsQuery: request.ftsQuery,
    after: request.after ?? null,
    limit: wanted,
    needStatus: isPdf,
    extraPredicate,
    exhaustive,
    judged: request.judged,
  });
  requireIndex(page);
  if (page.unjudged) return { counts, items: [], unjudged: page.unjudged };
  const hasMore = page.rows.length > wanted;
  const slice = page.rows.slice(0, wanted);
  const items = hydrateItems(
    db,
    slice.map((r) => String(r.literature_id)),
  );
  return {
    counts: paged ? counts : alignCounts(counts, items.length),
    items,
    ...(paged
      ? {
          next_cursor:
            hasMore && slice.length
              ? buildNextCursor(
                  selector.sort,
                  request.ftsQuery,
                  page.fallback_order,
                  slice.at(-1)!,
                  page.search_window,
                )
              : null,
        }
      : {}),
  };
}

export function runAcquirePdfSelection(
  db: DatabaseSync,
  support: LibrarySelectionSupport,
  request: PdfSelectionRequest,
): PdfSelection {
  return runQuerySelection<AcquirePdfCounts>(db, support, request, null);
}

export function runParseDocumentSelection(
  db: DatabaseSync,
  support: LibrarySelectionSupport,
  request: PdfSelectionRequest,
  profile: string,
): ParseDocumentSelection {
  return runQuerySelection<ParseDocumentCounts>(
    db,
    support,
    request,
    readyDocument(profile, request.translate),
  );
}
