/**
 * reading-experience 3.5: a caption the parser gave a table's whole box is
 * placed where the text layer prints it, and that place stops at the
 * caption: a table header word that repeats a piece of it is not taken in.
 * Spans are the text layer of Table 1's page in the Owner's dye paper.
 */
import { describe, expect, it } from "vitest";
import {
  coverOf,
  itemBoxes,
  listMark,
  locatedRun,
  runSpans,
  words,
} from "../src/app/features/reader/translation/fulltext-layer.js";

const SPANS = [
  "Table 1",
  "Optical and electrochemical parameters of the dyes.",
  "Dye",
  "λ",
  "abs [nm]",
  "a ",
  "(",
  "ε",
  "λ",
  "onset",
  "[nm]",
  "λ",
  "abs(TiO2)",
  "E",
  "0-",
  "HOMO",
  "LUMO",
];

describe("locatedRun", () => {
  it("stops a table caption before the header word that repeats it", () => {
    const target = words(
      "Table 1 Optical and electrochemical parameters of the dyes.",
    );
    expect(locatedRun(target, SPANS.map(words))).toEqual([0, 1]);
  });
  it("passes over short spans and the letters of inline math", () => {
    const target = words(
      "Fig. 2. Absorption spectra of C1 ($1 \\times 10^{-5}$ M), C2 ($0.4 \\times 10^{-5}$ M) and C1 + C2 dyes",
    );
    const spans = [
      "Fig. 2.",
      "Absorption spectra of C1 (1",
      "×",
      "10",
      "M), C2 (0.4",
      "×",
      "10",
      "5 ",
      "M) and C1",
      "+",
      "C2 dyes",
    ];
    expect(locatedRun(target, spans.map(words))).toEqual([0, 1, 4, 8, 10]);
  });
  it("finds nothing when the run holds too little of the block", () => {
    expect(
      locatedRun(words("A long paragraph about something else"), ["dye"]),
    ).toBeNull();
  });
});

/**
 * ADR 0051: a translated block covers its original. The parser's box stops
 * about the baseline; the text layer's spans hold the descenders, the
 * italic's overhang and the last stop. A US letter page, 0–1000 coordinates.
 */
describe("coverOf", () => {
  type Box = readonly [number, number, number, number];
  const PAGE = { width: 612, height: 792 };
  // A paragraph's box, its last line's descenders passing its bottom.
  const REGION: Box = [100, 200, 800, 260];
  const LINES: Box[] = [
    [100, 199, 812, 214],
    [100, 214, 790, 229],
    [100, 229, 806, 244],
    [100, 247, 640, 263],
  ];
  // A display formula just below, as its own spans.
  const FORMULA: Box = [400, 276, 560, 296];
  const SPANS: Box[] = [...LINES, [420, 276, 540, 294], [540, 276, 560, 290]];
  it("takes in the spans that pass the region, grown a little all round", () => {
    const [x0, y0, x1, y1] = coverOf(REGION, SPANS, new Set(), [], PAGE);
    for (const [a, b, c, d] of LINES) {
      expect(x0).toBeLessThan(a);
      expect(y0).toBeLessThan(b);
      expect(x1).toBeGreaterThan(c);
      expect(y1).toBeGreaterThan(d);
    }
    // 1.5 pt beyond the ink, the last line a little deeper for its descenders.
    expect(y1).toBeCloseTo(263 + 16 * 0.15 + (1.5 * 1000) / 792, 5);
    expect(x0).toBeCloseTo(100 - (1.5 * 1000) / 612, 5);
  });
  it("leaves the display formula below it uncovered", () => {
    const [x0, y0, x1, y1] = coverOf(REGION, SPANS, new Set(), [], PAGE);
    const meets =
      x0 < FORMULA[2] && x1 > FORMULA[0] && y0 < FORMULA[3] && y1 > FORMULA[1];
    expect(meets).toBe(false);
  });
  it("reaches no further than 6 pt past the region, whatever a span says", () => {
    const wide: Box[] = [[100, 240, 990, 255]];
    const [, , x1] = coverOf(REGION, wide, new Set(), [], PAGE);
    expect(x1).toBeCloseTo(800 + (6 * 1000) / 612 + (1.5 * 1000) / 612, 5);
  });
  it("stops at a block whose print stays", () => {
    const keep: Box[] = [[100, 262, 800, 300]];
    const [, , , y1] = coverOf(REGION, SPANS, new Set(), keep, PAGE);
    expect(y1).toBe(262);
  });
  it("takes in a located block's short span just past its run, on the same line", () => {
    const pieces = ["note", "thejagged", "glyphedges", "", "e"];
    const boxes: Box[] = [
      [100, 400, 140, 415],
      [140, 400, 300, 415],
      [300, 400, 480, 415],
      [480, 401, 486, 414],
      [100, 430, 110, 445],
    ];
    const own = runSpans([0, 1, 2], pieces, boxes);
    expect([...own].sort()).toEqual([0, 1, 2, 3]);
    const [, , x1] = coverOf([100, 400, 480, 415], boxes, own, [], PAGE);
    expect(x1).toBeGreaterThan(486);
  });
});

/**
 * MinerU gives a list's items its list's box (FEAT, NeurIPS 2025: nine items
 * in [248, 469, 825, 912] on page 16). Each item is set where the text
 * layer prints it, within that box, the ones not found in the gaps between.
 */
describe("itemBoxes", () => {
  type Box = readonly [number, number, number, number];
  const SHARED: Box = [200, 300, 800, 420];
  const apart = (boxes: readonly Box[]) =>
    boxes.every((b, i) => i === 0 || b[1] >= boxes[i - 1]![3] - 1e-9);
  it("sets each found item where it was found, as wide as the box, down to the next one", () => {
    const boxes = itemBoxes(
      SHARED,
      [
        [210, 302, 700, 318],
        [210, 340, 650, 356],
        [210, 380, 790, 396],
      ],
      [40, 30, 50],
    );
    expect(boxes).toEqual([
      [200, 302, 800, 340],
      [200, 340, 800, 380],
      [200, 380, 800, 420],
    ]);
  });
  it("puts an item not found in the gap between its found neighbours", () => {
    const boxes = itemBoxes(
      SHARED,
      [[210, 302, 700, 318], null, [210, 380, 790, 396]],
      [40, 2, 50],
    );
    // The item above keeps a quarter of the gap for its leading.
    expect(boxes[0]).toEqual([200, 302, 800, 333.5]);
    expect(boxes[1]).toEqual([200, 333.5, 800, 380]);
    expect(boxes[0]![1]).toBe(302);
    expect(boxes[2]![1]).toBe(380);
    expect(apart(boxes)).toBe(true);
  });
  it("shares the box out by length when nothing is found, or what is found is out of order", () => {
    expect(itemBoxes(SHARED, [null, null, null], [10, 10, 40])).toEqual([
      [200, 300, 800, 320],
      [200, 320, 800, 340],
      [200, 340, 800, 420],
    ]);
    const crossed = itemBoxes(
      SHARED,
      [[210, 380, 700, 396], null, [210, 302, 790, 318]],
      [1, 1, 1],
    );
    expect(crossed.map((b) => b[1])).toEqual([300, 340, 380]);
  });
  it("takes nothing found outside the box (the same words elsewhere on the page)", () => {
    const boxes = itemBoxes(SHARED, [[210, 600, 700, 616], null], [1, 1]);
    expect(boxes).toEqual([
      [200, 300, 800, 360],
      [200, 360, 800, 420],
    ]);
  });
  it("shows a leading list marker as a bullet, and leaves a numbering as it is", () => {
    expect(listMark("- 批大小")).toBe("• 批大小");
    expect(listMark("* 预热")).toBe("• 预热");
    expect(listMark("(a) 批大小")).toBe("(a) 批大小");
    expect(listMark("*强调* 的词")).toBe("*强调* 的词");
  });
});
