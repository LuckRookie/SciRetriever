import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import {
  parseArtifactRef,
  type ArchiveStepReceipt,
} from "@sciretriever/contracts";
import { AgentFailure } from "../src/agents/protocol.js";
import { withActivity } from "../src/logging/activity.js";
import { createQueryApplication } from "../src/bootstrap/application.js";
import { runCli } from "../src/cli/main.js";
import { executeQuery } from "../src/entry/query-operations.js";
import { SqliteArchiveTextStorage } from "../src/storage/archive-text.js";
import { alreadyInLanguage } from "../src/translation/document.js";
import {
  FullTextTranslation,
  splitTranslation,
} from "../src/translation/fulltext.js";
import { archiveFixture } from "./archive-fixture.js";

// Spec 9.8: the translate step and its reads, with the fake model only.
const TEXT =
  "# Abstract\n\nFixture Author studies synthetic spectroscopy where $E_{1}=h\\nu$ holds.\n\n# Introduction\n\nA complete synthetic study.\n\n# Conclusion\n\nSpectroscopy is the main theme.\n\n# References\n\n[1] Example synthetic reference.\n";
type Fixture = Awaited<ReturnType<typeof archiveFixture>>;
type Units = readonly { id: string; text: string }[];

async function fixture(
  options: Parameters<typeof archiveFixture>[0] = {},
): Promise<Fixture & { requests: string[][] }> {
  const e = await archiveFixture({ offline: true, ...options });
  // No real source or model can be reached: the provider is a closed loopback port.
  expect(e.app.configuration.providers.fixture?.base_url).toBe(
    "http://127.0.0.1:9/v1",
  );
  expect(Object.keys(e.app.configuration.models)).toEqual(["fixture/model"]);
  e.setText(TEXT);
  const requests: string[][] = [];
  e.setTranslation((input) => {
    requests.push(input.units.map((u) => u.text));
    return reply(input.units);
  });
  return Object.assign(e, { requests });
}
const reply = (
  units: Units,
  skip: (text: string) => boolean = () => false,
) => ({
  translations: units
    .filter((u) => !skip(u.text))
    .map((u) => ({ id: u.id, translation: `译文：${u.text}` })),
});
const main = async (e: Fixture) =>
  (await e.app.archive.status(e.id)).parts.find((p) => p.part === "main")!;
const step = async (e: Fixture) =>
  (await main(e)).steps.find((s) => s.step === "translate") as
    | ArchiveStepReceipt
    | undefined;
async function whole(e: Fixture, document_version_id: string) {
  const q = await createQueryApplication(e.home);
  try {
    const segments = (await executeQuery(q, "document-segments", {
      document_version_id,
      section_id: null,
      limit: 200,
      cursor: null,
    })) as { segments: { end_utf8: number }[] };
    const end = Math.max(...segments.segments.map((s) => s.end_utf8));
    const read = (text?: string) =>
      executeQuery(q, "document-slice", {
        document_version_id,
        selector: { kind: "range", start_utf8: 0, end_utf8: end },
        max_bytes: 65536,
        continuation: null,
        ...(text ? { text } : {}),
      }) as Promise<Record<string, unknown> & { text: string }>;
    return {
      original: await read(),
      translation: await read("translation").catch((e: unknown) => e),
      bilingual: await read("bilingual").catch((e: unknown) => e),
      describe: (await executeQuery(q, "document-describe", {
        document_version_id,
      })) as { translation?: Record<string, unknown> },
      units: (await executeQuery(q, "document-translation", {
        document_version_id,
        section_id: null,
        limit: 200,
        cursor: null,
      })) as {
        state: string;
        units: {
          unit_id: string;
          segment_ids: string[];
          translation: string | null;
        }[];
      },
    };
  } finally {
    await q.close();
  }
}

it("translates every unit, reads the original, the translation and both, and never translates again", async () => {
  const e = await fixture();
  try {
    await e.submit("translate-all");
    const state = await e.app.archive.status(e.id);
    expect(state.status).toBe("READY");
    const receipt = (await step(e))!;
    expect(receipt).toMatchObject({ status: "done", reason: null });
    expect(receipt.output.translation).toMatchObject({
      status: "complete",
      missing: 0,
      reused: 0,
    });
    // 1 glossary extraction + 1 translation batch.
    expect(receipt.calls).toBe(2);
    expect(receipt.input_tokens).toBe(200);
    const part = await main(e),
      read = await whole(e, part.document_version_id!);
    const total = (receipt.output.translation as { units: number }).units;
    expect(read.describe.translation).toEqual({
      target_language: "zh-Hans",
      state: "complete",
      units: total,
      translated: total,
      aligned: total,
    });
    // References and their heading keep the print; a merged paragraph is one unit.
    expect(read.units.state).toBe("complete");
    expect(read.units.units).toHaveLength(total);
    expect(
      read.units.units.every((u) => u.translation?.startsWith("译文：")),
    ).toBe(true);
    expect(
      read.units.units.some((u) => /Reference/u.test(u.translation!)),
    ).toBe(false);
    expect(read.original.text).toContain("A complete synthetic study.");
    expect(read.original).not.toHaveProperty("machine_translation");
    const translated = read.translation as typeof read.original;
    expect(translated).toMatchObject({
      machine_translation: true,
      target_language: "zh-Hans",
      untranslated_units: 0,
      evidence: [],
      actual_range: read.original.actual_range,
    });
    expect(translated.text).toContain("译文：A complete synthetic study.");
    expect(translated.text).not.toContain("\nA complete synthetic study.");
    expect(translated.text).toContain("$E_{1}=h\\nu$");
    expect(translated.text).toContain("[1] Example synthetic reference.");
    // Structure marks are those of the original: the same heading levels.
    expect(translated.text.match(/^#+ /gmu)).toEqual(
      read.original.text.match(/^#+ /gmu),
    );
    const both = (read.bilingual as typeof read.original).text;
    expect(both).toContain(
      "A complete synthetic study.\n\n译文：A complete synthetic study.",
    );
    expect(both.match(/\[1\] Example synthetic reference\./gu)).toHaveLength(1);
    // A heading keeps its one original heading line; its translation follows
    // as plain text, so the outline is not doubled.
    expect(both).toContain(
      "## Introduction\n\n译文：Introduction\n\nA complete synthetic study.",
    );
    expect(both.match(/^#+ /gmu)).toEqual(read.original.text.match(/^#+ /gmu));
    // The same contract through the CLI.
    let out = "";
    const cli = await runCli(["document", "translation", "--request", "-"], {
      home: e.home,
      stdin: (async function* () {
        yield Buffer.from(
          JSON.stringify({
            document_version_id: part.document_version_id,
            section_id: null,
            limit: 1,
            cursor: null,
          }),
        );
      })(),
      stdout: (s) => {
        out += s;
      },
    });
    expect(cli.code).toBe(0);
    expect(JSON.parse(out).result).toMatchObject({
      machine_translation: true,
      total,
      units: [read.units.units[0]],
    });
    // Archiving again reuses every step: no model call at all.
    const calls = e.modelCalls;
    await e.submit("translate-again");
    expect(e.modelCalls).toBe(calls);
    expect((await step(e))!.output.usage).toMatchObject({ calls: 0 });
  } finally {
    await e.close();
  }
}, 0);

it("keeps the full text ready when a unit is missing and resumes with that unit only", async () => {
  const e = await fixture();
  try {
    e.setTranslation((input) => {
      e.requests.push(input.units.map((u) => u.text));
      return reply(input.units, (t) => t.includes("complete synthetic study"));
    });
    await e.submit("translate-partial");
    const state = await e.app.archive.status(e.id);
    expect(state.status).toBe("READY");
    // The missing unit was asked a second time, alone.
    expect(e.requests.at(-1)).toEqual(["A complete synthetic study."]);
    const failed = (await step(e))!;
    expect(failed).toMatchObject({
      status: "failed",
      reason: "translation-incomplete",
    });
    expect(failed.output.translation).toMatchObject({
      status: "partial",
      missing: 1,
    });
    expect(state.issues).toContainEqual(
      expect.objectContaining({
        step: "translate",
        reason: "translation-incomplete",
        affects_readiness: false,
        resolution: null,
      }),
    );
    // The steps after it still ran.
    for (const name of ["metadata", "references", "tags"])
      expect((await main(e)).steps.find((s) => s.step === name)?.status).toBe(
        "done",
      );
    const part = await main(e),
      read = await whole(e, part.document_version_id!);
    expect(read.describe.translation).toMatchObject({ state: "partial" });
    const partial = read.translation as {
      text: string;
      untranslated_units: number;
    };
    expect(partial.untranslated_units).toBe(1);
    expect(partial.text).toContain("\nA complete synthetic study.");
    expect(read.units.units.filter((u) => u.translation === null)).toHaveLength(
      1,
    );
    // Resume: only the missing unit is asked; earlier steps call no model.
    e.setTranslation((input) => {
      e.requests.push(input.units.map((u) => u.text));
      return reply(input.units);
    });
    const calls = e.modelCalls,
      asked = e.requests.length;
    await e.submit("translate-resume");
    // One call for the missing translation unit, plus one for aligning it.
    expect(e.modelCalls - calls).toBe(2);
    expect(e.requests.slice(asked)).toEqual([["A complete synthetic study."]]);
    expect((await step(e))!.output.translation).toMatchObject({
      status: "complete",
      requested: 1,
    });
    expect(
      (await e.app.archive.status(e.id)).issues.find(
        (i) => i.step === "translate",
      )?.resolution,
    ).toBe("continue");
  } finally {
    await e.close();
  }
}, 0);

it("counts a unit whose formula came back changed as not translated", async () => {
  const e = await fixture();
  try {
    e.setTranslation((input) => {
      e.requests.push(input.units.map((u) => u.text));
      return {
        translations: input.units.map((u) => ({
          id: u.id,
          translation: `译文：${u.text.replace("h\\nu", "h\\mu")}`,
        })),
      };
    });
    await e.submit("translate-formula");
    const receipt = (await step(e))!;
    expect(receipt).toMatchObject({
      status: "failed",
      reason: "translation-incomplete",
    });
    expect(receipt.output.translation).toMatchObject({
      status: "partial",
      missing: 1,
      repair_rounds: 2,
      repaired: 0,
    });
    expect(receipt.output.stats).toMatchObject({
      repair_rounds: 2,
      repaired_units: 0,
    });
    // 1 glossary extraction + 1 round-1 batch + 2 single-unit repair rounds.
    expect(receipt.calls).toBe(4);
    expect(receipt.input_tokens).toBe(400);
    // Asked once in round 1 + twice in repair rounds, alone in both repair rounds.
    const asked = e.requests.flat().filter((t) => t.includes("$E_{1}=h\\nu$"));
    expect(asked).toHaveLength(3);
    expect(e.requests.slice(1)).toEqual([
      [
        "Fixture Author studies synthetic spectroscopy where $E_{1}=h\\nu$ holds.",
      ],
      [
        "Fixture Author studies synthetic spectroscopy where $E_{1}=h\\nu$ holds.",
      ],
    ]);
    expect((await e.app.archive.status(e.id)).status).toBe("READY");
  } finally {
    await e.close();
  }
}, 0);

it("halves a batch whose answer was cut off until every unit is translated", async () => {
  const e = await fixture();
  try {
    // Any request of more than two units comes back truncated.
    e.setTranslation((input) => {
      e.requests.push(input.units.map((u) => u.text));
      return input.units.length > 2 ? { truncated: true } : reply(input.units);
    });
    await e.submit("translate-halving");
    const receipt = (await step(e))!;
    expect(receipt).toMatchObject({ status: "done", reason: null });
    // Six units: 6 cut off, 3 and 3 cut off, then 2 + 1 and 2 + 1.
    expect(e.requests.map((r) => r.length)).toEqual([6, 3, 2, 1, 3, 2, 1]);
    // 1 glossary extraction + 7 halved batch calls.
    expect(receipt.calls).toBe(8);
    expect(receipt.output.translation).toMatchObject({
      status: "complete",
      missing: 0,
      truncated: 0,
    });
    // Truncated calls report no usage: the step's token count is unknown.
    expect(receipt.output.usage).toMatchObject({
      calls: 8,
      usage_complete: false,
    });
  } finally {
    await e.close();
  }
}, 0);

it("leaves a unit missing when it is cut off even alone, without asking it again", async () => {
  const e = await fixture();
  try {
    e.setTranslation((input) => {
      e.requests.push(input.units.map((u) => u.text));
      return input.units.some((u) => u.text.includes("complete synthetic"))
        ? { truncated: true }
        : reply(input.units);
    });
    await e.submit("translate-truncated-unit");
    expect((await e.app.archive.status(e.id)).status).toBe("READY");
    const receipt = (await step(e))!;
    expect(receipt).toMatchObject({
      status: "failed",
      reason: "translation-incomplete",
    });
    expect(receipt.output.translation).toMatchObject({
      status: "partial",
      missing: 1,
      truncated: 1,
    });
    expect(receipt.output.stats).toMatchObject({
      truncated_units: 1,
      rejections: {
        formula_mismatch: 0,
        truncated: 1,
        unmatched_unit: 0,
        empty_answer: 0,
        other: 0,
      },
      formula_mismatches: [],
    });
    // Alone, it was asked exactly once.
    expect(
      e.requests.filter(
        (r) => r.length === 1 && r[0] === "A complete synthetic study.",
      ),
    ).toHaveLength(1);
    const read = await whole(e, (await main(e)).document_version_id!);
    expect(read.units.units.filter((u) => u.translation === null)).toEqual([
      expect.objectContaining({ translation: null }),
    ]);
  } finally {
    await e.close();
  }
}, 0);

it("reads stale after the text changes, then translates only the changed unit", async () => {
  const e = await fixture();
  try {
    await e.submit("translate-before-edit");
    const before = await main(e);
    const current = (await new SqliteArchiveTextStorage(
      e.app.database,
      e.app.files,
    ).load(before.proofread_id!))!;
    const text = await e.app.proofreading!.editor({
      asset_id: before.asset_id,
    });
    await e.app.archiveArrangement.save(
      {
        schema_version: 2,
        literature_id: e.id,
        asset_id: before.asset_id,
        proofread_id: before.proofread_id,
        expected_arrangement_id: current.version.arrangement_id,
        expected_manual_revision: 0,
        markdown: text.text.replace(
          "A complete synthetic study.",
          "A checked synthetic study.",
        ),
        actor: "fixture-user",
      },
      "fixture-user",
    );
    const edited = await main(e);
    expect(edited.document_version_id).not.toBe(before.document_version_id);
    const stale = await whole(e, edited.document_version_id!);
    expect(stale.describe.translation).toEqual({
      target_language: "zh-Hans",
      state: "stale",
      units: 0,
      translated: 0,
      aligned: 0,
    });
    expect(stale.units).toMatchObject({ state: "stale", units: [] });
    expect(stale.translation).toMatchObject({
      code: "translation-unavailable",
    });
    expect(stale.bilingual).toMatchObject({ code: "translation-unavailable" });
    // The old version keeps its own translation.
    expect(
      (await whole(e, before.document_version_id!)).describe.translation,
    ).toMatchObject({ state: "complete" });
    const asked = e.requests.length;
    await e.submit("translate-after-edit");
    expect(e.requests.slice(asked)).toEqual([["A checked synthetic study."]]);
    const output = (await step(e))!.output.translation as {
      reused: number;
      units: number;
    };
    expect(output.reused).toBe(output.units - 1);
    expect(
      (await whole(e, edited.document_version_id!)).describe.translation,
    ).toMatchObject({ state: "complete" });
  } finally {
    await e.close();
  }
}, 0);

it("does not translate a paper already in the target language", async () => {
  const e = await fixture({
    configurationText: '[translation]\ntarget_language="en"\n',
  });
  try {
    await e.submit("translate-same-language");
    expect(e.requests).toEqual([]);
    const receipt = (await step(e))!;
    expect(receipt).toMatchObject({ status: "done", calls: 0 });
    expect(receipt.output.translation).toMatchObject({
      status: "same-language",
    });
    const read = await whole(e, (await main(e)).document_version_id!);
    expect(read.describe.translation).toMatchObject({
      target_language: "en",
      state: "same-language",
      translated: 0,
    });
    expect(read.translation).toMatchObject({
      machine_translation: false,
      text: read.original.text,
    });
  } finally {
    await e.close();
  }
  // Without a bibliographic language, the majority writing system decides.
  expect(alreadyInLanguage("zh-Hans", null, ["这是一篇中文论文。"])).toBe(true);
  expect(alreadyInLanguage("zh-Hans", null, ["An English paper."])).toBe(false);
  expect(alreadyInLanguage("en", null, ["Eine deutsche Arbeit."])).toBe(true);
  expect(alreadyInLanguage("ja", null, ["これは日本語の論文です。"])).toBe(
    true,
  );
  expect(alreadyInLanguage("ja", null, ["这是中文。"])).toBe(false);
  expect(alreadyInLanguage("zh-Hans", "zh-CN", ["An English abstract."])).toBe(
    true,
  );
  expect(alreadyInLanguage("en", "German", ["An English abstract."])).toBe(
    false,
  );
});

it("has no translation for a draft and never resolves evidence from translated text", async () => {
  const e = await fixture();
  try {
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    const draft = await main(e);
    expect(draft.text_level).toBe("draft");
    const none = await whole(e, draft.document_version_id!);
    expect(none.describe.translation).toEqual({
      target_language: "zh-Hans",
      state: "none",
      units: 0,
      translated: 0,
      aligned: 0,
    });
    expect(none.units).toMatchObject({ state: "none", units: [] });
    expect(none.translation).toMatchObject({ code: "translation-unavailable" });
    await e.submit("translate-evidence");
    const part = await main(e),
      read = await whole(e, part.document_version_id!);
    const unit = read.units.units.find((u) =>
      u.translation!.includes("complete synthetic"),
    )!;
    const q = await createQueryApplication(e.home);
    try {
      const original = (await executeQuery(q, "document-slice", {
        document_version_id: part.document_version_id,
        selector: { kind: "segment", segment_id: unit.unit_id },
        max_bytes: 65536,
        continuation: null,
      })) as { evidence: Record<string, unknown>[] };
      const translated = (await executeQuery(q, "document-slice", {
        document_version_id: part.document_version_id,
        selector: { kind: "segment", segment_id: unit.unit_id },
        max_bytes: 65536,
        continuation: null,
        text: "translation",
      })) as { text: string; evidence: unknown[] };
      expect(translated.evidence).toEqual([]);
      // A reference made from the translated text does not resolve.
      await expect(
        executeQuery(q, "document-evidence", {
          evidence: {
            ...original.evidence[0],
            content_sha256: createHash("sha256")
              .update(translated.text)
              .digest("hex"),
          },
          max_bytes: 65536,
          continuation: null,
        }),
      ).rejects.toBeTruthy();
      await expect(
        executeQuery(q, "document-evidence", {
          evidence: original.evidence[0],
          max_bytes: 65536,
          continuation: null,
        }),
      ).resolves.toMatchObject({ text: "A complete synthetic study." });
    } finally {
      await q.close();
    }
  } finally {
    await e.close();
  }
}, 0);

it("splits a unit's translation over its regions by share, at the nearest punctuation", () => {
  expect(splitTranslation("第一句话很长，第二句话。", [6, 6])).toEqual([
    "第一句话很长，",
    "第二句话。",
  ]);
  expect(splitTranslation("abc", [1])).toEqual(["abc"]);
  expect(splitTranslation("一二三四五六七八", [1, 1]).join("")).toBe(
    "一二三四五六七八",
  );
});

it("never cuts inside inline $...$ or display $$...$$ formulas when splitting across regions", async () => {
  const formula =
    "$[\\Delta \\lambda^{\\mathrm{abs}}_{\\mathrm{max}}(4 - 1) = 41~\\mathrm{nm}]$";
  const realSentence = `从 1 到 4 的吸收带显著红移 ${formula}，并伴随明显的荧光增强现象。`;
  for (const weights of [
    [1, 1],
    [1, 3],
    [3, 1],
  ] as const) {
    const parts = splitTranslation(realSentence, weights);
    expect(parts).toHaveLength(2);
    expect(parts.join("")).toBe(realSentence);
    // Each piece has balanced `$` delimiters and the formula stays whole in one piece.
    for (const part of parts) {
      const dollars = part.match(/(?<!\\)\$/gu)?.length ?? 0;
      expect(dollars % 2).toBe(0);
    }
    expect(parts.filter((part) => part.includes(formula))).toHaveLength(1);
  }

  // Proportional target landing in the middle of an inline formula moves after it.
  expect(splitTranslation("甲乙丙丁$a + b, c; d = e$戊己庚辛", [1, 1])).toEqual(
    ["甲乙丙丁$a + b, c; d = e$", "戊己庚辛"],
  );

  // Display math `$$...$$` follows the same rule.
  expect(
    splitTranslation("甲乙丙丁$$a + b, c; d = e$$戊己庚辛", [1, 1]),
  ).toEqual(["甲乙丙丁$$a + b, c; d = e$$", "戊己庚辛"]);

  // Astral characters before a formula keep UTF-16 to code-point spans aligned;
  // escaped `\$` is plain text and does not block punctuation breaks.
  expect(splitTranslation("🧪甲乙丙$x + y, z$丁戊己", [1, 1])).toEqual([
    "🧪甲乙丙$x + y, z$",
    "丁戊己",
  ]);
  expect(splitTranslation("价格 \\$10，随后测试。", [1, 1])).toEqual([
    "价格 \\$10，",
    "随后测试。",
  ]);

  // Spec 9.6: trailing punctuation after a closing bracket or formula stays in the preceding piece.
  const parenPeriod =
    "实现低能光吸收和叠氮自由基的生成（图 1C）。这一独特平台用于实现烯烃官能化。";
  const parenParts = splitTranslation(parenPeriod, [22, 16]);
  expect(parenParts).toEqual([
    "实现低能光吸收和叠氮自由基的生成（图 1C）。",
    "这一独特平台用于实现烯烃官能化。",
  ]);

  const formulaPeriod = "甲乙丙丁$a + b, c; d = e$。戊己庚辛";
  const formulaParts = splitTranslation(formulaPeriod, [1, 1]);
  expect(formulaParts).toEqual(["甲乙丙丁$a + b, c; d = e$。", "戊己庚辛"]);

  // Byte offsets (`translation_start` / `translation_end`) stay exact after the cut shifts.
  const literatureId = "00000000-0000-4000-8000-000000000099";
  const hash = "a".repeat(64);
  const fullText = new FullTextTranslation({
    source: async () => ({
      page_count: 2,
      document: {
        literature_id: literatureId,
        asset_id: "asset-1",
        document_version_id: "doc-1",
        annotation_id: hash,
      } as never,
      blocks: [
        {
          leaf_id: "leaf-1",
          page_index: 0,
          type: "text",
          role: "body",
          region: [0, 0, 500, 100],
          placement: "region",
          source: "The absorption band shifts significantly",
          source_start: 0,
          source_end: 40,
        },
        {
          leaf_id: "leaf-2",
          page_index: 1,
          type: "text",
          role: "body",
          region: [0, 0, 500, 100],
          placement: "region",
          source: "with enhanced fluorescence emission now.",
          source_start: 41,
          source_end: 81,
        },
      ],
    }),
    stored: async () => ({
      state: "complete",
      file: {
        schema_version: 1,
        literature_id: literatureId,
        asset_id: "asset-1",
        document_version_id: "doc-1",
        annotation_id: hash,
        content_version: hash,
        target_language: "zh-Hans",
        status: "complete",
        units: [
          {
            unit_id: "leaf-1",
            segment_ids: ["leaf-1", "leaf-2"],
            source_sha256: hash,
            translation: realSentence,
            model: "fixture/model",
            prompt_version: "document-translation-v4",
          },
        ],
      },
      alignment: null,
    }),
  });
  const [p0, p1] = await Promise.all([
    fullText.page({
      literature_id: literatureId,
      page_index: 0,
      target_language: "zh-Hans",
      model: null,
      force: false,
    }),
    fullText.page({
      literature_id: literatureId,
      page_index: 1,
      target_language: "zh-Hans",
      model: null,
      force: false,
    }),
  ]);
  const b0 = p0.blocks[0]!;
  const b1 = p1.blocks[0]!;
  const bytes = Buffer.from(realSentence, "utf8");
  expect(b0.translation_start).toBe(0);
  expect(b0.translation_end).toBe(Buffer.byteLength(b0.translation!));
  expect(b1.translation_start).toBe(b0.translation_end);
  expect(b1.translation_end).toBe(bytes.length);
  expect(
    bytes.subarray(b0.translation_start!, b0.translation_end!).toString("utf8"),
  ).toBe(b0.translation);
  expect(
    bytes.subarray(b1.translation_start!, b1.translation_end!).toString("utf8"),
  ).toBe(b1.translation);
  expect(b0.translation!.includes(formula)).toBe(true);
});

it("never cuts inside matched brackets or decimal section numbers when splitting across regions", () => {
  const cite = "[25a,26,32,33,35a,36,41,42]";
  const sentence = `离子型锰配合物将在后文讨论${cite}由于这些配合物具有顺磁性而难以表征。`;
  for (const weights of [
    [1, 1],
    [2, 1],
    [3, 2],
    [1, 2],
  ] as const) {
    const parts = splitTranslation(sentence, weights);
    expect(parts).toHaveLength(2);
    expect(parts.join("")).toBe(sentence);
    expect(parts.filter((p) => p.includes(cite))).toHaveLength(1);
    expect(parts[1]!.startsWith("35a")).toBe(false);
  }

  // Proportional cuts landing inside [...], (...), （...）, or 【...】 move right after the closer.
  expect(splitTranslation("甲乙丙丁[35a,36,41,42]戊己庚辛", [1, 1])).toEqual([
    "甲乙丙丁[35a,36,41,42]",
    "戊己庚辛",
  ]);
  expect(splitTranslation("甲乙丙丁(a, b, c; d)戊己庚辛", [1, 1])).toEqual([
    "甲乙丙丁(a, b, c; d)",
    "戊己庚辛",
  ]);
  expect(
    splitTranslation("甲乙丙丁（图 1A，图 1B）。戊己庚辛", [1, 1]),
  ).toEqual(["甲乙丙丁（图 1A，图 1B）。", "戊己庚辛"]);
  expect(splitTranslation("甲乙丙丁【注 1，见上】戊己庚辛", [1, 1])).toEqual([
    "甲乙丙丁【注 1，见上】",
    "戊己庚辛",
  ]);

  // Decimal/section numbers like `4.1` are never split at the dot.
  const sectionText = "未观察到摩擦发光。将在第4.1节综述这些配合物的应用。";
  const sectionParts = splitTranslation(sectionText, [14, 10]);
  expect(sectionParts.join("")).toBe(sectionText);
  expect(sectionParts.some((p) => p.includes("4.1"))).toBe(true);
});

it("translates a paragraph merged across pages as one unit and places it back on both pages", async () => {
  const e = await fixture({
    sourcePdf: twoPagePdf(),
    pageCount: 2,
    pageText: (page) =>
      page === 0
        ? "# Introduction\n\nThe synthetic study of spectra continues"
        : "into the second page, and it ends here.\n\n# References\n\n[1] Example synthetic reference.",
  });
  try {
    e.setText("unused");
    await e.submit("translate-merged");
    expect(await step(e)).toMatchObject({ status: "done" });
    const read = await whole(e, (await main(e)).document_version_id!);
    const merged = read.units.units.find((u) => u.segment_ids.length > 1)!;
    expect(merged.segment_ids).toHaveLength(2);
    expect(merged.translation).toBe(
      "译文：The synthetic study of spectra continues into the second page, and it ends here.",
    );
    const pages = await Promise.all(
      [0, 1].map((page_index) =>
        e.app.fullTextTranslation.page({
          literature_id: e.id,
          page_index,
          target_language: "zh-Hans",
          model: null,
          force: true,
        }),
      ),
    );
    const pieces = merged.segment_ids.map(
      (id) =>
        pages.flatMap((p) => p.blocks).find((b) => b.leaf_id === id)!
          .translation,
    );
    expect(pieces.every((p) => p && p.length > 0)).toBe(true);
    expect(pieces.join("")).toBe(merged.translation);
    expect(pages[0]).toMatchObject({ saved: true, state: "complete" });
    // The page view reads the stored file: no model request.
    expect(e.requests).toHaveLength(1);
    expect(
      await e.app.fullTextTranslation.summary(e.id, "zh-Hans"),
    ).toMatchObject({ state: "complete", page_count: 2 });
  } finally {
    await e.close();
  }
}, 0);

it("repairs 3 omitted units after round 1 without resending accepted units and counts total usage", async () => {
  const e = await fixture();
  try {
    const droppedOnRound1 = new Set([
      "Abstract",
      "A complete synthetic study.",
      "Spectroscopy is the main theme.",
    ]);
    let round1Done = false;
    e.setTranslation((input) => {
      e.requests.push(input.units.map((u) => u.text));
      if (!round1Done) {
        round1Done = true;
        return reply(input.units, (t) => droppedOnRound1.has(t));
      }
      return reply(input.units);
    });
    await e.submit("translate-repair-all");
    const state = await e.app.archive.status(e.id);
    expect(state.status).toBe("READY");
    expect(state.issues.filter((i) => i.step === "translate")).toEqual([]);
    const receipt = (await step(e))!;
    expect(receipt).toMatchObject({ status: "done", reason: null });
    expect(receipt.output.translation).toMatchObject({
      status: "complete",
      missing: 0,
      repair_rounds: 1,
      repaired: 3,
    });
    expect(receipt.output.stats).toMatchObject({
      repair_rounds: 1,
      repaired_units: 3,
    });
    // 1 glossary extraction + 1 initial batch + 3 single-unit repair calls.
    expect(receipt.calls).toBe(5);
    expect(receipt.input_tokens).toBe(500);
    expect(receipt.output.usage).toMatchObject({
      calls: 5,
      input_tokens: 500,
      usage_complete: true,
    });
    // Repair round sent ONLY the 3 omitted units (1 per request), never any accepted unit.
    expect(e.requests).toHaveLength(4);
    expect(e.requests.slice(1).every((r) => r.length === 1)).toBe(true);
    expect(e.requests.slice(1).flat().sort()).toEqual(
      [...droppedOnRound1].sort(),
    );
  } finally {
    await e.close();
  }
}, 0);

it("sends only still-missing units across up to 2 repair rounds and fails partial if a formula unit still mismatches", async () => {
  const e = await fixture();
  try {
    let callIndex = 0;
    const seenCounts = new Map<string, number>();
    e.setTranslation((input) => {
      callIndex++;
      e.requests.push(input.units.map((u) => u.text));
      return {
        translations: input.units.flatMap((u) => {
          const n = (seenCounts.get(u.text) ?? 0) + 1;
          seenCounts.set(u.text, n);
          // Formula unit always returns a changed formula -> rejected every round.
          if (u.text.includes("$E_{1}=h\\nu$")) {
            return [
              {
                id: u.id,
                translation: `译文：${u.text.replace("h\\nu", "h\\mu")}`,
              },
            ];
          }
          // Missing on round 1, recovered in repair round 1.
          if (u.text === "A complete synthetic study." && n === 1) return [];
          // Missing on round 1 and repair round 1, recovered in repair round 2.
          if (u.text === "Spectroscopy is the main theme." && n <= 2) return [];
          return [{ id: u.id, translation: `译文：${u.text}` }];
        }),
      };
    });
    await e.submit("translate-repair-two-rounds");
    const receipt = (await step(e))!;
    expect(receipt).toMatchObject({
      status: "failed",
      reason: "translation-incomplete",
    });
    expect(receipt.output.translation).toMatchObject({
      status: "partial",
      missing: 1,
      repair_rounds: 2,
      repaired: 2,
    });
    expect(receipt.output.stats).toMatchObject({
      repair_rounds: 2,
      repaired_units: 2,
    });
    // 1 glossary + 1 initial batch + 3 in repair round 1 + 2 in repair round 2 = 7 calls.
    expect(callIndex).toBe(6);
    expect(receipt.calls).toBe(7);
    expect(receipt.input_tokens).toBe(700);
    // Accepted units from round 1 were asked once; round-1-repaired unit asked twice;
    // round-2-repaired & always-bad formula unit asked 3 times.
    expect(seenCounts.get("Abstract")).toBe(1);
    expect(seenCounts.get("Introduction")).toBe(1);
    expect(seenCounts.get("Conclusion")).toBe(1);
    expect(seenCounts.get("A complete synthetic study.")).toBe(2);
    expect(seenCounts.get("Spectroscopy is the main theme.")).toBe(3);
    expect(
      seenCounts.get(
        "Fixture Author studies synthetic spectroscopy where $E_{1}=h\\nu$ holds.",
      ),
    ).toBe(3);
    // Both repaired units were published in the partial translation file.
    const part = await main(e);
    const read = await whole(e, part.document_version_id!);
    expect(read.units.state).toBe("partial");
    expect(read.units.units.filter((u) => u.translation !== null)).toHaveLength(
      5,
    );
    expect(read.units.units.filter((u) => u.translation === null)).toHaveLength(
      1,
    );
  } finally {
    await e.close();
  }
}, 0);

it("extracts one per-document glossary using reading layers, injects only batch-relevant terms, stores it, and counts misses without rejecting", async () => {
  const e = await fixture();
  try {
    const filler = (label: string) =>
      Array.from(
        { length: 45 },
        (_, i) =>
          `The ${label} observation ${i + 1} records a repeatable synthetic measurement in vacuum.`,
      ).join(" ");
    e.setText(
      [
        "# Abstract",
        "We study structural evolution in two stages under shock loading.",
        "# Introduction",
        `Early ferroelectric domain growth is stable. ${filler("first")}`,
        "# Results",
        `Late pore collapse dominates fracture. ${filler("second")}`,
        "# References",
        "[1] Example synthetic reference.",
      ].join("\n\n") + "\n",
    );
    const glossaryInputs: Record<string, unknown>[] = [];
    e.setGlossary((input) => {
      glossaryInputs.push(input as unknown as Record<string, unknown>);
      return {
        terms: [
          { source: "ferroelectric domain", translation: "铁电畴" },
          { source: "pore collapse", translation: "孔隙坍塌" },
          { source: "quantum chromodynamics", translation: "量子色动力学" },
        ],
      };
    });
    const batchCalls: {
      text: string;
      glossary: readonly { source: string; translation: string }[] | undefined;
    }[] = [];
    e.setTranslation((input) => {
      batchCalls.push({
        text: input.units.map((u) => u.text).join("\n"),
        glossary: input.glossary,
      });
      return {
        translations: input.units.map((u) => ({
          id: u.id,
          // Introduction obeys "铁电畴"; intentionally omit "孔隙坍塌" on Results to verify diagnostic count.
          translation: u.text.includes("ferroelectric domain")
            ? `译文：铁电畴 ${u.text}`
            : `译文：${u.text}`,
        })),
      };
    });
    await e.submit("translate-glossary-layers");
    const receipt = (await step(e))!;
    expect(receipt).toMatchObject({ status: "done", reason: null });
    expect(glossaryInputs).toHaveLength(1);
    expect(glossaryInputs[0]).toMatchObject({
      abstract: expect.stringContaining("structural evolution"),
      headings: expect.arrayContaining(["Introduction", "Results"]),
      key_terms: expect.any(Array),
    });
    expect(receipt.output.translation).toMatchObject({
      status: "complete",
      missing: 0,
      glossary: {
        terms: 2,
        used_layers: true,
        failed: false,
        missed_units: 1,
      },
    });
    expect(receipt.output.stats).toMatchObject({
      glossary_terms: 2,
      glossary_used_layers: true,
      glossary_failed: false,
      glossary_missed_units: 1,
    });
    // Per-batch injection: each batch only receives the terms appearing in its own units.
    expect(batchCalls.length).toBeGreaterThanOrEqual(2);
    const introBatch = batchCalls.find((b) =>
      b.text.includes("ferroelectric domain"),
    );
    const resultsBatch = batchCalls.find((b) =>
      b.text.includes("pore collapse"),
    );
    expect(introBatch?.glossary).toEqual([
      { source: "ferroelectric domain", translation: "铁电畴" },
    ]);
    expect(resultsBatch?.glossary).toEqual([
      { source: "pore collapse", translation: "孔隙坍塌" },
    ]);
    // Stored DocumentTranslationFile holds the 2 verified glossary pairs (hallucinated term dropped).
    const stored = await e.app.database.archive<{
      artifact_reference: string;
      sha256: string;
      byte_size: number;
      media_type: string;
    } | null>("translation-latest", {
      literature_id: e.id,
      target_language: "zh-Hans",
    });
    expect(stored).not.toBeNull();
    const bytes = await e.app.files.withVerified(
      stored!.artifact_reference,
      parseArtifactRef({
        sha256: stored!.sha256,
        byte_size: stored!.byte_size,
        media_type: stored!.media_type,
      }),
      async (chunks) => {
        const all: Uint8Array[] = [];
        for await (const c of chunks) all.push(c);
        return Buffer.concat(all);
      },
    );
    const file = JSON.parse(bytes.toString("utf8")) as {
      glossary?: { source: string; translation: string }[];
    };
    expect(file.glossary).toEqual([
      { source: "ferroelectric domain", translation: "铁电畴" },
      { source: "pore collapse", translation: "孔隙坍塌" },
    ]);
  } finally {
    await e.close();
  }
}, 0);

it("proceeds without glossary when extraction fails and reuses stored glossary on incremental edits until forced", async () => {
  const e = await fixture();
  try {
    // 1. Glossary extraction failure: step still finishes complete without glossary.
    e.setGlossary(() => ({ broken: true }));
    const seenWhenFailed: (
      | readonly { source: string; translation: string }[]
      | undefined
    )[] = [];
    e.setTranslation((input) => {
      seenWhenFailed.push(input.glossary);
      return reply(input.units);
    });
    await e.submit("translate-glossary-failed");
    const failedReceipt = (await step(e))!;
    expect(failedReceipt).toMatchObject({ status: "done", reason: null });
    expect(failedReceipt.output.translation).toMatchObject({
      status: "complete",
      missing: 0,
      glossary: {
        terms: 0,
        used_layers: false,
        failed: true,
        missed_units: 0,
      },
    });
    expect(seenWhenFailed.every((g) => g === undefined)).toBe(true);

    // 2. Force translate extracts a glossary and stores it.
    let glossaryCalls = 0;
    e.setGlossary(() => {
      glossaryCalls++;
      return {
        terms: [
          { source: "synthetic spectroscopy", translation: "合成光谱学" },
          { source: "synthetic study", translation: "合成研究" },
        ],
      };
    });
    const seenAfterForce: (
      | readonly { source: string; translation: string }[]
      | undefined
    )[] = [];
    e.setTranslation((input) => {
      seenAfterForce.push(input.glossary);
      return reply(input.units);
    });
    await e.submit("translate-glossary-force", undefined, "translate");
    expect(glossaryCalls).toBe(1);
    expect((await step(e))!.output.translation).toMatchObject({
      status: "complete",
      glossary: { terms: 2, failed: false },
    });

    // 3. Edit one paragraph and re-archive: incremental translation reuses stored glossary without re-extracting.
    const before = await main(e);
    const current = (await new SqliteArchiveTextStorage(
      e.app.database,
      e.app.files,
    ).load(before.proofread_id!))!;
    const editor = await e.app.proofreading!.editor({
      asset_id: before.asset_id,
    });
    await e.app.archiveArrangement.save(
      {
        schema_version: 2,
        literature_id: e.id,
        asset_id: before.asset_id,
        proofread_id: before.proofread_id,
        expected_arrangement_id: current.version.arrangement_id,
        expected_manual_revision: 0,
        markdown: editor.text.replace(
          "A complete synthetic study.",
          "A revised synthetic study.",
        ),
        actor: "fixture-user",
      },
      "fixture-user",
    );
    seenAfterForce.length = 0;
    await e.submit("translate-glossary-incremental");
    expect(glossaryCalls).toBe(1);
    expect(seenAfterForce).toEqual([
      [{ source: "synthetic study", translation: "合成研究" }],
    ]);
    expect((await step(e))!.output.translation).toMatchObject({
      status: "complete",
      requested: 1,
      glossary: { terms: 2, used_layers: false, failed: false },
    });

    // 4. from_step: translate forces re-extraction of the glossary.
    await e.submit("translate-glossary-force-again", undefined, "translate");
    expect(glossaryCalls).toBe(2);
  } finally {
    await e.close();
  }
}, 0);

it("passes formula_feedback into document repair rounds so a mismatched formula unit recovers", async () => {
  const e = await fixture();
  try {
    const seenFeedback: unknown[] = [];
    let formulaAttempts = 0;
    e.setTranslation((input) => ({
      translations: input.units.map((u) => {
        if (u.text.includes("$E_{1}=h\\nu$")) {
          formulaAttempts++;
          seenFeedback.push(
            (u as { formula_feedback?: unknown }).formula_feedback ?? null,
          );
          return {
            id: u.id,
            translation:
              formulaAttempts === 1
                ? `译文：${u.text.replace("h\\nu", "h\\mu")}`
                : `译文：${u.text}`,
          };
        }
        return { id: u.id, translation: `译文：${u.text}` };
      }),
    }));
    await e.submit("translate-repair-formula-feedback");
    const receipt = (await step(e))!;
    expect(receipt).toMatchObject({ status: "done", reason: null });
    expect(receipt.output.translation).toMatchObject({
      status: "complete",
      missing: 0,
      repair_rounds: 1,
      repaired: 1,
    });
    expect(seenFeedback).toEqual([
      null,
      { missing: ["$E_{1}=h\\nu$"], unexpected: ["$E_{1}=h\\mu$"] },
    ]);
  } finally {
    await e.close();
  }
}, 0);

it("records translate model-response and model-failed events without body text, writes task_model_usage, and keeps interactive translation out of agent_sessions", async () => {
  const e = await fixture();
  try {
    let failedOnce = false;
    e.setTranslation((input) => {
      if (!failedOnce) {
        failedOnce = true;
        throw new AgentFailure("agent-remote", true, {
          http_status: 429,
          remote_error_type: "rate_limit_error",
          remote_error_code: "rate_limit_exceeded",
          retry_after_ms: 200,
        });
      }
      return reply(input.units);
    });
    const detail = await e.submit("translate-trace-job");
    const jobId = detail.job.job_id;
    const db = new DatabaseSync(join(e.home, "catalog.sqlite"), {
      readOnly: true,
    });
    try {
      const beforeInteractive = Number(
        (
          db.prepare("SELECT count(*) AS n FROM agent_sessions").get() as {
            n: number;
          }
        ).n,
      );
      await withActivity({ job_id: jobId, literature_id: e.id }, () =>
        e.app.translation
          .translate({
            text: "Interactive reader selection must never enter catalog traces.",
            target_language: "zh-Hans",
            model: null,
            force: false,
          })
          .catch(() => undefined),
      );
      const afterInteractive = Number(
        (
          db.prepare("SELECT count(*) AS n FROM agent_sessions").get() as {
            n: number;
          }
        ).n,
      );
      expect(afterInteractive).toBe(beforeInteractive);

      const sessions = db
        .prepare(
          "SELECT session_id,role,job_id,literature_id,subject_json,status,calls,input_tokens,output_tokens FROM agent_sessions WHERE literature_id=? AND json_extract(subject_json,'$.kind')='translate'",
        )
        .all(e.id) as Record<string, unknown>[];
      expect(sessions.length).toBeGreaterThanOrEqual(2);
      expect(sessions.every((s) => s.role === "translation")).toBe(true);
      expect(sessions.every((s) => s.job_id === jobId)).toBe(true);
      expect(sessions.some((s) => s.status === "completed")).toBe(true);
      expect(sessions.some((s) => s.status === "failed")).toBe(true);

      const events = db
        .prepare(
          "SELECT e.kind,e.payload_json FROM agent_session_events e JOIN agent_sessions s USING(session_id) WHERE s.literature_id=? AND json_extract(s.subject_json,'$.kind')='translate'",
        )
        .all(e.id) as { kind: string; payload_json: string }[];
      const kinds = new Set(events.map((ev) => ev.kind));
      expect(kinds.has("model-response")).toBe(true);
      expect(kinds.has("model-failed")).toBe(true);
      expect(kinds.has("input")).toBe(false);
      expect(kinds.has("submission")).toBe(false);
      const allPayloads = events.map((ev) => ev.payload_json).join("\n");
      expect(allPayloads).not.toContain(
        "Fixture Author studies synthetic spectroscopy",
      );
      expect(allPayloads).not.toContain("Interactive reader selection");

      const failedPayload = JSON.parse(
        events.find((ev) => ev.kind === "model-failed")!.payload_json,
      ) as Record<string, unknown>;
      expect(failedPayload).toMatchObject({
        code: "agent-remote",
        retryable: true,
        http_status: 429,
        remote_error_type: "rate_limit_error",
        remote_error_code: "rate_limit_exceeded",
        retry_after_ms: 200,
        elapsed_ms: expect.any(Number),
      });

      const okPayload = JSON.parse(
        events.find((ev) => ev.kind === "model-response")!.payload_json,
      ) as Record<string, unknown>;
      expect(okPayload).toMatchObject({
        elapsed_ms: expect.any(Number),
        input_tokens: 100,
        output_tokens: 50,
      });

      const usage = db
        .prepare(
          "SELECT calls,input_tokens,output_tokens FROM task_model_usage WHERE job_id=? AND literature_id=? AND role='translation'",
        )
        .get(jobId, e.id) as Record<string, number>;
      expect(usage.calls).toBeGreaterThanOrEqual(sessions.length);
      expect(usage.input_tokens).toBeGreaterThan(0);
      expect(usage.output_tokens).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  } finally {
    await e.close();
  }
}, 30_000);

it("waits jittered backoff or Retry-After before translation repair rounds on retryable remote failures, and skips waiting on non-retryable failures", async () => {
  const e = await fixture();
  try {
    await e.submit("translate-backoff-setup");
    const part = (await e.app.archive.status(e.id)).parts.find(
      (p) => p.part === "main",
    )!;
    const baseInput = {
      literature_id: e.id,
      asset_id: part.asset_id,
      document_version_id: part.document_version_id!,
      annotation_id: part.structure_annotation_id!,
      force: true,
    };

    // 1. Retryable remote failure (no Retry-After -> 22_500 ms), then Retry-After (40_000 ms) on first repair unit.
    let callNum = 0;
    let repairRetryAfterTarget: string | null = null;
    let targetRepairCalls = 0;
    e.setTranslation((input) => {
      callNum++;
      if (callNum === 1) {
        throw new AgentFailure("agent-remote", true, { http_status: 503 });
      }
      if (callNum === 2) {
        repairRetryAfterTarget = input.units[0]!.text;
        targetRepairCalls = 1;
        throw new AgentFailure("agent-remote", true, {
          http_status: 429,
          retry_after_ms: 40_000,
        });
      }
      if (
        repairRetryAfterTarget !== null &&
        input.units.some((u) => u.text === repairRetryAfterTarget)
      ) {
        targetRepairCalls++;
      }
      return reply(input.units);
    });
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5);
    const realSetTimeout = globalThis.setTimeout;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const waitDelays: number[] = [];
    const fakeSetTimeout = globalThis.setTimeout;
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (typeof delay === "number" && delay >= 15_000) waitDelays.push(delay);
      return fakeSetTimeout(fn, delay, ...args);
    }) as typeof setTimeout);
    const flushUntil = async (done: () => boolean, timeoutMs = 10_000) => {
      const deadline = performance.now() + timeoutMs;
      while (!done() && performance.now() < deadline) {
        await new Promise<void>((r) => realSetTimeout(r, 10));
      }
    };
    let building: Promise<unknown> | null = null;
    try {
      building = e.app.archiveTranslation.build(baseInput);
      building.catch(() => undefined);
      await flushUntil(() => callNum === 1 && waitDelays.includes(22_500));
      expect(callNum).toBe(1);
      await vi.advanceTimersByTimeAsync(22_499);
      expect(callNum).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      // Repair round 1 runs all units; call 2 fails with 40_000 ms Retry-After while sibling units finish.
      await flushUntil(
        () => targetRepairCalls === 1 && waitDelays.includes(40_000),
      );
      expect(targetRepairCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(39_999);
      expect(targetRepairCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      const out = (await building) as Awaited<
        ReturnType<typeof e.app.archiveTranslation.build>
      >;
      building = null;
      expect(targetRepairCalls).toBe(2);
      expect("translation" in out).toBe(true);
      if (!("translation" in out))
        throw new Error("expected translation result");
      expect(out.translation).toMatchObject({
        status: "complete",
        repair_rounds: 2,
      });

      // 2. Non-retryable failure enters repair round immediately with 0 ms wait.
      const delaysBefore = waitDelays.length;
      callNum = 0;
      e.setTranslation((input) => {
        callNum++;
        if (callNum === 1) {
          throw new AgentFailure("agent-remote", false, { http_status: 400 });
        }
        return reply(input.units);
      });
      const out2 = await e.app.archiveTranslation.build(baseInput);
      expect(waitDelays.length).toBe(delaysBefore);
      expect("translation" in out2).toBe(true);
      if (!("translation" in out2))
        throw new Error("expected translation result");
      expect(out2.translation).toMatchObject({
        status: "complete",
        repair_rounds: 1,
      });
      expect(callNum).toBeGreaterThan(1);
    } finally {
      timeoutSpy.mockRestore();
      vi.useRealTimers();
      randomSpy.mockRestore();
      if (building) await building.catch(() => undefined);
    }
  } finally {
    await e.close();
  }
}, 30_000);

it("accepts count-only formula differences while recording distinct missing/unexpected formula rejections and other reasons in step stats and archive_issues.detail_json", async () => {
  const e = await fixture();
  try {
    e.setText(
      [
        "# Abstract",
        "Reaction pathway involves $E_{1}=h\\nu$ and $k_{B}T$ under vacuum.",
        "# Background",
        "Oxide shell $\\mathrm{MgO}$ grows over $\\mathrm{MgO}$ grains with $\\mathrm{H}_{2}$.",
        "# Introduction",
        "Critical temperature reaches $T_{c}=300\\,\\mathrm{K}$ at $P=1\\,\\mathrm{atm}$.",
        "# Discussion",
        "Pressure stays near $P_{0}$ throughout.",
        "# Methods",
        "Sample preparation takes two hours.",
        "# Results",
        "Diffraction peaks remain sharp.",
        "# Conclusion",
        "Synthetic summary holds cleanly.",
        "# References",
        "[1] Example synthetic reference.",
      ].join("\n\n") + "\n",
    );
    e.setTranslation((input) => ({
      translations: input.units.flatMap((u) => {
        // Repeats an existing source formula an extra time -> accepted under set comparison.
        if (u.text.includes("$E_{1}=h\\nu$")) {
          return [
            {
              id: u.id,
              translation:
                "译文：反应路径涉及 $E_{1}=h\\nu$、$k_{B}T$ 以及重复的 $E_{1}=h\\nu$。",
            },
          ];
        }
        // Uses an existing repeated formula fewer times (2 -> 1) -> accepted under set comparison.
        if (u.text.includes("$\\mathrm{MgO}$")) {
          return [
            {
              id: u.id,
              translation:
                "译文：$\\mathrm{MgO}$ 壳层与 $\\mathrm{H}_{2}$ 共存。",
            },
          ];
        }
        // Drops a formula unique to source -> rejected with missing TeX.
        if (u.text.includes("$T_{c}=300\\,\\mathrm{K}$")) {
          return [
            {
              id: u.id,
              translation: "译文：在 $P=1\\,\\mathrm{atm}$ 下测得临界温度。",
            },
          ];
        }
        // Introduces a formula absent from source -> rejected with unexpected TeX.
        if (u.text.includes("$P_{0}$")) {
          return [
            {
              id: u.id,
              translation: "译文：压力接近 $P_{0}$ 且满足 $Q_{1}$。",
            },
          ];
        }
        // Empty answer -> empty_answer.
        if (u.text.includes("Sample preparation")) {
          return [{ id: u.id, translation: "   " }];
        }
        // Omitted from response -> unmatched_unit.
        if (u.text.includes("Diffraction peaks")) {
          return [];
        }
        return [{ id: u.id, translation: `译文：${u.text}` }];
      }),
    }));
    await e.submit("translate-rejection-diagnostics");
    const receipt = (await step(e))!;
    expect(receipt).toMatchObject({
      status: "failed",
      reason: "translation-incomplete",
    });

    const expectedRejections = {
      formula_mismatch: 2,
      truncated: 0,
      unmatched_unit: 1,
      empty_answer: 1,
      other: 0,
    };
    expect(receipt.output.stats).toMatchObject({
      rejections: expectedRejections,
    });
    expect(receipt.output.translation).toMatchObject({
      status: "partial",
      missing: 4,
      rejections: expectedRejections,
    });

    // Both count-only units were accepted and stored in the published translation file.
    const part = await main(e);
    const read = await whole(e, part.document_version_id!);
    expect(
      read.units.units.some((u) =>
        u.translation?.includes("以及重复的 $E_{1}=h\\nu$"),
      ),
    ).toBe(true);
    expect(
      read.units.units.some((u) =>
        u.translation?.includes("$\\mathrm{MgO}$ 壳层"),
      ),
    ).toBe(true);

    const mismatches = (
      receipt.output.stats as {
        formula_mismatches: {
          unit_id: string;
          missing: string[];
          unexpected: string[];
          count_only: boolean;
        }[];
      }
    ).formula_mismatches;
    expect(mismatches).toHaveLength(2);
    expect(mismatches).toEqual([
      {
        unit_id: expect.any(String),
        missing: ["$T_{c}=300\\,\\mathrm{K}$"],
        unexpected: [],
        count_only: false,
      },
      {
        unit_id: expect.any(String),
        missing: [],
        unexpected: ["$Q_{1}$"],
        count_only: false,
      },
    ]);
    expect(
      (receipt.output.translation as { formula_mismatches: unknown })
        .formula_mismatches,
    ).toEqual(mismatches);

    // Check archive_issues.detail_json directly in SQLite and verify no prose leaks.
    const db = new DatabaseSync(join(e.home, "catalog.sqlite"), {
      readOnly: true,
    });
    try {
      const issueRow = db
        .prepare(
          "SELECT reason, detail_json FROM archive_issues WHERE literature_id=? AND step='translate'",
        )
        .get(e.id) as { reason: string; detail_json: string } | undefined;
      expect(issueRow).toBeDefined();
      expect(issueRow!.reason).toBe("translation-incomplete");
      const detail = JSON.parse(issueRow!.detail_json) as {
        stats: {
          rejections: typeof expectedRejections;
          formula_mismatches: typeof mismatches;
        };
        translation: {
          rejections: typeof expectedRejections;
          formula_mismatches: typeof mismatches;
        };
      };
      expect(detail.stats.rejections).toEqual(expectedRejections);
      expect(detail.stats.formula_mismatches).toEqual(mismatches);
      expect(detail.translation.rejections).toEqual(expectedRejections);
      expect(detail.translation.formula_mismatches).toEqual(mismatches);
      expect(issueRow!.detail_json).not.toContain("Reaction pathway");
      expect(issueRow!.detail_json).not.toContain("反应路径");
      expect(issueRow!.detail_json).not.toContain("Critical temperature");
      expect(issueRow!.detail_json).not.toContain("临界温度");
    } finally {
      db.close();
    }
  } finally {
    await e.close();
  }
}, 0);

/** Two accepted PDF pages; the parser and page inspections remain synthetic ports. */
function twoPagePdf() {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>",
    "",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>",
    "",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  for (const [index, text] of [
    [3, "The synthetic study of spectra continues"],
    [5, "into the second page, and it ends here."],
  ] as const) {
    const stream = `BT /F1 12 Tf 40 740 Td (${text}) Tj ET`;
    objects[index] =
      `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;
  }
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const offset = Buffer.byteLength(body);
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(body);
  return Buffer.from(
    body +
      `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
      offsets
        .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
        .join("") +
      `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
  );
}
