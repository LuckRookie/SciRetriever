import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import {
  alignChunks,
  type ArchiveStepReceipt,
  type DocumentAlignmentPair,
} from "@sciretriever/contracts";
import { AgentFailure } from "../src/agents/protocol.js";
import {
  runLane2Steps,
  withLane2ModelSlot,
} from "../src/archive/lane2-parallel.js";
import { createQueryApplication } from "../src/bootstrap/application.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { executeQuery } from "../src/entry/query-operations.js";
import { SqliteArchiveTextStorage } from "../src/storage/archive-text.js";
import {
  remapAlignmentPairs,
  resolveUnitPairs,
  unitLeafSpans,
  type LeafByteSpan,
} from "../src/translation/alignment.js";
import {
  archiveFixture,
  mainBuildTarget,
  readAgentStepTrace,
  withBackoffFakeTimers,
} from "./archive-fixture.js";
import {
  defaultLayersReply,
  defaultLayersTranslationReply,
} from "./core-processing-fixture.js";

// Spec 9.9 (ADR 0076): chunk-level alignment archive step, reads and on-request translation.
// Fake models only.
const SAMPLE_TEXT =
  "# Abstract\n\n" +
  "We measured the optical absorption spectrum of gold nanoparticles in water using ultraviolet spectroscopy.\n\n" +
  "# Introduction\n\n" +
  "Gold nanoparticles exhibit strong surface plasmon resonance when illuminated by visible light.\n\n" +
  "# Conclusion\n\n" +
  "The method provides reproducible spectral shifts across all tested samples.\n\n" +
  "# References\n\n" +
  "[1] Synthetic reference.\n";

type Fixture = Awaited<ReturnType<typeof archiveFixture>>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;

const countChunks = (labeled: string) =>
  [...labeled.matchAll(/\[(\d+)\]/gu)].length;

function pairAll(u: { id: string; original: string; translation: string }) {
  const e = countChunks(u.original);
  const c = countChunks(u.translation);
  const pairs: string[] = [];
  const common = Math.min(e, c);
  for (let i = 1; i < common; i++) pairs.push(`${i}|${i}`);
  if (common > 0) {
    pairs.push(
      `${common === e ? e : `${common}-${e}`}|${common === c ? c : `${common}-${c}`}`,
    );
  }
  return { id: u.id, pairs };
}

async function query(e: Fixture, operation: string, request: unknown) {
  const q = await createQueryApplication(e.home);
  try {
    return (await executeQuery(q, operation as never, request)) as Loose;
  } finally {
    await q.close();
  }
}

it("aligns all units, skips single-chunk units, and serves alignments through describe, translation, and fulltext/page", async () => {
  const e = await archiveFixture({ offline: true });
  try {
    e.setText(SAMPLE_TEXT);
    // Keep headings single-chunk ("摘要", "引言", "结论") and body paragraphs multi-chunk.
    e.setTranslation((input) => ({
      translations: input.units.map((u) => {
        if (u.text === "Abstract") return { id: u.id, translation: "摘要" };
        if (u.text === "Introduction") return { id: u.id, translation: "引言" };
        if (u.text === "Conclusion") return { id: u.id, translation: "结论" };
        return {
          id: u.id,
          translation: `我们在水溶液中通过光谱法研究了样品的稳定响应，结果显著提高了实验重现性。(${u.text.slice(0, 12)})`,
        };
      }),
    }));
    const askedOriginals: string[] = [];
    e.setAlignment((input) => {
      for (const u of input.units) askedOriginals.push(u.original);
      return { units: input.units.map(pairAll) };
    });

    await e.submit("align-all");
    const status = await e.app.archive.status(e.id);
    expect(status.status).toBe("READY");
    const main = status.parts.find((p) => p.part === "main")!;
    const alignStep = main.steps.find(
      (s) => s.step === "align",
    ) as ArchiveStepReceipt;
    expect(alignStep).toMatchObject({
      status: "done",
      reason: null,
    });
    const summary = alignStep.output.alignment as Loose;
    expect(summary.status).toBe("complete");
    expect(summary.aligned).toBe(summary.units);
    expect(summary.unaligned).toBe(0);
    // Single-chunk headings skipped the model.
    expect(summary.direct).toBeGreaterThanOrEqual(3);
    expect(askedOriginals.some((o) => o === "[1]Abstract")).toBe(false);
    expect(askedOriginals.some((o) => o === "[1]Introduction")).toBe(false);
    expect(askedOriginals.some((o) => o === "[1]Conclusion")).toBe(false);
    // Chunk totals and matched counts are recorded for audit.
    expect(summary.source_chunks).toBeGreaterThan(0);
    expect(summary.translation_chunks).toBeGreaterThan(0);
    expect(summary.matched_source_chunks).toBe(summary.source_chunks);
    expect(summary.matched_translation_chunks).toBe(summary.translation_chunks);

    const docId = main.document_version_id!;
    // describe.translation includes aligned count.
    const described = await query(e, "document-describe", {
      document_version_id: docId,
    });
    expect(described.translation).toMatchObject({
      target_language: "zh-Hans",
      state: "complete",
      units: summary.units,
      translated: summary.units,
      aligned: summary.units,
    });

    // document-translation includes alignment_state and per-unit pairs matching UTF-8 bytes.
    const tr = await query(e, "document-translation", {
      document_version_id: docId,
      section_id: null,
      limit: 50,
      cursor: null,
    });
    expect(tr.alignment_state).toBe("complete");
    expect(tr.units.length).toBe(summary.units);
    const mdBytes = Buffer.from(
      await e.app.documentRead.withVerifiedVersion(
        docId,
        async (_v, bytes) => bytes,
      ),
    );
    for (const u of tr.units as {
      unit_id: string;
      translation: string;
      alignment: { pairs: DocumentAlignmentPair[] } | null;
    }[]) {
      expect(u.alignment).not.toBeNull();
      expect(u.alignment!.pairs.length).toBeGreaterThan(0);
      const trBytes = Buffer.from(u.translation, "utf8");
      for (const p of u.alignment!.pairs) {
        for (const [a, b] of p.source) {
          expect(a).toBeGreaterThanOrEqual(0);
          expect(b).toBeGreaterThan(a);
          expect(b).toBeLessThanOrEqual(mdBytes.length);
          expect(
            mdBytes.subarray(a, b).toString("utf8").trim().length,
          ).toBeGreaterThan(0);
        }
        for (const [a, b] of p.translation) {
          expect(a).toBeGreaterThanOrEqual(0);
          expect(b).toBeGreaterThan(a);
          expect(b).toBeLessThanOrEqual(trBytes.length);
          expect(
            trBytes.subarray(a, b).toString("utf8").trim().length,
          ).toBeGreaterThan(0);
        }
      }
    }

    // /api/translation/fulltext/page returns unit_id, translation_start/end, source_start/end and alignments.
    const page = await e.app.fullTextTranslation.page({
      literature_id: e.id,
      page_index: 0,
      model: null,
      force: false,
    });
    expect(page.alignments).toBeDefined();
    expect(Object.keys(page.alignments!).length).toBe(page.blocks.length);
    for (const block of page.blocks) {
      expect(block.unit_id).toBeTruthy();
      expect(block.translation_start).toBe(0);
      expect(block.translation_end).toBe(
        Buffer.byteLength(block.translation ?? ""),
      );
      expect(block.source_start).toBeTypeOf("number");
      expect(block.source_end).toBeTypeOf("number");
      expect(
        mdBytes
          .subarray(block.source_start!, block.source_end!)
          .toString("utf8"),
      ).toBe(block.source);
      const pairs = page.alignments![block.unit_id!];
      expect(pairs?.length).toBeGreaterThan(0);
    }
  } finally {
    await e.close();
  }
}, 30_000);

it("drops malformed, out-of-range, and chunk-reusing pairs while keeping the first valid pair", async () => {
  const e = await archiveFixture({ offline: true });
  try {
    e.setText(SAMPLE_TEXT);
    e.setTranslation((input) => ({
      translations: input.units.map((u) => ({
        id: u.id,
        translation: `我们在水溶液中通过光谱法研究了样品的稳定响应。(${u.text.slice(0, 8)})`,
      })),
    }));
    e.setAlignment((input) => ({
      units: input.units.map((u) => ({
        id: u.id,
        pairs: [
          "1|1",
          "999|1", // out of range
          "0|1", // 0 is invalid (1-based)
          "1|2", // reuses source chunk 1 -> dropped
          "2|1", // reuses translation chunk 1 -> dropped
          "not-a-pair",
          "2|2", // valid second pair
        ],
      })),
    }));

    await e.submit("drop-bad-pairs");
    const main = (await e.app.archive.status(e.id)).parts.find(
      (p) => p.part === "main",
    )!;
    expect(main.steps.find((s) => s.step === "align")?.status).toBe("done");
    const tr = await query(e, "document-translation", {
      document_version_id: main.document_version_id!,
      section_id: null,
      limit: 50,
      cursor: null,
    });
    const multi = (tr.units as Loose[]).find(
      (u) => u.alignment && u.alignment.pairs.length >= 2,
    );
    expect(multi).toBeDefined();
    if (!multi) throw new Error("expected multi-pair unit");
    // Only "1|1" and "2|2" survived from the 7 returned strings.
    expect(multi.alignment.pairs).toHaveLength(2);
  } finally {
    await e.close();
  }
}, 30_000);

it("retries unanswered units once, marks partial alignment non-blocking for READY, and resumes only unaligned units", async () => {
  const e = await archiveFixture({ offline: true });
  try {
    e.setText(SAMPLE_TEXT);
    e.setTranslation((input) => ({
      translations: input.units.map((u) => ({
        id: u.id,
        translation: `我们在水溶液中通过光谱法研究了样品的稳定响应，并观察到明显峰位。(${u.text.slice(0, 12)})`,
      })),
    }));
    const calls: string[][] = [];
    e.setAlignment((input) => {
      calls.push(input.units.map((u) => u.original));
      // Omit the Conclusion paragraph on both the first call and the retry.
      return {
        units: input.units
          .filter((u) => !u.original.includes("reproducible"))
          .map(pairAll),
      };
    });

    await e.submit("partial-align");
    // 1 initial batch + 2 repair rounds containing only the unanswered unit.
    expect(calls).toHaveLength(3);
    expect(calls[1]).toHaveLength(1);
    expect(calls[1]![0]).toContain("reproducible");
    expect(calls[2]).toHaveLength(1);
    expect(calls[2]![0]).toContain("reproducible");

    const status = await e.app.archive.status(e.id);
    // Alignment failure never blocks READY.
    expect(status.status).toBe("READY");
    const issue = status.issues.find(
      (i) => i.step === "align" && i.resolution === null,
    );
    expect(issue).toMatchObject({
      reason: "alignment-incomplete",
      affects_readiness: false,
    });
    const main = status.parts.find((p) => p.part === "main")!;
    expect(main.steps.find((s) => s.step === "align")).toMatchObject({
      status: "failed",
      reason: "alignment-incomplete",
      output: {
        alignment: {
          status: "partial",
          unaligned: 1,
          repair_rounds: 2,
          repaired: 0,
        },
        stats: {
          repair_rounds: 2,
          repaired_units: 0,
        },
      },
    });
    const docId = main.document_version_id!;
    const described = await query(e, "document-describe", {
      document_version_id: docId,
    });
    expect(described.translation.aligned).toBe(
      described.translation.translated - 1,
    );
    const tr = await query(e, "document-translation", {
      document_version_id: docId,
      section_id: null,
      limit: 50,
      cursor: null,
    });
    expect(tr.alignment_state).toBe("partial");
    expect(
      (tr.units as Loose[]).filter((u) => u.alignment === null),
    ).toHaveLength(1);

    // Resume: only the previously unaligned unit is asked; all others are reused.
    const resumeCalls: string[][] = [];
    e.setAlignment((input) => {
      resumeCalls.push(input.units.map((u) => u.original));
      return { units: input.units.map(pairAll) };
    });
    await e.submit("resume-align");
    expect(resumeCalls).toHaveLength(1);
    expect(resumeCalls[0]).toHaveLength(1);
    expect(resumeCalls[0]![0]).toContain("reproducible");

    const after = await e.app.archive.status(e.id);
    expect(after.issues.find((i) => i.step === "align")?.resolution).toBe(
      "continue",
    );
    expect(
      after.parts
        .find((p) => p.part === "main")!
        .steps.find((s) => s.step === "align"),
    ).toMatchObject({
      status: "done",
      output: {
        alignment: {
          status: "complete",
          unaligned: 0,
        },
      },
    });
    const trAfter = await query(e, "document-translation", {
      document_version_id: docId,
      section_id: null,
      limit: 50,
      cursor: null,
    });
    expect(trAfter.alignment_state).toBe("complete");
    expect((trAfter.units as Loose[]).every((u) => u.alignment !== null)).toBe(
      true,
    );
  } finally {
    await e.close();
  }
}, 30_000);

it("forces full re-alignment on from_step=align without re-translating, and remaps offsets on reuse across content versions", async () => {
  const e = await archiveFixture({ offline: true });
  try {
    e.setText(SAMPLE_TEXT);
    let translateCalls = 0;
    let alignCalls = 0;
    const alignAskedUnits: string[][] = [];
    e.setTranslation((input) => {
      translateCalls++;
      return {
        translations: input.units.map((u) => ({
          id: u.id,
          translation: `我们在水溶液中通过光谱法研究了样品响应。(${u.text.slice(0, 12)})`,
        })),
      };
    });
    e.setAlignment((input) => {
      alignCalls++;
      alignAskedUnits.push(input.units.map((u) => u.original));
      return { units: input.units.map(pairAll) };
    });

    await e.submit("initial-build");
    const trAfterInitial = translateCalls;
    const alignAfterInitial = alignCalls;
    expect(trAfterInitial).toBeGreaterThan(0);
    expect(alignAfterInitial).toBe(1);

    // Second build with unchanged inputs skips both translate and align.
    await e.submit("noop-build");
    expect(translateCalls).toBe(trAfterInitial);
    expect(alignCalls).toBe(alignAfterInitial);

    // from_step: "align" redoes all alignment units without re-translating.
    await e.submit("force-align-only", undefined, "align");
    expect(translateCalls).toBe(trAfterInitial);
    expect(alignCalls).toBe(alignAfterInitial + 1);
    expect(alignAskedUnits.at(-1)!.length).toBe(alignAskedUnits[0]!.length);

    // Edit one paragraph so content_version and Markdown byte offsets shift;
    // unchanged paragraphs reuse their alignments with remapped Markdown offsets.
    const mainBefore = (await e.app.archive.status(e.id)).parts.find(
      (p) => p.part === "main",
    )!;
    const loaded = (await new SqliteArchiveTextStorage(
      e.app.database,
      e.app.files,
    ).load(mainBefore.proofread_id!))!;
    const editor = await e.app.proofreading!.editor({
      asset_id: mainBefore.asset_id,
    });
    const editedText =
      "Gold nanoparticles exhibit very strong localized surface plasmon resonance when illuminated by visible light in aqueous solution.";
    await e.app.archiveArrangement.save(
      {
        schema_version: 2,
        literature_id: e.id,
        asset_id: e.asset.asset_id,
        proofread_id: loaded.version.proofread_id,
        expected_arrangement_id: loaded.version.arrangement_id,
        expected_manual_revision: 0,
        markdown: editor.text.replace(
          "Gold nanoparticles exhibit strong surface plasmon resonance when illuminated by visible light.",
          editedText,
        ),
        actor: "tester",
      },
      "tester",
    );

    const alignBeforeShift = alignCalls;
    await e.submit("after-text-edit");
    expect(alignCalls).toBe(alignBeforeShift + 1);
    // Only the edited paragraph was sent to the alignment model; Conclusion was reused!
    const askedAfterEdit = alignAskedUnits.at(-1)!;
    expect(askedAfterEdit).toHaveLength(1);
    expect(askedAfterEdit[0]).toContain("localized");

    const mainAfter = (await e.app.archive.status(e.id)).parts.find(
      (p) => p.part === "main",
    )!;
    expect(mainAfter.document_version_id).not.toBe(
      mainBefore.document_version_id,
    );
    const mdAfter = Buffer.from(
      await e.app.documentRead.withVerifiedVersion(
        mainAfter.document_version_id!,
        async (_v, bytes) => bytes,
      ),
    );
    const trAfter = await query(e, "document-translation", {
      document_version_id: mainAfter.document_version_id!,
      section_id: null,
      limit: 50,
      cursor: null,
    });
    const conclusionUnit = (trAfter.units as Loose[]).find((u) =>
      String(u.translation).includes("The method p"),
    );
    expect(conclusionUnit?.alignment?.pairs.length).toBeGreaterThan(0);
    if (!conclusionUnit) throw new Error("expected conclusion unit");
    // Every remapped source range points to the shifted text inside the new Markdown.
    const reconstructed = (
      conclusionUnit.alignment.pairs as DocumentAlignmentPair[]
    )
      .flatMap((p) => p.source)
      .map(([a, b]) => mdAfter.subarray(a, b).toString("utf8"))
      .join(" ");
    expect(reconstructed).toContain("reproducible");
    expect(reconstructed).toContain("samples");
  } finally {
    await e.close();
  }
}, 30_000);

it("splits a pair crossing a merge seam between leaves into separate source ranges", () => {
  // Simulate a merged paragraph whose two leaves are separated by an intervening block in Markdown.
  const leafA = "The reaction rate increased";
  const intervening = "\n\n![Figure 1](parsed/images/fig1.png)\n\n";
  const leafB = "under mild aqueous conditions.";
  const markdownStr = `${leafA}${intervening}${leafB}`;
  const markdown = Buffer.from(markdownStr, "utf8");
  const segA = { start_utf8: 0, end_utf8: Buffer.byteLength(leafA) };
  const segBStart = Buffer.byteLength(leafA + intervening);
  const segB = {
    start_utf8: segBStart,
    end_utf8: segBStart + Buffer.byteLength(leafB),
  };
  const unitSource = `${leafA} ${leafB}`;
  const sourceSha = createHash("sha256")
    .update(unitSource, "utf8")
    .digest("hex");

  const resolved = unitLeafSpans(markdown, [segA, segB], sourceSha);
  expect(resolved).not.toBeNull();
  expect(resolved!.leaves).toHaveLength(2);

  const eChunks = alignChunks(resolved!.source, "en");
  const translation = "在温和的水相条件下反应速率提高。";
  const cChunks = alignChunks(translation, "zh-Hans");
  // Ask for a single pair covering all source chunks (spanning leafA + leafB seam).
  const out = resolveUnitPairs(
    [`1-${eChunks.length}|1-${cChunks.length}`],
    eChunks,
    cChunks,
    resolved!.leaves,
  );
  expect(out.pairs).toHaveLength(1);
  // Must be split into 2 source ranges: one inside segA, one inside segB (excluding intervening figure!).
  expect(out.pairs[0]!.source).toHaveLength(2);
  const [r0, r1] = out.pairs[0]!.source;
  expect(r0![0]).toBeGreaterThanOrEqual(segA.start_utf8);
  expect(r0![1]).toBeLessThanOrEqual(segA.end_utf8);
  expect(r1![0]).toBeGreaterThanOrEqual(segB.start_utf8);
  expect(r1![1]).toBeLessThanOrEqual(segB.end_utf8);
  expect(markdown.subarray(r0![0], r0![1]).toString("utf8")).toBe(leafA);
  expect(markdown.subarray(r1![0], r1![1]).toString("utf8")).toBe(
    "under mild aqueous conditions",
  );

  // Also verify remapAlignmentPairs shifts both segments accurately when Markdown offsets shift by +100.
  const shiftedLeaves: LeafByteSpan[] = resolved!.leaves.map((l) => ({
    ...l,
    mdStart: l.mdStart + 100,
    mdEnd: l.mdEnd + 100,
  }));
  const remapped = remapAlignmentPairs(
    out.pairs,
    resolved!.leaves,
    shiftedLeaves,
  );
  expect(remapped).toEqual([
    {
      source: [
        [r0![0] + 100, r0![1] + 100],
        [r1![0] + 100, r1![1] + 100],
      ],
      translation: out.pairs[0]!.translation,
    },
  ]);
});

it("finishes directly without calling a model for same-language and no-translation documents", async () => {
  // 1) same-language document (English source with target_language="en").
  const eSame = await archiveFixture({
    offline: true,
    configurationText: '[translation]\ntarget_language="en"\n',
  });
  try {
    eSame.setText(SAMPLE_TEXT);
    let alignCalls = 0;
    eSame.setAlignment(() => {
      alignCalls++;
      return { units: [] };
    });
    await eSame.submit("same-lang");
    expect(alignCalls).toBe(0);
    const main = (await eSame.app.archive.status(eSame.id)).parts.find(
      (p) => p.part === "main",
    )!;
    expect(main.steps.find((s) => s.step === "translate")).toMatchObject({
      status: "done",
      output: { translation: { status: "same-language" } },
    });
    expect(main.steps.find((s) => s.step === "align")).toMatchObject({
      status: "done",
      calls: 0,
      output: { alignment: { status: "same-language" } },
    });
  } finally {
    await eSame.close();
  }

  // 2) no-translation (translation fails completely leaving no translation file).
  const eNone = await archiveFixture({ offline: true });
  try {
    eNone.setText(SAMPLE_TEXT);
    eNone.setTranslation(() => ({ translations: [] }));
    let alignCalls = 0;
    eNone.setAlignment(() => {
      alignCalls++;
      return { units: [] };
    });
    await eNone.submit("no-trans");
    expect(alignCalls).toBe(0);
    const status = await eNone.app.archive.status(eNone.id);
    expect(status.status).toBe("READY");
    const main = status.parts.find((p) => p.part === "main")!;
    expect(main.steps.find((s) => s.step === "translate")?.status).toBe(
      "failed",
    );
    expect(main.steps.find((s) => s.step === "align")).toMatchObject({
      status: "done",
      calls: 0,
      output: { alignment: { status: "no-translation" } },
    });
  } finally {
    await eNone.close();
  }
}, 30_000);

it("runs align-<lang> during on-request translation without failing translation on alignment failure, and includes align in usage-estimate", async () => {
  const e = await archiveFixture({ offline: true });
  try {
    e.setText(SAMPLE_TEXT);
    e.setTranslation((input) => ({
      translations: input.units.map((u) => ({
        id: u.id,
        translation: `我们在水溶液中通过光谱法研究了样品的稳定响应。(${u.text.slice(0, 10)})`,
      })),
    }));
    await e.submit("base-zh");

    // Estimate for on-request Japanese translation includes both translate and align.
    const est = await query(e, "usage-estimate", {
      kind: "document-translate",
      request: { literature_id: e.id, target_language: "ja" },
    });
    expect(est.components.map((c: Loose) => c.step)).toEqual([
      "translate",
      "align",
    ]);
    expect(est.available).toBe(true);

    // Run on-request Japanese translation while alignment drops one unit.
    let jaTranslateCalls = 0;
    e.setTranslation((input) => {
      jaTranslateCalls++;
      return {
        translations: input.units.map((u) => ({
          id: u.id,
          translation: `水溶液中の金ナノ粒子の吸収スペクトルを測定した。(${u.text.slice(0, 10)})`,
        })),
      };
    });
    e.setAlignment((input) => ({
      units: input.units
        .filter((u) => !u.original.includes("reproducible"))
        .map(pairAll),
    }));

    const queued = (await executeMaintenance(e.app, "document-translate", {
      literature_id: e.id,
      target_language: "ja",
    })) as Loose;
    expect(queued.outcome).toBe("queued");
    await e.app.processingTasks!.run(queued.job.job_id);
    const job = (await e.app.processingTasks!.read(queued.job.job_id)) as Loose;
    // Translation succeeded even though align-ja failed with an issue.
    expect(JSON.stringify(job)).toContain('"outcome":"translated"');

    const st = await e.app.archive.status(e.id);
    expect(st.status).toBe("READY");
    const main = st.parts.find((p) => p.part === "main")!;
    expect(main.steps.find((s) => s.step === "translate-ja")?.status).toBe(
      "done",
    );
    expect(main.steps.find((s) => s.step === "align-ja")).toMatchObject({
      status: "failed",
      reason: "alignment-incomplete",
    });
    expect(
      st.issues.find((i) => i.step === "align-ja" && i.resolution === null),
    ).toMatchObject({
      reason: "alignment-incomplete",
      affects_readiness: false,
    });

    // Running document-translate again completes align-ja without re-translating, then skips.
    const callsBeforeRetry = jaTranslateCalls;
    e.setAlignment((input) => ({ units: input.units.map(pairAll) }));
    const retry = (await executeMaintenance(e.app, "document-translate", {
      literature_id: e.id,
      target_language: "ja",
    })) as Loose;
    expect(retry.outcome).toBe("queued");
    await e.app.processingTasks!.run(retry.job.job_id);
    expect(jaTranslateCalls).toBe(callsBeforeRetry);

    const skipped = (await executeMaintenance(e.app, "document-translate", {
      literature_id: e.id,
      target_language: "ja",
    })) as Loose;
    expect(skipped).toMatchObject({ outcome: "skipped", state: "complete" });
  } finally {
    await e.close();
  }
}, 30_000);

it("repairs omitted alignment units in follow-up rounds without resending aligned units", async () => {
  const e = await archiveFixture({ offline: true });
  try {
    e.setText(SAMPLE_TEXT);
    e.setTranslation((input) => ({
      translations: input.units.map((u) => {
        if (u.text === "Abstract") return { id: u.id, translation: "摘要" };
        if (u.text === "Introduction") return { id: u.id, translation: "引言" };
        if (u.text === "Conclusion") return { id: u.id, translation: "结论" };
        return {
          id: u.id,
          translation: `我们在水溶液中通过光谱法研究了样品的稳定响应，并观察到明显峰位。(${u.text.slice(0, 12)})`,
        };
      }),
    }));
    const calls: string[][] = [];
    let firstCall = true;
    e.setAlignment((input) => {
      calls.push(input.units.map((u) => u.original));
      if (firstCall) {
        firstCall = false;
        // Omit two of the three multi-chunk body units on round 1.
        return {
          units: input.units
            .filter(
              (u) =>
                !u.original.includes("ultraviolet") &&
                !u.original.includes("reproducible"),
            )
            .map(pairAll),
        };
      }
      return { units: input.units.map(pairAll) };
    });

    await e.submit("repair-align");
    // 1 initial batch + 2 single-unit repair calls in repair round 1.
    expect(calls).toHaveLength(3);
    expect(calls.slice(1).every((batch) => batch.length === 1)).toBe(true);
    const repairedOriginals = calls.slice(1).flat();
    expect(repairedOriginals.some((o) => o.includes("ultraviolet"))).toBe(true);
    expect(repairedOriginals.some((o) => o.includes("reproducible"))).toBe(
      true,
    );
    expect(repairedOriginals.some((o) => o.includes("plasmon"))).toBe(false);

    const status = await e.app.archive.status(e.id);
    expect(status.status).toBe("READY");
    const alignStep = status.parts
      .find((p) => p.part === "main")!
      .steps.find((s) => s.step === "align") as ArchiveStepReceipt;
    expect(alignStep).toMatchObject({
      status: "done",
      reason: null,
      calls: 3,
      output: {
        alignment: {
          status: "complete",
          unaligned: 0,
          repair_rounds: 1,
          repaired: 2,
        },
        stats: {
          repair_rounds: 1,
          repaired_units: 2,
        },
        usage: {
          calls: 3,
          usage_complete: true,
        },
      },
    });
  } finally {
    await e.close();
  }
}, 30_000);

it("records align model-response and model-failed events without body text and writes task_model_usage", async () => {
  const e = await archiveFixture({ offline: true });
  try {
    e.setText(SAMPLE_TEXT);
    e.setTranslation((input) => ({
      translations: input.units.map((u) => ({
        id: u.id,
        translation: `我们在水中测量了金纳米颗粒的光吸收光谱。${u.text}`,
      })),
    }));
    let failedOnce = false;
    e.setAlignment((input) => {
      if (!failedOnce) {
        failedOnce = true;
        throw new AgentFailure("agent-remote", true, {
          http_status: 502,
          remote_error_type: "server_error",
          remote_error_code: "bad_gateway",
          retry_after_ms: 200,
        });
      }
      return { units: input.units.map(pairAll) };
    });
    const detail = await e.submit("align-trace-job");
    const jobId = detail.job.job_id;
    const db = new DatabaseSync(join(e.home, "catalog.sqlite"), {
      readOnly: true,
    });
    try {
      const { sessions, kinds, allPayloads, failedPayload, usage } =
        readAgentStepTrace(db, e.id, jobId, "align");
      expect(sessions.length).toBeGreaterThanOrEqual(2);
      expect(sessions.every((s) => s.role === "translation")).toBe(true);
      expect(sessions.every((s) => s.job_id === jobId)).toBe(true);
      expect(sessions.some((s) => s.status === "completed")).toBe(true);
      expect(sessions.some((s) => s.status === "failed")).toBe(true);

      expect(kinds.has("model-response")).toBe(true);
      expect(kinds.has("model-failed")).toBe(true);
      expect(kinds.has("input")).toBe(false);
      expect(kinds.has("submission")).toBe(false);
      expect(allPayloads).not.toContain("gold nanoparticles");

      expect(failedPayload).toMatchObject({
        code: "agent-remote",
        retryable: true,
        http_status: 502,
        remote_error_type: "server_error",
        remote_error_code: "bad_gateway",
        retry_after_ms: 200,
        elapsed_ms: expect.any(Number),
      });

      expect(usage.calls).toBeGreaterThanOrEqual(sessions.length);
      expect(usage.input_tokens).toBeGreaterThan(0);
      expect(usage.output_tokens).toBeGreaterThan(0);

      // Unified per-(literature, step) summary query covers both lane 1 and lane 2 steps.
      const rows = db
        .prepare(
          `SELECT
             s.literature_id,
             COALESCE(json_extract(s.subject_json, '$.kind'), s.role) AS step,
             COUNT(*) AS model_calls,
             SUM(CASE WHEN e.kind = 'model-response' THEN 1 ELSE 0 END) AS ok_calls,
             SUM(CASE WHEN e.kind = 'model-failed' THEN 1 ELSE 0 END) AS failed_calls,
             SUM(CASE WHEN e.kind = 'model-response' THEN json_extract(e.payload_json, '$.elapsed_ms') ELSE 0 END) AS ok_ms,
             SUM(CASE WHEN e.kind = 'model-failed' THEN json_extract(e.payload_json, '$.elapsed_ms') ELSE 0 END) AS failed_ms
           FROM agent_sessions s
           JOIN agent_session_events e ON e.session_id = s.session_id
           WHERE s.literature_id = ? AND e.kind IN ('model-response', 'model-failed')
           GROUP BY s.literature_id, step`,
        )
        .all(e.id) as {
        step: string;
        model_calls: number;
        ok_calls: number;
        failed_calls: number;
      }[];
      const byStep = new Map(rows.map((r) => [r.step, r]));
      expect(byStep.get("align")).toMatchObject({
        ok_calls: expect.any(Number),
        failed_calls: 1,
      });
      expect(byStep.get("align")!.ok_calls).toBeGreaterThanOrEqual(1);
      expect(byStep.has("translate")).toBe(true);
    } finally {
      db.close();
    }
  } finally {
    await e.close();
  }
}, 30_000);

it("waits jittered backoff or Retry-After before alignment repair rounds on retryable remote failures, and skips waiting on non-retryable failures", async () => {
  const e = await archiveFixture({ offline: true });
  try {
    e.setText(SAMPLE_TEXT);
    e.setTranslation((input) => ({
      translations: input.units.map((u) => ({
        id: u.id,
        translation: `我们在水中测量了金纳米颗粒的光吸收光谱。${u.text}`,
      })),
    }));
    e.setAlignment((input) => ({ units: input.units.map(pairAll) }));
    await e.submit("align-backoff-setup");
    const baseInput = await mainBuildTarget(e);

    // 1. Retryable remote failure (no Retry-After -> 22_500 ms), then Retry-After (35_000 ms) on first repair unit.
    let callNum = 0;
    let repairRetryAfterTarget: string | null = null;
    let targetRepairCalls = 0;
    e.setAlignment((input) => {
      callNum++;
      if (callNum === 1) {
        throw new AgentFailure("agent-remote", true, { http_status: 503 });
      }
      if (callNum === 2) {
        repairRetryAfterTarget = input.units[0]!.original;
        targetRepairCalls = 1;
        throw new AgentFailure("agent-remote", true, {
          http_status: 429,
          retry_after_ms: 35_000,
        });
      }
      if (
        repairRetryAfterTarget !== null &&
        input.units.some((u) => u.original === repairRetryAfterTarget)
      ) {
        targetRepairCalls++;
      }
      return { units: input.units.map(pairAll) };
    });
    await withBackoffFakeTimers(async ({ waitDelays, flushUntil, track }) => {
      const building = track(e.app.archiveAlignment.build(baseInput));
      await flushUntil(() => callNum === 1 && waitDelays.includes(22_500));
      expect(callNum).toBe(1);
      await vi.advanceTimersByTimeAsync(22_499);
      expect(callNum).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await flushUntil(
        () => targetRepairCalls === 1 && waitDelays.includes(35_000),
      );
      expect(targetRepairCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(34_999);
      expect(targetRepairCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      const out = await building;
      expect(targetRepairCalls).toBe(2);
      expect(out.alignment).toMatchObject({
        status: "complete",
        repair_rounds: 2,
      });

      // 2. Non-retryable failure enters repair round immediately with 0 ms wait.
      const delaysBefore = waitDelays.length;
      callNum = 0;
      e.setAlignment((input) => {
        callNum++;
        if (callNum === 1) {
          throw new AgentFailure("agent-remote", false, { http_status: 400 });
        }
        return { units: input.units.map(pairAll) };
      });
      const out2 = await e.app.archiveAlignment.build(baseInput);
      expect(waitDelays.length).toBe(delaysBefore);
      expect(out2.alignment).toMatchObject({
        status: "complete",
        repair_rounds: 1,
      });
      expect(callNum).toBeGreaterThan(1);
    });
  } finally {
    await e.close();
  }
}, 30_000);

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

const layerSentences = (topic: string, from: number) =>
  Array.from(
    { length: 5 },
    (_, i) =>
      `The ${topic} sample ${from + i} showed a stable synthetic spectrum near ${400 + from + i} nm in water.`,
  ).join(" ");

const LONG_SAMPLE_TEXT =
  "# Abstract\n\n" +
  layerSentences("abstract", 1) +
  "\n\n" +
  ["Introduction", "Methods", "Results", "Conclusion"]
    .map(
      (title, s) =>
        `# ${title}\n\n${layerSentences(title.toLowerCase(), 10 * s + 10)}\n\n${layerSentences(`${title.toLowerCase()} second`, 10 * s + 15)}`,
    )
    .join("\n\n") +
  "\n\n# References\n\n[1] Synthetic reference.\n";

const multiChunkTranslation = (input: {
  readonly units: readonly { readonly id: string; readonly text: string }[];
}) => ({
  translations: input.units.map((u) => ({
    id: u.id,
    translation: `译文：${u.text}`,
  })),
});

it("runs align in parallel with reading-layer translation as soon as full-text translation publishes and bounds shared concurrency", async () => {
  const e = await archiveFixture({
    offline: true,
    configurationText: "[proofread]\nmax_concurrent_pages=3\n",
  });
  try {
    e.setText(LONG_SAMPLE_TEXT);
    let lane2Start = 0;
    let layersEnd = 0;
    let textStart = 0;
    let textEnd = 0;
    let layersTranslateStart = 0;
    let layersTranslateFinishedAt = 0;
    let alignStartedAt = 0;
    let alignFinishedAt = 0;
    let inFlightLayers = 0;
    let inFlightAlign = 0;
    let layersTranslateCalls = 0;
    let alignCalls = 0;
    let maxInFlightCombined = 0;
    let overlapDetected = false;
    let bothRunningInTaskSteps = false;

    e.setLayers(async (call) => {
      if (!lane2Start) lane2Start = performance.now();
      await sleep(40);
      layersEnd = performance.now();
      return defaultLayersReply(call);
    });
    e.setTranslation(async (input) => {
      if (!textStart) textStart = performance.now();
      await sleep(80);
      textEnd = performance.now();
      return multiChunkTranslation(input);
    });
    e.setLayersTranslation(async (call) => {
      if (!layersTranslateStart) layersTranslateStart = performance.now();
      layersTranslateCalls++;
      inFlightLayers++;
      maxInFlightCombined = Math.max(
        maxInFlightCombined,
        inFlightLayers + inFlightAlign,
      );
      if (inFlightAlign > 0) overlapDetected = true;
      try {
        await sleep(160);
        return defaultLayersTranslationReply(call);
      } finally {
        inFlightLayers--;
        layersTranslateFinishedAt = performance.now();
      }
    });
    e.setAlignment(async (input) => {
      alignCalls++;
      if (!alignStartedAt) alignStartedAt = performance.now();
      inFlightAlign++;
      maxInFlightCombined = Math.max(
        maxInFlightCombined,
        inFlightLayers + inFlightAlign,
      );
      if (inFlightLayers > 0) overlapDetected = true;
      try {
        const db = new DatabaseSync(join(e.home, "catalog.sqlite"), {
          readOnly: true,
        });
        try {
          const running = db
            .prepare(
              "SELECT step FROM task_steps WHERE literature_id=? AND status='running'",
            )
            .all(e.id)
            .map((r) => String(r.step));
          if (running.includes("translate") && running.includes("align"))
            bothRunningInTaskSteps = true;
        } finally {
          db.close();
        }
        await sleep(220);
        return { units: input.units.map(pairAll) };
      } finally {
        inFlightAlign--;
        alignFinishedAt = performance.now();
      }
    });

    await e.submit("lane2-parallel");
    const lane2WallMs = Math.round(performance.now() - lane2Start);
    const layersMs = Math.round(layersEnd - lane2Start);
    const textMs = Math.round(textEnd - textStart);
    const layersTranslateMs = Math.round(
      layersTranslateFinishedAt - layersTranslateStart,
    );
    const alignMs = Math.round(alignFinishedAt - alignStartedAt);
    const postTextWallMs = Math.round(
      Math.max(layersTranslateFinishedAt, alignFinishedAt) - textEnd,
    );
    console.info(
      `[task-150] lane2_wall_ms(concurrency=3)=${lane2WallMs} layers_ms=${layersMs} text_ms=${textMs} layers_translate_ms=${layersTranslateMs} align_ms=${alignMs} post_text_wall_ms=${postTextWallMs} layersCalls=${layersTranslateCalls} alignCalls=${alignCalls} maxInFlight=${maxInFlightCombined}`,
    );

    const status = await e.app.archive.status(e.id);
    expect(status.status).toBe("READY");
    const main = status.parts.find((p) => p.part === "main")!;
    expect(main.steps.find((s) => s.step === "translate")?.status).toBe("done");
    expect(main.steps.find((s) => s.step === "align")?.status).toBe("done");
    expect(layersTranslateCalls).toBeGreaterThan(0);
    expect(alignCalls).toBeGreaterThan(0);
    expect(overlapDetected).toBe(true);
    expect(alignStartedAt).toBeLessThan(layersTranslateFinishedAt);
    expect(bothRunningInTaskSteps).toBe(true);
    expect(maxInFlightCombined).toBeLessThanOrEqual(3);
  } finally {
    await e.close();
  }
}, 40_000);

it("keeps reading-layer translation and align failures independent so the other branch still publishes", async () => {
  // 1. Reading-layer translation fails -> align still publishes and succeeds.
  const e1 = await archiveFixture({ offline: true });
  try {
    e1.setText(LONG_SAMPLE_TEXT);
    e1.setTranslation(multiChunkTranslation);
    e1.setLayersTranslation(async () => {
      await sleep(10);
      throw new AgentFailure("agent-remote", false, { http_status: 400 });
    });
    e1.setAlignment(async (input) => {
      await sleep(40);
      return { units: input.units.map(pairAll) };
    });
    await e1.submit("lane2-layers-fail");
    const st1 = await e1.app.archive.status(e1.id);
    expect(st1.status).toBe("READY");
    const main1 = st1.parts.find((p) => p.part === "main")!;
    expect(main1.steps.find((s) => s.step === "translate")?.status).toBe(
      "failed",
    );
    expect(main1.steps.find((s) => s.step === "align")?.status).toBe("done");
    const tr1 = await query(e1, "document-translation", {
      document_version_id: main1.document_version_id!,
      section_id: null,
      limit: 50,
      cursor: null,
    });
    expect(tr1.alignment_state).toBe("complete");
  } finally {
    await e1.close();
  }

  // 2. Align fails -> reading-layer translation still publishes and succeeds.
  const e2 = await archiveFixture({ offline: true });
  try {
    e2.setText(LONG_SAMPLE_TEXT);
    e2.setTranslation(multiChunkTranslation);
    e2.setLayersTranslation(async (call) => {
      await sleep(40);
      return defaultLayersTranslationReply(call);
    });
    e2.setAlignment(async () => {
      await sleep(10);
      return { units: [] };
    });
    await e2.submit("lane2-align-fail");
    const st2 = await e2.app.archive.status(e2.id);
    expect(st2.status).toBe("READY");
    const main2 = st2.parts.find((p) => p.part === "main")!;
    expect(main2.steps.find((s) => s.step === "translate")?.status).toBe(
      "done",
    );
    expect(main2.steps.find((s) => s.step === "align")?.status).toBe("failed");
    const described2 = await query(e2, "document-describe", {
      document_version_id: main2.document_version_id!,
    });
    expect(described2.layers).toMatchObject({
      state: "complete",
      target_language: "zh-Hans",
      reason: null,
    });
    const layers2 = await query(e2, "document-layers", {
      document_version_id: main2.document_version_id!,
      part: "overview",
      text: "translation",
    });
    expect(layers2).toMatchObject({ state: "complete", text: "translation" });
  } finally {
    await e2.close();
  }
}, 80_000);

it("refuses stale align publication when full-text translation is redone while align is in flight", async () => {
  const e = await archiveFixture({ offline: true });
  try {
    e.setText(LONG_SAMPLE_TEXT);
    e.setTranslation(multiChunkTranslation);
    let releaseAlign!: () => void;
    const alignGate = new Promise<void>((resolve) => {
      releaseAlign = resolve;
    });
    let alignEntered!: () => void;
    const alignStarted = new Promise<void>((resolve) => {
      alignEntered = resolve;
    });
    let pauseNext = false;
    e.setAlignment(async (input) => {
      if (pauseNext) {
        pauseNext = false;
        alignEntered();
        await alignGate;
      }
      return { units: input.units.map(pairAll) };
    });

    await e.submit("stale-base");
    const st = await e.app.archive.status(e.id);
    const main = st.parts.find((p) => p.part === "main")!;
    const baseInput = {
      literature_id: e.id,
      asset_id: main.asset_id,
      document_version_id: main.document_version_id!,
      annotation_id: main.structure_annotation_id!,
      force: true,
    };

    // Start an align bound to the old full-text translation, pause it in flight.
    pauseNext = true;
    const oldAlign = e.app.archiveAlignment.build(baseInput);
    await alignStarted;

    // Redo full-text translation with changed content so its sha256 changes.
    e.setTranslation((input) => ({
      translations: input.units.map((u) => ({
        id: u.id,
        translation: `新版译文：${u.text}`,
      })),
    }));
    const redone = (await e.app.archiveTranslation.build({
      ...baseInput,
      force: true,
      force_layers: false,
    })) as Loose;
    const newSha = (redone.translation as { sha256: string }).sha256;

    // Release the stale align: it must fail with alignment-translation-stale and never overwrite the new translation.
    releaseAlign();
    await expect(oldAlign).rejects.toMatchObject({
      code: "alignment-translation-stale",
    });

    const db = new DatabaseSync(join(e.home, "catalog.sqlite"), {
      readOnly: true,
    });
    try {
      const row = db
        .prepare(
          "SELECT sha256, alignment_sha256, alignment_state FROM document_translations WHERE literature_id=? AND target_language=?",
        )
        .get(e.id, redone.target_language as string) as {
        sha256: string;
        alignment_sha256: string | null;
        alignment_state: string | null;
      };
      expect(row.sha256).toBe(newSha);
      expect(row.alignment_sha256).toBeNull();
      expect(row.alignment_state).toBeNull();
    } finally {
      db.close();
    }
  } finally {
    await e.close();
  }
}, 40_000);

it("degrades cleanly to serial execution when shared model concurrency budget is saturated (one request at a time)", async () => {
  const e = await archiveFixture({
    offline: true,
    configurationText:
      "[proofread]\nmax_concurrent_pages=1\n[translation]\nmax_concurrent_requests=1\n",
  });
  try {
    e.setText(LONG_SAMPLE_TEXT);
    let lane2Start = 0;
    let layersTranslateCalls = 0;
    let alignCalls = 0;
    let inFlightCombined = 0;
    let maxInFlightCombined = 0;
    e.setLayers(async (call) => {
      if (!lane2Start) lane2Start = performance.now();
      await sleep(40);
      return defaultLayersReply(call);
    });
    e.setTranslation(async (input) => {
      await sleep(80);
      return multiChunkTranslation(input);
    });
    e.setLayersTranslation(async (call) => {
      layersTranslateCalls++;
      inFlightCombined++;
      maxInFlightCombined = Math.max(maxInFlightCombined, inFlightCombined);
      try {
        await sleep(160);
        return defaultLayersTranslationReply(call);
      } finally {
        inFlightCombined--;
      }
    });
    e.setAlignment(async (input) => {
      alignCalls++;
      inFlightCombined++;
      maxInFlightCombined = Math.max(maxInFlightCombined, inFlightCombined);
      try {
        await sleep(220);
        return { units: input.units.map(pairAll) };
      } finally {
        inFlightCombined--;
      }
    });

    await e.submit("lane2-budget-1");
    const lane2WallMs = Math.round(performance.now() - lane2Start);
    console.info(
      `[task-150] lane2_wall_ms(concurrency=1)=${lane2WallMs} layersCalls=${layersTranslateCalls} alignCalls=${alignCalls} maxInFlight=${maxInFlightCombined}`,
    );

    const status = await e.app.archive.status(e.id);
    expect(status.status).toBe("READY");
    const main = status.parts.find((p) => p.part === "main")!;
    expect(main.steps.find((s) => s.step === "translate")?.status).toBe("done");
    expect(main.steps.find((s) => s.step === "align")?.status).toBe("done");
    expect(layersTranslateCalls).toBeGreaterThan(0);
    expect(alignCalls).toBeGreaterThan(0);
    expect(maxInFlightCombined).toBe(1);
  } finally {
    await e.close();
  }
}, 40_000);

it("enforces strict FIFO and shared concurrency cap across slot handoffs and returns aborted slots (M06)", async () => {
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };
  const tracker = () => {
    const order: string[] = [];
    let active = 0;
    let peak = 0;
    const enter = (label: string, gate?: Promise<void>, sig?: AbortSignal) =>
      withLane2ModelSlot(async () => {
        active++;
        peak = Math.max(peak, active);
        order.push(label);
        try {
          if (gate) await gate;
        } finally {
          active--;
        }
      }, sig);
    return { order, enter, peak: () => peak };
  };

  // 1. Concurrency 1: releasing a slot while a waiter is queued hands off directly (FIFO, peak 1).
  {
    const d1 = deferred(),
      d2 = deferred(),
      da = deferred(),
      t = tracker();
    await runLane2Steps({
      concurrency: 1,
      hasLayers: false,
      hasTranslate: true,
      hasAlign: true,
      executeStep: async (step, _signal, onTextReady) => {
        if (step === "translate") {
          const t1 = t.enter("layers-1", d1.promise);
          const t2 = t.enter("layers-2", d2.promise);
          onTextReady?.();
          await Promise.resolve();
          d1.resolve();
          await t1;
          d2.resolve();
          await t2;
          return;
        }
        // Schedule align-1 right after d1's finally releases the slot and queues layers-2.
        await d1.promise.then(() =>
          Promise.resolve().then(() => {
            const a1 = t.enter("align-1", da.promise);
            da.resolve();
            return a1;
          }),
        );
      },
      recordFallbackFailure: async () => {},
    });
    expect(t.peak()).toBe(1);
    expect(t.order).toEqual(["layers-1", "layers-2", "align-1"]);
  }

  // 2. Concurrency 3: 3 active finishing with 3 queued + 3 align arrivals never exceeds peak 3.
  {
    const wave1 = deferred(),
      wave2 = deferred(),
      alignGate = deferred(),
      t = tracker();
    await runLane2Steps({
      concurrency: 3,
      hasLayers: false,
      hasTranslate: true,
      hasAlign: true,
      executeStep: async (step, _signal, onTextReady) => {
        if (step === "translate") {
          const first3 = [1, 2, 3].map((i) =>
            t.enter(`layers-${i}`, wave1.promise),
          );
          const next3 = [4, 5, 6].map((i) =>
            t.enter(`layers-${i}`, wave2.promise),
          );
          onTextReady?.();
          await Promise.resolve();
          wave1.resolve();
          await Promise.all(first3);
          wave2.resolve();
          await Promise.all(next3);
          return;
        }
        await wave1.promise.then(() =>
          Promise.resolve().then(() => {
            const align3 = [1, 2, 3].map((i) =>
              t.enter(`align-${i}`, alignGate.promise),
            );
            alignGate.resolve();
            return Promise.all(align3);
          }),
        );
      },
      recordFallbackFailure: async () => {},
    });
    expect(t.peak()).toBe(3);
    expect(t.order.slice(0, 6)).toEqual([
      "layers-1",
      "layers-2",
      "layers-3",
      "layers-4",
      "layers-5",
      "layers-6",
    ]);
  }

  // 3. Cancellation after slot handoff (before waiter resumes) returns the slot without leaking.
  {
    const d1 = deferred(),
      c2 = new AbortController(),
      t = tracker();
    await runLane2Steps({
      concurrency: 1,
      hasLayers: false,
      hasTranslate: true,
      hasAlign: true,
      executeStep: async (step, _signal, onTextReady) => {
        if (step === "translate") {
          const t1 = t.enter("task-1", d1.promise);
          const t2 = t.enter("task-2-aborted", undefined, c2.signal);
          const t3 = t.enter("task-3");
          onTextReady?.();
          await Promise.resolve();
          d1.resolve();
          await t1;
          await expect(t2).rejects.toThrow();
          await t3;
          await t.enter("task-4-after-drain");
          return;
        }
        await d1.promise.then(() =>
          Promise.resolve().then(() => {
            c2.abort(new Error("cancelled-after-grant"));
          }),
        );
      },
      recordFallbackFailure: async () => {},
    });
    expect(t.peak()).toBe(1);
    expect(t.order).toEqual(["task-1", "task-3", "task-4-after-drain"]);
  }
});
