import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { parseLibraryCounts } from "@sciretriever/contracts";
import {
  createApplication,
  createQueryApplication,
} from "../src/bootstrap/application.js";
import { runCli } from "../src/cli/main.js";
import { inspectCatalogSchema } from "../src/storage/sqlite/catalog-schema.js";
import {
  LIBRARY_COUNT_COLUMNS,
  LIBRARY_MATERIAL_LEVELS_ADDITION,
  LIBRARY_SCALE_ADDITION,
} from "../src/storage/sqlite/schema.js";
import { factId } from "./draft-proofread-facts-fixture.js";
import { fourTierMaterialFixture } from "./library-material-levels-fixture.js";

function stripMaterialLevelsAddition(db: DatabaseSync) {
  const scaleTable = (name: string) =>
    LIBRARY_SCALE_ADDITION.manifest.find((sql) =>
      sql.startsWith(`CREATE TABLE ${name}(`),
    )!;
  const restore = (table: string, sql: string, cols: readonly string[]) => {
    const deps = db
      .prepare(
        "SELECT type,name,sql FROM sqlite_schema WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type,name",
      )
      .all(table) as { type: string; name: string; sql: string }[];
    for (const d of deps) db.exec(`DROP ${d.type.toUpperCase()} ${d.name}`);
    db.exec(
      `CREATE TEMP TABLE strip_tmp AS SELECT ${cols.join(",")} FROM main.${table}`,
    );
    db.exec(`DROP TABLE main.${table}`);
    db.exec(sql);
    db.exec(`INSERT INTO main.${table} SELECT * FROM temp.strip_tmp`);
    db.exec("DROP TABLE temp.strip_tmp");
    for (const d of deps) db.exec(d.sql);
  };
  db.exec("PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE");
  try {
    db.exec("DROP INDEX IF EXISTS library_literature_states_material");
    for (const table of [
      "document_defaults",
      "intake_withdrawn_objects",
      "literature_assets",
    ])
      for (const ev of ["insert", "update", "delete"])
        db.exec(`DROP TRIGGER IF EXISTS stored_state_${table}_${ev}`);
    restore(
      "library_literature_states",
      scaleTable("library_literature_states"),
      ["literature_id", "status", "missing_step", "generation", "intake_at"],
    );
    restore(
      "library_count_contributions",
      scaleTable("library_count_contributions"),
      ["meta_literature_id", "scope", ...LIBRARY_COUNT_COLUMNS],
    );
    restore("library_count_totals", scaleTable("library_count_totals"), [
      "scope",
      ...LIBRARY_COUNT_COLUMNS,
    ]);
    db.prepare("DELETE FROM catalog_schema_additions WHERE name=?").run(
      LIBRARY_MATERIAL_LEVELS_ADDITION.name,
    );
    db.exec("COMMIT");
  } catch (e) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw e;
  } finally {
    db.exec("PRAGMA foreign_keys=ON");
  }
}

it("tracks withdrawal and document_defaults transitions and backfills old catalogs via library-material-levels", async () => {
  const ctx = await fourTierMaterialFixture("Material Migration");
  let app = ctx.app;
  const {
    f,
    home,
    catalogPath,
    litNone,
    litOrig,
    litDraft,
    litProof,
    drain,
    readLevels,
  } = ctx;
  try {
    expect(readLevels().get(litProof)).toBe("proofread");
    expect((await app.library.counts({})).material_levels).toEqual({
      original: 4,
      text: 3,
      proofread: 1,
    });

    // 1. Primary PDF withdrawal drops proofread -> none and decrements totals; restore brings it back.
    const proofAssetLink = f.db
      .prepare(
        "SELECT literature_asset_id FROM literature_assets WHERE literature_id=? AND role='primary-pdf'",
      )
      .get(litProof) as { literature_asset_id: string };
    const withdrawBatchId = factId(99001);
    f.db
      .prepare(
        "INSERT INTO intake_batches(batch_id,kind,default_label,origin,created_at,state,result,confirmation,initiated_by,request_json) VALUES(?,'import','withdraw','cli','2026-12-20T00:00:00Z','finished','completed','batch','local:cli','{}')",
      )
      .run(withdrawBatchId);
    f.db
      .prepare(
        "INSERT INTO intake_withdrawn_objects(object_kind,object_id,batch_id,withdrawn_at) VALUES('literature-asset',?,?,'2026-12-20T01:00:00Z')",
      )
      .run(proofAssetLink.literature_asset_id, withdrawBatchId);
    drain();
    expect(readLevels().get(litProof)).toBe("none");
    expect((await app.library.counts({})).material_levels).toEqual({
      original: 3,
      text: 2,
      proofread: 0,
    });
    f.db
      .prepare(
        "DELETE FROM intake_withdrawn_objects WHERE object_kind='literature-asset' AND object_id=?",
      )
      .run(proofAssetLink.literature_asset_id);
    drain();
    expect(readLevels().get(litProof)).toBe("proofread");
    expect((await app.library.counts({})).material_levels).toEqual({
      original: 4,
      text: 3,
      proofread: 1,
    });

    // 2. document_defaults delete/insert triggers drop text -> original and restore original -> text.
    const draftDefault = f.db
      .prepare(
        "SELECT dd.document_id, dd.document_version_id, dd.revision FROM document_defaults dd JOIN document_versions d USING(document_version_id) WHERE d.literature_id=?",
      )
      .get(litDraft) as {
      document_id: string;
      document_version_id: string;
      revision: number;
    };
    f.db
      .prepare("DELETE FROM document_defaults WHERE document_id=?")
      .run(draftDefault.document_id);
    drain();
    expect(readLevels().get(litDraft)).toBe("original");
    expect((await app.library.counts({})).material_levels).toEqual({
      original: 4,
      text: 2,
      proofread: 1,
    });
    f.db
      .prepare(
        "INSERT INTO document_defaults(document_id,document_version_id,revision) VALUES(?,?,?)",
      )
      .run(
        draftDefault.document_id,
        draftDefault.document_version_id,
        draftDefault.revision + 1,
      );
    drain();
    expect(readLevels().get(litDraft)).toBe("text");
    expect((await app.library.counts({})).material_levels).toEqual({
      original: 4,
      text: 3,
      proofread: 1,
    });

    // 3. Old catalog migration: strip addition -> refused -> schema-apply -> generation+1 backfill.
    await app.close();
    const beforeGen = Number(
      (
        f.db
          .prepare(
            "SELECT generation FROM library_state_progress WHERE singleton=1",
          )
          .get() as { generation: number }
      ).generation,
    );
    stripMaterialLevelsAddition(f.db);
    await expect(inspectCatalogSchema(catalogPath)).rejects.toMatchObject({
      reason: "catalog-addition-required",
      addition: LIBRARY_MATERIAL_LEVELS_ADDITION.name,
    });
    const cliHome = await mkdtemp(join(tmpdir(), "sciretriever-172-cli-"));
    try {
      const applied = await runCli(
        [
          "storage",
          "schema-apply",
          "--catalog",
          catalogPath,
          "--addition",
          LIBRARY_MATERIAL_LEVELS_ADDITION.name,
        ],
        { home: cliHome, stdout: () => {}, stderr: () => {} },
      );
      expect(applied).toMatchObject({
        code: 0,
        value: {
          name: LIBRARY_MATERIAL_LEVELS_ADDITION.name,
          ddl_fingerprint: LIBRARY_MATERIAL_LEVELS_ADDITION.ddl_fingerprint,
        },
      });
    } finally {
      await rm(cliHome, { recursive: true, force: true });
    }
    await expect(inspectCatalogSchema(catalogPath)).resolves.toMatchObject({
      status: "ready",
    });
    const afterProgress = f.db
      .prepare(
        "SELECT generation, ready FROM library_state_progress WHERE singleton=1",
      )
      .get() as { generation: number; ready: number };
    expect(afterProgress.generation).toBe(beforeGen + 1);
    expect(afterProgress.ready).toBe(0);

    // During backfill (read-only query app, before background writes drain),
    // live reads still compute accurate material_levels with status_updating=true.
    const reader = await createQueryApplication(home);
    try {
      const liveCounts = parseLibraryCounts(await reader.query!.counts({}));
      expect(liveCounts.status_updating).toBe(true);
      expect(liveCounts.material_levels).toEqual({
        original: 4,
        text: 3,
        proofread: 1,
      });
    } finally {
      await reader.close();
    }

    // After draining backfill, persisted states & totals are complete and indexed.
    drain();
    app = await createApplication(home);
    const finalCounts = parseLibraryCounts(await app.library.counts({}));
    expect(finalCounts.status_updating).toBeUndefined();
    expect(finalCounts.material_levels).toEqual({
      original: 4,
      text: 3,
      proofread: 1,
    });
    expect(readLevels().get(litProof)).toBe("proofread");
    expect(readLevels().get(litDraft)).toBe("text");
    expect(readLevels().get(litOrig)).toBe("original");
    expect(readLevels().get(litNone)).toBe("none");
  } finally {
    await app.close();
    await f.close();
  }
});
