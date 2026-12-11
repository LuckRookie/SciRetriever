import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { createApplication } from "../src/bootstrap/application.js";
import { runCli } from "../src/cli/main.js";
import { readCatalogLayout } from "../src/storage/sqlite/catalog-identity.js";
import { catalogConfigFor } from "../src/storage/sqlite/catalog-layout.js";
import { inspectCatalogSchema } from "../src/storage/sqlite/catalog-schema.js";
import {
  readDocumentTranslation,
  readLatestDocumentAlignment,
  readLatestDocumentTranslation,
} from "../src/storage/sqlite/document-translation-engine.js";
import {
  ARCHIVE_ISSUES_ADDITION,
  DOCUMENT_ALIGNMENTS_ADDITION,
  DOCUMENT_LAYERS_ADDITION,
  DOCUMENT_TRANSLATIONS_ADDITION,
  INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION,
  JOB_SOURCE_STATISTICS_ADDITION,
  LIBRARY_SCALE_ADDITION,
  LIBRARY_TRASH_ADDITION,
  LITERATURE_ATTACHMENTS_ADDITION,
  READING_MARKS_CONTINUED_ADDITION,
  WEB_KEY_INTAKE_ADDITION,
} from "../src/storage/sqlite/schema.js";
import { archiveFixture } from "./archive-fixture.js";
import { withoutDocumentAlignments } from "./document-alignments-fixture.js";

it("upgrades a catalog without alignment columns by the plain document-alignments addition while old rows and old read paths stay working", async () => {
  const e = await archiveFixture({ offline: true });
  const catalogPath = join(e.home, "catalog.sqlite");
  let reopened: Awaited<ReturnType<typeof createApplication>> | null = null;
  try {
    await e.submit("before-addition");
    const main = (await e.app.archive.status(e.id)).parts.find(
      (p) => p.part === "main",
    )!;
    const beforeRow = await e.app.database.archive<{
      sha256: string;
      alignment_sha256: string | null;
      alignment_state: string | null;
      document_version_id: string;
      content_version: string;
      target_language: string;
    } | null>("translation", {
      document_version_id: main.document_version_id,
      content_version: main.content_version,
      target_language: "zh-Hans",
    });
    expect(beforeRow?.alignment_sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(beforeRow?.alignment_state).toBe("complete");

    await e.app.close();

    // Roll back to pre-document-alignments layout (columns absent).
    const previousConfig = catalogConfigFor([
      LIBRARY_SCALE_ADDITION,
      ARCHIVE_ISSUES_ADDITION,
      LIBRARY_TRASH_ADDITION,
      DOCUMENT_TRANSLATIONS_ADDITION,
      DOCUMENT_LAYERS_ADDITION,
      READING_MARKS_CONTINUED_ADDITION,
    ]);
    const db = new DatabaseSync(catalogPath);
    try {
      withoutDocumentAlignments(db);
      expect(readCatalogLayout(db, previousConfig)).toMatchObject({
        extra_objects: [],
        extra_columns: [],
      });
      // Old read paths on a pre-addition catalog work cleanly without throwing.
      const oldRead = readDocumentTranslation(db, {
        document_version_id: beforeRow!.document_version_id,
        content_version: beforeRow!.content_version,
        target_language: "zh-Hans",
      });
      expect(oldRead).toMatchObject({
        sha256: beforeRow!.sha256,
        alignment_sha256: null,
        alignment_state: null,
        alignment_reference: null,
        alignment_byte_size: null,
      });
      expect(
        readLatestDocumentTranslation(db, {
          literature_id: e.id,
          target_language: "zh-Hans",
        })?.sha256,
      ).toBe(beforeRow!.sha256);
      expect(
        readLatestDocumentAlignment(db, {
          literature_id: e.id,
          target_language: "zh-Hans",
        }),
      ).toBeNull();
    } finally {
      db.close();
    }

    // Start-up and schema-inspect refuse, naming document-alignments.
    await expect(inspectCatalogSchema(catalogPath)).rejects.toMatchObject({
      reason: "catalog-addition-required",
      addition: DOCUMENT_ALIGNMENTS_ADDITION.name,
    });
    await expect(
      createApplication(e.home, { indexRefreshIntervalMs: null }),
    ).rejects.toMatchObject({
      code: "catalog-addition-required",
      addition: DOCUMENT_ALIGNMENTS_ADDITION.name,
    });

    // Apply via CLI: plain additive change, no rebuild.
    expect(DOCUMENT_ALIGNMENTS_ADDITION.rebuilds).toEqual([]);
    const applied = await runCli(
      [
        "storage",
        "schema-apply",
        "--catalog",
        catalogPath,
        "--addition",
        DOCUMENT_ALIGNMENTS_ADDITION.name,
      ],
      { home: e.home, stdout: () => {}, stderr: () => {} },
    );
    expect(applied).toMatchObject({
      code: 0,
      value: {
        name: DOCUMENT_ALIGNMENTS_ADDITION.name,
        ddl_fingerprint: DOCUMENT_ALIGNMENTS_ADDITION.ddl_fingerprint,
      },
    });
    await expect(inspectCatalogSchema(catalogPath)).rejects.toMatchObject({
      reason: "catalog-addition-required",
      addition: WEB_KEY_INTAKE_ADDITION.name,
    });

    // Older releases still open the upgraded catalog cleanly (only nullable appended columns).
    const check = new DatabaseSync(catalogPath);
    try {
      expect(readCatalogLayout(check, previousConfig)).toMatchObject({
        extra_objects: [],
        extra_columns: [
          {
            table: "document_translations",
            name: "alignment_sha256",
            nullable: true,
            default_sql: null,
          },
          {
            table: "document_translations",
            name: "alignment_state",
            nullable: true,
            default_sql: null,
          },
        ],
      });
    } finally {
      check.close();
    }

    // Applying a second time is refused.
    const again = await runCli(
      [
        "storage",
        "schema-apply",
        "--catalog",
        catalogPath,
        "--addition",
        DOCUMENT_ALIGNMENTS_ADDITION.name,
      ],
      { home: e.home, stdout: () => {}, stderr: () => {} },
    );
    expect(again.code).not.toBe(0);

    // Apply later additions so the current release can reopen the catalog.
    for (const addition of [
      WEB_KEY_INTAKE_ADDITION,
      INTAKE_AUTO_CONFIRM_FOLDERS_ADDITION,
      LITERATURE_ATTACHMENTS_ADDITION,
      JOB_SOURCE_STATISTICS_ADDITION,
    ])
      expect(
        await runCli(
          [
            "storage",
            "schema-apply",
            "--catalog",
            catalogPath,
            "--addition",
            addition.name,
          ],
          { home: e.home, stdout: () => {}, stderr: () => {} },
        ),
      ).toMatchObject({ code: 0 });
    await expect(inspectCatalogSchema(catalogPath)).resolves.toMatchObject({
      status: "ready",
    });

    // Reopen: existing translation row reads cleanly with null alignment until aligned.
    reopened = await createApplication(e.home, {
      indexRefreshIntervalMs: null,
    });
    const described = await reopened.documentRead.describe({
      document_version_id: beforeRow!.document_version_id,
    });
    expect(described.translation).toMatchObject({
      target_language: "zh-Hans",
      state: "complete",
      aligned: 0,
    });
    const readTr = await reopened.documentRead.translation({
      document_version_id: beforeRow!.document_version_id,
      section_id: null,
      limit: 50,
      cursor: null,
    });
    expect(readTr.alignment_state).toBeNull();
    expect(readTr.units.every((u) => u.alignment === null)).toBe(true);
  } finally {
    await reopened?.close();
    await e.close();
  }
}, 30_000);
