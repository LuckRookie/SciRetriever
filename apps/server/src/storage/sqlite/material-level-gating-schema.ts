import type { DatabaseSync } from "node:sqlite";

const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const { defineCatalogAddition }: typeof import("./catalog-ddl.js") =
  await import(new URL("./catalog-ddl" + suffix, import.meta.url).href);

const MATERIAL_LEVEL_GATING_ADDITION_NAME = "material-level-gating";

const RESULT_INPUT_TEXT_LEVEL_COLUMN = "input_text_level TEXT";
const SNAPSHOT_MIN_MATERIAL_LEVEL_COLUMN =
  "min_material_level TEXT NOT NULL DEFAULT 'proofread'";
const ARCHIVE_RUN_LANE_COLUMN = "lane TEXT";

function appendColumn(sql: string, before: string, column: string) {
  if (!sql.includes(before)) throw new Error("catalog column anchor missing");
  return sql.replace(before, `, ${column}${before}`);
}

/**
 * Online pure-additive catalog addition for material-level gating and lane-2
 * delivery order (ADR 0086):
 * - adds nullable `input_text_level` to `processor_results` (no backfill:
 *   legacy rows remain NULL and derive their level on read so historical
 *   draft-based results are never mislabeled as `'proofread'`)
 * - adds `min_material_level` (default `'proofread'`) to `snapshots`
 * - adds nullable `lane` to `archive_runs` (`'lane1'` / `'lane2'`; NULL = lane 1)
 */
export function createMaterialLevelGatingAddition(
  baseTable: (name: string) => string,
) {
  const statements = [
    `ALTER TABLE processor_results ADD COLUMN ${RESULT_INPUT_TEXT_LEVEL_COLUMN}`,
    `ALTER TABLE snapshots ADD COLUMN ${SNAPSHOT_MIN_MATERIAL_LEVEL_COLUMN}`,
    `ALTER TABLE archive_runs ADD COLUMN ${ARCHIVE_RUN_LANE_COLUMN}`,
  ] as const;
  const manifest = [
    appendColumn(
      baseTable("processor_results"),
      ",UNIQUE(result_id,content_sha256)",
      RESULT_INPUT_TEXT_LEVEL_COLUMN,
    ),
    appendColumn(
      baseTable("snapshots"),
      ") STRICT",
      SNAPSHOT_MIN_MATERIAL_LEVEL_COLUMN,
    ),
    appendColumn(
      baseTable("archive_runs"),
      ",FOREIGN KEY(literature_id)",
      ARCHIVE_RUN_LANE_COLUMN,
    ),
  ] as const;
  return defineCatalogAddition(
    MATERIAL_LEVEL_GATING_ADDITION_NAME,
    statements,
    [],
    manifest,
  );
}

export function archiveRunLaneFlags(
  started: boolean,
  row: Record<string, unknown>,
) {
  const active =
    started &&
    row.run_state === "running" &&
    (!row.job_id || row.job_status === "running");
  return {
    running: active && row.run_lane !== "lane2",
    lane2_running: active && row.run_lane === "lane2",
  };
}

export function isArchiveLane2Running(db: DatabaseSync, id: string): boolean {
  return Boolean(
    db
      .prepare(
        "SELECT 1 FROM archive_runs r LEFT JOIN execution_jobs j ON j.job_id=r.job_id WHERE r.literature_id=? AND r.state='running' AND r.lane='lane2' AND (r.job_id IS NULL OR j.status='running')",
      )
      .get(id),
  );
}

export function writeArchiveRunBegin(
  db: DatabaseSync,
  r: Record<string, unknown>,
  current: {
    readonly running: boolean;
    readonly lane2_running?: boolean;
    readonly parts: readonly {
      readonly part: string;
      readonly asset_id: string;
    }[];
  },
  fail: (code: string) => never,
) {
  const main = current.parts.find((p) => p.part === "main");
  if (!main || main.asset_id !== r.asset_id) fail("archive-primary-stale");
  if (current.running || current.lane2_running) fail("archive-busy");
  const lane = r.lane === "lane2" ? "lane2" : "lane1";
  db.prepare(
    "INSERT INTO archive_runs(literature_id,asset_id,mode,run_id,job_id,state,started_at,finished_at,lane) VALUES(?,?,?,?,?,'running',?,NULL,?) ON CONFLICT(literature_id) DO UPDATE SET asset_id=excluded.asset_id,mode=excluded.mode,run_id=excluded.run_id,job_id=excluded.job_id,state='running',started_at=excluded.started_at,finished_at=NULL,lane=excluded.lane",
  ).run(
    String(r.literature_id),
    String(r.asset_id),
    String(r.mode),
    String(r.run_id),
    r.job_id as string | null,
    new Date().toISOString(),
    lane,
  );
  return current;
}
