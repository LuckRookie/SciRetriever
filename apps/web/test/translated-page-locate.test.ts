/**
 * Document spec 9.10 “浏览器排版” (ADR 0083): where the translated page's
 * items and links go comes from the server's layout, not from the text
 * layer. These are the rules that read it: a block's place for marks and
 * menus, one size for a page's body, the space between items, the words
 * set (a hanging label, a list marker, a trailing number), and which item
 * a link lies on (reading-experience 3.5 “译文页上的链接”).
 */
import { describe, expect, it } from "vitest";
import type { TranslatedPageItem } from "@sciretriever/contracts";
import {
  inPrint,
  printedText,
} from "../src/app/features/reader/translation/fulltext-layer.js";
import { linesRegion } from "../src/app/features/reader/translation/page-sets.js";
import {
  baseSize,
  COEFFICIENT,
  FLOOR,
  LEADING,
  TIGHT_LEADING,
  gapsOf,
  listMark,
  markerToHang,
  pageStep,
  sameUnitSteps,
  wordsOf,
} from "../src/app/features/reader/translation/typeset.js";
import {
  coversItem,
  itemUnder,
  linkKey,
  needles,
  startsItem,
} from "../src/app/features/reader/translation/twin-links.js";

type Box = [number, number, number, number];
const item = (
  lines: Box[],
  more: Partial<TranslatedPageItem> = {},
): TranslatedPageItem => ({
  leaf_id: "leaf",
  lines,
  first_x: lines[0]![0],
  hang_x: lines[1]?.[0] ?? lines[0]![0],
  right_x: 504,
  align: "justify",
  font_size: 10,
  bold: false,
  italic: false,
  color: "#000000",
  line_pitch: 10.91,
  trailing: null,
  ...more,
});

describe("an item's place", () => {
  it("is the outer box of its original lines, in 0–1000 page coordinates (blockInfo.region)", () => {
    const at = linesRegion(
      item([
        [155.32, 194.38, 504, 203.29],
        [163.79, 205.29, 504, 214.2],
      ]),
      [612, 792],
    );
    expect(at).toEqual([253.8, 245.4, 823.5, 270.5]);
  });
});

describe("type", () => {
  it("sets a page's body lines at one size, a heading or a footnote at its own", () => {
    const page = { body_font_size: 10 };
    expect(baseSize(item([[0, 0, 1, 1]], { font_size: 9.9 }), page)).toBe(10);
    expect(baseSize(item([[0, 0, 1, 1]], { font_size: 10.1 }), page)).toBe(10);
    expect(baseSize(item([[0, 0, 1, 1]], { font_size: 17.2 }), page)).toBe(
      17.2,
    );
    expect(baseSize(item([[0, 0, 1, 1]], { font_size: 8 }), page)).toBe(8);
  });
  it("starts at 0.94 of the original and goes no lower than 0.8 of that", () => {
    expect(COEFFICIENT).toBe(0.94);
    expect(COEFFICIENT * FLOOR).toBeCloseTo(0.752, 6);
    // Leading 1.4 times the type, brought down step by step to 1.2 first.
    expect(LEADING).toBe(1.4);
    expect(TIGHT_LEADING).toBe(1.2);
  });
  it("keeps the extra space above an item beyond one line of the item before", () => {
    const gaps = gapsOf([
      item([
        [108, 100, 504, 109],
        [108, 110.91, 504, 119.91],
      ]),
      // A new paragraph 2.8 pt further than a line apart.
      item([[108, 124.51, 504, 133.51]]),
      // The next line of a list, a line apart.
      item([[108, 135.42, 504, 144.42]]),
    ]);
    expect(gaps[0]).toBe(0);
    expect(gaps[1]).toBeCloseTo(2.69, 2);
    expect(gaps[2]).toBeCloseTo(0, 6);
  });
});

describe("the words set", () => {
  it("shows a leading list marker as a bullet, and leaves a numbering as it is", () => {
    expect(listMark("- 批大小")).toBe("• 批大小");
    expect(listMark("* 预热")).toBe("• 预热");
    expect(listMark("(a) 批大小")).toBe("(a) 批大小");
    expect(listMark("*强调* 的词")).toBe("*强调* 的词");
  });
  it("hangs the PDF's mark or number only where the translation opens with none (spec 9.10)", () => {
    const m = (marker: string | null) => ({ marker });
    expect(markerToHang(m("•"), "本工作的要点")).toBe("•");
    expect(markerToHang(m("■"), "引言")).toBe("■");
    expect(markerToHang(m("2.2.1."), "三重态能级")).toBe("2.2.1.");
    expect(markerToHang(m("(a)"), "样品的照片")).toBe("(a)");
    // Already marked or numbered: nothing added.
    expect(markerToHang(m("2.2.1."), "2.2.1. 三重态能级")).toBeNull();
    expect(markerToHang(m("2.2.1."), "2.2.1 三重态能级")).toBeNull();
    expect(markerToHang(m("(a)"), "(a) 样品的照片")).toBeNull();
    expect(markerToHang(m("•"), "- 要点")).toBeNull();
    expect(markerToHang(m("•"), "• 要点")).toBeNull();
    expect(markerToHang(m("[3]"), "[3] 作者，期刊")).toBeNull();
    expect(markerToHang(m("1."), "1. 引言")).toBeNull();
    expect(markerToHang(m("b)"), "b) 第二项")).toBeNull();
    expect(markerToHang(m("IV."), "IV. 结论")).toBeNull();
    // A bullet is withheld only by a bullet, a number only by a label.
    expect(markerToHang(m("•"), "3.5 eV 的带隙")).toBe("•");
    expect(markerToHang(m("■"), "1. 引言")).toBe("■");
    expect(markerToHang(m("1."), "• 引言")).toBe("1.");
    expect(markerToHang(m("•"), "*强调* 的要点")).toBe("•");
    // No marker: as before.
    expect(markerToHang(m(null), "引言")).toBeNull();
    expect(markerToHang({}, "引言")).toBeNull();
  });
  it("keeps a hanging label in the original's hang, the words after it at the continuation start", () => {
    const hanging = item([[155.32, 145.16, 454.2, 154.07]], {
      first_x: 155.32,
      hang_x: 163.48,
    });
    const { html, text } = wordsOf(
      hanging,
      "- 回答 NA 表示论文不包含理论结果。",
    );
    expect(text).toBe("• 回答 NA 表示论文不包含理论结果。");
    expect(html).toMatch(
      /^<span class="ft-hang" style="min-width:8\.16px">• <\/span>回答 NA/u,
    );
    // No hang, no label; a CJK first word is never one.
    expect(wordsOf(item([[108, 0, 504, 9]]), "C.1 变分界").html).not.toContain(
      "ft-hang",
    );
    expect(
      wordsOf(item([[108, 0, 504, 9]], { hang_x: 122.6 }), "命题 3.3 成立")
        .html,
    ).not.toContain("ft-hang");
  });
  it("leaves a trailing number the translation repeats to the trailing column, formulas by KaTeX", () => {
    const entry = item([[122.94, 279.91, 504, 288.82]], {
      first_x: 122.94,
      hang_x: 145.5,
      trailing: { text: "24", right: 504, leader: true },
    });
    const { html, text } = wordsOf(
      entry,
      "C.1 变分界（公式 $(29)$）和 IWAE 界。 24",
    );
    expect(text).toBe("C.1 变分界（公式 $(29)$）和 IWAE 界。");
    expect(html).toContain('class="katex"');
    expect(html).toContain('<span class="ft-hang"');
  });
});

describe("words inside a figure (spec 9.10 “对上叶块”)", () => {
  const page = printedText(
    "Fig. 2 Synthesis of com- pounds 1a and 2b . Hydrogen bonds stabilize the 3,5-diamino ring",
  );
  it("are not on the text layer: none of the block's words is there", () => {
    // A structure's labels and a panel's letters drawn in the figure.
    expect(inPrint("MeO $^{t}$Bu", page)).toBe(false);
    expect(inPrint("4c", page)).toBe(false);
    expect(inPrint("(c)", page)).toBe(false);
    expect(inPrint("→", page)).toBe(false);
  });
  it("a block with any word on the text layer is printed, and still marked when not placed", () => {
    expect(inPrint("Hydrogen bonds", page)).toBe(true);
    expect(inPrint("compounds $\\mathbf{1a}$", page)).toBe(true);
    // A word broken at a line end, or split by the text layer.
    expect(inPrint("compounds", page)).toBe(true);
    expect(inPrint("stabilize", printedText("stabi lize"))).toBe(true);
    // A short word is matched only whole: “a” is not inside “and”.
    expect(inPrint("a", printedText("and then"))).toBe(false);
  });
  it("a page with no text read decides nothing", () => {
    expect(inPrint("(c)", printedText(""))).toBe(true);
  });
});

describe("links on the translated page", () => {
  const ref = item([
    [108, 100, 504, 109],
    [108, 111, 300, 120],
  ]);
  const toc = item([[108, 200, 504, 209]], { first_x: 108, hang_x: 122.6 });
  const items = [
    { item: ref, name: "ref" },
    { item: toc, name: "toc" },
  ];
  it("finds the item a link lies on, or none over kept print", () => {
    expect(itemUnder([200, 100, 230, 109], items)?.name).toBe("ref");
    expect(itemUnder([480, 210, 500, 230], items)).toBeNull();
    // Only grazing an item's line: kept print.
    expect(itemUnder([150, 119, 170, 140], items)).toBeNull();
  });
  it("counts the lines a link meets: most of them make the whole item the link", () => {
    // A contents entry's title only: it meets the entry's one line.
    expect(coversItem([107, 198, 160, 211], toc)).toBe(true);
    // A word on one of two lines.
    expect(coversItem([200, 100, 230, 109], ref)).toBe(false);
    // Both lines of the paragraph.
    expect(coversItem([200, 100, 230, 120], ref)).toBe(true);
    // Grazing the line above by a point does not meet it.
    expect(coversItem([200, 108, 230, 121], ref)).toBe(false);
  });
  it("takes a link starting at an item's hanging label as the item's own", () => {
    expect(startsItem([107, 198, 160, 211], toc)).toBe(true);
    expect(startsItem([140, 198, 160, 211], toc)).toBe(false);
    // An item without a label: a link opening its line is a word's.
    expect(startsItem([107, 99, 140, 110], ref)).toBe(false);
  });
  it("looks for the link's words, then its numberings: numbers and letters standing alone", () => {
    expect(needles("Kabsch, 1976")).toEqual(["Kabsch,1976", "1976"]);
    expect(needles("Table 4")).toEqual(["Table4", "4"]);
    expect(needles("Equation (29)")).toEqual(["Equation(29)", "29"]);
    expect(needles("Section C")).toEqual(["SectionC", "C"]);
    expect(needles("Proposition 3.2")).toEqual(["Proposition3.2", "3.2"]);
    expect(needles("C.1 Variational bounds")).toEqual([
      "C.1Variationalbounds",
      "C.1",
    ]);
    expect(needles("Crooks")).toEqual(["Crooks"]);
    expect(needles("23")).toEqual(["23"]);
    expect(linkKey("ﬁ 2")).toBe("fi2");
  });
});

describe("the page's coefficient (spec 9.10 “本页系数”)", () => {
  it("is set by two thirds of the running text, not its captions, headings or footnotes", () => {
    // Two thirds of the running text have room for step 6 or not.
    expect(pageStep([0, 6, 6], [300, 100, 100])).toBe(0);
    expect(pageStep([6, 0], [400, 100])).toBe(6);
    // A caption and a footnote, tight at step 0, do not hold the page's
    // paragraph back (counted, they would: 400 of 800 letters).
    expect(pageStep([6, 0, 0], [400, 0, 0], [400, 300, 100])).toBe(6);
    expect(pageStep([6, 0, 0], [400, 300, 100])).toBe(0);
    // A page with no running text counts all its letters.
    expect(pageStep([2, 6], [0, 0], [10, 30])).toBe(6);
  });
  it("sets one paragraph's parts in one size, the smaller: by `continues`, else by unit", () => {
    const at = (leaf_id: string, continues: string | null, unit?: string) => ({
      item: { leaf_id, continues },
      unit,
    });
    // translated-page-v4: “b” continues “a”; a leaf in two places (“c”
    // twice, its second part continuing itself); “d” shares a's unit but
    // the layout does not join it.
    expect(
      sameUnitSteps(
        [
          at("a", null, "u"),
          at("b", "a"),
          at("c", null),
          at("c", "c"),
          at("d", null, "u"),
        ],
        [6, 3, 2, 6, 6],
      ),
    ).toEqual([3, 3, 2, 2, 6]);
    // An older layout, none continuing: the translation units.
    expect(
      sameUnitSteps(
        [
          at("a", null, "u"),
          at("b", null),
          at("c", null, "u"),
          at("d", null, "u"),
        ],
        [6, 5, 3, -1],
      ),
    ).toEqual([3, 5, 3, -1]);
  });
});
