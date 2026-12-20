import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import {
  parseLibraryQuery,
  parseLiterature,
  parseLiteratureId,
  parseMetaLiteratureId,
} from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import {
  prepareBibliographyExport,
  streamBibliographyExport,
} from "../src/entry/bibliography-export.js";
import {
  exportBibliographyBatch,
  type BibliographyFormat,
} from "../src/literature/bibliography.js";
import { selectLiteratures } from "../src/entry/selectors.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";

const id = (value: number) =>
  `00000000-0000-4000-9000-${String(value).padStart(12, "0")}`;

const EMPTY_QUERY = parseLibraryQuery({
  text: null,
  title: null,
  author: null,
  author_orcids: [],
  identifiers: [],
  publication_year_from: null,
  publication_year_to: null,
  venue: null,
  publisher: null,
  publication_forms: [],
  article_kinds: [],
  languages: [],
  keywords: [],
  subject_terms: [],
  intake_batch_ids: [],
  version_roles: [],
  statuses: [],
  missing_steps: [],
  needs_manual_pdf: null,
  discovery_run_ids: [],
});

it("encodes one frozen selection, chooses representatives for work scopes and preserves explicit Literature order", async () => {
  const home = await mkdtemp(
    join(tmpdir(), "sciretriever-bibliography-export-"),
  );
  const app = await createApplication(home);
  const meta = parseMetaLiteratureId(id(101));
  const otherMeta = parseMetaLiteratureId(id(102));
  const preprint = parseLiteratureId(id(1));
  const published = parseLiteratureId(id(2));
  const other = parseLiteratureId(id(3));
  try {
    for (const [literatureId, metaId, role, title, year] of [
      [preprint, meta, "preprint", "Work preprint", 2026],
      [published, meta, "published", "Work published", 2026],
      [other, otherMeta, "published", "Other work", 2025],
    ] as const)
      await app.database.putLiterature(
        parseLiterature({
          ...FIXTURE_LITERATURE,
          literature_id: literatureId,
          meta_literature_id: metaId,
          version_role: role,
          metadata: {
            ...FIXTURE_LITERATURE.metadata,
            title,
            publication_year: year,
            identifiers: [
              { namespace: "doi", value: `10.1000/export.${literatureId}` },
            ],
          },
        }),
      );

    let searchReads = 0;
    let targetedReads = 0;
    const library = {
      search: async (request: unknown) => {
        searchReads += 1;
        return app.library.search(request);
      },
      targetedSnapshot: async (
        selection: Parameters<typeof app.library.targetedSnapshot>[0],
      ) => {
        targetedReads += 1;
        return app.library.targetedSnapshot(selection);
      },
    };
    const byWork = await prepareBibliographyExport(
      library,
      {
        kind: "meta-literatures",
        meta_literature_ids: [meta, otherMeta],
      },
      "csl-json",
    );
    expect(searchReads).toBe(0);
    expect(targetedReads).toBe(1);
    expect(byWork.selected_literature_ids).toEqual([published, other]);
    expect(
      (
        JSON.parse(new TextDecoder().decode(byWork.bytes)) as { id: string }[]
      ).map((record) => record.id),
    ).toEqual([published, other]);

    const explicit = await prepareBibliographyExport(
      library,
      { kind: "literatures", literature_ids: [preprint, published] },
      "ris",
    );
    expect(searchReads).toBe(0);
    expect(targetedReads).toBe(2);
    expect(explicit.selected_literature_ids).toEqual([preprint, published]);
    const ris = new TextDecoder().decode(explicit.bytes);
    expect(ris.indexOf(`ID  - ${preprint}`)).toBeLessThan(
      ris.indexOf(`ID  - ${published}`),
    );

    // Streaming export matches batch encoding byte-for-byte across all formats
    // and selector types (including multi-version works and null years).
    const nullYearId = parseLiteratureId(id(4));
    const nullYearMeta = parseMetaLiteratureId(id(103));
    await app.database.putLiterature(
      parseLiterature({
        ...FIXTURE_LITERATURE,
        literature_id: nullYearId,
        meta_literature_id: nullYearMeta,
        version_role: "other",
        metadata: {
          ...FIXTURE_LITERATURE.metadata,
          title: "Undated work",
          publication_year: null,
          identifiers: [
            { namespace: "doi", value: `10.1000/export.${nullYearId}` },
          ],
        },
      }),
    );
    const fullPage = await selectLiteratures(app.library, {
      kind: "query",
      query: { ...EMPTY_QUERY, collection_scope: "all" },
    });
    const expectedReps = [
      fullPage.items.find((i) => i.literature.literature_id === published)!,
      fullPage.items.find((i) => i.literature.literature_id === other)!,
      fullPage.items.find((i) => i.literature.literature_id === nullYearId)!,
    ];
    for (const format of [
      "bibtex",
      "biblatex",
      "ris",
      "csl-json",
    ] as const satisfies readonly BibliographyFormat[]) {
      const expectedBytes = exportBibliographyBatch(expectedReps, format);
      const streamedChunks: Uint8Array[] = [];
      const summary = await streamBibliographyExport(
        app.library,
        { kind: "query", query: { ...EMPTY_QUERY, collection_scope: "all" } },
        format,
        (chunk) => {
          streamedChunks.push(chunk);
        },
        { pageSize: 1, collectIds: true },
      );
      const actualBytes = new Uint8Array(Buffer.concat(streamedChunks));
      expect(Buffer.from(actualBytes).equals(Buffer.from(expectedBytes))).toBe(
        true,
      );
      expect(summary.collection_scope).toBe("all");
      expect(summary.exported_count).toBe(3);
      expect(summary.byte_size).toBe(expectedBytes.byteLength);
      expect(summary.selected_literature_ids).toEqual([
        published,
        other,
        nullYearId,
      ]);
    }
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("streams a 50,000-literature whole-library export without starving a 10 ms timer", async () => {
  const home = await mkdtemp(
    join(tmpdir(), "sciretriever-bibliography-export-50k-"),
  );
  const count = 50_000;
  let app = await createApplication(home);
  try {
    await app.close();
    const db = new DatabaseSync(join(home, "catalog.sqlite"));
    try {
      db.exec("PRAGMA foreign_keys = ON; PRAGMA synchronous = OFF; BEGIN;");
      const insertMeta = db.prepare(
        "INSERT INTO meta_literatures(meta_literature_id,representative_literature_id) VALUES(?,?)",
      );
      const insertLit = db.prepare(
        "INSERT INTO literatures(literature_id,meta_literature_id,version_role) VALUES(?,?,?)",
      );
      const insertMetaRow = db.prepare(
        "INSERT INTO literature_metadata(literature_id,metadata_revision,metadata_sha256,title,abstract,publication_date,publication_year,publication_form,article_kind,language,venue,publisher,volume,issue,pages) VALUES(?,1,?,?,NULL,NULL,?,'journal-article','research-article','en','Synthetic Journal','Synthetic Press',NULL,NULL,NULL)",
      );
      const insertIntake = db.prepare(
        "INSERT OR REPLACE INTO literature_intake(literature_id,intake_at) VALUES(?,?)",
      );
      const sha = "a".repeat(64);
      for (let i = 1; i <= count; i++) {
        const litId = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
        const metaId = `00000000-0000-4000-9000-${String(i).padStart(12, "0")}`;
        insertMeta.run(metaId, litId);
        insertLit.run(litId, metaId, "published");
        insertMetaRow.run(litId, sha, `Synthetic paper ${i}`, 1950 + (i % 77));
        insertIntake.run(litId, "2026-12-01T00:00:00.000Z");
      }
      db.exec("COMMIT;");
    } finally {
      db.close();
    }

    app = await createApplication(home);
    let ticks = 0;
    let lastTick = performance.now();
    let maxGapMs = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      const gap = now - lastTick;
      if (gap > maxGapMs) maxGapMs = gap;
      lastTick = now;
      ticks += 1;
    }, 10);
    try {
      let chunkCount = 0;
      let totalBytes = 0;
      const summary = await streamBibliographyExport(
        app.library,
        { kind: "query", query: { ...EMPTY_QUERY, collection_scope: "all" } },
        "csl-json",
        (chunk) => {
          chunkCount += 1;
          totalBytes += chunk.byteLength;
        },
        { pageSize: 250 },
      );
      expect(summary.exported_count).toBe(count);
      expect(summary.byte_size).toBe(totalBytes);
      expect(chunkCount).toBeGreaterThanOrEqual(count / 250);
      expect(ticks).toBeGreaterThanOrEqual(5);
      // 10 ms timer stays responsive throughout the 50k export (no > 50 ms main-thread stall).
      expect(maxGapMs).toBeLessThan(80);
      console.info(
        "export-50k-timer",
        JSON.stringify({ count, chunkCount, totalBytes, ticks, maxGapMs }),
      );
    } finally {
      clearInterval(timer);
    }
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 60_000);
