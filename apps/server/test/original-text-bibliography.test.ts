import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import {
  EMPTY_METADATA,
  parseMetadataObservation,
  type MetadataObservation,
} from "@sciretriever/contracts";
import {
  createApplication,
  createQueryApplication,
} from "../src/bootstrap/application.js";
import { runCli } from "../src/cli/main.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import {
  FileClueReader,
  ORIGINAL_TEXT_MAX_CODE_POINTS,
} from "../src/literature/file-clues.js";
import { IntakeRecognitionService } from "../src/literature/intake-recognition.js";
import {
  ORIGINAL_TEXT_BIBLIOGRAPHY_PROMPT_VERSION,
  verifyOriginalTextBibliography,
  type OriginalTextBibliographyExtractor,
} from "../src/literature/original-text-bibliography.js";
import {
  mupdfBundleCandidates,
  resolveMupdfRuntime,
} from "../src/proofread/mupdf.js";
import { FileStore } from "../src/storage/files/store.js";
import { inspectCatalogSchema } from "../src/storage/sqlite/catalog-schema.js";
import { CATALOG_ADDITIONS } from "../src/storage/sqlite/schema.js";
import { recognitionPdf } from "./intake-recognition-fixture.js";

async function* stream(bytes: Uint8Array) {
  yield bytes;
}

function providerObservation(
  source_name: string,
  title: string,
  doi: string,
  venue = "Journal of Solid State Electrochemistry",
  year = 2024,
): MetadataObservation {
  return parseMetadataObservation({
    observation_id: randomUUID(),
    source_type: "journal-article",
    source_type_mapping_version: null,
    provenance: {
      provenance_id: randomUUID(),
      source_kind: "metadata-provider",
      source_name,
      source_record_id: doi,
      observed_at: "2026-12-04T00:00:00Z",
      input_sha256: "a".repeat(64),
      parameters_sha256: null,
    },
    metadata: {
      ...EMPTY_METADATA,
      title,
      venue,
      publication_year: year,
      authors: [
        {
          kind: "person",
          display_name: "Alice Chen",
          given_name: "Alice",
          family_name: "Chen",
          orcid: null,
          affiliations: [],
        },
      ],
      identifiers: [{ namespace: "doi", value: doi }],
    },
    version_role: "published",
    version_links: [],
    declared_keywords: [],
    reference_texts: [],
    reference_count: null,
    cited_by_count: null,
    asset_hints: [],
  });
}

async function importUnrecognizedPdf(
  app: Awaited<ReturnType<typeof createApplication>>,
  pdfBytes: Uint8Array,
  fileName: string,
) {
  const batch = await app.importSessions.create(
    { format: "file", source: null, scope: "OriginalTextTest" },
    { kind: "local", origin: "cli" },
  );
  await app.importSessions.receiveFileItem(
    batch.batch_id,
    fileName,
    null,
    stream(pdfBytes),
  );
  await vi.waitFor(
    async () =>
      expect(
        (await app.importSessions.preview(batch.batch_id)).recognition.state,
      ).toBe("done"),
    { timeout: 20000, interval: 30 },
  );
  await app.importSessions.confirm(batch.batch_id);
  const report = await app.importSessions.report(batch.batch_id);
  const created = report.items.find((i) => i.literature_id);
  if (!created?.literature_id) throw new Error("expected created literature");
  return { batchId: batch.batch_id, literatureId: created.literature_id };
}

it("verifies extracted bibliography strictly against source text, drops mismatches with counts, and requires title plus one corroborating field", () => {
  const sourceText =
    "High-Ionic-Conductivity Argyrodite Electrolytes\n" +
    "Jane Doe, Wei Zhang\n" +
    "Chinese Journal of Chemistry, 2023, Vol. 41, No. 5, pp. 112-125\n" +
    "DOI: 10.3724/sp.j.1000.2023.00112\n";

  const ok = verifyOriginalTextBibliography(
    {
      title: "High-Ionic-Conductivity Argyrodite Electrolytes",
      authors: [
        { family_name: "Doe", given_name: "Jane" },
        { family_name: "Zhang", given_name: "Wei" },
        { family_name: "Hallucinated", given_name: "Ghost" },
      ],
      venue: "Chinese Journal of Chemistry",
      publication_year: 2023,
      volume: "41",
      issue: "5",
      pages: "112-125",
      doi: "10.3724/sp.j.1000.2023.00112",
      publication_form: "journal-article",
      language: "en",
    },
    sourceText,
  );
  expect(ok.usable).toBe(true);
  expect(ok.metadata.title).toBe(
    "High-Ionic-Conductivity Argyrodite Electrolytes",
  );
  expect(ok.metadata.authors.map((a) => a.display_name)).toEqual([
    "Jane Doe",
    "Wei Zhang",
  ]);
  expect(ok.metadata.venue).toBe("Chinese Journal of Chemistry");
  expect(ok.metadata.publication_year).toBe(2023);
  expect(ok.metadata.volume).toBe("41");
  expect(ok.metadata.issue).toBe("5");
  expect(ok.metadata.pages).toBe("112-125");
  expect(ok.doi).toEqual({
    namespace: "doi",
    value: "10.3724/sp.j.1000.2023.00112",
  });
  expect(ok.dropped_fields).toEqual({ authors: 1 });
  expect(ok.dropped_count).toBe(1);

  // Title alone without any verified author, year or venue is unusable (nothing-verified).
  const titleOnly = verifyOriginalTextBibliography(
    {
      title: "High-Ionic-Conductivity Argyrodite Electrolytes",
      authors: [{ family_name: "NotPrinted", given_name: "Bob" }],
      venue: "Invented Journal",
      publication_year: 1999,
      volume: "99",
      issue: null,
      pages: null,
      doi: "10.9999/not-in-text",
      publication_form: "not-a-form",
      language: null,
    },
    sourceText,
  );
  expect(titleOnly.usable).toBe(false);
  expect(titleOnly.metadata.title).toBe(
    "High-Ionic-Conductivity Argyrodite Electrolytes",
  );
  expect(titleOnly.doi).toBeNull();
  expect(titleOnly.dropped_fields).toEqual({
    authors: 1,
    venue: 1,
    publication_year: 1,
    volume: 1,
    doi: 1,
    publication_form: 1,
  });
  expect(titleOnly.dropped_count).toBe(6);

  // CJK authors format display_name without space.
  const cjk = verifyOriginalTextBibliography(
    {
      title: "固态电解质研究进展",
      authors: [{ family_name: "张", given_name: "三" }],
      venue: "物理化学学报",
      publication_year: 2024,
      volume: null,
      issue: null,
      pages: null,
      doi: null,
      publication_form: "journal-article",
      language: "zh",
    },
    "固态电解质研究进展\n张三\n物理化学学报 2024",
  );
  expect(cjk.usable).toBe(true);
  expect(cjk.metadata.authors[0]?.display_name).toBe("张三");
});

it("reads only the first 3 pages via MuPDF capped at 12,000 code points and reports no-text-layer for image-only PDFs", async () => {
  const bundled = await resolveMupdfRuntime(mupdfBundleCandidates(undefined));
  if (!bundled) throw new Error("MuPDF runtime required");
  const reader = new FileClueReader(async () => bundled);
  const root = await mkdtemp(join(tmpdir(), "sciretriever-ot-pages-"));
  const store = new FileStore(root);
  try {
    const fourPagePdf = recognitionPdf({
      pages: [
        [{ text: "Page One Title " + "A".repeat(5000), size: 14 }],
        [{ text: "Page Two Text " + "B".repeat(5000), size: 12 }],
        [{ text: "Page Three Text " + "C".repeat(5000), size: 12 }],
        [{ text: "Page Four Should Never Be Read", size: 12 }],
      ],
    });
    const stage1 = await store.stage();
    await stage1.write(fourPagePdf);
    const out = await stage1.withFile((f) => reader.readOriginalText(f));
    await stage1.discard();
    expect(out.status).toBe("read");
    expect(out.pages.length).toBeLessThanOrEqual(3);
    expect(out.text).toContain("Page One Title");
    expect(out.text).toContain("Page Two Text");
    expect(out.text).not.toContain("Page Four Should Never Be Read");
    const totalCodePoints = out.pages.reduce(
      (sum, p) => sum + [...p.text].length,
      0,
    );
    expect(totalCodePoints).toBeLessThanOrEqual(ORIGINAL_TEXT_MAX_CODE_POINTS);

    const scanPdf = recognitionPdf({ pages: [[]] });
    const stage2 = await store.stage();
    await stage2.write(scanPdf);
    const scanOut = await stage2.withFile((f) => reader.readOriginalText(f));
    await stage2.discard();
    expect(scanOut.status).toBe("no-text-layer");
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it("writes and reads analysis/original-text bibliography on a fresh schema-init catalog with no new catalog addition", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-ot-schema-init-"));
  const catalogPath = join(home, "catalog.sqlite");
  let app: Awaited<ReturnType<typeof createApplication>> | undefined;
  let reopened: Awaited<ReturnType<typeof createApplication>> | undefined;
  try {
    expect(CATALOG_ADDITIONS.map((a) => a.name)).not.toContain(
      "original-text-bibliography",
    );
    const initialized = await runCli(
      ["storage", "schema-init", "--catalog", catalogPath, "--json"],
      { home, stdout: () => {}, stderr: () => {} },
    );
    expect(initialized).toMatchObject({ code: 0 });
    await expect(inspectCatalogSchema(catalogPath)).resolves.toMatchObject({
      status: "ready",
    });

    const extractor: OriginalTextBibliographyExtractor = {
      extract: async () => ({
        value: {
          title: "Schema Init Original Text Paper",
          authors: [{ family_name: "Zhao", given_name: "Min" }],
          venue: "Journal of Electrochemistry",
          publication_year: 2024,
          volume: "30",
          issue: "2",
          pages: "45-52",
          doi: null,
          publication_form: "journal-article",
          language: "en",
        },
        usage: { calls: 1, input_tokens: 320, output_tokens: 95 },
        model: { provider: "fake-provider", model: "fake-model-v1" },
      }),
    };
    app = await createApplication(home, {
      indexRefreshIntervalMs: null,
      metadata: { lookup_ports: [], topic_search_ports: [] },
      importSessions: {
        originalTextExtractor: extractor,
        onBatchNeedsMetadata: () => {},
      },
    });
    const pdf = recognitionPdf({
      pages: [
        [
          { text: "Schema Init Original Text Paper", size: 16 },
          { text: "Min Zhao", size: 12 },
          {
            text: "Journal of Electrochemistry 2024 Vol 30 Issue 2 45-52",
            size: 11,
          },
        ],
      ],
    });
    const { literatureId } = await importUnrecognizedPdf(
      app,
      pdf,
      "schema-init-paper.pdf",
    );
    const readOutcome = await app.originalTextBibliography!.readOne(
      literatureId,
      new AbortController().signal,
    );
    expect(readOutcome).toMatchObject({
      literature_id: literatureId,
      outcome: "read",
      reason: null,
    });
    await app.close();
    app = undefined;

    const inspection = await inspectCatalogSchema(catalogPath);
    expect(inspection).toMatchObject({ status: "ready" });
    expect(inspection.additions?.map((a) => a.name) ?? []).not.toContain(
      "original-text-bibliography",
    );
    const db = new DatabaseSync(catalogPath);
    try {
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }

    reopened = await createApplication(home, {
      indexRefreshIntervalMs: null,
      metadata: { lookup_ports: [], topic_search_ports: [] },
    });
    const detail = await reopened.library.detail(literatureId);
    expect(detail.needs_metadata).toBe(false);
    expect(detail.bibliography_from_original_text).toBe(true);
    expect(detail.literature.metadata.title).toBe(
      "Schema Init Original Text Paper",
    );
    expect(
      detail.metadata_observations.some(
        (o) =>
          o.provenance.source_kind === "analysis" &&
          o.provenance.source_name === "original-text",
      ),
    ).toBe(true);
    const fields = await reopened.metadataFields.read(literatureId);
    expect(
      fields.field_states.find((s) => s.field === "title")?.evidence,
    ).toMatchObject({
      source: "authority",
      provenance: { source_kind: "analysis", source_name: "original-text" },
    });

    const search = await reopened.library.search({
      query: { text: "Schema Init Original Text" },
    });
    expect(search.items).toHaveLength(1);
    expect(search.items[0]?.bibliography_from_original_text).toBe(true);
  } finally {
    await app?.close();
    await reopened?.close();
    await rm(home, { recursive: true, force: true });
  }
}, 40000);

it("adopts original-text bibliography, exposes bibliography_from_original_text, respects precedence, re-recognizes by DOI, and handles unread/conflict/skip", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-ot-e2e-"));
  const doiRegistry = new Map<string, MetadataObservation>();
  const recognition = new IntakeRecognitionService({
    lookup: async (ids) =>
      ids.flatMap((id) => {
        const hit = doiRegistry.get(`${id.namespace}:${id.value}`);
        return hit ? [hit] : [];
      }),
    search: async () => [],
  });
  let extractImpl: OriginalTextBibliographyExtractor["extract"] = async () => ({
    value: {},
    usage: { calls: 1, input_tokens: 400, output_tokens: 120 },
    model: { provider: "fake-provider", model: "fake-model-v1" },
  });
  const extractor: OriginalTextBibliographyExtractor = {
    extract: (pages, signal) => extractImpl(pages, signal),
  };

  // Disable automatic batch submission here so we test each path explicitly first.
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: {
      recognition,
      originalTextExtractor: extractor,
      onBatchNeedsMetadata: () => {},
    },
  });
  try {
    // --- Case 1: Original text adoption + manual lock preservation + provider overwrite ---
    const paper1Pdf = recognitionPdf({
      pages: [
        [
          {
            text: "Lithium Thiophosphate Electrolytes for All-Solid-State Cells",
            size: 16,
          },
          { text: "Li Wang, Mei Zhou", size: 12 },
          {
            text: "Acta Physico-Chimica Sinica 2023 Vol 39 Issue 4 10-22",
            size: 11,
          },
        ],
      ],
    });
    const { literatureId: id1 } = await importUnrecognizedPdf(
      app,
      paper1Pdf,
      "paper1.pdf",
    );
    // Manually lock venue before original-text runs: manual lock must NOT be overwritten.
    const snap1 = await app.metadataFields.read(id1);
    await app.metadataFields.edit({
      literature_id: id1,
      expected_revision: snap1.metadata_revision,
      set: [{ field: "venue", value: "User Locked Venue" }],
      unlock: [],
    });
    extractImpl = async () => ({
      value: {
        title: "Lithium Thiophosphate Electrolytes for All-Solid-State Cells",
        authors: [
          { family_name: "Wang", given_name: "Li" },
          { family_name: "Zhou", given_name: "Mei" },
        ],
        venue: "Acta Physico-Chimica Sinica",
        publication_year: 2023,
        volume: "39",
        issue: "4",
        pages: "10-22",
        doi: null,
        publication_form: "journal-article",
        language: "en",
      },
      usage: { calls: 1, input_tokens: 500, output_tokens: 150 },
      model: { provider: "fake-provider", model: "fake-model-v1" },
    });
    const r1 = await app.originalTextBibliography!.readOne(
      id1,
      new AbortController().signal,
    );
    expect(r1).toMatchObject({
      literature_id: id1,
      outcome: "read",
      reason: null,
    });
    const detail1 = await app.library.detail(id1);
    expect(detail1.needs_metadata).toBe(false);
    expect(detail1.bibliography_from_original_text).toBe(true);
    expect(detail1.literature.metadata.title).toBe(
      "Lithium Thiophosphate Electrolytes for All-Solid-State Cells",
    );
    expect(detail1.literature.metadata.venue).toBe("User Locked Venue"); // manual lock preserved!
    expect(detail1.literature.metadata.publication_year).toBe(2023);
    expect(
      detail1.metadata_observations.some(
        (o) =>
          o.provenance.source_kind === "analysis" &&
          o.provenance.source_name === "original-text" &&
          o.provenance.source_record_id ===
            detail1.primary_pdf?.asset.asset_id &&
          o.provenance.input_sha256 === detail1.primary_pdf?.asset.sha256 &&
          o.provenance.parameters_sha256 !== null,
      ),
    ).toBe(true);
    const fields1 = await app.metadataFields.read(id1);
    expect(
      fields1.field_states.find((s) => s.field === "title")?.evidence,
    ).toMatchObject({
      source: "authority",
      provenance: { source_kind: "analysis", source_name: "original-text" },
    });
    const search1 = await app.library.search({
      query: { text: "Thiophosphate" },
    });
    expect(search1.items[0]?.bibliography_from_original_text).toBe(true);

    // Later metadata-provider observation replaces analysis/original-text fields
    // (except manual lock) and flips bibliography_from_original_text to false!
    const providerObs1 = providerObservation(
      "crossref",
      "Official Provider Title for Thiophosphate Cells",
      "10.5555/paper1-official",
      "Official Journal",
      2024,
    );
    const obsDecision = await app.identity.observe(providerObs1, {
      target_literature_id: id1,
    });
    expect(obsDecision.disposition).toBe("accepted");
    const afterProvider1 = await app.library.detail(id1);
    expect(afterProvider1.bibliography_from_original_text).toBe(false);
    expect(afterProvider1.literature.metadata.title).toBe(
      "Official Provider Title for Thiophosphate Cells",
    );
    expect(afterProvider1.literature.metadata.publication_year).toBe(2024);
    expect(afterProvider1.literature.metadata.venue).toBe("User Locked Venue"); // lock still holds!

    // --- Case 2: Verified DOI triggers 6.4.6 step 2 re-recognition ---
    const paper2Pdf = recognitionPdf({
      pages: [
        [{ text: "Cover page without DOI", size: 14 }],
        [
          {
            text: "Garnet Solid Electrolytes Review 2024 doi:10.5555/garnet-review",
            size: 12,
          },
        ],
      ],
    });
    const { literatureId: id2 } = await importUnrecognizedPdf(
      app,
      paper2Pdf,
      "paper2.pdf",
    );
    doiRegistry.set(
      "doi:10.5555/garnet-review",
      providerObservation(
        "crossref",
        "Garnet Solid Electrolytes Review",
        "10.5555/garnet-review",
      ),
    );
    extractImpl = async () => ({
      value: {
        title: "Garnet Solid Electrolytes Review",
        authors: null,
        venue: null,
        publication_year: 2024,
        volume: null,
        issue: null,
        pages: null,
        doi: "10.5555/garnet-review",
        publication_form: null,
        language: "en",
      },
      usage: { calls: 1, input_tokens: 300, output_tokens: 80 },
      model: { provider: "fake-provider", model: "fake-model-v1" },
    });
    const r2 = await app.originalTextBibliography!.readOne(
      id2,
      new AbortController().signal,
    );
    expect(r2).toMatchObject({
      literature_id: id2,
      outcome: "recognized",
      reason: null,
    });
    const detail2 = await app.library.detail(id2);
    expect(detail2.needs_metadata).toBe(false);
    expect(detail2.bibliography_from_original_text).toBe(false);
    expect(
      detail2.metadata_observations.some(
        (o) =>
          o.provenance.source_kind === "user" &&
          o.provenance.source_name === "original-text-recognition",
      ),
    ).toBe(true);

    // --- Case 3: Verified DOI belonging to another library paper -> conflict ---
    // Put the conflicting DOI on page 3 (6.4.4 intake clues only read up to page 2,
    // while 8.4 original-text reads pages 1-3) so intake enters it as a distinct
    // needs_metadata paper, then original-text hits conflict against id2.
    const paper3Pdf = recognitionPdf({
      pages: [
        [{ text: "Unrelated Cover Page Title for Conflict Case", size: 14 }],
        [{ text: "Table of Contents Second Page", size: 12 }],
        [
          {
            text: "Garnet Solid Electrolytes Review 10.5555/garnet-review",
            size: 12,
          },
        ],
      ],
    });
    const { literatureId: id3 } = await importUnrecognizedPdf(
      app,
      paper3Pdf,
      "paper3-dup.pdf",
    );
    expect(id3).not.toBe(id2);
    expect((await app.library.detail(id3)).needs_metadata).toBe(true);
    const r3 = await app.originalTextBibliography!.readOne(
      id3,
      new AbortController().signal,
    );
    expect(r3.outcome).toBe("conflict");
    expect((await app.library.detail(id3)).needs_metadata).toBe(true);

    // --- Case 4: Unread reasons (no-text-layer, model-failed, nothing-verified) + Skipped ---
    const { literatureId: scanId } = await importUnrecognizedPdf(
      app,
      recognitionPdf({ pages: [[]] }),
      "scan.pdf",
    );
    const rScan = await app.originalTextBibliography!.readOne(
      scanId,
      new AbortController().signal,
    );
    expect(rScan).toEqual({
      literature_id: scanId,
      outcome: "unread",
      reason: "no-text-layer",
    });

    const { literatureId: failId } = await importUnrecognizedPdf(
      app,
      recognitionPdf({ pages: [[{ text: "Some real text 2024", size: 14 }]] }),
      "fail.pdf",
    );
    extractImpl = async () => {
      throw new Error("simulated-model-error");
    };
    const rFail = await app.originalTextBibliography!.readOne(
      failId,
      new AbortController().signal,
    );
    expect(rFail).toEqual({
      literature_id: failId,
      outcome: "unread",
      reason: "model-failed",
    });

    extractImpl = async () => ({
      value: {
        title: "Completely Hallucinated Title",
        authors: [{ family_name: "Nobody", given_name: "No" }],
        venue: null,
        publication_year: 1900,
        volume: null,
        issue: null,
        pages: null,
        doi: null,
        publication_form: null,
        language: null,
      },
      usage: { calls: 1, input_tokens: 200, output_tokens: 50 },
      model: { provider: "fake-provider", model: "fake-model-v1" },
    });
    const rUnverified = await app.originalTextBibliography!.readOne(
      failId,
      new AbortController().signal,
    );
    expect(rUnverified).toMatchObject({
      literature_id: failId,
      outcome: "unread",
      reason: "nothing-verified",
    });

    // Already cleared paper -> skipped: not-marked.
    const rSkipped = await app.originalTextBibliography!.readOne(
      id1,
      new AbortController().signal,
    );
    expect(rSkipped).toEqual({
      literature_id: id1,
      outcome: "skipped",
      reason: "not-marked",
    });

    // Missing ID -> skipped: missing.
    const missingId = randomUUID();
    const rMissing = await app.originalTextBibliography!.readOne(
      missingId,
      new AbortController().signal,
    );
    expect(rMissing).toEqual({
      literature_id: missingId,
      outcome: "skipped",
      reason: "missing",
    });

    // --- Case 5: Chained inside post-intake literature-recognize ---
    extractImpl = async () => ({
      value: {
        title: "Some real text",
        authors: null,
        venue: null,
        publication_year: 2024,
        volume: null,
        issue: null,
        pages: null,
        doi: null,
        publication_form: "journal-article",
        language: "en",
      },
      usage: { calls: 1, input_tokens: 250, output_tokens: 90 },
      model: { provider: "fake-provider", model: "fake-model-v1" },
    });
    const recJob = (await executeMaintenance(app, "literature-recognize", {
      selector: { kind: "literatures", literature_ids: [failId] },
    })) as { job_id: string };
    const recTask = await app.processingTasks!.run(recJob.job_id);
    expect(recTask.job.status).toBe("completed");
    expect(
      (
        recTask as {
          literature_recognition?: { read?: number };
          original_text_bibliography?: { read?: number };
        }
      ).literature_recognition?.read,
    ).toBe(1);
    expect(
      (
        recTask as {
          original_text_bibliography?: { read?: number };
        }
      ).original_text_bibliography?.read,
    ).toBe(1);
    const failDetail = await app.library.detail(failId);
    expect(failDetail.needs_metadata).toBe(false);
    expect(failDetail.bibliography_from_original_text).toBe(true);
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 60000);

it("automatically queues and runs read-bibliography-from-text after intake batch finish, records usage, and supports usage-estimate", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-ot-auto-"));
  const extractor: OriginalTextBibliographyExtractor = {
    extract: async (pages) => {
      // Simulate recording a completed agent session for usage-estimate history
      // when invoked without a live DSH HTTP transport.
      expect(pages.length).toBeGreaterThan(0);
      return {
        value: {
          title: "Auto Batch Original Text Paper",
          authors: [{ family_name: "Lin", given_name: "Hao" }],
          venue: "Journal of Materials",
          publication_year: 2025,
          volume: "12",
          issue: null,
          pages: "1-9",
          doi: null,
          publication_form: "journal-article",
          language: "en",
        },
        usage: { calls: 1, input_tokens: 600, output_tokens: 180 },
        model: {
          provider: "fake-provider",
          model: ORIGINAL_TEXT_BIBLIOGRAPHY_PROMPT_VERSION,
        },
      };
    },
  };
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    metadata: { lookup_ports: [], topic_search_ports: [] },
    importSessions: { originalTextExtractor: extractor },
  });
  try {
    const pdfBytes = recognitionPdf({
      pages: [
        [
          { text: "Auto Batch Original Text Paper", size: 16 },
          { text: "Hao Lin", size: 12 },
          { text: "Journal of Materials 2025 Vol 12 1-9", size: 11 },
        ],
      ],
    });
    const { batchId, literatureId } = await importUnrecognizedPdf(
      app,
      pdfBytes,
      "auto-batch.pdf",
    );

    // Wait for the automatically submitted background job to complete.
    let jobId: string | null = null;
    await vi.waitFor(
      async () => {
        const jobs = await app.jobs!.listJobs(50);
        const found = jobs.find(
          (j) =>
            j.idempotency_key === `original-text-bibliography:${batchId}` &&
            j.status === "completed",
        );
        expect(found).toBeDefined();
        jobId = found!.job_id;
      },
      { timeout: 20000, interval: 50 },
    );
    const task = await app.processingTasks!.read(jobId!);
    expect(
      (task as { original_text_bibliography?: unknown })
        .original_text_bibliography,
    ).toMatchObject({
      total: 1,
      processed: 1,
      read: 1,
      recognized: 0,
      conflicts: 0,
    });
    const detail = await app.library.detail(literatureId);
    expect(detail.needs_metadata).toBe(false);
    expect(detail.bibliography_from_original_text).toBe(true);
    expect(detail.literature.metadata.title).toBe(
      "Auto Batch Original Text Paper",
    );

    // Seed one completed agent_session sample with subject kind=read-bibliography-from-text
    // (same shape written by DshAgentRuntime) and verify UsageEstimator computes estimates.
    await app.database.review("session-start", {
      session_id: "ot-usage-sample-1",
      role: "analysis",
      provider: "fake-provider",
      model: "fake-model",
      context: {
        actor: "system:test",
        job_id: jobId,
        literature_id: literatureId,
      },
      subject: { kind: "read-bibliography-from-text" },
      started_at: new Date().toISOString(),
    });
    await app.database.review("session-finish", {
      session_id: "ot-usage-sample-1",
      status: "completed",
      calls: 1,
      input_tokens: 600,
      output_tokens: 180,
      finished_at: new Date().toISOString(),
    });
    // Add one more unmarked-disabled paper (still needs_metadata) to estimate against.
    const appNoModel = await createApplication(home, {
      indexRefreshIntervalMs: null,
      metadata: { lookup_ports: [], topic_search_ports: [] },
      importSessions: { originalTextExtractor: null },
    });
    try {
      const { literatureId: pendingId } = await importUnrecognizedPdf(
        appNoModel,
        recognitionPdf({ pages: [[{ text: "Pending paper 2025", size: 14 }]] }),
        "pending.pdf",
      );
      // Direct readOne without model configured reports model-not-configured and keeps mark.
      const unconfigured = await appNoModel.originalTextBibliography!.readOne(
        pendingId,
        new AbortController().signal,
      );
      expect(unconfigured).toEqual({
        literature_id: pendingId,
        outcome: "unread",
        reason: "model-not-configured",
      });
      expect((await appNoModel.library.detail(pendingId)).needs_metadata).toBe(
        true,
      );

      const queryApp = await createQueryApplication(home);
      try {
        const est = await queryApp.usageEstimate!({
          kind: "bibliography-from-text",
          request: { selector: { kind: "needs-metadata" } },
        });
        expect(est).toMatchObject({
          kind: "bibliography-from-text",
          count: 1,
          available: true,
          components: [
            {
              kind: "bibliography-from-text",
              sample_count: 1,
              input_tokens: [600, 600],
              output_tokens: [180, 180],
            },
          ],
        });
      } finally {
        await queryApp.close();
      }
    } finally {
      await appNoModel.close();
    }
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 60000);
