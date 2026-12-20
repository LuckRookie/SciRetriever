import { describe, expect, it } from "vitest";
import {
  ContractValidationError,
  MARK_LIMITS,
  MARK_LOCATE_METHOD,
  marksMarkdown,
  parseMarkOperation,
  parseMarkPdfAnchor,
  parseReadingMark,
  type ReadingMark,
} from "../src/index.js";

const SHA = "a".repeat(64);
const LIT_ID = "00000000-0000-0000-0000-000000000001";
const MARK_ID = "00000000-0000-0000-0000-000000000002";
const AT = "2026-11-30T10:00:00.000Z";

describe("reading marks PDF continuation contract", () => {
  it("parses single-page PDF anchors without adding a continued key", () => {
    const parsed = parseMarkPdfAnchor({
      sha256: SHA,
      page: 2,
      rects: [[10.126, 20.5, 100, 12]],
    });
    expect(parsed).toEqual({
      sha256: SHA,
      page: 2,
      rects: [[10.13, 20.5, 100, 12]],
    });
    expect("continued" in parsed).toBe(false);
  });

  it("parses valid next-page continued anchors and rounds coordinates", () => {
    const parsed = parseMarkPdfAnchor({
      sha256: SHA,
      page: 2,
      rects: [[10, 740.256, 400, 14]],
      continued: {
        page: 3,
        rects: [[10, 48.124, 220.555, 14]],
      },
    });
    expect(parsed).toEqual({
      sha256: SHA,
      page: 2,
      rects: [[10, 740.26, 400, 14]],
      continued: {
        page: 3,
        rects: [[10, 48.12, 220.56, 14]],
      },
    });
    expect(Object.isFrozen(parsed.continued)).toBe(true);
    expect(Object.isFrozen(parsed.continued!.rects)).toBe(true);
  });

  it("rejects invalid continued page numbers, out-of-bounds rects and unknown fields", () => {
    const base = { sha256: SHA, page: 2, rects: [[10, 20, 100, 12]] };
    const badInputs: unknown[] = [
      { ...base, continued: null },
      { ...base, continued: { page: 2, rects: [[10, 20, 100, 12]] } },
      { ...base, continued: { page: 1, rects: [[10, 20, 100, 12]] } },
      { ...base, continued: { page: 4, rects: [[10, 20, 100, 12]] } },
      { ...base, continued: { page: 3, rects: [] } },
      {
        ...base,
        continued: {
          page: 3,
          rects: Array.from({ length: MARK_LIMITS.rects + 1 }, () => [
            1, 1, 10, 10,
          ]),
        },
      },
      { ...base, continued: { page: 3, rects: [[-10.01, 0, 10, 10]] } },
      { ...base, continued: { page: 3, rects: [[0, 0, 0, 10]] } },
      {
        ...base,
        continued: {
          page: 3,
          rects: [[0, 0, MARK_LIMITS.coordinate + 1, 10]],
        },
      },
      {
        ...base,
        continued: { page: 3, rects: [[10, 20, 100, 12]], extra: true },
      },
      { ...base, extra: true },
    ];
    for (const input of badInputs) {
      expect(() => parseMarkPdfAnchor(input)).toThrow(ContractValidationError);
    }
  });

  it("forbids continued on region marks while allowing it on highlights and PDF places", () => {
    const continuedPdf = {
      sha256: SHA,
      page: 1,
      rects: [[10, 700, 200, 12]],
      continued: { page: 2, rects: [[10, 40, 180, 12]] },
    };
    const createHighlight = parseMarkOperation({
      operation: "create",
      request: {
        literature_id: LIT_ID,
        kind: "highlight",
        color: "yellow",
        quote: "Cross-page sentence.",
        pdf: continuedPdf,
      },
    });
    expect(createHighlight.operation).toBe("create");

    // Highlight without pdf/document anchor is rejected by default; only quote-locate opt-in allows it.
    const quoteOnlyCreate = {
      operation: "create",
      request: {
        literature_id: LIT_ID,
        kind: "highlight",
        color: "yellow",
        quote: "Anchorless highlight quote.",
      },
    };
    expect(() => parseMarkOperation(quoteOnlyCreate)).toThrow(
      ContractValidationError,
    );
    expect(
      parseMarkOperation(quoteOnlyCreate, { allowQuoteOnly: true }).operation,
    ).toBe("create");

    expect(() =>
      parseMarkOperation({
        operation: "create",
        request: {
          literature_id: LIT_ID,
          kind: "region",
          color: "purple",
          pdf: continuedPdf,
        },
      }),
    ).toThrow(ContractValidationError);

    const place = parseMarkOperation({
      operation: "place",
      request: {
        mark_id: MARK_ID,
        target: { pdf: continuedPdf },
        similarity: 0.92,
        method: MARK_LOCATE_METHOD,
      },
    });
    expect(place.operation).toBe("place");

    expect(() =>
      parseReadingMark({
        mark_id: MARK_ID,
        literature_id: LIT_ID,
        kind: "region",
        color: "purple",
        note: "",
        tags: [],
        quote: "",
        quote_prefix: "",
        quote_suffix: "",
        pdf: continuedPdf,
        document: null,
        created_at: AT,
        updated_at: AT,
        deleted_at: null,
        places: [],
      }),
    ).toThrow(ContractValidationError);
  });

  it("shows both page numbers in Markdown export for cross-page highlights without changing single-page output", () => {
    const marks: ReadingMark[] = [
      parseReadingMark({
        mark_id: MARK_ID,
        literature_id: LIT_ID,
        kind: "highlight",
        color: "green",
        note: "跨页结论 #关键",
        tags: ["关键"],
        quote: "First half on page 2 and second half on page 3.",
        quote_prefix: "",
        quote_suffix: "",
        pdf: {
          sha256: SHA,
          page: 2,
          rects: [[10, 740, 300, 12]],
          continued: { page: 3, rects: [[10, 40, 180, 12]] },
        },
        document: null,
        created_at: AT,
        updated_at: AT,
        deleted_at: null,
        places: [],
      }),
      parseReadingMark({
        mark_id: "00000000-0000-0000-0000-000000000003",
        literature_id: LIT_ID,
        kind: "highlight",
        color: "yellow",
        note: "",
        tags: [],
        quote: "Single-page quote.",
        quote_prefix: "",
        quote_suffix: "",
        pdf: {
          sha256: SHA,
          page: 2,
          rects: [[10, 100, 200, 12]],
        },
        document: null,
        created_at: AT,
        updated_at: AT,
        deleted_at: null,
        places: [],
      }),
    ];
    const md = marksMarkdown(
      { title: "Test Paper", byline: "Author · 2026" },
      marks,
    );
    expect(md).toContain("## 第 2 页");
    expect(md).toContain("- **重点** > Single-page quote.");
    expect(md).toContain(
      "- **结论**（第 2–3 页） > First half on page 2 and second half on page 3.",
    );
    expect(md).toContain("  跨页结论 #关键");
  });

  it("rejects highlights without anchors or quote and regions without a PDF anchor in parseReadingMark", () => {
    const base = {
      mark_id: MARK_ID,
      literature_id: LIT_ID,
      color: "yellow",
      note: "",
      tags: [],
      quote: "A quoted sentence.",
      quote_prefix: "",
      quote_suffix: "",
      pdf: null,
      document: null,
      created_at: AT,
      updated_at: AT,
      deleted_at: null,
      places: [],
    };
    // Highlight missing both anchors is rejected.
    expect(() => parseReadingMark({ ...base, kind: "highlight" })).toThrow(
      ContractValidationError,
    );
    // Highlight with blank quote is rejected even when anchored.
    expect(() =>
      parseReadingMark({
        ...base,
        kind: "highlight",
        quote: "   ",
        document: {
          document_version_id: "00000000-0000-0000-0000-000000000004",
          start_utf8: 0,
          end_utf8: 10,
        },
      }),
    ).toThrow(ContractValidationError);
    // Region without PDF anchor is rejected (both null, or only document anchor).
    expect(() =>
      parseReadingMark({ ...base, kind: "region", quote: "" }),
    ).toThrow(ContractValidationError);
    expect(() =>
      parseReadingMark({
        ...base,
        kind: "region",
        quote: "",
        document: {
          document_version_id: "00000000-0000-0000-0000-000000000004",
          start_utf8: 0,
          end_utf8: 10,
        },
      }),
    ).toThrow(ContractValidationError);
    // Valid document-only highlight with non-empty quote still parses (even with empty places).
    const docHighlight = parseReadingMark({
      ...base,
      kind: "highlight",
      document: {
        document_version_id: "00000000-0000-0000-0000-000000000004",
        start_utf8: 0,
        end_utf8: 18,
      },
    });
    expect(docHighlight.document?.end_utf8).toBe(18);
  });
});
