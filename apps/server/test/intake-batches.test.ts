import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  EMPTY_METADATA,
  parseAcquirePdfSelector,
  parseMetadataObservation,
  parseIntakeBatch,
  parseIntakeBatchPage,
  parseLibrarySearchRequest,
  parseLiteratureId,
  type IntakeBatchId,
  type LiteratureId,
} from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import { startIntake, finishIntake } from "../src/literature/intake.js";
import { createMetadataOperations } from "../src/entry/metadata-operations.js";
import { withActivity } from "../src/logging/activity.js";
import { TopicDiscoveryService } from "../src/entry/discovery.js";
import { ObservationRepository } from "../src/storage/sqlite/repositories.js";
import { ExecutionTaskService } from "../src/application/jobs/service.js";
import { ProcessingTaskService } from "../src/application/jobs/processing.js";
import { DatabaseCompletionService } from "../src/entry/database-completion.js";
import { workbenchPdf } from "../src/workbench/synthetic-fixture.js";

export function intakeObservation(
  record: string,
  options: { keywords?: string[]; terms?: string[]; source?: string } = {},
) {
  return parseMetadataObservation({
    observation_id: randomUUID(),
    source_type: null,
    source_type_mapping_version: null,
    provenance: {
      provenance_id: randomUUID(),
      source_kind: "metadata-provider",
      source_name: options.source ?? "fixture",
      source_record_id: record,
      observed_at: new Date().toISOString(),
      input_sha256: "1".repeat(64),
      parameters_sha256: null,
    },
    metadata: {
      ...EMPTY_METADATA,
      title: record,
      identifiers: [{ namespace: "doi", value: `10.1000/${record}` }],
      keywords: options.keywords ?? [],
      subject_terms: options.terms ?? [],
    },
    version_role: "published",
    version_links: [],
    declared_keywords: options.keywords ?? [],
    reference_texts: [],
    reference_count: null,
    cited_by_count: null,
    asset_hints: [],
  });
}
async function fixture(
  run: (
    app: Awaited<ReturnType<typeof createApplication>>,
    home: string,
  ) => Promise<void>,
) {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-intake-")),
    app = await createApplication(home);
  try {
    await withActivity({ actor: "cli:intake-test" }, () => run(app, home));
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}
const get = (
  app: Awaited<ReturnType<typeof createApplication>>,
  id: IntakeBatchId,
) =>
  app.library
    .intakeBatches({ operation: "get", request: { batch_id: id } })
    .then(parseIntakeBatch);
it("counts distinct created, enriched and matched members, supports rename/reset, and records rejected imports", () =>
  fixture(async (app) => {
    const old1 = intakeObservation("old1"),
      old2 = intakeObservation("old2");
    await app.identity.observe(old1);
    await app.identity.observe(old2);
    const id = await startIntake(app.database, "topic", "scope", {
      query: "scope",
    });
    const fresh = intakeObservation("new");
    for (const o of [fresh, fresh, intakeObservation("old1"), old2])
      await app.identity.observe(o, { intake_batch_id: id });
    await finishIntake(app.database, id, "completed");
    expect((await get(app, id)).counts).toEqual({
      hits: 3,
      created: 1,
      enriched: 1,
      matched: 1,
      rejected: 0,
      restored: 0,
      conflicts: 0,
      possible_duplicates: 0,
      pending_decision: 0,
      needs_metadata: 0,
    });
    await app.database.writeIntake({
      operation: "rename",
      request: { batch_id: id, label: "  edited  " },
    });
    expect(await get(app, id)).toMatchObject({
      label: "edited",
      renamed: true,
    });
    await app.database.writeIntake({
      operation: "rename",
      request: { batch_id: id, label: null },
    });
    expect(await get(app, id)).toMatchObject({
      label: "scope",
      renamed: false,
    });
    const report = await createMetadataOperations(app).importBibliography({
      format: "csl-json",
      file_name: "papers.json",
      content: JSON.stringify([
        { title: "Imported", DOI: "10.1000/imported" },
        {},
      ]),
    });
    expect(report.items).toMatchObject([
      { disposition: "created" },
      { disposition: "rejected" },
    ]);
    expect(report.intake_batch_id).toBeTruthy();
    const imported = await get(app, report.intake_batch_id!);
    expect(imported).toMatchObject({
      kind: "import",
      origin: "cli",
      label: "papers.json",
      counts: { hits: 1, created: 1, rejected: 1 },
    });
    const page = parseIntakeBatchPage(
      await app.library.intakeBatches({
        operation: "list",
        request: { limit: 1 },
      }),
    );
    expect(page.items).toHaveLength(1);
    expect(page.next_cursor).not.toBeNull();
    const second = parseIntakeBatchPage(
      await app.library.intakeBatches({
        operation: "list",
        request: { limit: 1, cursor: page.next_cursor },
      }),
    );
    expect(second.items[0]?.batch_id).not.toBe(page.items[0]?.batch_id);
  }));
it("persists accepted members when discovery stops before publication and identifies a dead owner", () =>
  fixture(async (app) => {
    const one = intakeObservation("kept"),
      two = intakeObservation("interrupted", { source: "fixture-next" });
    const service = new TopicDiscoveryService(
      {
        searchTopicProvider: async (provider_name) => ({
          provider_name,
          outcome: "EXHAUSTED",
          observations: [provider_name === "fixture" ? one : two],
          relations: [],
          raw_item_count: 1,
          failure: null,
        }),
      },
      {
        observe: async (
          value: unknown,
          options: Parameters<typeof app.identity.observe>[1],
        ) => {
          if (
            (value as { observation_id: string }).observation_id ===
            two.observation_id
          )
            throw new Error("synthetic interruption");
          return app.identity.observe(value, options);
        },
      },
      new ObservationRepository(app.database),
      app.database,
    );
    await expect(
      service.run({
        query: "interrupted\nAND scope",
        providers: [
          { provider_name: "fixture", scan_limit: 10 },
          { provider_name: "fixture-next", scan_limit: 10 },
        ],
      }),
    ).rejects.toThrow("synthetic interruption");
    const page = parseIntakeBatchPage(
      await app.library.intakeBatches({ operation: "list", request: {} }),
    );
    expect(page.items[0]).toMatchObject({
      label: "interrupted\nAND scope",
      state: "finished",
      result: "interrupted",
      counts: { hits: 1, created: 1 },
    });
    const dead = await startIntake(app.database, "import", "dead", {
      format: "ris",
    });
    // A second synthetic batch emulates a process that died without a finally.
    const b = await get(app, dead);
    const deadId = randomUUID() as IntakeBatchId;
    await app.database.writeIntake({
      operation: "create",
      batch: { ...b, batch_id: deadId },
      owner_pid: 2147483647,
    });
    expect((await get(app, deadId)).result).toBe("interrupted");
  }));
it("filters batches with OR and both keyword layers with case-insensitive AND; facets cover the whole result and count papers once", () =>
  fixture(async (app, home) => {
    const a = await startIntake(app.database, "topic", "A", { query: "A" }),
      b = await startIntake(app.database, "topic", "B", { query: "B" });
    for (const [record, id, keywords, terms] of [
      ["a", a, ["Energy", "ENERGY", "Storage"], ["Physics", "Materials"]],
      ["b", b, ["energy"], ["physics"]],
      ["c", b, ["Unrelated"], ["Biology"]],
    ] as const)
      await app.identity.observe(
        intakeObservation(record, {
          keywords: [...keywords],
          terms: [...terms],
        }),
        { intake_batch_id: id },
      );
    await finishIntake(app.database, a, "completed");
    await finishIntake(app.database, b, "completed");
    expect(
      await app.library.facets({
        query: { collection_scope: "all" },
        limit: 10,
      }),
    ).toEqual(
      await app.library.facets({
        query: { intake_batch_ids: [a, b] },
        limit: 10,
      }),
    );
    const query = parseLibrarySearchRequest({
      query: {
        intake_batch_ids: [a, b],
        subject_terms: ["PHYSICS"],
        keywords: ["EnErGy"],
      },
    }).query;
    const page = await app.library.search({ query, limit: 1 });
    expect(page.total_count).toBe(2);
    expect(page.items).toHaveLength(1);
    expect(
      await app.library.facets({ query: { text: "!!!" }, limit: 10 }),
    ).toEqual({
      collection_scope: "all",
      total: 0,
      coverage: { tags: 0, keywords: 0, subject_terms: 0 },
      tags: [],
      keywords: [],
      subject_terms: [],
    });
    const facets = await app.library.facets({ query, limit: 10 });
    expect(facets.total).toBe(2);
    expect(facets.keywords[0]).toEqual({
      value: "ENERGY",
      count: 2,
      tag: null,
    });
    expect(facets.subject_terms[0]).toEqual({ value: "Physics", count: 2 });
    expect(
      (
        await app.library.search({
          query: { ...query, subject_terms: ["physics", "materials"] },
        })
      ).total_count,
    ).toBe(1);
    expect(
      (await app.library.search({ query: { intake_batch_ids: [a] } }))
        .total_count,
    ).toBe(1);
    const detail = await app.library.detail(
      page.items[0]!.literature.literature_id,
    );
    expect(detail.intake_batches).toHaveLength(1);
    expect(detail.literature.metadata.subject_terms.length).toBeGreaterThan(0);
    expect(
      (await app.library.search({ query: { text: "Biology" } })).total_count,
    ).toBe(1);
    await app.maintenance!.refreshIndex!();
    const { createQueryApplication } = await import(
      "../src/bootstrap/application.js"
    );
    const reader = await createQueryApplication(home);
    try {
      const request = {
        query: "Biology",
        scope: { kind: "library" as const },
        kinds: ["metadata" as const],
        versions: { kind: "default" as const },
        budget: { max_items: 10, max_bytes: 65536, token_limit: null },
        continuation: null,
      };
      const bundle = await reader.context!.search(request);
      const knowledge = await reader.knowledgeContext!.search({
        ...request,
        schema_version: 3,
      });
      for (const result of [bundle, knowledge]) {
        expect(result.items).toHaveLength(1);
        const item = result.items[0];
        expect(item?.kind).toBe("metadata");
        if (item?.kind !== "metadata")
          throw new Error("metadata context item is required");
        expect(result.coverage).toBe("partial");
        expect(result.gaps).toContainEqual({
          code: "material-missing",
          literature_id: item.literature_id,
        });
        expect(item.text).toContain("Biology");
      }
    } finally {
      await reader.close();
    }
  }));
it("previews and freezes ordered PDF scope beyond one thousand rows, with disjoint skip counts and idempotent creation", () =>
  fixture(async (app, home) => {
    const { DatabaseSync } = await import("node:sqlite"),
      { canonicalJsonBytes, parseLiteratureId } = await import(
        "@sciretriever/contracts"
      ),
      { createHash } = await import("node:crypto");
    const { createTaskOperations } = await import(
      "../src/entry/task-operations.js"
    );
    const catalog = join(home, "catalog.sqlite");
    if (!catalog) throw new Error("fixture catalog path missing");
    const db = new DatabaseSync(catalog);
    const ids: string[] = [];
    try {
      db.exec("PRAGMA foreign_keys=ON;BEGIN");
      for (let n = 0; n < 1005; n++) {
        const id = randomUUID(),
          meta = randomUUID();
        ids.push(id);
        const metadata = {
          ...EMPTY_METADATA,
          title: `Title ${String(n).padStart(4, "0")}`,
          publication_year: (n % 2) + 2025,
        };
        db.prepare("INSERT INTO meta_literatures VALUES(?,?)").run(meta, id);
        db.prepare("INSERT INTO literatures VALUES(?,?,'published')").run(
          id,
          meta,
        );
        db.prepare(
          "INSERT INTO literature_metadata(literature_id,metadata_revision,metadata_sha256,title,publication_year) VALUES(?,1,?,?,?)",
        ).run(
          id,
          createHash("sha256")
            .update(canonicalJsonBytes(metadata))
            .digest("hex"),
          metadata.title,
          metadata.publication_year,
        );
        db.prepare(
          "UPDATE literature_intake SET intake_at=? WHERE literature_id=?",
        ).run(new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(), id);
      }
      const asset = randomUUID(),
        p = randomUUID();
      db.prepare(
        "INSERT INTO provenances VALUES(?,'user','fixture',NULL,?,NULL,NULL)",
      ).run(p, new Date().toISOString());
      db.prepare(
        "INSERT INTO artifact_objects VALUES(?,?,10,'application/pdf','fixture.pdf')",
      ).run(asset, "1".repeat(64));
      db.prepare(
        "INSERT INTO assets VALUES(?,?,10,'application/pdf','fixture.pdf')",
      ).run(asset, "1".repeat(64));
      db.prepare(
        "INSERT INTO literature_assets VALUES(?,?,?,'primary-pdf',?,NULL)",
      ).run(randomUUID(), ids[0]!, asset, p);
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    await app.database.setAutomaticPdfExhaustion(ids[1]!);
    const selector = {
      kind: "query",
      query: parseLibrarySearchRequest({ query: { collection_scope: "all" } })
        .query,
      sort: "title-desc",
      limit: 3,
    };
    const preview = await app.library.pdfSelection(selector);
    const previewOnly = await app.library.pdfSelection(selector, undefined, {
      previewOnly: true,
    });
    expect(previewOnly).toEqual({ counts: preview.counts, items: [] });
    expect(preview.counts).toEqual({
      collection_scope: "all",
      matched: 1005,
      process: 3,
      skipped_has_pdf: 1,
      skipped_unavailable: 1,
      over_limit: 1000,
    });
    expect(preview.items.map((i) => i.literature_id)).toEqual([
      ids[1004],
      ids[1003],
      ids[1002],
    ]);
    const tasks = createTaskOperations(app)!;
    const job = await tasks.create({
      kind: "acquire-pdf",
      selector,
      idempotency_key: "bounded",
    });
    const read = await tasks.read(job.job_id);
    expect(read.scope).toEqual({ selector, counts: preview.counts });
    expect(read.targets.map((t) => t.literature_id)).toEqual(
      preview.items.map((i) => i.literature_id),
    );
    const complete = await tasks.create({
      kind: "acquire-pdf",
      selector: { ...selector, limit: null },
      idempotency_key: "unlimited",
    });
    expect(complete.selector).toMatchObject({
      schema_version: 4,
      goal: "pdf",
      clear_exhaustion: false,
    });
    expect(
      "frozen_targets" in (complete.selector as Record<string, unknown>),
    ).toBe(false);
    expect((await app.jobs!.targetStageCounts(complete.job_id)).total).toBe(
      1003,
    );
    expect((await tasks.read(complete.job_id)).scope?.counts.process).toBe(
      1003,
    );
    expect((await app.jobs!.getPolicy(complete.job_id))?.max_attempts).toBe(
      1003,
    );
    // Indexed sort with limit:null preserves newest-intake-first ordinal order across pages,
    // and concurrent retries with the same idempotency_key share the in-flight freeze safely.
    const unlimitedIntake = {
      kind: "query" as const,
      query: selector.query,
      sort: "intake-desc" as const,
      limit: null,
    };
    const [concurrentA, concurrentB] = await Promise.all([
      tasks.create({
        kind: "acquire-pdf",
        selector: unlimitedIntake,
        idempotency_key: "unlimited-intake-concurrent",
      }),
      tasks.create({
        kind: "acquire-pdf",
        selector: unlimitedIntake,
        idempotency_key: "unlimited-intake-concurrent",
      }),
    ]);
    expect(concurrentB.job_id).toBe(concurrentA.job_id);
    expect(concurrentA.status).toBe("queued");
    expect(
      "freezing" in (concurrentA.selector as Record<string, unknown>),
    ).toBe(false);
    expect((await app.jobs!.targetStageCounts(concurrentA.job_id)).total).toBe(
      1003,
    );
    const verifyDb = new DatabaseSync(join(home, "catalog.sqlite"));
    try {
      const frozenRows = verifyDb
        .prepare(
          "SELECT ordinal, literature_id FROM execution_targets WHERE job_id=? ORDER BY ordinal ASC",
        )
        .all(concurrentA.job_id);
      const expectedIntakeOrder = ids.slice(2).reverse();
      expect(frozenRows.map((r) => r.ordinal)).toEqual(
        expectedIntakeOrder.map((_, idx) => idx),
      );
      expect(frozenRows.map((r) => String(r.literature_id))).toEqual(
        expectedIntakeOrder,
      );
    } finally {
      verifyDb.close();
    }
    // A later arrival never changes the already saved scope or idempotent receipt.
    await app.identity.observe(intakeObservation("later"));
    expect((await tasks.read(complete.job_id)).scope?.counts.process).toBe(
      1003,
    );
    expect(
      (
        await tasks.create({
          kind: "acquire-pdf",
          selector,
          idempotency_key: "bounded",
        })
      ).job_id,
    ).toBe(job.job_id);
    expect(
      (
        await tasks.create({
          kind: "acquire-pdf",
          selector: { ...selector, limit: null },
          idempotency_key: "unlimited",
          policy: {},
        })
      ).job_id,
    ).toBe(complete.job_id);
    const explicit = await app.library.pdfSelection({
      kind: "literatures",
      literature_ids: ids.slice(0, 3).map(parseLiteratureId),
    });
    expect(explicit.counts).toEqual({
      matched: 3,
      process: 3,
      skipped_has_pdf: 0,
      skipped_unavailable: 0,
      over_limit: 0,
    });
    expect(
      (await tasks.list()).tasks.find((t) => t.job_id === job.job_id)?.scope,
    ).toEqual(read.scope);
  }));

it("uses the first collection time to order and freeze a limited PDF scope", () =>
  fixture(async (app, home) => {
    const { DatabaseSync } = await import("node:sqlite");
    const { createTaskOperations } = await import(
      "../src/entry/task-operations.js"
    );
    const ids: LiteratureId[] = [];
    for (const [n, record] of [
      "older-intake",
      "newer-intake",
      "discovered",
    ].entries()) {
      const observed = intakeObservation(record);
      const decision = await app.identity.observe({
        ...observed,
        provenance: {
          ...observed.provenance,
          observed_at: `2026-01-0${n + 1}T00:00:00.000Z`,
        },
      });
      if (decision.disposition !== "accepted")
        throw new Error("fixture literature was not accepted");
      ids.push(parseLiteratureId(decision.literature_id));
    }
    const older = ids[0]!,
      newer = ids[1]!,
      discovered = ids[2]!;
    await app.database.collectLiteratures([older, newer]);
    await app.writes.run(async () => {
      using db = new DatabaseSync(join(home, "catalog.sqlite"));
      const setTime = db.prepare(
        "UPDATE library_collection_times SET collected_at=? WHERE literature_id=?",
      );
      expect(setTime.run("2026-02-02T00:00:00.000Z", older).changes).toBe(1);
      expect(setTime.run("2026-02-01T00:00:00.000Z", newer).changes).toBe(1);
    });
    const selector = parseAcquirePdfSelector({
      kind: "query",
      query: { collection_scope: "all" },
      sort: "collected-desc",
      limit: 2,
    });
    for (const [sort, expected] of [
      ["intake-desc", [discovered, newer, older]],
      ["collected-desc", [older, newer, discovered]],
    ] as const) {
      const page = await app.library.search({
        query: { collection_scope: "all" },
        sort,
        limit: 3,
      });
      expect(page.items.map((item) => item.literature.literature_id)).toEqual(
        expected,
      );
    }
    const preview = await app.library.pdfSelection(selector);
    const previewOnly = await app.library.pdfSelection(selector, undefined, {
      previewOnly: true,
    });
    expect(previewOnly).toEqual({ counts: preview.counts, items: [] });
    expect(preview.counts).toEqual({
      collection_scope: "all",
      matched: 3,
      process: 2,
      skipped_has_pdf: 0,
      skipped_unavailable: 0,
      over_limit: 1,
    });
    expect(preview.items.map((item) => item.literature_id)).toEqual([
      older,
      newer,
    ]);
    const tasks = createTaskOperations(app)!;
    const job = await tasks.create({
      kind: "acquire-pdf",
      idempotency_key: "collected-order",
      selector,
    });
    const saved = await tasks.read(job.job_id);
    expect(saved.scope).toEqual({ selector, counts: preview.counts });
    expect(saved.targets.map((target) => target.literature_id)).toEqual([
      older,
      newer,
    ]);
  }));

it("keeps explicit PDF and exhausted targets in preview and submission, and retries exhausted targets only on execution", () =>
  fixture(async (app) => {
    const ids: LiteratureId[] = [];
    for (const record of ["has-pdf", "exhausted", "missing-pdf"]) {
      const decision = await app.identity.observe(intakeObservation(record));
      if (decision.disposition !== "accepted")
        throw new Error("fixture literature was not accepted");
      ids.push(parseLiteratureId(decision.literature_id));
    }
    await app.maintenance!.ingestPdf({
      literature_id: ids[0]!,
      bytes: workbenchPdf(),
    });
    await app.database.setAutomaticPdfExhaustion(ids[1]!);
    const selector = { kind: "literatures" as const, literature_ids: ids };
    const preview = await app.library.pdfSelection(selector);
    const previewOnly = await app.library.pdfSelection(selector, undefined, {
      previewOnly: true,
    });
    expect(previewOnly).toEqual({ counts: preview.counts, items: [] });
    expect(preview.counts).toEqual({
      matched: 3,
      process: 3,
      skipped_has_pdf: 0,
      skipped_unavailable: 0,
      over_limit: 0,
    });
    expect(preview.items.map((item) => item.literature_id)).toEqual(ids);
    const queryPreview = await app.library.pdfSelection({
      kind: "query",
      query: { collection_scope: "all" },
      sort: "title-asc",
      limit: null,
    });
    expect(queryPreview.counts).toEqual({
      collection_scope: "all",
      matched: 3,
      process: 1,
      skipped_has_pdf: 1,
      skipped_unavailable: 1,
      over_limit: 0,
    });
    const { createTaskOperations } = await import(
      "../src/entry/task-operations.js"
    );
    const tasks = createTaskOperations(app)!;
    const job = await tasks.create({
      kind: "acquire-pdf",
      selector,
      idempotency_key: "explicit-pdf-retry",
    });
    const saved = await tasks.read(job.job_id);
    expect(saved.scope).toEqual({ selector, counts: preview.counts });
    expect(saved.targets.map((target) => target.literature_id)).toEqual(ids);
    expect(job.selector).toMatchObject({
      schema_version: 4,
      goal: "pdf",
      clear_exhaustion: true,
      selector_ref: { kind: "literatures", count: ids.length },
    });
    expect("frozen_targets" in (job.selector as Record<string, unknown>)).toBe(
      false,
    );
    expect("selector" in (job.selector as Record<string, unknown>)).toBe(false);
    expect(await app.database.hasAutomaticPdfExhaustion(ids[1]!)).toBe(true);
    const acquired: LiteratureId[] = [];
    const completion = new DatabaseCompletionService({
      library: app.library,
      database: app.database,
      writes: app.writes,
      completion: null,
      acquisition: {
        acquire: async ({ literature_id }) => {
          expect(
            await app.database.hasAutomaticPdfExhaustion(literature_id),
          ).toBe(false);
          acquired.push(literature_id);
          return { kind: "exhausted" };
        },
      },
    });
    const runner = new ExecutionTaskService(app.jobs!, app.queue!, {
      completion,
    });
    const results = await runner.runJob(job.job_id);
    expect(results).toHaveLength(3);
    expect(acquired).toEqual([ids[1], ids[2]]);
    expect((await tasks.read(job.job_id)).job.status).toBe("completed");
  }));

it("dispatches v4 query PDF and parse jobs via ProcessingTaskService start and restoreRequested", () =>
  fixture(async (app) => {
    const { createTaskOperations } = await import(
      "../src/entry/task-operations.js"
    );
    const missing = await app.identity.observe(intakeObservation("needs-pdf"));
    const withPdf = await app.identity.observe(
      intakeObservation("needs-parse"),
    );
    if (
      missing.disposition !== "accepted" ||
      withPdf.disposition !== "accepted"
    )
      throw new Error("fixture literature was not accepted");
    const missingId = parseLiteratureId(missing.literature_id);
    const withPdfId = parseLiteratureId(withPdf.literature_id);
    await app.maintenance!.ingestPdf({
      literature_id: withPdfId,
      bytes: workbenchPdf(),
    });
    const tasks = createTaskOperations(app)!;
    const selector = {
      kind: "query" as const,
      query: parseLibrarySearchRequest({ query: { collection_scope: "all" } })
        .query,
      sort: "intake-desc" as const,
      limit: null,
    };
    const acquired: LiteratureId[] = [];
    const parsed: LiteratureId[] = [];
    const makeService = (bootId: string) => {
      const completion = new DatabaseCompletionService({
        library: app.library,
        database: app.database,
        writes: app.writes,
        completion: {
          isReady: async (literature_id: string) => {
            parsed.push(parseLiteratureId(literature_id));
            return true;
          },
          complete: async () => {
            throw new Error("unexpected complete call");
          },
        },
        acquisition: {
          acquire: async ({ literature_id }) => {
            acquired.push(literature_id);
            return { kind: "exhausted" };
          },
        },
      });
      const legacy = new ExecutionTaskService(app.jobs!, app.queue!, {
        completion,
      });
      return new ProcessingTaskService(
        app.jobs!,
        app.queue!,
        { documents: app.documentProcessing!, identity: null },
        legacy,
        bootId,
      );
    };

    // 1. Direct start path through ProcessingTaskService.start
    const pdfJob = await tasks.create({
      kind: "acquire-pdf",
      selector,
      idempotency_key: "v4-direct-pdf",
    });
    const parseJob = await tasks.create({
      kind: "parse-documents",
      selector,
      idempotency_key: "v4-direct-parse",
    });
    const first = makeService("boot-1");
    expect(await first.start(pdfJob.job_id)).toBe(true);
    expect(await first.start(parseJob.job_id)).toBe(true);
    await vi.waitFor(
      async () => {
        expect((await tasks.read(pdfJob.job_id)).job.status).toBe("completed");
        expect((await tasks.read(parseJob.job_id)).job.status).toBe(
          "completed",
        );
      },
      { timeout: 20_000 },
    );
    await first.close();
    expect(acquired).toEqual([missingId]);
    expect(parsed).toEqual([withPdfId]);

    // 2. Restart recovery path through ProcessingTaskService.restoreRequested
    await app.database.clearAutomaticPdfExhaustion(missingId);
    acquired.length = 0;
    parsed.length = 0;
    const restoredPdf = await tasks.create({
      kind: "acquire-pdf",
      selector,
      idempotency_key: "v4-restore-pdf",
    });
    const restoredParse = await tasks.create({
      kind: "parse-documents",
      selector,
      idempotency_key: "v4-restore-parse",
    });
    await app.jobs!.requestStart(restoredPdf.job_id);
    await app.jobs!.requestStart(restoredParse.job_id);
    const restarted = makeService("boot-2");
    await restarted.restoreRequested();
    await vi.waitFor(
      async () => {
        expect((await tasks.read(restoredPdf.job_id)).job.status).toBe(
          "completed",
        );
        expect((await tasks.read(restoredParse.job_id)).job.status).toBe(
          "completed",
        );
      },
      { timeout: 20_000 },
    );
    await restarted.close();
    expect(acquired).toEqual([missingId]);
    expect(parsed).toEqual([withPdfId]);
  }));

it("exhaustively freezes >1,000 FTS hits when limit is null and aligns relevance limit errors", () =>
  fixture(async (app, home) => {
    const { DatabaseSync } = await import("node:sqlite");
    const { createTaskOperations } = await import(
      "../src/entry/task-operations.js"
    );
    const ids: string[] = [];
    const total = 1150;
    const db = new DatabaseSync(join(home, "catalog.sqlite"));
    try {
      db.exec("BEGIN");
      const meta = db.prepare("INSERT INTO meta_literatures VALUES(?,?)");
      const lit = db.prepare("INSERT INTO literatures VALUES(?,?,'published')");
      const md = db.prepare(
        "INSERT INTO literature_metadata(literature_id,metadata_revision,metadata_sha256,title) VALUES(?,1,?,?)",
      );
      const fts = db.prepare(
        "INSERT INTO literature_search_fts(literature_id,title) VALUES(?,?)",
      );
      const hash = "c".repeat(64);
      for (let i = 0; i < total; i++) {
        const id = randomUUID();
        ids.push(id);
        const title =
          i < 20
            ? `Catalyst zeolite sample ${String(i).padStart(4, "0")}`
            : `Catalyst sample ${String(i).padStart(4, "0")}`;
        meta.run(id, id);
        lit.run(id, id);
        md.run(id, hash, title);
        fts.run(id, title.toLowerCase());
      }
      const p = randomUUID();
      const a = randomUUID();
      const asset = randomUUID();
      db.prepare(
        "INSERT INTO provenances VALUES(?,'user','fixture',NULL,'2026-01-01T00:00:00Z',NULL,NULL)",
      ).run(p);
      db.prepare(
        "INSERT INTO artifact_objects VALUES(?,?,4,'application/pdf','objects/fts.pdf')",
      ).run(a, hash);
      db.prepare(
        "INSERT INTO assets VALUES(?,?,4,'application/pdf','objects/fts.pdf')",
      ).run(asset, hash);
      for (let i = 0; i < 2; i++)
        db.prepare(
          "INSERT INTO literature_assets VALUES(?,?,?,'primary-pdf',?,NULL)",
        ).run(randomUUID(), ids[i]!, asset, p);
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    const baseQuery = parseLibrarySearchRequest({
      query: { text: "catalyst" },
    }).query;
    const unlimited = {
      kind: "query" as const,
      query: baseQuery,
      sort: "relevance" as const,
      limit: null,
    };
    const preview = await app.library.pdfSelection(unlimited, undefined, {
      previewOnly: true,
    });
    expect(preview.counts).toEqual({
      collection_scope: "all",
      matched: 1150,
      process: 1148,
      skipped_has_pdf: 2,
      skipped_unavailable: 0,
      over_limit: 0,
    });
    const tasks = createTaskOperations(app)!;
    const job = await tasks.create({
      kind: "acquire-pdf",
      selector: unlimited,
      idempotency_key: "fts-exhaustive-1148",
    });
    expect((await app.jobs!.targetStageCounts(job.job_id)).total).toBe(1148);
    expect((await tasks.read(job.job_id)).scope?.counts.process).toBe(1148);

    const overRelevanceWindow = { ...unlimited, limit: 1001 };
    await expect(
      app.library.pdfSelection(overRelevanceWindow, undefined, {
        previewOnly: true,
      }),
    ).rejects.toMatchObject({ code: "library-sort-scope-limit" });
    await expect(
      tasks.create({
        kind: "acquire-pdf",
        selector: overRelevanceWindow,
        idempotency_key: "fts-over-relevance-1001",
      }),
    ).rejects.toMatchObject({ code: "library-sort-scope-limit" });

    // Small FTS hit set (20 matches, 18 eligible) with limit: 5000 succeeds in both preview and freeze.
    const smallLargeLimit = {
      kind: "query" as const,
      query: parseLibrarySearchRequest({ query: { text: "zeolite" } }).query,
      sort: "relevance" as const,
      limit: 5000,
    };
    const smallPreview = await app.library.pdfSelection(
      smallLargeLimit,
      undefined,
      { previewOnly: true },
    );
    expect(smallPreview.counts).toEqual({
      collection_scope: "all",
      matched: 20,
      process: 18,
      skipped_has_pdf: 2,
      skipped_unavailable: 0,
      over_limit: 0,
    });
    const smallSelection = await app.library.pdfSelection(smallLargeLimit);
    expect(smallSelection.items).toHaveLength(18);
    const smallJob = await tasks.create({
      kind: "acquire-pdf",
      selector: smallLargeLimit,
      idempotency_key: "fts-small-limit-5000",
    });
    expect((await app.jobs!.targetStageCounts(smallJob.job_id)).total).toBe(18);
  }));

it("hides, blocks, cleans up cancelled and recovers leftover freezing jobs", () =>
  fixture(async (app) => {
    const created = await app.identity.observe(
      intakeObservation("freezing-lit"),
    );
    if (created.disposition !== "accepted")
      throw new Error("fixture literature was not accepted");
    const litId = parseLiteratureId(created.literature_id);
    const makeFreezing = async (
      key: string,
      opts?: { readonly job_id?: string; readonly created_at?: string },
    ) => {
      const jobId = opts?.job_id ?? `job-${key}`;
      const selector = parseAcquirePdfSelector({
        kind: "query",
        query: { collection_scope: "all" },
        sort: "intake-desc",
        limit: 1,
      });
      return app.jobs!.createJob({
        target_kind: "selector",
        selector: {
          schema_version: 4,
          goal: "pdf",
          selector_ref: selector,
          scope: {
            selector,
            counts: {
              matched: 1,
              process: 1,
              skipped_has_pdf: 0,
              skipped_unavailable: 0,
              over_limit: 0,
            },
          },
          clear_exhaustion: false,
          freezing: true,
        },
        policy_version: "freeze-test",
        policy: { max_attempts: 10 },
        idempotency_key: key,
        ...(opts?.created_at ? { created_at: opts.created_at } : {}),
        targets: [
          {
            target_id: `target-${randomUUID()}`,
            job_id: jobId,
            ordinal: 0,
            literature_id: litId,
            version_role: "published",
            stage: "queued",
            disposition: "pending",
            next_eligible_at: null,
          },
        ],
        job_id: jobId,
      });
    };

    const cancelled = await makeFreezing("freeze-cancel");
    expect((await app.jobs!.listJobs()).map((j) => j.job_id)).not.toContain(
      cancelled.job_id,
    );
    expect(await app.jobs!.requestStart(cancelled.job_id)).toBeNull();
    expect(await app.jobs!.claimTarget(cancelled.job_id)).toBeNull();
    await app.jobs!.controlJob(
      cancelled.job_id,
      "cancelled",
      new Date().toISOString(),
    );
    expect(await app.jobs!.abortFreezingJob(cancelled.job_id)).toEqual({
      deleted: true,
    });
    expect(await app.jobs!.getJob(cancelled.job_id)).toBeNull();

    const crashed = await makeFreezing("freeze-crash");
    const inFlight = await makeFreezing("freeze-inflight");
    const releaseInFlight = app.jobs!.trackFreezing(inFlight.job_id);
    try {
      // Fresh freezing jobs are not swept prematurely by recovery.
      await app.jobs!.recover("boot-fresh");
      expect(await app.jobs!.getJob(crashed.job_id)).not.toBeNull();
      expect(await app.jobs!.getJob(inFlight.job_id)).not.toBeNull();

      // Past the staleness threshold, unowned leftovers are swept while in-process freezes stay intact.
      const futureNow = new Date(Date.now() + 20 * 60_000).toISOString();
      await app.jobs!.recover("boot-stale", futureNow);
      expect(await app.jobs!.getJob(crashed.job_id)).toBeNull();
      expect((await app.jobs!.targetStageCounts(crashed.job_id)).total).toBe(0);
      expect(await app.jobs!.getJob(inFlight.job_id)).not.toBeNull();
    } finally {
      releaseInFlight();
    }
    const finalNow = new Date(Date.now() + 20 * 60_000).toISOString();
    await app.jobs!.recover("boot-cleanup", finalNow);
    expect(await app.jobs!.getJob(inFlight.job_id)).toBeNull();
    expect((await app.jobs!.targetStageCounts(inFlight.job_id)).total).toBe(0);

    // Unowned fresh freezing job is rejected on retry without deleting it; once stale, retry replaces it.
    const { createHash } = await import("node:crypto");
    const { canonicalJsonBytes } = await import("@sciretriever/contracts");
    const { createTaskOperations } = await import(
      "../src/entry/task-operations.js"
    );
    const tasks = createTaskOperations(app)!;
    const retrySelector = parseAcquirePdfSelector({
      kind: "query",
      query: { collection_scope: "all" },
      sort: "intake-desc",
      limit: 1,
    });
    const freshKey = "unowned-fresh-retry";
    const freshId = `job-${createHash("sha256")
      .update(canonicalJsonBytes({ idempotency_key: freshKey }))
      .digest("hex")
      .slice(0, 32)}`;
    await makeFreezing(freshKey, { job_id: freshId });
    await expect(
      tasks.create({
        kind: "acquire-pdf",
        selector: retrySelector,
        idempotency_key: freshKey,
      }),
    ).rejects.toThrow("execution job is still freezing");
    expect(await app.jobs!.getJob(freshId)).not.toBeNull();

    const staleKey = "unowned-stale-retry";
    const staleId = `job-${createHash("sha256")
      .update(canonicalJsonBytes({ idempotency_key: staleKey }))
      .digest("hex")
      .slice(0, 32)}`;
    await makeFreezing(staleKey, {
      job_id: staleId,
      created_at: new Date(Date.now() - 20 * 60_000).toISOString(),
    });
    const replaced = await tasks.create({
      kind: "acquire-pdf",
      selector: retrySelector,
      idempotency_key: staleKey,
    });
    expect(replaced.job_id).toBe(staleId);
    expect("freezing" in (replaced.selector as Record<string, unknown>)).toBe(
      false,
    );
    expect((await app.jobs!.targetStageCounts(staleId)).total).toBe(1);
  }));
