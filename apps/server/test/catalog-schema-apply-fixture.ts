import { DatabaseSync } from "node:sqlite";
import { expect } from "vitest";
import { runCli } from "../src/cli/main.js";
import {
  catalogObjects,
  manifestWithAdditions,
  registerCatalogAddition,
} from "../src/storage/sqlite/catalog-ddl.js";
import {
  CatalogLayoutError,
  readCatalogLayout,
} from "../src/storage/sqlite/catalog-identity.js";
import { CURRENT_CATALOG_CONFIG } from "../src/storage/sqlite/catalog-layout.js";
import { inspectCatalogSchema } from "../src/storage/sqlite/catalog-schema.js";
import {
  EXECUTION_RUNTIME_SCHEMA_FINGERPRINT,
  EXECUTION_RUNTIME_SCHEMA_VERSION,
  EXECUTION_SCHEMA_FINGERPRINT,
  EXECUTION_SCHEMA_VERSION,
} from "../src/storage/sqlite/execution-schema.js";
import {
  CATALOG_ADDITIONS,
  CATALOG_BASE_SCHEMA,
  SCHEMA_FINGERPRINT,
  SCHEMA_VERSION,
} from "../src/storage/sqlite/schema.js";

/**
 * Test-owned ordered catalog addition names, intentionally independent of the
 * production `CATALOG_ADDITIONS` list so unexpected production reordering or
 * renames fail the incremental schema tests.
 */
const EXPECTED_CATALOG_ADDITION_ORDER = [
  "library-scale-04-07",
  "archive-unresolved-issues",
  "library-trash",
  "document-translations",
  "document-layers",
  "reading-marks-continued",
  "document-alignments",
  "web-key-intake",
  "intake-auto-confirm-folders",
  "literature-attachments",
  "job-source-statistics",
  "library-added-at-order",
  "processor-projection-dirty",
  "library-material-levels",
  "material-level-gating",
  "literature-version-links",
  "retrieval-document-fts",
  "pdf-page-text",
] as const;

type ExpectedCatalogAdditionName =
  (typeof EXPECTED_CATALOG_ADDITION_ORDER)[number];

/** Slice the test-owned addition order from `first` through the latest expected addition. */
export function expectedAdditionsFrom(
  first: ExpectedCatalogAdditionName,
): readonly ExpectedCatalogAdditionName[] {
  const index = EXPECTED_CATALOG_ADDITION_ORDER.indexOf(first);
  if (index < 0) throw new Error(`Unknown expected catalog addition: ${first}`);
  return EXPECTED_CATALOG_ADDITION_ORDER.slice(index);
}

/** Run the real `storage schema-apply` CLI command against `catalogPath`, capturing stderr. */
export async function runSchemaApplyCli(
  home: string,
  catalogPath: string,
  addition: string,
) {
  let stderr = "";
  const result = await runCli(
    [
      "storage",
      "schema-apply",
      "--catalog",
      catalogPath,
      "--addition",
      addition,
    ],
    {
      home,
      stdout: () => {},
      stderr: (chunk) => {
        stderr += chunk;
      },
    },
  );
  return { ...result, stderr };
}

/**
 * Drive the real CLI through an explicit expected addition sequence, asserting
 * before each step that `inspectCatalogSchema` reports that exact next missing
 * addition and after each step that the CLI exited 0 for that addition.
 */
export async function applyExpectedAdditionsInOrder(
  home: string,
  catalogPath: string,
  additions: readonly string[],
) {
  for (const name of additions) {
    await expect(inspectCatalogSchema(catalogPath)).rejects.toMatchObject({
      reason: "catalog-addition-required",
      addition: name,
    });
    const applied = await runSchemaApplyCli(home, catalogPath, name);
    expect(applied).toMatchObject({
      code: 0,
      value: { name },
    });
  }
}

/**
 * Initialize a catalog at `path` with every declared addition strictly before
 * `omittedAdditionName`, simulating an older catalog ready for that addition.
 */
export function initializeCatalogWithoutAddition(
  path: string,
  omittedAdditionName: string,
): void {
  const index = CATALOG_ADDITIONS.findIndex(
    (entry) => entry.name === omittedAdditionName,
  );
  if (index < 0)
    throw new Error(`Unknown catalog addition: ${omittedAdditionName}`);
  const previousAdditions = CATALOG_ADDITIONS.slice(0, index);
  const db = new DatabaseSync(path);
  try {
    db.exec("BEGIN IMMEDIATE");
    const manifest = manifestWithAdditions(
      CATALOG_BASE_SCHEMA,
      previousAdditions,
    );
    for (const sql of manifest) db.exec(sql);
    const createdAt = new Date().toISOString();
    db.prepare(
      "INSERT INTO schema_identity(singleton,product,schema_version,schema_fingerprint,created_at) VALUES(1,'sciretriever',?,?,?)",
    ).run(SCHEMA_VERSION, SCHEMA_FINGERPRINT, createdAt);
    db.prepare(
      "INSERT INTO execution_schema_identity(singleton,version,fingerprint) VALUES(1,?,?)",
    ).run(EXECUTION_SCHEMA_VERSION, EXECUTION_SCHEMA_FINGERPRINT);
    db.prepare(
      "INSERT INTO execution_runtime_schema_identity(singleton,version,fingerprint) VALUES(1,?,?)",
    ).run(
      EXECUTION_RUNTIME_SCHEMA_VERSION,
      EXECUTION_RUNTIME_SCHEMA_FINGERPRINT,
    );
    db.exec(
      "INSERT INTO retrieval_source_revision(singleton,revision) VALUES(1,0); INSERT INTO retrieval_change_state(singleton,processed_position,library_search_rule) VALUES(1,0,'cjk-char-v1'); INSERT INTO vocabulary_state(singleton,version,consolidated_version) VALUES(1,0,0)",
    );
    for (const addition of previousAdditions)
      registerCatalogAddition(db, addition, createdAt, true);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

/**
 * Snapshot existing SQLite schema objects at `catalogPath` and assert that
 * `readCatalogLayout` rejects the catalog as missing `additionName`.
 */
export function expectCatalogAdditionRequired(
  catalogPath: string,
  additionName: string,
): ReturnType<typeof catalogObjects> {
  const db = new DatabaseSync(catalogPath);
  try {
    const beforeObjects = catalogObjects(db);
    expect(() => readCatalogLayout(db, CURRENT_CATALOG_CONFIG)).toThrow(
      CatalogLayoutError,
    );
    try {
      readCatalogLayout(db, CURRENT_CATALOG_CONFIG);
    } catch (error) {
      expect((error as CatalogLayoutError).reason).toBe(
        "catalog-addition-required",
      );
      expect((error as CatalogLayoutError).addition).toBe(additionName);
    }
    return beforeObjects;
  } finally {
    db.close();
  }
}
