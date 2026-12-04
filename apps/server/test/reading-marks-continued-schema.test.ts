import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  MARK_LOCATE_METHOD,
  parseLiterature,
  sha256,
  type ReadingMark,
} from "@sciretriever/contracts";
import { expect, it } from "vitest";
import { createApplication } from "../src/bootstrap/application.js";
import { runCli } from "../src/cli/main.js";
import { readCatalogLayout } from "../src/storage/sqlite/catalog-identity.js";
import { catalogConfigFor } from "../src/storage/sqlite/catalog-layout.js";
import { inspectCatalogSchema } from "../src/storage/sqlite/catalog-schema.js";
import {
  ARCHIVE_ISSUES_ADDITION,
  DOCUMENT_ALIGNMENTS_ADDITION,
  DOCUMENT_LAYERS_ADDITION,
  DOCUMENT_TRANSLATIONS_ADDITION,
  LIBRARY_SCALE_ADDITION,
  LIBRARY_TRASH_ADDITION,
  ORIGINAL_TEXT_BIBLIOGRAPHY_ADDITION,
  READING_MARKS_CONTINUED_ADDITION,
} from "../src/storage/sqlite/schema.js";
import {
  FIXTURE_LITERATURE,
  workbenchPdf,
} from "../src/workbench/synthetic-fixture.js";
import { withoutReadingMarksContinued } from "./reading-marks-continued-fixture.js";

it("upgrades a catalog without pdf_continued_json by the plain reading-marks-continued addition while keeping old rows unchanged", async () => {
  const home = await mkdtemp(
    join(tmpdir(), "sciretriever-marks-continued-schema-"),
  );
  const path = join(home, "catalog.sqlite");
  let app = await createApplication(home, { indexRefreshIntervalMs: null });
  try {
    const litId = FIXTURE_LITERATURE.literature_id;
    await app.database.putLiterature(parseLiterature(FIXTURE_LITERATURE));
    const pdf = workbenchPdf("10.5555/marks-continued-schema");
    await app.maintenance!.ingestPdf({ literature_id: litId, bytes: pdf });
    const digest = await sha256(pdf);
    const oldMark = await app.marks.manage({
      operation: "create",
      request: {
        literature_id: litId,
        kind: "highlight",
        color: "yellow",
        quote: "Existing single-page highlight before addition.",
        note: "old note #keep",
        pdf: { sha256: digest, page: 1, rects: [[10, 20, 120, 12]] },
      },
    });
    const oldPlaced = await app.marks.manage({
      operation: "place",
      request: {
        mark_id: oldMark.mark_id,
        target: {
          pdf: { sha256: digest, page: 1, rects: [[12, 22, 118, 12]] },
        },
        similarity: 0.95,
        method: MARK_LOCATE_METHOD,
      },
    });
    await app.close();

    const previousConfig = catalogConfigFor([
      LIBRARY_SCALE_ADDITION,
      ARCHIVE_ISSUES_ADDITION,
      LIBRARY_TRASH_ADDITION,
      DOCUMENT_TRANSLATIONS_ADDITION,
      DOCUMENT_LAYERS_ADDITION,
    ]);
    const db = new DatabaseSync(path);
    try {
      withoutReadingMarksContinued(db);
      expect(readCatalogLayout(db, previousConfig)).toMatchObject({
        extra_objects: [],
        extra_columns: [],
      });
    } finally {
      db.close();
    }

    // Start-up and schema-inspect refuse, naming the missing addition.
    await expect(inspectCatalogSchema(path)).rejects.toMatchObject({
      reason: "catalog-addition-required",
      addition: READING_MARKS_CONTINUED_ADDITION.name,
    });
    await expect(
      createApplication(home, { indexRefreshIntervalMs: null }),
    ).rejects.toMatchObject({
      code: "catalog-addition-required",
      addition: READING_MARKS_CONTINUED_ADDITION.name,
    });

    // Apply via CLI: plain addition, no table rebuild.
    expect(READING_MARKS_CONTINUED_ADDITION.rebuilds).toEqual([]);
    const applied = await runCli(
      [
        "storage",
        "schema-apply",
        "--catalog",
        path,
        "--addition",
        READING_MARKS_CONTINUED_ADDITION.name,
      ],
      { home, stdout: () => {}, stderr: () => {} },
    );
    expect(applied).toMatchObject({
      code: 0,
      value: {
        name: READING_MARKS_CONTINUED_ADDITION.name,
        ddl_fingerprint: READING_MARKS_CONTINUED_ADDITION.ddl_fingerprint,
      },
    });
    // Applying reading-marks-continued brings the catalog up to the next addition (document-alignments).
    await expect(inspectCatalogSchema(path)).rejects.toMatchObject({
      reason: "catalog-addition-required",
      addition: DOCUMENT_ALIGNMENTS_ADDITION.name,
    });

    // Previous releases still open the upgraded catalog cleanly (only nullable appended columns).
    const check = new DatabaseSync(path);
    try {
      expect(readCatalogLayout(check, previousConfig)).toMatchObject({
        extra_objects: [],
        extra_columns: [
          {
            table: "reading_marks",
            name: "pdf_continued_json",
            nullable: true,
            default_sql: null,
          },
          {
            table: "reading_mark_places",
            name: "pdf_continued_json",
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
        path,
        "--addition",
        READING_MARKS_CONTINUED_ADDITION.name,
      ],
      { home, stdout: () => {}, stderr: () => {} },
    );
    expect(again.code).not.toBe(0);

    // Apply document-alignments and original-text-bibliography so the current release can reopen the catalog.
    expect(
      await runCli(
        [
          "storage",
          "schema-apply",
          "--catalog",
          path,
          "--addition",
          DOCUMENT_ALIGNMENTS_ADDITION.name,
        ],
        { home, stdout: () => {}, stderr: () => {} },
      ),
    ).toMatchObject({ code: 0 });
    expect(
      await runCli(
        [
          "storage",
          "schema-apply",
          "--catalog",
          path,
          "--addition",
          ORIGINAL_TEXT_BIBLIOGRAPHY_ADDITION.name,
        ],
        { home, stdout: () => {}, stderr: () => {} },
      ),
    ).toMatchObject({ code: 0 });
    await expect(inspectCatalogSchema(path)).resolves.toMatchObject({
      status: "ready",
    });

    // Reopen: old single-page row reads back identically without a continued key,
    // and new cross-page marks can be written and read back.
    app = await createApplication(home, { indexRefreshIntervalMs: null });
    const listedBefore = (
      (await app.marks.query({
        operation: "list",
        request: { literature_id: litId },
      })) as { items: ReadingMark[] }
    ).items;
    expect(listedBefore).toEqual([oldPlaced]);
    expect("continued" in listedBefore[0]!.pdf!).toBe(false);
    expect(
      "continued" in
        (
          listedBefore[0]!.places[0]!.target as unknown as {
            pdf: Record<string, unknown>;
          }
        ).pdf,
    ).toBe(false);

    const crossPage = await app.marks.manage({
      operation: "create",
      request: {
        literature_id: litId,
        kind: "highlight",
        color: "blue",
        quote: "Spans page 1 and page 2.",
        pdf: {
          sha256: digest,
          page: 1,
          rects: [[10, 740, 200, 12]],
          continued: { page: 2, rects: [[10, 40, 150, 12]] },
        },
      },
    });
    expect(crossPage.pdf).toEqual({
      sha256: digest,
      page: 1,
      rects: [[10, 740, 200, 12]],
      continued: { page: 2, rects: [[10, 40, 150, 12]] },
    });
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30_000);
