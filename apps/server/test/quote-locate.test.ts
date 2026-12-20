import { describe, expect, it } from "vitest";
import {
  ContractValidationError,
  type DocumentReadingRef,
  type LiteratureDetail,
  type MarkCreateAmbiguousResult,
} from "@sciretriever/contracts";
import { locateDocumentQuote } from "../src/document/quote-locate.js";
import type { VerifiedDocumentStructure } from "../src/document/verification-cache.js";
import { MarkError, MarkService } from "../src/literature/marks.js";
import type { SqliteWorker } from "../src/storage/sqlite/worker.js";

const LIT_ID = "00000000-0000-4000-8000-000000000001";
const ASSET_ID = "00000000-0000-4000-8000-000000000002";
const DOC_VERSION_ID = "00000000-0000-4000-8000-000000000003";
const SHA = "a".repeat(64);

const DOC_REF = {
  document_version_id: DOC_VERSION_ID,
  source_material_ref: {
    literature_id: LIT_ID,
    asset_id: ASSET_ID,
    asset_sha256: SHA,
  },
  text_level: "proofread",
  role: "default",
  text_sha256: SHA,
} as unknown as DocumentReadingRef;

function makeStructure(bytes: Uint8Array): VerifiedDocumentStructure {
  return {
    annotation: {
      annotation_id: SHA,
      document_version_id: DOC_VERSION_ID,
      manual_revision: 0,
      source: "rule",
      created_at: "2026-12-21T00:00:00.000Z",
    },
    sections: [
      {
        section_id: "sec-1",
        index: 0,
        parent_id: null,
        level: 1,
        role: "body",
        title: "Body",
        start_utf8: 0,
        end_utf8: bytes.length,
        segment_count: 1,
        references: [],
      },
    ],
    segments: [
      {
        segment_id: "seg-1",
        section_id: "sec-1",
        index: 0,
        kind: "text",
        role: "paragraph",
        start_utf8: 0,
        end_utf8: bytes.length,
        page_range: null,
      },
    ],
    figures: [],
    references: [],
  } as unknown as VerifiedDocumentStructure;
}

function locate(
  text: string,
  quote: string,
  opts: { prefix?: string; suffix?: string } = {},
) {
  const bytes = Buffer.from(text, "utf8");
  return locateDocumentQuote(
    DOC_REF,
    "proofread",
    bytes,
    makeStructure(bytes),
    {
      document_version_id: DOC_VERSION_ID,
      quote,
      prefix: opts.prefix ?? "",
      suffix: opts.suffix ?? "",
    },
  );
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("locateDocumentQuote and MarkService quote positioning", () => {
  it("reports total_matches and truncated: true when ambiguous candidates exceed the cap", async () => {
    const text = Array.from(
      { length: 25 },
      (_, i) => `Entry ${i + 1}: spectrum peak observed.`,
    ).join("\n");
    const result = locate(text, "spectrum peak");
    expect(result.ambiguous).toBe(true);
    expect(result.total_matches).toBe(25);
    expect(result.matches).toHaveLength(20);
    expect(result.truncated).toBe(true);

    const twoHits = locate(
      "spectrum peak one. spectrum peak two.",
      "spectrum peak",
    );
    expect(twoHits.ambiguous).toBe(true);
    expect(twoHits.total_matches).toBe(2);
    expect(twoHits.matches).toHaveLength(2);
    expect(twoHits.truncated).toBeUndefined();

    // MarkService forwards total_matches and truncated: true on ambiguous creates (both return and throw paths).
    let dbCalled = false;
    const worker = {
      marks: async () => {
        dbCalled = true;
        throw new Error("should not write");
      },
    } as unknown as SqliteWorker;
    const detail = async () =>
      ({
        primary_pdf: { default_text: { document_version_id: DOC_VERSION_ID } },
      }) as unknown as LiteratureDetail;
    const marks = new MarkService(worker, detail, null, async () => result);
    const out = (await marks.manageOrCandidates({
      operation: "create",
      request: {
        literature_id: LIT_ID,
        kind: "highlight",
        color: "yellow",
        quote: "spectrum peak",
      },
    })) as MarkCreateAmbiguousResult;
    expect(out.created).toBe(false);
    expect(out.ambiguous).toBe(true);
    expect(out.total_matches).toBe(25);
    expect(out.truncated).toBe(true);
    expect(out.candidates).toHaveLength(20);
    expect(dbCalled).toBe(false);

    let caught: unknown;
    try {
      await marks.manage({
        operation: "create",
        request: {
          literature_id: LIT_ID,
          kind: "highlight",
          color: "yellow",
          quote: "spectrum peak",
        },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(MarkError);
    expect((caught as MarkError).code).toBe("mark-quote-ambiguous");
    expect((caught as MarkError).details).toMatchObject({
      total_matches: 25,
      truncated: true,
    });

    // manageForIntake rejects anchorless highlights without calling locateQuote or database.
    await expect(
      marks.manageForIntake({
        operation: "create",
        request: {
          literature_id: LIT_ID,
          kind: "highlight",
          color: "yellow",
          quote: "spectrum peak",
        },
      }),
    ).rejects.toThrow(ContractValidationError);
    expect(dbCalled).toBe(false);
  });

  it("slices prefix_context and suffix_context by Unicode code points without lone surrogates", () => {
    // Surrogate pairs straddling the 80-code-unit boundary before and after TARGET.
    const boundaryText = `🧪${"a".repeat(79)}TARGET${"b".repeat(79)}🧪`;
    const r1 = locate(boundaryText, "TARGET");
    expect(r1.matches).toHaveLength(1);
    const m1 = r1.matches[0]!;
    expect(hasLoneSurrogate(m1.prefix_context)).toBe(false);
    expect(hasLoneSurrogate(m1.suffix_context)).toBe(false);
    expect([...m1.prefix_context]).toHaveLength(80);
    expect([...m1.suffix_context]).toHaveLength(80);
    expect(m1.prefix_context.startsWith("🧪")).toBe(true);
    expect(m1.suffix_context.endsWith("🧪")).toBe(true);

    // More than 80 astral code points on both sides.
    const denseAstral = `${"🧪".repeat(85)}TARGET${"𠀀".repeat(85)}`;
    const r2 = locate(denseAstral, "TARGET");
    expect(r2.matches).toHaveLength(1);
    const m2 = r2.matches[0]!;
    expect(hasLoneSurrogate(m2.prefix_context)).toBe(false);
    expect(hasLoneSurrogate(m2.suffix_context)).toBe(false);
    expect([...m2.prefix_context]).toHaveLength(80);
    expect([...m2.suffix_context]).toHaveLength(80);
  });

  it("includes whitespace-normalized matches alongside exact matches and allows context disambiguation", () => {
    const text =
      "First: catalytic rate constant in water.\nSecond: catalytic\n  rate\tconstant in ethanol.";
    const both = locate(text, "catalytic rate constant");
    expect(both.ambiguous).toBe(true);
    expect(both.total_matches).toBe(2);
    expect(both.matches).toHaveLength(2);
    expect(both.matches[0]!.exact).toBe(true);
    expect(both.matches[0]!.matched_text).toBe("catalytic rate constant");
    expect(both.matches[1]!.exact).toBe(false);
    expect(both.matches[1]!.matched_text).toBe("catalytic\n  rate\tconstant");

    // Disambiguating toward the whitespace-normalized hit succeeds cleanly.
    const wsOnly = locate(text, "catalytic rate constant", {
      suffix: "in ethanol.",
    });
    expect(wsOnly.ambiguous).toBe(false);
    expect(wsOnly.total_matches).toBe(1);
    expect(wsOnly.matches[0]!.exact).toBe(false);
    expect(wsOnly.matches[0]!.matched_text).toBe("catalytic\n  rate\tconstant");

    // Reverse document order (ws-normalized before exact) stays sorted by document position.
    const revText =
      "Alpha: catalytic\nrate constant first. Beta: catalytic rate constant second.";
    const rev = locate(revText, "catalytic rate constant");
    expect(rev.total_matches).toBe(2);
    expect(rev.matches.map((m) => m.exact)).toEqual([false, true]);
    expect(rev.matches[0]!.start_utf8).toBeLessThan(rev.matches[1]!.start_utf8);
  });
});
