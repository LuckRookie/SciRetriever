import {
  resolveQueryMaterialLevels,
  UNIFIED_SEARCH_MAX_PASSAGES_PER_LITERATURE,
  UNIFIED_SEARCH_RRF_K,
  UNIFIED_SEARCH_STALE_RESULT_WEIGHT,
  type MaterialLevel,
  type UnifiedSearchGap,
  type UnifiedSearchScope,
} from "@sciretriever/contracts";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  visibleLiteratureSql,
  visibleObjectSql,
}: typeof import("./intake-visibility.js") = await import(
  new URL("./intake-visibility" + suffix, import.meta.url).href
);
const {
  historicalCollectionSql,
  storedLibraryState,
}: typeof import("./library-state.js") = await import(
  new URL("./library-state" + suffix, import.meta.url).href
);
const { orderedMembersReady }: typeof import("./library-paging-state.js") =
  await import(
    new URL("./library-paging-state" + suffix, import.meta.url).href
  );
const { resolveLibraryTagIds }: typeof import("./tag-engine.js") = await import(
  new URL("./tag-engine" + suffix, import.meta.url).href
);

const {
  retrievalDocumentFtsReady,
}: typeof import("./retrieval-document-fts-schema.js") = await import(
  new URL("./retrieval-document-fts-schema" + suffix, import.meta.url).href
);

/** What one branch adds to a hit it ranks at `rank` (from 1). */
export const rrfScore = (rank: number, stale = false): number =>
  (stale ? UNIFIED_SEARCH_STALE_RESULT_WEIGHT : 1) /
  (UNIFIED_SEARCH_RRF_K + rank);

/** The index passage hits are read from; null when there is none to read. */
export function passageIndex(
  db: DatabaseSync,
  gaps: UnifiedSearchGap[],
): { readonly generationId: string; readonly table: string } | null {
  const active = db
    .prepare(
      "SELECT g.generation_id, g.source_revision, g.status FROM retrieval_active_generation a JOIN retrieval_generations g ON g.generation_id=a.generation_id WHERE a.singleton=1",
    )
    .get() as
    | { generation_id: string; source_revision: number; status: string }
    | undefined;
  if (!active || active.status !== "ready") {
    gaps.push({ code: "passage-index-unavailable", literature_id: null });
    return null;
  }
  const source = db
    .prepare("SELECT revision FROM retrieval_source_revision WHERE singleton=1")
    .get() as { revision?: number } | undefined;
  if (active.source_revision < Number(source?.revision ?? 0))
    gaps.push({ code: "passage-index-stale", literature_id: null });
  const ready = retrievalDocumentFtsReady(db, active.generation_id);
  if (!ready) gaps.push({ code: "passage-index-partial", literature_id: null });
  return {
    generationId: active.generation_id,
    table: ready ? "retrieval_document_fts" : "retrieval_fts",
  };
}

/** Without documents there is nothing a missing index could tell. */
export const hasDocuments = (db: DatabaseSync) =>
  !!db.prepare("SELECT 1 FROM document_defaults LIMIT 1").get();

/** Only body text makes a passage hit, not the title of its section. */
export const passageMatch = (ftsQuery: string) =>
  ftsQuery && `body : (${ftsQuery})`;
export const passageScoreSql = (table: string) => `bm25(${table}, 4.0, 1.0)`;

/**
 * Whether a unit is only a heading, which is no passage hit either. `e` names
 * its retrieval_entries row, `text` its row in the FTS content table (c0 the
 * section's title, c1 the unit's own words). A titled section opens with its
 * heading, so its first unit is one also when markup makes it shorter than the
 * title or it is a translation; only the `s-` sections of the archive builders
 * open with content. The paper's own title may stand in no titled section. The
 * byte limits only spare longer units the lookups: headings stay below them.
 */
export const headingUnitSql = (e: string, text: string) => `(
  ${text}.c1=${text}.c0
  OR (${text}.c0<>'' AND CASE WHEN ${e}.translation_sha256 IS NULL
      THEN length(${text}.c1)<length(${text}.c0)
      ELSE ${e}.unit_end_utf8-${e}.unit_start_utf8<2*length(${text}.c0)+64 END
    AND ${e}.section_id NOT LIKE 's-%' AND ${e}.section_id IS NOT (
      SELECT before.section_id FROM retrieval_entries before INDEXED BY retrieval_entries_version
      WHERE before.generation_id=${e}.generation_id AND before.document_version_id=${e}.document_version_id
        AND before.unit_ordinal<${e}.unit_ordinal
      ORDER BY before.unit_ordinal DESC LIMIT 1))
  OR (${e}.unit_end_utf8-${e}.unit_start_utf8<512 AND EXISTS(
    SELECT 1 FROM literature_search_fts_content paper
    WHERE paper.c0=${e}.literature_id AND paper.c1=${text}.c1))
)`;

export const UNIFIED_SMALL_WORKSET_LIMIT = 8_000;

export interface UnifiedScopePredicate {
  readonly sql: string;
  readonly args: readonly SQLInputValue[];
  readonly collectionReady: boolean;
}

export interface UnifiedSmallWorkset {
  readonly ids: readonly string[];
  readonly truncated: boolean;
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

function appendStateAndMetaPredicates(
  scope: UnifiedSearchScope,
  state: { readonly indexed: boolean; readonly generation: number },
  idExpr: string,
  add: (sql: string, ...values: SQLInputValue[]) => void,
) {
  const allowedLevels = resolveQueryMaterialLevels({
    min_material_level: scope.min_material_level,
    has_primary_pdf: scope.has_primary_pdf,
    text_levels: scope.text_levels,
  });
  if (allowedLevels !== null && !allowedLevels.length) {
    add("0");
  } else if (allowedLevels !== null || scope.statuses.length > 0) {
    const stateTerms: string[] = [];
    const stateArgs: SQLInputValue[] = [];
    if (allowedLevels !== null) {
      const levelList = allowedLevels.map(levelLiteral).join(",");
      if (state.indexed) stateTerms.push(`ls.material_level IN (${levelList})`);
      else
        add(
          `COALESCE((SELECT CASE WHEN ls.generation=${state.generation} AND NOT EXISTS(SELECT 1 FROM library_state_dirty sd WHERE sd.literature_id=${idExpr}) THEN ls.material_level ELSE sr_derive_material_level(${idExpr}) END FROM library_literature_states ls WHERE ls.literature_id=${idExpr}), sr_derive_material_level(${idExpr})) IN (${levelList})`,
        );
    }
    if (scope.statuses.length > 0) {
      if (state.indexed) {
        if (scope.statuses.length === 1) {
          stateTerms.push("ls.status=?");
          stateArgs.push(scope.statuses[0]!);
        } else {
          stateTerms.push("ls.status IN (SELECT value FROM json_each(?))");
          stateArgs.push(JSON.stringify(scope.statuses));
        }
      } else {
        add(
          `COALESCE((SELECT CASE WHEN ls.generation=${state.generation} AND NOT EXISTS(SELECT 1 FROM library_state_dirty sd WHERE sd.literature_id=${idExpr}) THEN ls.status ELSE sr_derive_status(${idExpr}) END FROM library_literature_states ls WHERE ls.literature_id=${idExpr}), sr_derive_status(${idExpr})) IN (SELECT value FROM json_each(?))`,
          JSON.stringify(scope.statuses),
        );
      }
    }
    if (state.indexed && stateTerms.length)
      add(
        `EXISTS(SELECT 1 FROM library_literature_states ls WHERE ls.literature_id=${idExpr} AND ${stateTerms.join(" AND ")})`,
        ...stateArgs,
      );
  }

  const metaTerms: string[] = [];
  const metaArgs: SQLInputValue[] = [];
  if (scope.publication_year_from !== null) {
    metaTerms.push("m.publication_year>=?");
    metaArgs.push(scope.publication_year_from);
  }
  if (scope.publication_year_to !== null) {
    metaTerms.push("m.publication_year<=?");
    metaArgs.push(scope.publication_year_to);
  }
  const addMetaAny = (column: string, values: readonly string[]) => {
    if (values.length === 1) {
      metaTerms.push(`${column}=?`);
      metaArgs.push(values[0]!);
    } else if (values.length > 1) {
      metaTerms.push(`${column} IN (SELECT value FROM json_each(?))`);
      metaArgs.push(JSON.stringify(values));
    }
  };
  addMetaAny("m.language", scope.languages);
  addMetaAny("m.publication_form", scope.publication_forms);
  addMetaAny("m.article_kind", scope.article_kinds);
  if (metaTerms.length)
    add(
      `EXISTS(SELECT 1 FROM literature_metadata m WHERE m.literature_id=${idExpr} AND ${metaTerms.join(" AND ")})`,
      ...metaArgs,
    );
}

/**
 * Shared literature scope predicate builder used identically by all three
 * unified-search branches (`bibliography`, `passage`, and `result` via
 * `processor_result_literatures`). Every predicate hits a primary key or
 * covering index and never scans full tables.
 */
export function buildUnifiedScopePredicate(
  db: DatabaseSync,
  scope: UnifiedSearchScope,
  idExpr: string,
): UnifiedScopePredicate {
  const state = storedLibraryState(db).readPlan();
  const membersReady = orderedMembersReady(db);
  const terms: string[] = [visibleLiteratureSql(idExpr)];
  const args: SQLInputValue[] = [];
  const add = (sql: string, ...values: SQLInputValue[]) => {
    terms.push(sql);
    args.push(...values);
  };

  if (scope.collection_scope === "collected") {
    add(
      state.collectionReady
        ? `EXISTS(SELECT 1 FROM library_collected lc WHERE lc.literature_id=${idExpr})`
        : `(EXISTS(SELECT 1 FROM library_collected lc WHERE lc.literature_id=${idExpr}) OR ${historicalCollectionSql(idExpr)})`,
    );
  } else if (scope.collection_scope === "candidates") {
    add(
      `NOT EXISTS(SELECT 1 FROM library_collected lc WHERE lc.literature_id=${idExpr})${
        state.collectionReady
          ? ""
          : ` AND NOT ${historicalCollectionSql(idExpr)}`
      }`,
    );
  }

  if (scope.literature_ids.length === 1) {
    add(`${idExpr}=?`, scope.literature_ids[0]!);
  } else if (scope.literature_ids.length > 1) {
    add(
      `${idExpr} IN (SELECT value FROM json_each(?))`,
      JSON.stringify(scope.literature_ids),
    );
  }

  if (scope.folder) {
    if (membersReady) {
      add(
        `EXISTS(SELECT 1 FROM library_ordered_members om WHERE om.kind=? AND om.scope_id=? AND om.literature_id=${idExpr})`,
        scope.folder.include_descendants ? "folder-tree" : "folder",
        scope.folder.id,
      );
    } else {
      const folderIds = scope.folder.include_descendants
        ? "WITH RECURSIVE descendants(id) AS (SELECT folder_id FROM folders WHERE folder_id=? UNION SELECT f.folder_id FROM folders f JOIN descendants d ON f.parent_id=d.id) SELECT id FROM descendants"
        : "SELECT folder_id FROM folders WHERE folder_id=?";
      add(
        `EXISTS(SELECT 1 FROM folder_members fm WHERE fm.literature_id=${idExpr} AND ${visibleObjectSql("folder-member", "json_array(fm.folder_id,fm.literature_id)")} AND ${visibleObjectSql("folder", "fm.folder_id")} AND fm.folder_id IN (${folderIds}))`,
        scope.folder.id,
      );
    }
  }

  if (scope.tags?.ids.length) {
    const tagIds = resolveLibraryTagIds(db, scope.tags.ids);
    if (!tagIds.length) {
      add("0");
    } else {
      add(
        `EXISTS(SELECT 1 FROM literature_tag_items ti WHERE ti.literature_id=${idExpr} AND ti.tag_id IN (SELECT value FROM json_each(?))${
          scope.tags.mode === "primary" ? " AND ti.rank=1" : ""
        })`,
        JSON.stringify(tagIds),
      );
    }
  }

  appendStateAndMetaPredicates(scope, state, idExpr, add);

  return {
    sql: terms.join(" AND "),
    args,
    collectionReady: state.collectionReady,
  };
}

/**
 * Detect bounded small worksets (explicit `literature_ids`, small folders, or
 * small collected sets <= 8,000) so member-driven lookup avoids scanning a
 * million-row FTS posting list and never misses older-rowid members.
 */
export function resolveSmallWorkset(
  db: DatabaseSync,
  scope: UnifiedSearchScope,
): UnifiedSmallWorkset | null {
  const limit = UNIFIED_SMALL_WORKSET_LIMIT;
  if (scope.literature_ids.length > 0) {
    return { ids: scope.literature_ids, truncated: false };
  }
  if (scope.folder) {
    const membersReady = orderedMembersReady(db);
    const rows = membersReady
      ? (db
          .prepare(
            "SELECT literature_id FROM library_ordered_members WHERE kind=? AND scope_id=? LIMIT ?",
          )
          .all(
            scope.folder.include_descendants ? "folder-tree" : "folder",
            scope.folder.id,
            limit + 1,
          ) as { literature_id: string }[])
      : (db
          .prepare(
            `SELECT DISTINCT fm.literature_id
             FROM folder_members fm
             WHERE fm.folder_id IN (${
               scope.folder.include_descendants
                 ? "WITH RECURSIVE descendants(id) AS (SELECT folder_id FROM folders WHERE folder_id=? UNION SELECT f.folder_id FROM folders f JOIN descendants d ON f.parent_id=d.id) SELECT id FROM descendants"
                 : "SELECT folder_id FROM folders WHERE folder_id=?"
             })
               AND ${visibleObjectSql("folder-member", "json_array(fm.folder_id,fm.literature_id)")}
               AND ${visibleObjectSql("folder", "fm.folder_id")}
             LIMIT ?`,
          )
          .all(scope.folder.id, limit + 1) as { literature_id: string }[]);
    if (rows.length <= limit) {
      return { ids: rows.map((r) => r.literature_id), truncated: false };
    }
    return null;
  }
  if (
    scope.collection_scope === "collected" &&
    storedLibraryState(db).readPlan().collectionReady
  ) {
    const rows = db
      .prepare("SELECT literature_id FROM library_collected LIMIT ?")
      .all(limit + 1) as { literature_id: string }[];
    if (rows.length <= limit) {
      return { ids: rows.map((r) => r.literature_id), truncated: false };
    }
  }
  return null;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Hits kept per paper, so that body text can take the ranks of references. */
const PASSAGE_CANDIDATES_PER_LITERATURE = 10;

export interface PassageCandidate {
  readonly entry_id: number;
  readonly literature_id: string;
  readonly document_version_id: string;
  readonly unit_ordinal: number;
  readonly score: number;
  readonly translation_sha256: string | null;
  readonly translation_language: string | null;
}

export function dedupeAndCapPassages(
  rawRows: readonly PassageCandidate[],
  topN: number,
): {
  refs: PassageCandidate[];
  spare: (PassageCandidate & { readonly rank: number })[];
  total: number;
} {
  const deduped = new Map<string, PassageCandidate>();
  for (const row of rawRows) {
    const key = `${row.literature_id}\0${row.document_version_id}\0${row.unit_ordinal}`;
    const prev = deduped.get(key);
    if (!prev) {
      deduped.set(key, row);
      continue;
    }
    const prevTrans = Boolean(prev.translation_sha256);
    const curTrans = Boolean(row.translation_sha256);
    if (prevTrans !== curTrans) {
      const original = curTrans ? prev : row;
      deduped.set(key, { ...original, score: Math.min(prev.score, row.score) });
    } else if (
      row.score < prev.score ||
      (row.score === prev.score && row.entry_id < prev.entry_id)
    ) {
      deduped.set(key, row);
    }
  }
  const ordered = [...deduped.values()].sort(
    (a, b) =>
      a.score - b.score ||
      compareText(a.literature_id, b.literature_id) ||
      compareText(a.document_version_id, b.document_version_id) ||
      a.unit_ordinal - b.unit_ordinal,
  );
  const perPaper = new Map<string, number>();
  const refs: PassageCandidate[] = [];
  const spare: (PassageCandidate & { readonly rank: number })[] = [];
  for (const item of ordered) {
    const count = perPaper.get(item.literature_id) ?? 0;
    if (
      count < UNIFIED_SEARCH_MAX_PASSAGES_PER_LITERATURE &&
      refs.length < topN
    )
      refs.push(item);
    else if (count > 0 && count < PASSAGE_CANDIDATES_PER_LITERATURE)
      spare.push({ ...item, rank: refs.length + 1 });
    else continue;
    perPaper.set(item.literature_id, count + 1);
  }
  return { refs, spare, total: ordered.length };
}
