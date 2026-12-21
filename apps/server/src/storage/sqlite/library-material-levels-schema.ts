import type { DatabaseSync } from "node:sqlite";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const { defineCatalogAddition }: typeof import("./catalog-ddl.js") =
  await import(new URL("./catalog-ddl" + suffix, import.meta.url).href);

const {
  createMaterialLevelGatingAddition,
}: typeof import("./material-level-gating-schema.js") = await import(
  new URL("./material-level-gating-schema" + suffix, import.meta.url).href
);
export { createMaterialLevelGatingAddition };

export const LIBRARY_MATERIAL_LEVEL_COUNT_COLUMNS = [
  "level_original",
  "level_text",
  "level_proofread",
] as const;

export const LIBRARY_MATERIAL_LEVELS_ADDITION_NAME = "library-material-levels";

const MATERIAL_LEVEL_COLUMN = "material_level TEXT NOT NULL DEFAULT 'none'";
const MATERIAL_LEVEL_INDEX =
  "CREATE INDEX library_literature_states_material ON library_literature_states(material_level,intake_at DESC,literature_id)";
const COUNT_LEVEL_COLUMNS = LIBRARY_MATERIAL_LEVEL_COUNT_COLUMNS.map(
  (name) => `${name} INTEGER NOT NULL DEFAULT 0 CHECK(${name}>=0)`,
);

const changeEvents = ["INSERT", "UPDATE", "DELETE"] as const;
const queueStateOwners = (owners: string) =>
  `INSERT INTO library_state_dirty(literature_id) SELECT literature_id FROM (${owners}) WHERE literature_id IS NOT NULL ON CONFLICT(literature_id) DO UPDATE SET position=excluded.position;`;

function stateDirtyTriggers(
  table: string,
  owners: (row: "new" | "old") => string,
) {
  return changeEvents.map((event) => {
    const affected =
      event === "INSERT"
        ? owners("new")
        : event === "DELETE"
          ? owners("old")
          : `${owners("old")} UNION ${owners("new")}`;
    return `CREATE TRIGGER stored_state_${table}_${event.toLowerCase()} AFTER ${event} ON ${table} BEGIN ${queueStateOwners(affected)} END`;
  });
}

const MATERIAL_LEVEL_TRIGGERS = [
  ...stateDirtyTriggers(
    "document_defaults",
    (r) =>
      `SELECT literature_id FROM document_versions WHERE document_version_id=${r}.document_version_id`,
  ),
  ...stateDirtyTriggers(
    "intake_withdrawn_objects",
    (r) =>
      `SELECT a.literature_id FROM literature_assets a WHERE a.literature_asset_id=${r}.object_id AND a.role='primary-pdf' AND ${r}.object_kind='literature-asset'`,
  ),
  ...stateDirtyTriggers(
    "literature_assets",
    (r) => `SELECT ${r}.literature_id AS literature_id`,
  ),
] as const;

function appendColumns(
  sql: string,
  before: string,
  columns: readonly string[],
) {
  if (!sql.includes(before)) throw new Error("catalog column anchor missing");
  return sql.replace(
    before,
    `${columns.map((c) => `, ${c}`).join("")}${before}`,
  );
}

/**
 * Online pure-additive catalog addition for material levels (ADR 0086):
 * - adds `material_level` column + covering index on `library_literature_states`
 * - adds `level_original`, `level_text`, `level_proofread` columns to count tables
 * - adds built-in-only dirty triggers on `document_defaults`, `intake_withdrawn_objects`,
 *   and `literature_assets` so material-level transitions always queue `library_state_dirty`.
 */
export function createLibraryMaterialLevelsAddition(
  baseTable: (name: string) => string,
) {
  const statements = [
    `ALTER TABLE library_literature_states ADD COLUMN ${MATERIAL_LEVEL_COLUMN}`,
    MATERIAL_LEVEL_INDEX,
    ...COUNT_LEVEL_COLUMNS.map(
      (col) => `ALTER TABLE library_count_contributions ADD COLUMN ${col}`,
    ),
    ...COUNT_LEVEL_COLUMNS.map(
      (col) => `ALTER TABLE library_count_totals ADD COLUMN ${col}`,
    ),
    ...MATERIAL_LEVEL_TRIGGERS,
  ] as const;
  const manifest = [
    appendColumns(
      baseTable("library_literature_states"),
      ",FOREIGN KEY(literature_id)",
      [MATERIAL_LEVEL_COLUMN],
    ),
    MATERIAL_LEVEL_INDEX,
    appendColumns(
      baseTable("library_count_contributions"),
      ",PRIMARY KEY(meta_literature_id,scope)",
      COUNT_LEVEL_COLUMNS,
    ),
    appendColumns(
      baseTable("library_count_totals"),
      ") STRICT, WITHOUT ROWID",
      COUNT_LEVEL_COLUMNS,
    ),
    ...MATERIAL_LEVEL_TRIGGERS,
  ] as const;
  return defineCatalogAddition(
    LIBRARY_MATERIAL_LEVELS_ADDITION_NAME,
    statements,
    [],
    manifest,
  );
}

/**
 * Trigger an online background state+count backfill (`generation + 1`) on existing
 * non-empty catalogs when `library-material-levels` is applied.
 */
export function scheduleMaterialLevelsBackfillIfNeeded(db: DatabaseSync): void {
  db.prepare(
    "UPDATE library_state_progress SET generation=generation+1,after_id='',ready=0 WHERE singleton=1 AND EXISTS(SELECT 1 FROM literature_metadata)",
  ).run();
}
