import { describe, expect, it } from "vitest";
import {
  ALIGN_CHUNK_RULE,
  ARCHIVE_STEPS,
  DOCUMENT_ALIGNMENT_PROMPT_VERSION,
  alignChunks,
  archiveAlignmentStep,
  archiveAlignmentStepLanguage,
  formulaSpans,
  isArchiveAlignmentStep,
  utf8Indexer,
  utf8RangeToIndices,
  parseDocumentAlignmentFile,
  parseDocumentReadResult,
  parseDocumentTranslationResult,
} from "../src/index.js";

describe("align-chunk-v1 (ADR 0076, spec 9.9)", () => {
  it("keeps inline and display math formulas whole while treating unmatched $ as text", () => {
    const text =
      "The energy $\\Delta G = -RT \\ln K$ and display $$E = mc^2$$ cost $5 in total.";
    const cs = alignChunks(text, "en").map((c) => c.text);
    expect(cs.some((c) => c.includes("$\\Delta G = -RT \\ln K$"))).toBe(true);
    expect(cs.some((c) => c.includes("$$E = mc^2$$"))).toBe(true);
    expect(cs.some((c) => c.includes("$5"))).toBe(true);
    // Escaped dollar sign does not start a formula span.
    const escaped = alignChunks("Price \\$10 and $x + y$ done.", "en").map(
      (c) => c.text,
    );
    expect(escaped.some((c) => c.includes("$x + y$"))).toBe(true);
    // Shared formulaSpans preserves align-chunk-v1 scanning, including unclosed `$$`.
    const mixed = "a \\$1 $x + y$ b $$E = mc^2$$ c $$unclosed $d";
    expect(formulaSpans(mixed).map(([a, b]) => mixed.slice(a, b))).toEqual([
      "$x + y$",
      "$$E = mc^2$$",
      "$$",
    ]);
    expect(
      alignChunks("Cost $$unclosed and $x + y$ done.", "en").map((c) => c.text),
    ).toEqual(["Cost $$unclosed", "and $x + y$ done"]);
    expect(alignChunks("Value $$ in test.", "en").map((c) => c.text)).toEqual([
      "Value $$",
      "in test",
    ]);
  });

  it("keeps English abbreviations and decimal numbers unsplit while splitting sentence periods", () => {
    const text =
      "As shown in Fig. 2a and Eq. 3, the yield reached 3.14 mmol (et al., e.g. Ref. 4). The reaction stopped.";
    const cs = alignChunks(text, "en").map((c) => c.text);
    expect(cs.some((c) => c.includes("Fig. 2a"))).toBe(true);
    expect(cs.some((c) => c.includes("Eq. 3"))).toBe(true);
    expect(cs.some((c) => c.includes("3.14 mmol"))).toBe(true);
    expect(cs.some((c) => c.includes("et al."))).toBe(true);
    expect(cs.some((c) => c.includes("Ref. 4"))).toBe(true);
    expect(cs.at(-1)).toBe("The reaction stopped");
  });

  it("keeps commas and colons between digits unsplit", () => {
    const en = alignChunks(
      "Compound 2,6,10-trimethyl at ratio 1:1 gave 1,250 units, then cooled.",
      "en",
    ).map((c) => c.text);
    expect(en.some((c) => c.includes("2,6,10-trimethyl"))).toBe(true);
    expect(en.some((c) => c.includes("1:1"))).toBe(true);
    expect(en.some((c) => c.includes("1,250 units"))).toBe(true);
    expect(en.at(-1)).toBe("then cooled");

    const zh = alignChunks(
      "按1:1混合2,6,10-三甲基化合物，随后冷却。",
      "zh-Hans",
    ).map((c) => c.text);
    expect(zh.some((c) => c.includes("1:1"))).toBe(true);
    expect(zh.some((c) => c.includes("2,6,10-"))).toBe(true);
  });

  it("splits Chinese on function words, long 的/等 clauses, and 了/过 clauses", () => {
    const text =
      "我们在水溶液中通过光谱法研究了这种高温高压催化反应体系的新型材料，结果显著提高了催化效率。";
    const cs = alignChunks(text, "zh-Hans").map((c) => c.text);
    expect(cs.length).toBeGreaterThanOrEqual(5);
    expect(cs.some((c) => c.startsWith("在"))).toBe(true);
    expect(cs.some((c) => c.startsWith("通过"))).toBe(true);
    expect(cs.some((c) => c.endsWith("了"))).toBe(true);
    expect(cs.some((c) => c.endsWith("的"))).toBe(true);
  });

  it("splits languages without a word list on punctuation only", () => {
    const de = alignChunks(
      "Die Reaktion von Wasser mit Salz in der Probe, gemessen bei 2.5 bar, war stabil.",
      "de",
    ).map((c) => c.text);
    expect(de).toEqual([
      "Die Reaktion von Wasser mit Salz in der Probe",
      "gemessen bei 2.5 bar",
      "war stabil",
    ]);
  });

  it("computes exact UTF-8 byte offsets for ASCII, CJK, and astral characters", () => {
    const text = "合成🧪反应在25 °C下进行，产率达到92.5%。";
    const buf = Buffer.from(text, "utf8");
    const cs = alignChunks(text, "zh-Hans");
    expect(cs.length).toBeGreaterThan(1);
    for (const c of cs) {
      expect(buf.subarray(c.start_utf8, c.end_utf8).toString("utf8")).toBe(
        c.text,
      );
      expect(text.slice(c.start, c.end)).toBe(c.text);
    }
  });
});

describe("alignment archive step and contracts", () => {
  it("registers align right after translate and handles per-language step names", () => {
    expect(ARCHIVE_STEPS.indexOf("align")).toBe(
      ARCHIVE_STEPS.indexOf("translate") + 1,
    );
    expect(archiveAlignmentStep("zh-Hans", "zh-Hans")).toBe("align");
    expect(archiveAlignmentStep("ja", "zh-Hans")).toBe("align-ja");
    expect(archiveAlignmentStep("zh-Hant", "zh-Hans")).toBe("align-zh-hant");
    expect(isArchiveAlignmentStep("align-ja")).toBe(true);
    expect(isArchiveAlignmentStep("align-zh-hant")).toBe(true);
    expect(isArchiveAlignmentStep("align")).toBe(false);
    expect(isArchiveAlignmentStep("align-xx")).toBe(false);
    expect(archiveAlignmentStepLanguage("align-zh-hant")).toBe("zh-Hant");
  });

  it("validates DocumentAlignmentFile and rejects malformed payloads", () => {
    const hash = "a".repeat(64);
    const valid = {
      schema_version: 1,
      literature_id: "00000000-0000-4000-8000-000000000001",
      asset_id: "00000000-0000-4000-8000-000000000002",
      document_version_id: "00000000-0000-4000-8000-000000000003",
      annotation_id: hash,
      content_version: hash,
      target_language: "zh-Hans",
      translation_sha256: hash,
      chunk_rule: ALIGN_CHUNK_RULE,
      prompt_version: DOCUMENT_ALIGNMENT_PROMPT_VERSION,
      model: "fixture/model",
      units: [
        {
          unit_id: "u1",
          source_sha256: hash,
          translation_sha256: hash,
          pairs: [{ source: [[0, 10]], translation: [[0, 12]] }],
        },
        {
          unit_id: "u2",
          source_sha256: hash,
          translation_sha256: hash,
          pairs: null,
        },
      ],
    };
    expect(parseDocumentAlignmentFile(valid).units).toHaveLength(2);
    // Reject reversed range
    expect(() =>
      parseDocumentAlignmentFile({
        ...valid,
        units: [
          {
            unit_id: "u1",
            source_sha256: hash,
            translation_sha256: hash,
            pairs: [{ source: [[10, 5]], translation: [[0, 12]] }],
          },
        ],
      }),
    ).toThrow();
    // Reject duplicate unit_id
    expect(() =>
      parseDocumentAlignmentFile({
        ...valid,
        units: [valid.units[0], valid.units[0]],
      }),
    ).toThrow();
  });

  it("parses alignment fields on document-translation and describe while staying backward-compatible", () => {
    const docId = "00000000-0000-4000-8000-000000000010";
    const hash = "b".repeat(64);
    const document = {
      document_id: "00000000-0000-4000-8000-000000000011",
      document_version_id: docId,
      representation_sha256: hash,
      source_material_ref: {
        literature_id: "00000000-0000-4000-8000-000000000012",
        asset_id: "00000000-0000-4000-8000-000000000013",
        asset_sha256: hash,
        media_type: "application/pdf",
        byte_size: 1024,
        artifact: {
          sha256: hash,
          byte_size: 1024,
          media_type: "application/pdf",
        },
      },
      locator_scheme: "utf8-segment-v1",
    };
    const trReq = {
      document_version_id: docId,
      section_id: null,
      limit: 50,
      cursor: null,
    };
    const trWithAlignment = parseDocumentTranslationResult(
      {
        document,
        machine_translation: true,
        target_language: "zh-Hans",
        state: "complete",
        alignment_state: "partial",
        units: [
          {
            unit_id: "seg-1",
            segment_ids: ["seg-1"],
            translation: "译文",
            alignment: {
              pairs: [{ source: [[0, 5]], translation: [[0, 6]] }],
            },
          },
          {
            unit_id: "seg-2",
            segment_ids: ["seg-2"],
            translation: "译文二",
            alignment: null,
          },
        ],
        total: 2,
        next_cursor: null,
      },
      trReq,
    );
    expect(trWithAlignment.alignment_state).toBe("partial");
    expect(trWithAlignment.units[0]?.alignment?.pairs).toHaveLength(1);
    expect(trWithAlignment.units[1]?.alignment).toBeNull();

    // Older response without alignment fields still parses cleanly.
    const trLegacy = parseDocumentTranslationResult(
      {
        document,
        machine_translation: true,
        target_language: "zh-Hans",
        state: "complete",
        units: [
          { unit_id: "seg-1", segment_ids: ["seg-1"], translation: "译文" },
        ],
        total: 1,
        next_cursor: null,
      },
      trReq,
    );
    expect(trLegacy.alignment_state).toBeUndefined();

    // Describe with aligned count
    const described = parseDocumentReadResult(
      "describe",
      {
        document,
        capabilities: {
          text: true,
          outline: true,
          resources: true,
          table_context: true,
          figure_caption: true,
          page: true,
          bbox: true,
        },
        gaps: [],
        section_count: 1,
        segment_count: 2,
        resource_count: 0,
        translation: {
          target_language: "zh-Hans",
          state: "complete",
          units: 2,
          translated: 2,
          aligned: 1,
        },
      },
      { document_version_id: docId },
    );
    expect(described.translation?.aligned).toBe(1);
  });
});

describe("UTF-8 offsets as string indices (ADR 0076, spec 9.9)", () => {
  it("turns byte offsets of ASCII, CJK and astral text into string indices", () => {
    // a: 1 byte, 译: 3 bytes, 😀: 4 bytes and two UTF-16 units, b: 1 byte.
    const text = "a译😀b";
    const at = utf8Indexer(text);
    expect([0, 1, 4, 8, 9].map(at)).toEqual([0, 1, 2, 4, 5]);
    // Inside a character's bytes: that character's start.
    expect([2, 3, 5, 7].map(at)).toEqual([1, 1, 2, 2]);
    // Out of range: the ends.
    expect([-3, 99].map(at)).toEqual([0, 5]);
    expect(utf8RangeToIndices(text, [1, 8])).toEqual([1, 4]);
    expect(text.slice(...utf8RangeToIndices(text, [4, 8]))).toBe("😀");
  });
  it("agrees with TextEncoder on every boundary of a mixed paragraph", () => {
    const text =
      "染料 $\\mathrm{TiO}_2$ 在 THF 中的 UV–vis 光谱 🧪 显示 n→π*。";
    const at = utf8Indexer(text);
    let bytes = 0;
    for (let i = 0; i < text.length; ) {
      const point = text.codePointAt(i)!,
        units = point > 0xffff ? 2 : 1;
      expect(at(bytes)).toBe(i);
      bytes += new TextEncoder().encode(String.fromCodePoint(point)).length;
      i += units;
    }
    expect(at(bytes)).toBe(text.length);
  });
});
