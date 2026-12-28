import { expect, it } from "vitest";
import {
  planPageLayout,
  type TranslatedPageSourceBlock,
} from "../src/translation/translated-page-layout.js";
import type {
  ExtractedPdfLine,
  ExtractedPdfPage,
} from "../src/translation/translated-page-mupdf.js";
import { redactionBoxBelongsToLeaf } from "../src/translation/translated-page-ownership.js";

/** One line of 10 pt text whose letters are 5 pt wide. */
function line(x: number, y: number, text: string, size = 10): ExtractedPdfLine {
  const wide = size / 2,
    chars = [...text].map((c, i) => ({
      c,
      ox: x + i * wide,
      oy: y + size * 0.8,
      box: [x + i * wide, y, x + (i + 1) * wide, y + size] as const,
      size,
      font: "Times",
      bold: false,
      italic: false,
      serif: true,
      math: false,
      color: "#000000",
    })),
    tight = [x, y, x + text.length * wide, y + size] as const;
  return {
    text,
    chars,
    tight,
    bbox: tight,
    horizontal: true,
    avg_size: size,
  } as unknown as ExtractedPdfLine;
}
const page = (lines: readonly ExtractedPdfLine[]) =>
  ({
    page_index: 0,
    width: 612,
    height: 792,
    bounds: [0, 0, 612, 792],
    lines,
    rules: [],
    images: [],
    total_non_space_chars: lines.reduce(
      (n, l) => n + l.text.replace(/\s/gu, "").length,
      0,
    ),
  }) as unknown as ExtractedPdfPage;
const block = (
  type: string,
  region: readonly [number, number, number, number],
  source: string,
): TranslatedPageSourceBlock => ({
  leaf_id: "leaf",
  type,
  role: "",
  region,
  source,
  translated: true,
});
const belongs = (text: string, source: string): boolean => {
  const one = line(50, 100, text);
  return redactionBoxBelongsToLeaf(one.tight, [one], source);
};

// Lines of real papers whose whole paragraph used to stay untranslated.
it.each([
  [
    "a publisher's math font",
    "decouple and constitute the zero-energy band jM; ki →",
    "the impurity atoms decouple and constitute the zero-energy band $|M, \\pmb{k}\\rangle \\rightarrow (0, 0^{+}, 1)^{T}$ in the entire Brillouin zone",
  ],
  [
    "braces in that font",
    "cmkσ is the annihilation operator for site m ∈fA; B; Xg,",
    "where $c_{m k\\sigma}$ is the annihilation operator for site $m\\in \\{A,B,X\\}$, crystal momentum $\\pmb{k}$",
  ],
  [
    "a misread letter",
    "minor inhuence on the LDOS of lower-lying atoms. Fur-",
    "and consequently have only minor influence on the LDOS of lower-lying atoms. Furthermore, the states",
  ],
  [
    "a slip put right by proofreading",
    "calculated state energies (singlet ground state geomerty,",
    "TD-DFT calculated state energies (singlet ground state geometry, first triplet)",
  ],
  [
    "the number of a note",
    "11 Often referred to as two-parent crossover.",
    "Often referred to as two-parent crossover.",
  ],
])("takes %s for the paragraph's own text", (_name, text, source) => {
  expect(belongs(text, source)).toBe(true);
});

it.each([
  [
    "a table beside it",
    "many molecular benchmark systems and FOREIGNTABLE 9994",
    "states in many molecular benchmark systems and further ones",
  ],
  [
    "the next column",
    "decay with a uniform slope, reflecting one cal decoupling efficiency which drops from",
    "the dynamical decoupling efficiency which drops from one to zero",
  ],
])("does not take the words of %s", (_name, text, source) => {
  expect(belongs(text, source)).toBe(false);
});

const CAPTION = [
  "FIG. 1. Flat band hybridized to graphene. (a) Lattice structure of",
  "decorated graphene with an impurity atom on one sublattice site and",
  "the hopping between them. (b) Orbital weight of the flat band.",
];
const body = (x: number, y: number) =>
  Array.from({ length: 6 }, (_, i) =>
    line(x, y + i * 12, `body text number ${"abcdef"[i]} beside the figure`),
  );

it("finds a caption whose box is one panel at the other end of the page", () => {
  const plan = planPageLayout(
    page([
      line(60, 60, "(e)"),
      ...body(60, 640),
      ...CAPTION.map((t, i) => line(60, 420 + i * 12, t)),
    ]),
    [block("caption", [80, 70, 400, 120], CAPTION.join(" "))],
  );
  expect(plan.unplaced).toEqual([]);
  expect(plan.groups[0]!.items[0]!.lines.map((l) => l[1])).toEqual([
    420, 432, 444,
  ]);
});

it("places a caption that text of its figure ran into", () => {
  const plan = planPageLayout(
    page(CAPTION.map((t, i) => line(60, 420 + i * 12, t))),
    [
      block(
        "caption",
        [80, 70, 400, 120],
        `Transition 8: (311 nm)${CAPTION.join(" ")}`,
      ),
    ],
  );
  expect(plan.unplaced).toEqual([]);
});

it("removes a large initial with its paragraph", () => {
  const rest = [
      "he long-lived charge transfer states of many complexes play",
      "key roles in light-emitting devices and in the solar cells",
      "that are made of them. There is a standing interest in ones",
      "that hold cheaper elements, but until now few were known.",
    ],
    plan = planPageLayout(
      page([
        line(42, 300, "T", 40),
        ...rest.map((t, i) => line(i < 3 ? 63 : 42, 302 + i * 12, t)),
      ]),
      [block("text", [60, 370, 600, 450], `T${rest.join(" ")}`)],
    );
  expect(plan.unplaced).toEqual([]);
  expect(plan.groups[0]!.items[0]!.lines).toHaveLength(4);
  expect(
    plan.redact_rects.some((r) => r[0] < 50 && r[2] < 64 && r[3] - r[1] > 20),
  ).toBe(true);
});

it("takes in the last line of a caption written in a publisher's math font", () => {
  const lines = [
      "FIG. 4. Decorated graphene with smaller impurity density. From left",
      "to right the hybridization strengths are V=t ¼ 0.5,",
      "V=t ¼ 1.5, and V=t ¼ 4.",
    ],
    plan = planPageLayout(
      page(lines.map((t, i) => line(60, 420 + i * 12, t))),
      [
        block(
          "caption",
          [80, 520, 700, 580],
          "FIG. 4. Decorated graphene with smaller impurity density. From left to right the hybridization strengths are $V / t = 0.5$, $V / t = 1.5$, and $V / t = 4$.",
        ),
      ],
    );
  expect(plan.groups[0]!.items[0]!.lines).toHaveLength(3);
});

it("keeps running text justified though a raised sum begins further in", () => {
  const text = "words of a paragraph that reach to the right edge of it all",
    lines = [
      line(60, 300, text),
      line(200, 307, "P"),
      ...[312, 324, 336, 348].map((y) => line(50, y, `${text} ok`)),
    ],
    plan = planPageLayout(page(lines), [
      block("text", [60, 370, 700, 460], lines.map((l) => l.text).join(" ")),
    ]);
  expect(plan.groups[0]!.items[0]!.align).toBe("justify");
});
