import { expect } from "vitest";
import { runCli } from "../src/cli/main.js";
import { inspectCatalogSchema } from "../src/storage/sqlite/catalog-schema.js";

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
