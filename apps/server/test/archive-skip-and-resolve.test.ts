import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseAsset, sha256, type ArchiveIssue } from "@sciretriever/contracts";
import { runCli } from "../src/cli/main.js";
import { ParsingFailure } from "../src/parsing/ports.js";
import { workbenchPdf } from "../src/workbench/synthetic-fixture.js";
import { archiveFixture } from "./archive-fixture.js";

async function attachSupplementaryPdf(
  e: Awaited<ReturnType<typeof archiveFixture>>,
  tag: string,
) {
  const bytes = workbenchPdf(`10.1000/${tag}`);
  const stage = await e.app.files.stage({ maxBytes: bytes.length });
  await stage.write(bytes);
  const path = `objects/${tag}.pdf`;
  await e.app.files.publish(stage, path);
  await stage.discard();
  const asset = parseAsset({
    asset_id: randomUUID(),
    sha256: await sha256(bytes),
    size_bytes: bytes.length,
    media_type: "application/pdf",
    path,
  });
  await e.app.database.putLiteratureAsset({
    literature_asset_id: randomUUID(),
    literature_id: e.id,
    asset,
    role: "supplementary-pdf",
    source_url: null,
    provenance: {
      provenance_id: randomUUID(),
      source_kind: "user",
      source_name: "fixture",
      source_record_id: null,
      observed_at: "2026-12-05T00:00:00Z",
      input_sha256: asset.sha256,
      parameters_sha256: null,
    },
  });
  return asset;
}

describe("ADR 0079: archive failure skipping, skipped_steps, and resolve redo/acknowledge", () => {
  it("keeps building supplementary PDFs when main PDF parse fails and records skipped_steps without fake step receipts", async () => {
    const e = await archiveFixture();
    try {
      const supplement = await attachSupplementaryPdf(e, "si-main-parse-fail");
      const originalParse = e.app.rawParsing!.parseAsset.bind(
        e.app.rawParsing!,
      );
      const parseSpy = vi
        .spyOn(e.app.rawParsing!, "parseAsset")
        .mockImplementation((assetId, ...rest) =>
          assetId === e.asset.asset_id
            ? Promise.reject(new ParsingFailure("parser-unavailable"))
            : originalParse(assetId, ...rest),
        );
      await e.submit("main-parse-fail-si-ok");
      parseSpy.mockRestore();
      const status = await e.app.archive.status(e.id);
      expect(status.status).toBe("ARCHIVE_FAILED");
      expect(status.missing_step).toBe("raw-parse");

      // Main PDF failed at parse: skipped_steps recorded on the parse issue,
      // and NO step receipts written for skipped steps.
      const mainPart = status.parts.find((p) => p.part === "main")!;
      expect(mainPart.steps).toEqual([]);
      const parseIssue = status.issues.find(
        (i) => i.asset_id === e.asset.asset_id && i.step === "parse",
      )!;
      expect(parseIssue).toMatchObject({
        part: "main",
        step: "parse",
        reason: "parser-unavailable",
        affects_readiness: true,
        resolution: null,
      });
      expect(parseIssue.skipped_steps).toEqual(
        expect.arrayContaining([
          "arrange",
          "proofread",
          "render",
          "metadata",
          "references",
          "tags",
        ]),
      );

      // Supplementary PDF completed independently (spec 6.8).
      const siPart = status.parts.find(
        (p) => p.asset_id === supplement.asset_id,
      )!;
      expect(siPart.content_version).toMatch(/^[a-f0-9]{64}$/u);
      expect(siPart.steps.map((s) => [s.step, s.status])).toEqual([
        ["arrange", "done"],
        ["proofread", "done"],
        ["render", "done"],
      ]);

      // Clearing the parse fault and calling resolve(redo) finishes main while
      // reusing supplementary work.
      const redo = (await e.app.archive.resolve({
        issue_ids: [parseIssue.issue_id],
        resolution: "redo",
      })) as { job: { job_id: string } };
      await vi.waitFor(
        async () => {
          expect((await e.app.jobs!.getJob(redo.job.job_id))?.status).toBe(
            "completed",
          );
        },
        { timeout: 20_000 },
      );
      const after = await e.app.archive.status(e.id);
      expect(after.status).toBe("READY");
      expect(
        after.issues.find((i) => i.issue_id === parseIssue.issue_id)
          ?.resolution,
      ).toBe("continue");
      expect(redo.job.job_id).toBeTruthy();
    } finally {
      await e.close();
    }
  }, 30_000);

  it("skips dependent steps on proofread failure without writing their receipts, merges same-paper redo issues and reuses unchanged steps", async () => {
    const e = await archiveFixture();
    try {
      await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
      const supplement = await attachSupplementaryPdf(e, "si-merge-redo");

      // Fail main proofread -> skips render and later main steps, no receipts for skipped steps.
      const failProofread = vi
        .spyOn(e.app.archiveText!, "proofread")
        .mockImplementationOnce(async () => {
          throw Object.assign(new Error("synthetic proofread failure"), {
            code: "proofread-failed",
          });
        });
      await e.submit("fail-main-proofread");
      failProofread.mockRestore();

      const afterProofreadFail = await e.app.archive.status(e.id);
      const mainPart = afterProofreadFail.parts.find((p) => p.part === "main")!;
      expect(mainPart.steps.map((s) => s.step)).toEqual([
        "arrange",
        "proofread",
      ]);
      const proofreadIssue = afterProofreadFail.issues.find(
        (i) => i.asset_id === e.asset.asset_id && i.step === "proofread",
      )!;
      expect(proofreadIssue.skipped_steps).toEqual(
        expect.arrayContaining(["render", "metadata", "references", "tags"]),
      );
      expect(proofreadIssue.skipped_steps).not.toContain("arrange");
      expect(proofreadIssue.skipped_steps).not.toContain("proofread");

      // Supplementary PDF still ran to completion!
      const siPart = afterProofreadFail.parts.find(
        (p) => p.asset_id === supplement.asset_id,
      )!;
      expect(siPart.content_version).toMatch(/^[a-f0-9]{64}$/u);

      // Now recover proofread, but fail both references and tags so the paper has
      // TWO unresolved issues at once (references and tags skip nothing).
      const failRefs = vi
        .spyOn(e.app.archiveReferences, "build")
        .mockRejectedValueOnce(
          Object.assign(new Error("synthetic refs failure"), {
            code: "references-failed",
          }),
        );
      const failTags = vi.spyOn(e.app.tags, "build").mockRejectedValueOnce(
        Object.assign(new Error("synthetic tags failure"), {
          code: "tags-failed",
        }),
      );
      await e.submit("fail-refs-and-tags");
      failRefs.mockRestore();
      failTags.mockRestore();

      const twoIssuesState = await e.app.archive.status(e.id);
      expect(twoIssuesState.status).toBe("ARCHIVE_FAILED");
      const openIssues = twoIssuesState.issues.filter(
        (i) => i.resolution === null,
      );
      expect(openIssues.map((i) => i.step).sort()).toEqual([
        "references",
        "tags",
      ]);
      for (const issue of openIssues) expect(issue.skipped_steps).toEqual([]);

      // Retired resolution values are rejected.
      for (const retired of ["continue", "skip", "cancel"]) {
        await expect(
          e.app.archive.resolve({
            issue_ids: [openIssues[0]!.issue_id],
            resolution: retired,
          }),
        ).rejects.toMatchObject({ code: "archive-invalid" });
      }

      // Redoing both issues of the same paper merges them into ONE build-archive operation
      // and reuses already-done unchanged steps (arrange/proofread/render reuse cached work
      // with 0 model calls; metadata skips via input key).
      const metadataSpy = vi.spyOn(e.app.archiveMetadata, "build");
      const modelCallsBeforeRedo = e.modelCalls;
      const redo = (await e.app.archive.resolve({
        issue_ids: openIssues.map((i) => i.issue_id),
        resolution: "redo",
      })) as { job: { job_id: string } };
      await vi.waitFor(
        async () => {
          expect((await e.app.jobs!.getJob(redo.job.job_id))?.status).toBe(
            "completed",
          );
        },
        { timeout: 20_000 },
      );

      const targets = await e.app.jobs!.listTargets(redo.job.job_id);
      expect(targets).toHaveLength(1);
      expect(metadataSpy).not.toHaveBeenCalled();
      // Only tags invokes model calls during redo (arrange, proofread and render incur 0 model calls).
      const redoDetails = await e.app.archive.status(e.id);
      expect(redoDetails.status).toBe("READY");
      const mainSteps = redoDetails.parts.find((p) => p.part === "main")!.steps;
      expect(mainSteps.find((s) => s.step === "arrange")?.calls).toBe(0);
      expect(mainSteps.find((s) => s.step === "proofread")?.calls).toBe(0);
      expect(mainSteps.find((s) => s.step === "render")?.calls).toBe(0);
      expect(e.modelCalls - modelCallsBeforeRedo).toBe(
        mainSteps.find((s) => s.step === "tags")!.calls,
      );
    } finally {
      vi.restoreAllMocks();
      await e.close();
    }
  }, 30_000);

  it("acknowledges issues without fabricating facts, supports legacy rows, and rejects removed CLI jobs resolve", async () => {
    const e = await archiveFixture();
    try {
      await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
      const failTags = vi.spyOn(e.app.tags, "build").mockRejectedValueOnce(
        Object.assign(new Error("synthetic tags failure"), {
          code: "tags-failed",
        }),
      );
      await e.submit("ack-tags-failure");
      failTags.mockRestore();

      const failed = await e.app.archive.status(e.id);
      expect(failed.status).toBe("ARCHIVE_FAILED");
      const tagIssue = failed.issues.find(
        (i) => i.step === "tags" && i.resolution === null,
      )!;
      expect(tagIssue).toBeDefined();

      // Acknowledge removes it from the unresolved list without making the paper READY
      // (tags are still missing -> ASSET_READY).
      const ack = (await e.app.archive.resolve({
        issue_ids: [tagIssue.issue_id],
        resolution: "acknowledge",
      })) as { issues: ArchiveIssue[] };
      expect(ack.issues).toMatchObject([
        {
          issue_id: tagIssue.issue_id,
          step: "tags",
          resolution: "acknowledge",
          skipped_steps: [],
        },
      ]);
      expect(
        await e.app.archive.query({ operation: "issue-count", request: {} }),
      ).toEqual({ total_count: 0 });
      const listed = (await e.app.archive.query({
        operation: "issues",
        request: { include_resolved: true },
      })) as { items: ArchiveIssue[] };
      expect(listed.items).toMatchObject([
        { issue_id: tagIssue.issue_id, resolution: "acknowledge" },
      ]);
      expect(await e.app.archive.status(e.id)).toMatchObject({
        status: "ASSET_READY",
        missing_step: "tags",
      });

      // Legacy continue/skip/cancel rows in archive_issues remain readable without schema change.
      const db = new DatabaseSync(join(e.home, "catalog.sqlite"));
      try {
        db.prepare(
          "INSERT INTO archive_issues VALUES('legacy-skip-row',?,?,'references','legacy-reason','{}','skip','2026-11-01T00:00:00Z')",
        ).run(e.id, e.asset.asset_id);
      } finally {
        db.close();
      }
      const withLegacy = (await e.app.archive.query({
        operation: "issues",
        request: { include_resolved: true },
      })) as { items: ArchiveIssue[] };
      expect(
        withLegacy.items.find((i) => i.issue_id === "legacy-skip-row"),
      ).toMatchObject({
        issue_id: "legacy-skip-row",
        resolution: "skip",
        skipped_steps: [],
      });

      // Failing the same step again reopens the issue cleanly.
      const failTagsAgain = vi.spyOn(e.app.tags, "build").mockRejectedValueOnce(
        Object.assign(new Error("second failure"), {
          code: "tags-failed-again",
        }),
      );
      await e.submit("ack-reopen-tags");
      failTagsAgain.mockRestore();
      expect(
        (await e.app.archive.status(e.id)).issues.find(
          (i) => i.issue_id === tagIssue.issue_id,
        ),
      ).toMatchObject({
        reason: "tags-failed-again",
        resolution: null,
      });

      // Retired CLI `jobs resolve` command is rejected.
      const cli = await runCli(["jobs", "resolve", "--request", "-"], {
        home: e.home,
        stdin: (async function* () {
          yield Buffer.from(
            JSON.stringify({
              job_id: "job-1",
              intervention_id: "int-1",
              resolution: "continue",
            }),
          );
        })(),
      });
      expect(cli.code).not.toBe(0);
    } finally {
      vi.restoreAllMocks();
      await e.close();
    }
  }, 30_000);
});
