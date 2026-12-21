import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  parseAsset,
  parseLiterature,
  parseLiteratureId,
  parseMetaLiteratureId,
  sha256,
} from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import { DatabaseCompletionService } from "../src/entry/database-completion.js";
import { createTaskReader } from "../src/entry/task-read.js";
import {
  ExecutionJobService,
  ExecutionTaskService,
} from "../src/application/jobs/service.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";

const id = (n: number) =>
  `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

it("derives software across query surfaces and clears it when form, identifier, or PDF arrives", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-software-query-"));
  const app = await createApplication(home);
  const putWithObs = async (
    n: number,
    opts: {
      source_type: string | null;
      publication_form: "journal-article" | null;
      doi?: string;
      title: string;
    },
  ) => {
    const litId = parseLiteratureId(id(n));
    const lit = parseLiterature({
      ...FIXTURE_LITERATURE,
      literature_id: litId,
      meta_literature_id: parseMetaLiteratureId(id(n + 100)),
      metadata: {
        ...FIXTURE_LITERATURE.metadata,
        title: opts.title,
        publication_form: opts.publication_form,
        identifiers: opts.doi ? [{ namespace: "doi", value: opts.doi }] : [],
      },
    });
    await app.database.putLiterature(lit);
    await app.observations.publish({
      source_type: opts.source_type,
      source_type_mapping_version: opts.source_type ? "zotero-v1" : null,
      observation_id: id(n + 500),
      provenance: {
        provenance_id: id(n + 600),
        source_kind: "metadata-provider",
        source_name: "zotero",
        source_record_id: `REC${n}`,
        observed_at: "2026-12-17T00:00:00Z",
        input_sha256: "a".repeat(64),
        parameters_sha256: null,
      },
      metadata: lit.metadata,
      version_role: "other",
      reference_count: null,
      cited_by_count: null,
      declared_keywords: [],
      reference_texts: [],
    });
    const snap = (await app.database.currentFacts(litId))!.metadata_snapshot;
    await app.observations.accept(
      id(n + 500),
      litId,
      snap.revision,
      snap.sha256,
    );
    await app.database.collectLiteratures([litId]);
    return litId;
  };
  try {
    const swId = await putWithObs(1, {
      source_type: "computerProgram",
      publication_form: null,
      title: "SoftwareRepo Tool",
    });
    const paperId = await putWithObs(2, {
      source_type: "journalArticle",
      publication_form: "journal-article",
      doi: "10.5555/paper.2",
      title: "SoftwareRepo Paper",
    });
    const swWithFormId = await putWithObs(3, {
      source_type: "computerProgram",
      publication_form: "journal-article",
      title: "SoftwareRepo With Form",
    });
    const swWithDoiId = await putWithObs(4, {
      source_type: "computerProgram",
      publication_form: null,
      doi: "10.5555/sw.4",
      title: "SoftwareRepo With Doi",
    });
    const swWithPdfId = await putWithObs(5, {
      source_type: "computerProgram",
      publication_form: null,
      title: "SoftwareRepo With Pdf",
    });

    await executeMaintenance(app, "reading-open", { literature_id: swId });
    await executeMaintenance(app, "reading-open", { literature_id: paperId });

    const listPage = await app.library.search({
      query: { collection_scope: "collected" },
      sort: "added-desc",
      limit: 20,
    });
    const byId = new Map(
      listPage.items.map((item) => [item.literature.literature_id, item]),
    );
    expect(byId.get(swId)?.software).toBe(true);
    expect(byId.get(paperId)?.software).toBe(false);
    expect(byId.get(swWithFormId)?.software).toBe(false);
    expect(byId.get(swWithDoiId)?.software).toBe(false);
    expect(byId.get(swWithPdfId)?.software).toBe(true);

    const searchPage = await app.library.search({
      query: { text: "SoftwareRepo" },
      sort: "relevance",
      limit: 20,
    });
    expect(
      searchPage.items.find((i) => i.literature.literature_id === swId)
        ?.software,
    ).toBe(true);
    expect(
      searchPage.items.find((i) => i.literature.literature_id === paperId)
        ?.software,
    ).toBe(false);

    const recentPage = await app.library.search({
      query: { recently_opened: true },
      sort: "opened-desc",
      limit: 20,
    });
    expect(
      recentPage.items.find((i) => i.literature.literature_id === swId)
        ?.software,
    ).toBe(true);
    expect(
      recentPage.items.find((i) => i.literature.literature_id === paperId)
        ?.software,
    ).toBe(false);

    expect((await app.library.detail(swId)).software).toBe(true);
    expect((await app.library.detail(paperId)).software).toBe(false);

    // Attaching a primary PDF flips software from true to false on read.
    const pdfBytes = Buffer.from("%PDF-1.4\nsynthetic-sw-pdf\n%%EOF\n");
    const staged = await app.files.stage({ maxBytes: pdfBytes.length });
    await staged.write(pdfBytes);
    await app.files.publish(staged, "objects/sw-pdf.pdf");
    const asset = parseAsset({
      asset_id: randomUUID(),
      sha256: await sha256(pdfBytes),
      size_bytes: pdfBytes.length,
      media_type: "application/pdf",
      path: "objects/sw-pdf.pdf",
    });
    await app.database.putLiteratureAsset({
      literature_asset_id: randomUUID(),
      literature_id: swWithPdfId,
      asset,
      role: "primary-pdf",
      source_url: null,
      provenance: {
        provenance_id: randomUUID(),
        source_kind: "user",
        source_name: "local",
        source_record_id: null,
        observed_at: "2026-12-17T00:00:00Z",
        input_sha256: asset.sha256,
        parameters_sha256: null,
      },
    });
    expect((await app.library.detail(swWithPdfId)).software).toBe(false);
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);

it("skips software items before PDF acquisition channels while acquiring normal missing-PDF papers", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-software-acq-"));
  const app = await createApplication(home);
  try {
    const swId = parseLiteratureId(id(11));
    const paperId = parseLiteratureId(id(12));
    for (const [litId, metaN, sourceType, form, doi, title] of [
      [swId, 111, "computerProgram", null, null, "Software Target"],
      [
        paperId,
        112,
        "journalArticle",
        "journal-article",
        "10.5555/acq.12",
        "Normal Missing PDF Paper",
      ],
    ] as const) {
      const lit = parseLiterature({
        ...FIXTURE_LITERATURE,
        literature_id: litId,
        meta_literature_id: parseMetaLiteratureId(id(metaN)),
        metadata: {
          ...FIXTURE_LITERATURE.metadata,
          title,
          publication_form: form,
          identifiers: doi ? [{ namespace: "doi", value: doi }] : [],
        },
      });
      await app.database.putLiterature(lit);
      await app.observations.publish({
        source_type: sourceType,
        source_type_mapping_version: "zotero-v1",
        observation_id: id(metaN + 500),
        provenance: {
          provenance_id: id(metaN + 600),
          source_kind: "metadata-provider",
          source_name: "zotero",
          source_record_id: `ACQ${metaN}`,
          observed_at: "2026-12-17T00:00:00Z",
          input_sha256: "b".repeat(64),
          parameters_sha256: null,
        },
        metadata: lit.metadata,
        version_role: "published",
        reference_count: null,
        cited_by_count: null,
        declared_keywords: [],
        reference_texts: [],
      });
      const snap = (await app.database.currentFacts(litId))!.metadata_snapshot;
      await app.observations.accept(
        id(metaN + 500),
        litId,
        snap.revision,
        snap.sha256,
      );
      await app.database.collectLiteratures([litId]);
    }

    const acquiredIds: string[] = [];
    const acquire = vi.fn(async (input) => {
      acquiredIds.push(input.literature_id);
      await input.on_source_result?.({
        schema_version: 1,
        literature_id: input.literature_id,
        finished_at: "2026-12-17T00:00:00Z",
        result: "not-obtained",
        source: null,
        stage: null,
        receipt_id: null,
        technical_details: { diagnostics: [] },
      });
      return { kind: "exhausted" as const, attempts: [] };
    });
    const completion = new DatabaseCompletionService({
      library: app.library,
      database: app.database,
      writes: app.writes,
      completion: null,
      acquisition: { acquire },
    });

    // 1) Direct DatabaseCompletionService run.
    const report = await completion.run({
      goal: "ASSET_READY",
      selector: { kind: "literatures", literature_ids: [swId, paperId] },
    });
    expect(acquiredIds).toEqual([paperId]);
    expect(report.skipped).toEqual([
      {
        target: { kind: "literature", literature_id: swId },
        reason: "software-item",
        literature_ids: [swId],
      },
      {
        target: { kind: "literature", literature_id: paperId },
        reason: "manual-pdf-required",
        literature_ids: [paperId],
      },
    ]);
    expect(await app.database.hasAutomaticPdfExhaustion(swId)).toBe(false);
    expect(await app.database.hasAutomaticPdfExhaustion(paperId)).toBe(true);

    // 2) Durable job + task-detail + task-run.
    acquiredIds.length = 0;
    const jobService = new ExecutionJobService(
      app.jobs!,
      completion,
      app.library,
      app.writes,
    );
    const taskService = new ExecutionTaskService(app.jobs!, app.queue!, {
      completion,
    });
    const created = await jobService.create({
      goal: "pdf",
      target_kind: "literature",
      selector: { kind: "literatures", literature_ids: [swId, paperId] },
      idempotency_key: "software-skip-durable-1",
      policy: {},
      policy_version: "software-test-v1",
    });
    await taskService.runJob(created.job_id);

    expect(acquiredIds).toEqual([paperId]);
    expect(await app.database.hasAutomaticPdfExhaustion(swId)).toBe(false);

    const detail = await createTaskReader(app.jobs!).read(created.job_id);
    expect(detail.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          failure: null,
          skipped_reason: "software-item",
        }),
      ]),
    );
    expect(
      detail.failures.some(
        (f: unknown) =>
          (f as { skipped_reason?: unknown }).skipped_reason ===
          "software-item",
      ),
    ).toBe(false);
    expect(detail.source_results.pdf?.documents).toBe(1);
    expect(detail.source_results.pdf?.not_obtained).toBe(1);

    const taskRun = await app.database.review<{
      items: {
        status: string;
        skipped_because: string | null;
        literatures: { literature_id: string }[];
      }[];
    }>("task-run", { job_id: created.job_id });
    const swItem = taskRun.items.find((i) =>
      i.literatures.some((l) => l.literature_id === swId),
    );
    expect(swItem).toMatchObject({
      status: "skipped",
      skipped_because: "software-item",
    });

    // 3) Query-based acquire-pdf preview/selection excludes software items upfront (2-B23),
    // using the same shared eligibility predicate as execution without wasting limit slots.
    const { parseLibrarySearchRequest } = await import(
      "@sciretriever/contracts"
    );
    const { evaluatePdfAcquisitionEligibility } = await import(
      "../src/literature/software-item.js"
    );
    expect(
      evaluatePdfAcquisitionEligibility({
        hasPdf: false,
        software: true,
        exhausted: false,
      }),
    ).toEqual({ eligible: false, reason: "software-item" });

    // Clear paperId exhaustion so paperId is eligible while swId stays ineligible as software.
    await app.database.clearAutomaticPdfExhaustion(paperId);
    const querySelector = {
      kind: "query" as const,
      query: parseLibrarySearchRequest({ query: {} }).query,
      sort: "title-asc" as const,
      limit: 1,
    };
    const queryPreview = await app.library.pdfSelection(querySelector);
    expect(
      await app.library.pdfSelection(querySelector, undefined, {
        previewOnly: true,
      }),
    ).toEqual({ counts: queryPreview.counts, items: [] });
    expect(queryPreview.counts).toEqual({
      collection_scope: "collected",
      matched: 2,
      process: 1,
      skipped_has_pdf: 0,
      skipped_unavailable: 1,
      over_limit: 0,
    });
    expect(queryPreview.items.map((item) => item.literature_id)).toEqual([
      paperId,
    ]);
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
