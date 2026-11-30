/**
 * ADR 0051, reading-experience 3.5: a mark on the translated page is drawn
 * on the blocks that hold its words, never on the heading just above a
 * paragraph it covers in part.
 */
import type { ReadingMark } from "@sciretriever/contracts";
import { describe, expect, it } from "vitest";
import { marksByBlock } from "../src/app/features/reader/translation/fulltext-layer.js";

const page = { width: 600, height: 800 };
/** 0–1000 page coordinates of a box in page points. */
const region = (x: number, y: number, w: number, h: number) =>
  [
    (x * 1000) / page.width,
    (y * 1000) / page.height,
    ((x + w) * 1000) / page.width,
    ((y + h) * 1000) / page.height,
  ] as const;
const HEADING = {
  region: region(200, 260, 60, 12),
  source: "ABSTRACT",
};
const PARAGRAPH = {
  region: region(200, 280, 360, 60),
  source:
    "Graphical abstract aside, the paper opens here. Three structurally simple metal-free organic dyes were designed and their photocurrent measured.",
};
const mark = (
  quote: string,
  rects: [number, number, number, number][],
): ReadingMark =>
  ({
    mark_id: quote.slice(0, 8),
    kind: "highlight",
    color: "green",
    quote,
    pdf: { sha256: "x", page: 1, rects },
    updated_at: "2026-11-30T00:00:00Z",
  }) as unknown as ReadingMark;
/** The paragraph's lines from its second sentence on. */
const lines: [number, number, number, number][] = [
  [330, 281, 230, 10],
  [201, 291, 358, 10],
  [201, 301, 200, 10],
];
const QUOTE =
  "Three structurally simple metal-free organic dyes were designed and their photocurrent measured.";

describe("marks on the translated page (reading-experience 3.5)", () => {
  it("marks the paragraph a highlight covers in part, not the heading above it, even with a box saved on the heading's space", () => {
    // Older marks kept the space after “ABSTRACT” as a box of its own.
    const stray = mark(QUOTE, [[253.5, 261.8, 5.6, 9.9], ...lines]);
    const [heading, paragraph] = marksByBlock(
      [HEADING, PARAGRAPH],
      [stray],
      page,
    );
    expect(heading).toEqual([]);
    expect(paragraph!.map((m) => m.mark_id)).toEqual([stray.mark_id]);
  });

  it("gives a line to the paragraph when the heading's box reaches over it", () => {
    const tall = { ...HEADING, region: region(200, 260, 360, 30) };
    const m = mark(QUOTE, lines);
    const [heading, paragraph] = marksByBlock([tall, PARAGRAPH], [m], page);
    expect(heading).toEqual([]);
    expect(paragraph).toHaveLength(1);
  });

  it("marks the heading too when the highlight starts on it", () => {
    const m = mark(`ABSTRACT ${QUOTE}`, [[201, 261, 52, 10], ...lines]);
    const [heading, paragraph] = marksByBlock([HEADING, PARAGRAPH], [m], page);
    expect(heading).toHaveLength(1);
    expect(paragraph).toHaveLength(1);
  });
});
