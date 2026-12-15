import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { applyCatalogAddition } from "../src/storage/sqlite/catalog-additions.js";
import { catalogObjects } from "../src/storage/sqlite/catalog-ddl.js";
import { readCatalogLayout } from "../src/storage/sqlite/catalog-identity.js";
import {
  catalogConfigFor,
  CURRENT_CATALOG_CONFIG,
  initializeCurrentCatalog,
} from "../src/storage/sqlite/catalog-layout.js";
import {
  CATALOG_ADDITIONS,
  LIBRARY_STATE_INPUT_TABLES,
  LITERATURE_ATTACHMENTS_ADDITION,
} from "../src/storage/sqlite/schema.js";
import {
  expectCatalogAdditionRequired,
  initializeCatalogWithoutAddition,
} from "./catalog-schema-apply-fixture.js";

describe("literature-attachments catalog addition", () => {
  it("applies cleanly as an add-only addition with 3 tables, 9 indexes, no rebuilds, and no state input triggers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sciretriever-att-schema-"));
    const catalogPath = join(dir, "catalog.sqlite");
    try {
      initializeCatalogWithoutAddition(
        catalogPath,
        LITERATURE_ATTACHMENTS_ADDITION.name,
      );

      // Opening without the addition requires literature-attachments.
      const beforeObjects = expectCatalogAdditionRequired(
        catalogPath,
        "literature-attachments",
      );

      expect(LITERATURE_ATTACHMENTS_ADDITION.rebuilds).toEqual([]);
      expect(LITERATURE_ATTACHMENTS_ADDITION.backfill_steps).toEqual([]);

      // Apply the addition.
      const applied = await applyCatalogAddition(
        catalogPath,
        LITERATURE_ATTACHMENTS_ADDITION,
      );
      expect(applied.name).toBe("literature-attachments");
      expect(applied.ddl_fingerprint).toBe(
        LITERATURE_ATTACHMENTS_ADDITION.ddl_fingerprint,
      );

      // Re-applying reports already applied.
      await expect(
        applyCatalogAddition(catalogPath, LITERATURE_ATTACHMENTS_ADDITION),
      ).rejects.toMatchObject({ code: "catalog-schema-refused" });

      // Verify resulting catalog layout, new objects only, and FK integrity.
      const afterDb = new DatabaseSync(catalogPath);
      try {
        const layout = readCatalogLayout(
          afterDb,
          catalogConfigFor(
            CATALOG_ADDITIONS.slice(
              0,
              CATALOG_ADDITIONS.indexOf(LITERATURE_ATTACHMENTS_ADDITION) + 1,
            ),
          ),
        );
        expect(layout).not.toBeNull();
        expect(
          layout!.additions.some((a) => a.name === "literature-attachments"),
        ).toBe(true);

        const afterObjects = catalogObjects(afterDb);
        const added = [...afterObjects.keys()]
          .filter((key) => !beforeObjects.has(key))
          .sort();
        expect(added).toEqual([
          "index:literature_attachments_literature",
          "index:literature_attachments_removed",
          "index:literature_attachments_source",
          "index:literature_links_literature",
          "index:literature_links_removed",
          "index:literature_links_source",
          "index:literature_notes_literature",
          "index:literature_notes_removed",
          "index:literature_notes_source",
          "table:literature_attachments",
          "table:literature_links",
          "table:literature_notes",
        ]);

        // Existing tables and triggers remain byte-identical, except the 3 additive nullable columns on import_files.
        for (const [key, prior] of beforeObjects) {
          if (key === "table:import_files") {
            const cols = afterDb
              .prepare(
                "SELECT name, type, [notnull] FROM pragma_table_info('import_files') WHERE name IN ('file_use','media_type','attachment_source_ref') ORDER BY cid",
              )
              .all();
            expect(cols).toEqual([
              { name: "file_use", type: "TEXT", notnull: 0 },
              { name: "media_type", type: "TEXT", notnull: 0 },
              { name: "attachment_source_ref", type: "TEXT", notnull: 0 },
            ]);
          } else {
            expect(afterObjects.get(key)?.sql).toBe(prior.sql);
          }
        }
        expect(afterDb.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

        // None of the 3 new tables enter LIBRARY_STATE_INPUT_TABLES.
        const inputTables = new Set<string>(LIBRARY_STATE_INPUT_TABLES);
        expect(inputTables.has("literature_attachments")).toBe(false);
        expect(inputTables.has("literature_links")).toBe(false);
        expect(inputTables.has("literature_notes")).toBe(false);
      } finally {
        afterDb.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("is included on fresh initializeCurrentCatalog", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sciretriever-att-fresh-"));
    const catalogPath = join(dir, "catalog.sqlite");
    try {
      const db = new DatabaseSync(catalogPath);
      try {
        initializeCurrentCatalog(db);
        const layout = readCatalogLayout(db, CURRENT_CATALOG_CONFIG);
        expect(
          layout?.additions.some((a) => a.name === "literature-attachments"),
        ).toBe(true);
      } finally {
        db.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
