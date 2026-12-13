import { expect, it, vi } from "vitest";
import { archiveFixture } from "./archive-fixture.js";
import type {
  DraftOutcome,
  ParseDocumentReceipt,
} from "@sciretriever/contracts";
import { ParsingFailure } from "../src/parsing/ports.js";
import { AgentFailure } from "../src/agents/protocol.js";
import { createQueryApplication } from "../src/bootstrap/application.js";
import { executeQuery } from "../src/entry/query-operations.js";

interface ParseProgress {
  readonly run_id: string;
  readonly step: string;
  readonly phase: string;
  readonly status: string;
  readonly reason: string | null;
  readonly receipt?: ParseDocumentReceipt;
}
async function assertStepReceipt(
  e: Awaited<ReturnType<typeof archiveFixture>>,
  jobId: string,
  receipt: ParseDocumentReceipt,
) {
  const detail = (await e.app.database.review("task-run", {
    job_id: jobId,
  })) as {
    items: { steps: ParseProgress[]; archive: { steps: ParseProgress[] } }[];
  };
  expect(
    detail.items[0]!.steps.find((s) => s.step === "parse")!.receipt,
  ).toEqual(receipt);
  expect(
    detail.items[0]!.archive.steps.find((s) => s.step === "parse")!.receipt,
  ).toEqual(receipt);
}

it("parses first when needed, builds a durable archive, reuses the parse and model steps and records versions", async () => {
  const e = await archiveFixture();
  try {
    const { id, submit } = e;
    const drafts = vi.spyOn(e.app.draftDocuments, "publish");
    const parsing = vi.spyOn(e.app.documentProcessing, "parseDocuments");
    expect((await e.app.archive.status(id)).missing_step).toBe("raw-parse");
    // Archiving starts with parsing (Owner 2026-10-30).
    const first = await submit("archive-first");
    expect(e.parseCalls).toBe(1);
    expect(drafts).toHaveBeenCalledOnce();
    const draft: DraftOutcome = await drafts.mock.results[0]!.value;
    expect(draft).toMatchObject({
      status: "formed",
      default_changed: true,
      default_text_level: "draft",
    });
    const receipt: ParseDocumentReceipt = await parsing.mock.results[0]!.value;
    const progress = (first.archive.steps as ParseProgress[]).find(
      (s) => s.step === "parse",
    )!;
    expect(progress).toMatchObject({
      phase: "completed",
      status: "done",
      reason: null,
      receipt,
    });
    await assertStepReceipt(e, first.job.job_id, receipt);
    // A mismatched receipt cannot update either the step or its event.
    for (const invalid of [
      { ...receipt, literature_id: "00000000-0000-0000-0000-000000000999" },
      { ...receipt, asset_id: "00000000-0000-0000-0000-000000000999" },
      { ...receipt, asset_sha256: "f".repeat(64) },
    ]) {
      await expect(
        e.app.database.archive("parse", {
          run_id: progress.run_id,
          literature_id: id,
          asset_id: e.asset.asset_id,
          status: "done",
          reason: null,
          elapsed_ms: 9999,
          receipt: invalid,
        }),
      ).rejects.toMatchObject({ code: "archive-parse-receipt-invalid" });
      expect(
        (await e.app.processingTasks!.read(first.job.job_id)).archive.steps,
      ).toEqual(first.archive.steps);
    }
    expect(
      first.failures,
      JSON.stringify(await e.app.archive.status(id)),
    ).toEqual([]);
    const state = await e.app.archive.status(id);
    expect(state.status).toBe("READY");
    // arrange, proofread, render, layers, metadata, references, tags, translate, align
    expect(
      state.parts[0]!.steps.filter((s) => s.status === "done"),
    ).toHaveLength(9);
    expect(state.parts[0]!.content_version).toMatch(/^[a-f0-9]{64}$/);
    expect(state.description_version).toMatch(/^[a-f0-9]{64}$/);
    const calls = e.modelCalls,
      parseCalls = e.parseCalls;
    const repeat = await submit("archive-repeat");
    expect(
      (repeat.archive.steps as ParseProgress[]).filter(
        (s) => s.step === "parse",
      ),
    ).toEqual([]);
    expect(e.modelCalls).toBe(calls);
    expect(e.parseCalls).toBe(parseCalls);
    const events = (await e.app.archive.query({
      operation: "events",
      request: { after: 0, limit: 100 },
    })) as { kind: string }[];
    expect(events.some((x) => x.kind === "content-version-changed")).toBe(true);
    expect(events.some((x) => x.kind === "description-version-changed")).toBe(
      true,
    );
    expect((await e.app.library.detail(id)).literature.status).toBe("READY");
    await e.reopen();
    expect(
      (await e.app.processingTasks!.read(first.job.job_id)).archive.steps,
    ).toEqual(first.archive.steps);
    await assertStepReceipt(e, first.job.job_id, receipt);
  } finally {
    await e.close();
  }
}, 0);

it("continues archiving when the separately committed parse draft fails", async () => {
  let inspections = 0;
  const e = await archiveFixture({
    offline: true,
    textLayer: (text) => {
      if (++inspections === 1)
        throw new Error("Synthetic page tools temporarily unavailable");
      return text;
    },
  });
  const drafts = vi.spyOn(e.app.draftDocuments, "publish");
  try {
    const result = await e.submit("archive-after-draft-failure");
    expect(result.failures).toEqual([]);
    expect(await drafts.mock.results[0]!.value).toMatchObject({
      status: "failed",
      failure_code: "page-tools-unavailable",
    });
    expect((await e.app.archive.status(e.id)).status).toBe("READY");
    expect(e.parseCalls).toBe(1);
    expect(await e.app.database.draftCurrent(e.asset.asset_id)).toBeNull();
    const receipt = (result.archive.steps as ParseProgress[]).find(
      (s) => s.step === "parse",
    )!.receipt!;
    expect(receipt.draft).toMatchObject({
      status: "failed",
      failure_code: "page-tools-unavailable",
    });
    await e.reopen();
    await assertStepReceipt(e, result.job.job_id, receipt);
  } finally {
    drafts.mockRestore();
    await e.close();
  }
}, 30_000);

it("persists the parse failure receipt with its own step reason before stopping archiving", async () => {
  const e = await archiveFixture({ offline: true });
  try {
    e.setParseHook(async () => {
      throw new ParsingFailure("parser-unavailable");
    });
    const result = await e.submit("archive-raw-failure-receipt");
    const step = (result.archive.steps as ParseProgress[]).find(
      (s) => s.step === "parse",
    )!;
    expect(step).toMatchObject({
      phase: "stopped",
      status: "failed",
      reason: "parser-unavailable",
      receipt: {
        profiles: [{ status: "failed", failure_code: "parser-unavailable" }],
        draft: { status: "not-formed", reason: "raw-parse-failed" },
      },
    });
    expect(e.modelCalls).toBe(0);
    await e.reopen();
    await assertStepReceipt(e, result.job.job_id, step.receipt!);
  } finally {
    await e.close();
  }
}, 30_000);

it("accepts old parse progress without a receipt and never inherits an earlier attempt's receipt", async () => {
  const e = await archiveFixture({ offline: true });
  try {
    const result = await e.submit("archive-legacy-parse-progress");
    const step = (result.archive.steps as ParseProgress[]).find(
      (s) => s.step === "parse",
    )!;
    expect(step.receipt).toBeDefined();
    for (const status of ["running", "done"]) {
      await e.app.database.archive("parse", {
        run_id: step.run_id,
        literature_id: e.id,
        asset_id: e.asset.asset_id,
        status,
        reason: null,
        elapsed_ms: 0,
      });
      const history = await e.app.processingTasks!.read(result.job.job_id);
      expect(
        (history.archive.steps as ParseProgress[]).find(
          (s) => s.step === "parse",
        ),
      ).not.toHaveProperty("receipt");
      const detail = (await e.app.database.review("task-run", {
        job_id: result.job.job_id,
      })) as {
        items: {
          steps: ParseProgress[];
          archive: { steps: ParseProgress[] };
        }[];
      };
      expect(
        detail.items[0]!.steps.find((s) => s.step === "parse"),
      ).not.toHaveProperty("receipt");
      expect(
        detail.items[0]!.archive.steps.find((s) => s.step === "parse"),
      ).not.toHaveProperty("receipt");
    }
  } finally {
    await e.close();
  }
}, 30_000);

// Reached 2.2 s under Full (36/12) load, too close to the 5 s default.
it("records parser pages, per-step usage and batch consolidation independently", async () => {
  const e = await archiveFixture();
  try {
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    await e.submit("statistics");
    const stats = (await e.app.archive.query({
      operation: "stats",
      request: {},
    })) as {
      parsing: { profile: string; pages: number; elapsed_ms: number }[];
      steps: { step: string; calls: number; input_tokens: number }[];
      hooks: { state: string; count: number }[];
    };
    expect(stats.parsing).toHaveLength(2);
    expect(stats.parsing.every((s) => s.pages === 1 && s.elapsed_ms >= 0)).toBe(
      true,
    );
    expect(stats.steps.find((s) => s.step === "metadata")).toMatchObject({
      calls: 1,
      input_tokens: 100,
    });
    expect(stats.steps.find((s) => s.step === "tags")).toMatchObject({
      calls: 2,
      input_tokens: 200,
    });
    expect(stats.hooks).toContainEqual({ state: "done", count: 1 });
  } finally {
    await e.close();
  }
}, 30_000);

// Reached 2.1 s under Full (36/12) load, too close to the 5 s default.
it("does not roll back a ready archive when the once-per-batch consolidation hook fails", async () => {
  const e = await archiveFixture();
  try {
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    const hook = vi
      .spyOn(e.app.tags, "consolidate")
      .mockRejectedValue(new Error("synthetic consolidation failure"));
    await e.submit("hook-failure");
    expect((await e.app.archive.status(e.id)).status).toBe("READY");
    expect(hook).toHaveBeenCalledTimes(1);
    await e.submit("hook-failure");
    expect(hook).toHaveBeenCalledTimes(1);
    expect(
      await e.app.archive.query({ operation: "stats", request: {} }),
    ).toMatchObject({ hooks: [{ state: "failed", count: 1 }] });
  } finally {
    vi.restoreAllMocks();
    await e.close();
  }
}, 30_000);

// Reached 2.4 s under Full (36/12) load, too close to the 5 s default.
it("archives a single deployment-profile parse without references and reports the nonblocking gap", async () => {
  const e = await archiveFixture();
  try {
    e.setText(
      "# Abstract\n\nFixture Author studies synthetic spectroscopy.\n\n# Introduction\n\nA complete synthetic study.\n\n# Conclusion\n\nSpectroscopy is the main theme.\n",
    );
    await e.app.documentProcessing.parseDocuments({
      ...e.rawParseRequest,
      profiles: ["vlm-engine"],
    });
    await e.submit("single-profile-without-references");
    const state = await e.app.archive.status(e.id);
    expect(state.status).toBe("READY");
    expect(state.parts[0]!.raw_profiles).toEqual(["vlm-engine"]);
    expect(state.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          step: "references",
          reason: "references-missing",
          affects_readiness: false,
        }),
      ]),
    );
    expect(state.parts[0]!.steps.find((s) => s.step === "tags")?.status).toBe(
      "done",
    );
    expect(e.parseCalls).toBe(1);
  } finally {
    await e.close();
  }
}, 30_000);

it("keeps running references, tags, translate and align when a preprint misses publication_form, while still blocking READY and skipping excluded papers", async () => {
  const e = await archiveFixture();
  try {
    const original = (await e.app.database.getLiterature(e.id))!;
    await e.app.database.putLiterature({
      ...original,
      version_role: "preprint",
      metadata: {
        ...original.metadata,
        publication_form: null,
        article_kind: null,
      },
    });
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    const { archiveModel } = await import("./archive-fixture.js");
    let articleKind: "research-article" | "correction-or-editorial" =
      "research-article";
    e.setModel((input) => {
      if (input.method === "archive-metadata-dsh-v5") {
        const fragments = input.fragments as { fragment_id: string }[];
        const id = fragments[0]!.fragment_id;
        return {
          proposals: [
            {
              field: "title",
              value: "Synthetic preprint paper",
              fragment_ids: [id],
            },
            {
              field: "authors",
              value: [
                {
                  kind: "person",
                  display_name: "Fixture Author",
                  given_name: "Fixture",
                  family_name: "Author",
                  orcid: null,
                  affiliations: [],
                },
              ],
              fragment_ids: [id],
            },
            { field: "publication_year", value: 2026, fragment_ids: [id] },
            { field: "article_kind", value: articleKind, fragment_ids: [id] },
            { field: "language", value: "en", fragment_ids: [id] },
          ],
        };
      }
      return archiveModel(input);
    });
    await e.submit("preprint-missing-publication-form");
    const state = await e.app.archive.status(e.id);
    expect(state.status).toBe("ARCHIVE_FAILED");
    const stepByName = (name: string) =>
      state.parts[0]!.steps.find((s) => s.step === name);
    expect(stepByName("metadata")).toMatchObject({
      status: "failed",
      reason: "metadata-missing:publication_form",
    });
    for (const step of ["references", "tags", "translate", "align"])
      expect(stepByName(step)?.status, step).toBe("done");

    // Excluded article_kind still skips references and tags when metadata fails.
    articleKind = "correction-or-editorial";
    const meta = await e.app.metadataFields.read(e.id);
    await e.app.metadataFields.edit({
      literature_id: e.id,
      expected_revision: meta.metadata_revision,
      set: [{ field: "article_kind", value: "correction-or-editorial" }],
      unlock: [],
    });
    const excludedRun = await e.submit(
      "excluded-after-metadata",
      undefined,
      "metadata",
    );
    const excludedDetail = (await e.app.database.review("task-run", {
      job_id: excludedRun.job.job_id,
    })) as { items: { steps: { step: string }[] }[] };
    const ranSteps = excludedDetail.items[0]!.steps.map((s) => s.step);
    expect(ranSteps).not.toContain("references");
    expect(ranSteps).not.toContain("tags");
    expect((await e.app.archive.status(e.id)).status).toBe("EXCLUDED");
  } finally {
    await e.close();
  }
}, 30_000);

it("records actual usage for failed tags steps and for end-of-batch consolidation across step tables, stats and estimate history", async () => {
  const e = await archiveFixture();
  try {
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    const { archiveModel } = await import("./archive-fixture.js");
    let forceTagFailure = true;
    e.setModel((input) => {
      if (forceTagFailure && input.task === "select")
        return {
          choices: [
            {
              topic_index: 0,
              tag_id: null,
              create: {
                name_zh: "钴酸锂",
                name_en: "Lithium cobalt oxide",
                aliases: ["LiCoO2"],
                definition: {
                  includes: "Lithium cobalt oxide",
                  excludes: "Other oxides",
                },
                parent_id: null,
                category: null,
                kind: "compound",
              },
              rejected_candidates: [],
            },
          ],
        };
      return archiveModel(input);
    });
    const failedRun = await e.submit("failed-tags-usage");
    const failedDetail = (await e.app.database.review("task-run", {
      job_id: failedRun.job.job_id,
    })) as {
      items: {
        steps: {
          step: string;
          status: string;
          reason: string | null;
          calls: number;
          input_tokens: number;
          output_tokens: number;
        }[];
        archive: {
          steps: {
            step: string;
            status: string;
            usage: {
              calls: number;
              input_tokens: number | null;
              output_tokens: number | null;
              usage_complete: boolean;
            };
          }[];
        };
      }[];
    };
    const failedTaskStep = failedDetail.items[0]!.steps.find(
      (s) => s.step === "tags",
    )!;
    expect(failedTaskStep).toMatchObject({
      status: "failed",
      reason: "tags-empty",
      calls: 2,
      input_tokens: 200,
      output_tokens: 100,
    });
    const failedArchiveStep = failedDetail.items[0]!.archive.steps.find(
      (s) => s.step === "tags",
    )!;
    expect(failedArchiveStep.usage).toMatchObject({
      calls: 2,
      input_tokens: 200,
      output_tokens: 100,
      usage_complete: true,
    });
    const statsAfterFail = (await e.app.archive.query({
      operation: "stats",
      request: {},
    })) as {
      steps: {
        step: string;
        calls: number;
        input_tokens: number;
        output_tokens: number;
      }[];
    };
    expect(statsAfterFail.steps.find((s) => s.step === "tags")).toMatchObject({
      calls: 2,
      input_tokens: 200,
      output_tokens: 100,
    });

    // Now succeed and verify end-of-batch consolidation is recorded in steps, stats and durable history.
    forceTagFailure = false;
    const okRun = await e.submit("consolidate-usage");
    const okDetail = (await e.app.database.review("task-run", {
      job_id: okRun.job.job_id,
    })) as {
      batch_steps: {
        step: string;
        status: string;
        calls: number;
        input_tokens: number;
        output_tokens: number;
      }[];
    };
    expect(okDetail.batch_steps).toContainEqual(
      expect.objectContaining({
        step: "consolidate",
        status: "done",
        calls: 1,
        input_tokens: 100,
        output_tokens: 50,
      }),
    );
    const statsAfterOk = (await e.app.archive.query({
      operation: "stats",
      request: {},
    })) as {
      steps: {
        step: string;
        calls: number;
        input_tokens: number;
        output_tokens: number;
      }[];
    };
    expect(
      statsAfterOk.steps.find((s) => s.step === "consolidate"),
    ).toMatchObject({
      calls: 1,
      input_tokens: 100,
      output_tokens: 50,
    });
    // Even after 7-day agent_sessions cleanup, consolidate estimate history remains available.
    const { DatabaseSync } = await import("node:sqlite");
    const { join } = await import("node:path");
    const { createQueryApplication } = await import(
      "../src/bootstrap/application.js"
    );
    const { executeQuery } = await import("../src/entry/query-operations.js");
    const rawDb = new DatabaseSync(join(e.home, "catalog.sqlite"));
    try {
      rawDb.exec("DELETE FROM agent_sessions WHERE role='tag-consolidation'");
    } finally {
      rawDb.close();
    }
    const q = await createQueryApplication(e.home);
    try {
      expect(
        await executeQuery(q, "usage-estimate", {
          kind: "tags",
          request: { operation: "consolidate" },
        }),
      ).toMatchObject({
        available: true,
        components: [
          {
            kind: "consolidate",
            sample_count: 1,
            input_tokens: [100, 100],
            output_tokens: [50, 50],
          },
        ],
      });
    } finally {
      await q.close();
    }
  } finally {
    await e.close();
  }
}, 30_000);

it("reports provider usage on failed model calls and null (unrecorded) instead of 0 when omitted", async () => {
  const e = await archiveFixture();
  try {
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    await e.submit("failed-usage-baseline");
    for (const c of [
      {
        key: "with-usage",
        reply: () => ({ truncated: true }),
        tokens: { input_tokens: 100, output_tokens: 50 },
        ok: true,
      },
      {
        key: "without-usage",
        reply: () => {
          throw new AgentFailure("agent-remote", false, { http_status: 503 });
        },
        tokens: { input_tokens: null, output_tokens: null },
        ok: false,
      },
    ]) {
      e.setModel(c.reply);
      const run = await e.submit(c.key, undefined, "tags");
      const q = await createQueryApplication(e.home);
      try {
        const d = (await executeQuery(q, "task-run", {
          job_id: run.job.job_id,
        })) as Record<string, unknown>;
        const item = (d.items as Record<string, unknown>[])[0]!;
        const want = { calls: 1, ...c.tokens };
        const steps = item.steps as Record<string, unknown>[];
        const aSteps = (item.archive as { steps: Record<string, unknown>[] })
          .steps;
        expect([d.usage, item.usage], c.key).toMatchObject([want, want]);
        expect(
          steps.find((s) => s.step === "tags"),
          c.key,
        ).toMatchObject({ status: "failed", ...want, usage_complete: c.ok });
        expect(
          aSteps.find((s) => s.step === "tags")?.usage,
          c.key,
        ).toMatchObject({ ...want, usage_complete: c.ok });
      } finally {
        await q.close();
      }
    }
  } finally {
    await e.close();
  }
}, 40_000);
