import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { layersTextFits } from "@sciretriever/contracts";
import {
  LayersAnswerError,
  authorKeyword,
  authorKeywords,
  checkDocumentAnswer,
  documentInput,
  documentMainLanguage,
  checkLineAnswer,
  checkSectionAnswer,
  checkSectionsAnswer,
  checkTranslationDocumentAnswer,
  checkTranslationSectionAnswer,
  emptyDropped,
  layersParts,
  layersPlan,
  numberedPoints,
  sectionInput,
  sectionLineInput,
  sectionLineTranslationInput,
  translationDocumentInput,
  translationSectionInput,
  valueNeedsTranslation,
  type LayersFigure,
  type LayersGroup,
  type LayersParagraph,
  type LayersPlan,
} from "../src/layers/check.js";
import { locateQuote, locateQuotes } from "../src/layers/locate.js";
import {
  LAYERS_DOCUMENT_SCHEMA,
  LAYERS_DOCUMENT_SYSTEM,
  LAYERS_SECTION_LINE_SYSTEM,
  LAYERS_SECTION_SYSTEM,
  LAYERS_TRANSLATION_DOCUMENT_SCHEMA,
  layersTranslationDocumentSystem,
  layersTranslationSectionLineSystem,
  layersTranslationSectionSystem,
} from "../src/layers/prompt.js";

// Spec 10.3, ADR 0073 §7 and ADR 0074 §4: each check of the paragraph-by-paragraph layers, on a synthetic input.
const PARAGRAPHS = [
  "The first sample showed a peak near 401 nm in water. It was stable for 12 days.",
  "The second sample showed a peak near 402 nm. Its yield was 85 %.",
  "One. Two. Three. Four. Five. Six. Seven.",
  "Figure 1. Spectra of the samples.",
];
/** What each paragraph's note quotes by default: its first sentence, a caption whole. */
const FIRST = [
  "The first sample showed a peak near 401 nm in water.",
  "The second sample showed a peak near 402 nm.",
  "One.",
  "Figure 1. Spectra of the samples.",
];
const figure = (
  short: string,
  segment_id: string,
  kind: LayersFigure["kind"] = "figure",
): LayersFigure => ({
  short,
  segment_id,
  kind,
  start_utf8: 900,
  caption: `${short} caption.`,
  text:
    kind === "table" ? "| sample | yield |\n| 1 | 85 % |\n| 2 | 3.12 g |" : "",
  section_id: "sec1",
});
const F1 = figure("f1", "fig1"),
  F2 = figure("f2", "tab1", "table"),
  F3 = figure("f3", "fig3");
function paragraphs(): LayersParagraph[] {
  let at = 0;
  return PARAGRAPHS.map((source, i) => {
    const caption = i === 3;
    const p: LayersParagraph = {
      short: `p${i + 1}`,
      unit_id: `u${i + 1}`,
      source,
      start_utf8: at,
      kind: caption ? "caption" : "paragraph",
      figure: caption ? F1 : null,
      section_id: "sec1",
      annotatable: true,
    };
    at += Buffer.byteLength(source) + 2;
    return p;
  });
}
const PS = paragraphs();
const GROUP: LayersGroup = {
  section_id: "sec1",
  heading: {
    short: "s1",
    segment_id: "head1",
    section_id: "sec1",
    line: "Results",
    level: 1,
  },
  paragraphs: PS,
  figures: [F1, F2],
  parts: [PS],
};
const PLAN: LayersPlan = {
  title: "Synthetic",
  abstract: "",
  headings: new Map([["s1", GROUP.heading!]]),
  paragraphs: new Map(PS.map((p) => [p.short, p])),
  units: new Map(PS.map((p) => [p.unit_id, p])),
  figures: new Map([
    ["f1", F1],
    ["f2", F2],
    ["f3", F3],
  ]),
  groups: [GROUP],
  body_code_points: 4000,
  annotatable: 4,
};
const unit = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `p${n}`,
  kind: "result",
  statement: `Sample ${n} showed a peak.`,
  reason: "",
  label: `Sample ${n}`,
  evidence: [FIRST[n - 1] ?? "none"],
  key_terms: [],
  see: [],
  ...extra,
});
const section = (units: unknown[], line: Record<string, unknown> = {}) => ({
  sections: [
    {
      section_id: "s1",
      statement: "The section measures four samples.",
      label: "four samples",
      ...line,
    },
  ],
  units,
});
const check = (value: unknown, part = false) => {
  const dropped = emptyDropped();
  return { ...checkSectionAnswer(value, GROUP, PS, part, dropped), dropped };
};
const all = (extra: Record<number, Record<string, unknown>> = {}) =>
  [1, 2, 3, 4].map((n) => unit(n, extra[n]));

const range = (e: unknown) => {
  const s = e as { kind: string; start_utf8: number; end_utf8: number };
  return s.kind === "sentence" ? [s.start_utf8, s.end_utf8] : s.kind;
};
it("locates the first two quotes in their own paragraph; overlapping and touching ones become one evidence", () => {
  const out = check(
    section(
      all({
        // A stretch of another paragraph is not found here; one inside another is one place.
        1: {
          evidence: [
            "It was stable for 12 days.",
            "The second sample showed a peak",
          ],
        },
        4: {
          evidence: ["Spectra of the samples.", "Spectra of the"],
        },
        // Two sentences with only a space between them are one evidence.
        2: {
          evidence: [
            "Its yield was 85 %.",
            "The second sample showed a peak near 402 nm.",
          ],
        },
        // Overlapping quotes merge; a third quote is dropped.
        3: { evidence: ["Two. Three.", "Three. Four.", "Seven."] },
      }),
    ),
  );
  expect(out.notes[0]!.evidence).toEqual([
    { kind: "sentence", unit_id: "u1", start_utf8: 53, end_utf8: 79 },
  ]);
  const p2 = PS[1]!.start_utf8,
    p3 = PS[2]!.start_utf8;
  expect(out.notes[1]!.evidence.map(range)).toEqual([[p2, p2 + 64]]);
  expect(out.notes[2]!.evidence.map(range)).toEqual([[p3 + 5, p3 + 22]]);
  // A caption also rests on its own figure, last.
  expect(out.notes[3]!.evidence.map(range)).toEqual([
    [PS[3]!.start_utf8 + 10, PS[3]!.start_utf8 + 33],
    "block",
  ]);
  expect(out.notes[3]!.evidence.at(-1)).toEqual({
    kind: "block",
    segment_id: "fig1",
  });
  // Note 1: the one not found; note 3: its third.
  expect(out.dropped.evidence).toBe(2);
});

it("finds a quote exactly, across whitespace and TeX, with symbol commands as shown, and without citation marks", () => {
  const at = (text: string, quote: string) => {
    const r = locateQuote(text, quote, 300);
    return "miss" in r ? r.miss : text.slice(r.start, r.end);
  };
  expect(at("It rose. It fell.", "It fell.")).toBe("It fell.");
  // Whitespace and TeX markup do not count; the place maps back to the original.
  expect(
    at(
      "We find that the yield of $\\mathrm{NH_{3}}$ rose  to 85\\% at\nroom temperature.",
      "the yield of NH3 rose to 85% at room temperature",
    ),
  ).toBe("the yield of $\\mathrm{NH_{3}}$ rose  to 85\\% at\nroom temperature");
  // \circ is the degree sign it shows, also KaTeX's ∘; a place never cuts a formula.
  const melting = "The salt melts at $177 - 178^{\\circ}C$. It is stable.";
  expect(at(melting, "melts at 177–178 °C")).toBe(
    "melts at $177 - 178^{\\circ}C$",
  );
  expect(at(melting, "melts at 177−178∘C")).toBe(
    "melts at $177 - 178^{\\circ}C$",
  );
  expect(at("A shift of $\\Delta\\alpha$ was seen.", "shift of Δα was")).toBe(
    "shift of $\\Delta\\alpha$ was",
  );
  // Citation marks are skipped on both sides; dashes and quotes are unified.
  expect(
    at(
      "Pd is best for hydrogenation.[48] Among them, Ru is cheap.",
      "Pd is best for hydrogenation. Among them",
    ),
  ).toBe("Pd is best for hydrogenation.[48] Among them");
  expect(
    at(
      "It binds metals. $^{4,5}$ The salts — “dry” ones — were used.",
      'binds metals. The salts - "dry" ones',
    ),
  ).toBe("binds metals. $^{4,5}$ The salts — “dry” ones");
});

it("accepts a place two characters away only when it is the only one; drops ambiguous, overlong and missing quotes", () => {
  const at = (text: string, quote: string, max = 300) => {
    const r = locateQuote(text, quote, max);
    return "miss" in r ? r.miss : text.slice(r.start, r.end);
  };
  // The model corrected the author's misspelling.
  expect(
    at(
      "The photaredox catalyst gave the product in 85% yield.",
      "The photoredox catalyst gave the product",
    ),
  ).toBe("The photaredox catalyst gave the product");
  // Three characters away is too far; a short quote is never matched loosely.
  expect(
    at("The photaredox catalyst gave it.", "The phitoredix catalist gave it"),
  ).toBe("missing");
  expect(at("A peak at 401 nm.", "A peek at")).toBe("missing");
  // Twice in the paragraph: no place, exactly or loosely.
  expect(
    at("The value rose. The value rose. Then it fell.", "The value rose."),
  ).toBe("ambiguous");
  expect(
    at(
      "Sample A gave 85 percent yield and sample B gave 86 percent yield.",
      "sample C gave 87 percent yield",
    ),
  ).toBe("ambiguous");
  // Longer than 300 code points, or empty.
  const long = "word ".repeat(70).trim();
  expect(at(long, long.slice(0, 301))).toBe("long");
  expect(at("Text.", "  ")).toBe("empty");
  // Counted: a third quote and every quote not found.
  expect(
    locateQuotes(
      "It rose. It fell. Then more.",
      ["It fell.", "It rose.", "Then more."],
      2,
      300,
    ),
  ).toEqual({ ranges: [{ start: 0, end: 17 }], dropped: 1 });
});

it("drops a note with an overlong statement or no evidence left; an empty statement is no note and no drop", () => {
  const out = check(
    section(
      all({
        1: { statement: Array(21).fill("word").join(" ") },
        2: { evidence: [5] },
        3: { statement: "" },
        4: { statement: "图".repeat(41) },
      }),
    ),
  );
  expect(out.notes).toEqual([]);
  expect(out.dropped).toMatchObject({ points: 3, evidence: 1 });
  // Forty CJK characters fit; twenty words fit.
  expect(layersTextFits("图".repeat(40), 40, 20, 300)).toBe(true);
  expect(layersTextFits(Array(20).fill("w").join(" "), 40, 20, 300)).toBe(true);
});

it("drops a kind outside the seven, an overlong reason, and a label that is too long or not in the statement", () => {
  const out = check(
    section(
      all({
        1: { kind: "finding" },
        2: { reason: Array(31).fill("because").join(" ") },
        3: { label: "Sample 3 showed a" },
        4: { label: "a peak elsewhere" },
      }),
    ),
  );
  expect(out.notes.map((n) => [n.kind, n.reason, n.label])).toEqual([
    [null, null, "Sample 1"],
    ["result", null, "Sample 2"],
    ["result", null, null],
    ["result", null, null],
  ]);
  expect(out.dropped).toMatchObject({ kinds: 1, reasons: 1, labels: 2 });
  // A label is found whatever its case.
  expect(
    check(section(all({ 1: { label: "sample 1 SHOWED" } }))).notes[0]!.label,
  ).toBe("sample 1 SHOWED");
});

it("keeps at most two key terms found in the statement", () => {
  const out = check(
    section(
      all({
        1: {
          statement: "Raman spectra of crystals showed a peak.",
          key_terms: ["crystal", "absent", "Raman spectra", "peak"],
        },
      }),
    ),
  );
  expect(out.notes[0]!.key_terms).toEqual(["crystal", "Raman spectra"]);
  expect(out.dropped.key_terms).toBe(2);
});

it("keeps `see` only for figures of this section, not the caption's own, at most three", () => {
  const out = check(
    section(
      all({ 1: { see: ["f2", "f3", "f9", "f2"] }, 4: { see: ["f1", "f2"] } }),
    ),
  );
  expect(out.notes[0]!.see).toEqual(["tab1"]);
  expect(out.notes[3]!.see).toEqual(["tab1"]);
  expect(out.dropped.see).toBe(4);
  const points = numberedPoints(out.notes, null);
  expect(points[0]!.relations).toEqual([
    { word: "see", targets: [{ kind: "block", segment_id: "tab1" }] },
  ]);
});

it("asks again when the answer is not the structure or names fewer than half the paragraphs", () => {
  expect(() => check({ units: "none" })).toThrow(LayersAnswerError);
  expect(() => check({ units: [{ id: "p1" }] })).toThrow(LayersAnswerError);
  expect(() => check(section([unit(1)]))).toThrow(LayersAnswerError);
  // Half is enough; the others count as unanswered.
  const out = check(section([unit(1), unit(3), unit(9)]));
  expect(out.notes.map((n) => n.paragraph.short)).toEqual(["p1", "p3"]);
  expect(out.dropped.unanswered).toBe(2);
});

it("keeps a section line that fits, none for a part; a line call checks the same", () => {
  expect(check(section(all())).line).toEqual({
    statement: "The section measures four samples.",
    label: "four samples",
  });
  expect(check(section(all()), true).line).toBeNull();
  const overlong = check(
    section(all(), { statement: Array(21).fill("w").join(" ") }),
  );
  expect(overlong.line).toBeNull();
  expect(overlong.dropped.sections).toBe(1);
  const dropped = { sections: 0, labels: 0 };
  expect(
    checkLineAnswer(
      { section: { statement: "A line.", label: "missing" } },
      dropped,
    ),
  ).toEqual({
    statement: "A line.",
    label: null,
  });
  expect(dropped).toEqual({ sections: 0, labels: 1 });
  expect(() => checkLineAnswer({ line: "x" }, dropped)).toThrow(
    LayersAnswerError,
  );
});

it("splits a long section into runs of about equal size", () => {
  const many = Array.from({ length: 41 }, (_, i) => `p${i}`);
  expect(layersParts(many, () => "x").map((r) => r.length)).toEqual([21, 20]);
  expect(
    layersParts(["a", "b", "c"], () => "x".repeat(6001)).map((r) => r.length),
  ).toEqual([2, 1]);
  expect(layersParts(["a"], () => "x".repeat(30_000))).toEqual([["a"]]);
});

const notes = check(section(all())).notes;
const NUMBERS = new Map(notes.map((n, i) => [n.paragraph.short, i + 1]));
const digest = (extra: Record<string, unknown> = {}) => ({
  digest: {
    summary: {
      text: "Four samples were measured; the trend is stable.",
      units: ["p1", "p9"],
      key_terms: [],
    },
    keywords: [],
    limits: [],
  },
  primary: ["p1", "p2", "p3"],
  relations: [],
  data: [],
  ...extra,
});
const document = (
  value: unknown,
  see = new Map<number, number>(),
  plan: LayersPlan = PLAN,
) => {
  const dropped = emptyDropped();
  return {
    ...checkDocumentAnswer(value, plan, NUMBERS, see, dropped),
    dropped,
  };
};

it("keeps the first five of the trunk by number and drops what names no note", () => {
  const out = document(
    digest({ primary: ["p4", "p9", "p3", "p1", "p2", "p3", "f1"] }),
  );
  expect([...out.primary]).toEqual([1, 2, 3, 4]);
  expect(out.dropped.primary).toBe(3);
  expect(out.dropped.digest_units).toBe(1);
  const points = numberedPoints(notes, out);
  expect(points.filter((p) => p.primary).map((p) => p.basis)).toEqual(
    points.filter((p) => p.primary).map((p) => p.evidence[0]),
  );
  expect(points.find((p) => !p.primary)).toBeUndefined();
});

it("drops a relation with a fixed word missing, a target that is no note or itself, or beyond three", () => {
  const out = document(
    digest({
      relations: [
        { from: "p2", word: "follows", targets: ["p1"] },
        { from: "p2", word: "see", targets: ["p1"] },
        { from: "p2", word: "supports", targets: ["p1"] },
        { from: "p3", word: "explains", targets: ["p3"] },
        { from: "p3", word: "explains", targets: ["p1", "p9"] },
        { from: "p9", word: "follows", targets: ["p1"] },
        { from: "p4", word: "sums_up", targets: ["p1", "p2"] },
        { from: "p4", word: "based_on", targets: ["p1"] },
        { from: "p4", word: "extends", targets: ["p3"] },
      ],
    }),
    // Note 4 already has a `see`: two more fit.
    new Map([[4, 1]]),
  );
  expect(out.relations.get(2)).toEqual([
    { word: "follows", targets: [{ kind: "point", number: 1 }] },
  ]);
  expect(out.relations.get(3)).toBeUndefined();
  expect(out.relations.get(4)!.map((r) => r.word)).toEqual([
    "sums_up",
    "based_on",
  ]);
  expect(out.dropped.relations).toBe(6);
});

it("drops a data row whose digits are not in its source or whose quantity is its value, an overlong limitation and summary; stores no advice", () => {
  const out = document(
    digest({
      digest: {
        summary: { text: "x".repeat(401), units: [], key_terms: [] },
        keywords: [],
        limits: [
          { text: "Only water.", units: ["p1"] },
          { text: "y".repeat(201), units: ["p1"] },
        ],
        // A model that still gives advice: it is not stored (2026-11-29).
        advice: {
          text: "Read Results and f2.",
          not_given: null,
          units: ["p1"],
          key_terms: ["Results"],
          places: [{ text: "Results", target: "s1" }],
        },
      },
      data: [
        { quantity: "Peak of sample 1", value: "401 nm", source: "p1" },
        { quantity: "Yield of sample 2", value: "85 %", source: "f2" },
        { quantity: "Mass", value: "3.1 g", source: "f2" },
        { quantity: "Peak", value: "40 nm", source: "p1" },
        { quantity: "Figure value", value: "1", source: "f1" },
        // A quantity that is only its value names nothing.
        { quantity: "402  NM", value: "402 nm", source: "p2" },
      ],
    }),
  );
  expect(out.summary_missing).toBe(true);
  expect(out.digest.limits.map((l) => l.text)).toEqual(["Only water."]);
  expect(out.digest.advice).toEqual({
    text: null,
    not_given: null,
    units: [],
    key_terms: [],
    places: [],
  });
  expect(out.data.map((d) => d.value)).toEqual(["401 nm", "85 %"]);
  expect(out.dropped).toMatchObject({ limits: 1, places: 0, data: 4 });
  // The advice is asked for by neither call any more.
  for (const asked of [
    LAYERS_DOCUMENT_SYSTEM,
    LAYERS_DOCUMENT_SCHEMA,
    layersTranslationDocumentSystem("zh-Hans"),
    LAYERS_TRANSLATION_DOCUMENT_SCHEMA,
  ])
    expect(JSON.stringify(asked)).not.toMatch(/advice/iu);
  expect(() => document({ digest: { summary: "none" } })).toThrow(
    LayersAnswerError,
  );
});

it("stores no keywords whatever the model gives, and keeps only limits with the paragraphs that state them", () => {
  const out = document(
    digest({
      digest: {
        ...digest().digest,
        // A model that still writes keywords (2026-11-30: none is stored).
        keywords: ["perovskite solar cells", "hole transport"],
        limits: [
          { text: "Only water was studied.", units: ["p1", "p9"] },
          // No paragraph, or none that exists: not the authors' statement.
          { text: "Long-term ageing is open.", units: [] },
          { text: "Scale-up was not tried.", units: ["p99"] },
        ],
      },
    }),
  );
  expect(out.digest.keywords).toEqual([]);
  expect(out.digest.limits).toEqual([
    { text: "Only water was studied.", units: ["u1"] },
  ]);
  expect(out.dropped).toMatchObject({ limits: 2 });
  // The call is no longer told about keywords, nor asked for them.
  expect(documentInput(PLAN, new Map(), new Map())).not.toMatch(/keyword/iu);
  for (const asked of [LAYERS_DOCUMENT_SYSTEM, LAYERS_DOCUMENT_SCHEMA])
    expect(JSON.stringify(asked)).not.toMatch(/keyword/iu);
  expect(LAYERS_DOCUMENT_SYSTEM).toContain(
    "limitations and open questions that the authors themselves state",
  );
});

it("asks the translation part for no keywords; a 2026-11-29 file's machine keywords get no version; no advice", () => {
  const original = document(digest());
  // A file written 2026-11-29 may hold machine keywords.
  const file = {
    digest: { ...original.digest, keywords: ["perovskite films", "stability"] },
    data: original.data,
  };
  const input = JSON.parse(translationDocumentInput(PLAN, file, [])) as {
    write: Record<string, unknown>;
  };
  expect(input.write).not.toHaveProperty("keywords");
  expect(input.write).not.toHaveProperty("advice");
  for (const asked of [
    layersTranslationDocumentSystem("zh-Hans"),
    LAYERS_TRANSLATION_DOCUMENT_SCHEMA,
  ])
    expect(JSON.stringify(asked)).not.toMatch(/keyword/iu);
  const out = checkTranslationDocumentAnswer(
    {
      summary: { text: "四个样品。", key_terms: [] },
      keywords: [{ id: "K1", text: "钙钛矿薄膜" }],
      limits: [],
      data: [],
    },
    file,
    {
      points: 0,
      sections: 0,
      reasons: 0,
      labels: 0,
      key_terms: 0,
      evidence: 0,
      places: 0,
      data_values: 0,
    },
  );
  expect(out.digest.keywords).toEqual([null, null]);
  expect(out.digest.advice).toEqual({ text: null, key_terms: [], places: [] });
});

it("sends the data rows' quantities as names and keeps a translated name only when it is one", () => {
  const rows = [
    ["PCE of C1-sensitized DSSC", "5.01 %"],
    ["Band gap of C3", "2.1 eV"],
    ["Absorption of C2", "39 % at 450 nm"],
    ["Yield of step 2", "85 %"],
    ["Onset temperature of salt 3", "248 °C"],
    ["Peak of sample 1", "401 nm"],
  ].map(([quantity, value]) => ({
    quantity: quantity!,
    value: value!,
    source: { kind: "unit" as const, unit_id: "u1" },
  }));
  const file = { digest: document(digest()).digest, data: rows };
  const input = JSON.parse(translationDocumentInput(PLAN, file, [])) as {
    write: { data: unknown[] };
  };
  expect(input.write.data[0]).toEqual({
    id: "Q1",
    name: "PCE of C1-sensitized DSSC",
  });
  const out = checkTranslationDocumentAnswer(
    {
      summary: { text: "四个样品。", key_terms: [] },
      keywords: [],
      limits: [],
      data: [
        { id: "Q1", name: "C1 敏化 DSSC 的光电转换效率" },
        // Only digits, symbols and TeX.
        { id: "Q2", name: "$2.1~\\mathrm{eV}$" },
        // A value written where the name belongs.
        { id: "Q3", name: "在 $450~\\mathrm{nm}$ 处为 $39\\%$" },
        // The row's value itself.
        { id: "Q4", name: "85 %" },
        // A number of its own name is kept.
        { id: "Q5", name: "盐 3 的起始分解温度" },
      ],
    },
    file,
    {
      points: 0,
      sections: 0,
      reasons: 0,
      labels: 0,
      key_terms: 0,
      evidence: 0,
      places: 0,
      data_values: 0,
    },
  );
  expect(out.data).toEqual([
    { quantity: "C1 敏化 DSSC 的光电转换效率", value: null },
    { quantity: null, value: null },
    { quantity: null, value: null },
    { quantity: null, value: null },
    { quantity: "盐 3 的起始分解温度", value: null },
    { quantity: null, value: null },
  ]);
});

it("sends data values with words, verifies numbers and formulas, and omits pure numeric values", () => {
  expect(valueNeedsTranslation("85 %")).toBe(false);
  expect(valueNeedsTranslation("5.01 %")).toBe(false);
  expect(valueNeedsTranslation("29 ± 3°")).toBe(false);
  expect(valueNeedsTranslation("248 °C")).toBe(false);
  expect(valueNeedsTranslation("1.4 Å")).toBe(false);
  expect(valueNeedsTranslation("3.4M")).toBe(false);
  expect(valueNeedsTranslation("$2.1~\\mathrm{eV}$")).toBe(false);
  expect(valueNeedsTranslation("above about 300 °C")).toBe(true);
  expect(valueNeedsTranslation("3.4M samples")).toBe(true);
  expect(valueNeedsTranslation("0.2–9 solar masses per year")).toBe(true);
  expect(valueNeedsTranslation("39 % at $450~\\mathrm{nm}$")).toBe(true);

  const rows = [
    ["Temperature threshold", "above about 300 °C"],
    ["Dataset size", "3.4M samples"],
    ["Star formation rate", "0.2–9 solar masses per year"],
    ["Absorption of C2", "39 % at $450~\\mathrm{nm}$"],
    ["Yield of step 2", "85 %"],
    ["Band gap of C3", "$2.1~\\mathrm{eV}$"],
  ].map(([quantity, value]) => ({
    quantity: quantity!,
    value: value!,
    source: { kind: "unit" as const, unit_id: "u1" },
  }));
  const file = { digest: document(digest()).digest, data: rows };
  const input = JSON.parse(translationDocumentInput(PLAN, file, [])) as {
    write: { data: { id: string; name: string; value?: string }[] };
  };
  expect(input.write.data).toEqual([
    { id: "Q1", name: "Temperature threshold", value: "above about 300 °C" },
    { id: "Q2", name: "Dataset size", value: "3.4M samples" },
    {
      id: "Q3",
      name: "Star formation rate",
      value: "0.2–9 solar masses per year",
    },
    { id: "Q4", name: "Absorption of C2", value: "39 % at $450~\\mathrm{nm}$" },
    { id: "Q5", name: "Yield of step 2" },
    { id: "Q6", name: "Band gap of C3" },
  ]);

  const dropped = {
    points: 0,
    sections: 0,
    reasons: 0,
    labels: 0,
    key_terms: 0,
    evidence: 0,
    places: 0,
    data_values: 0,
  };
  const out = checkTranslationDocumentAnswer(
    {
      summary: { text: "四个样品。", key_terms: [] },
      limits: [],
      data: [
        // Matching numbers kept.
        { id: "Q1", name: "温度阈值", value: "约 300 °C 以上" },
        // Altered number ("3.4M" -> "340 万") rejected and counted.
        { id: "Q2", name: "数据集规模", value: "340 万样本" },
        // Reordered words with matching numbers kept.
        { id: "Q3", name: "恒星形成率", value: "每年 0.2–9 个太阳质量" },
        // Matching formula and numbers (reordered) kept.
        {
          id: "Q4",
          name: "C2 的吸收率",
          value: "在 $450~\\mathrm{nm}$ 处为 39 %",
        },
        // Pure numeric value was not sent: ignored even if echoed.
        { id: "Q5", name: "第二步收率", value: "百分之 85" },
        { id: "Q6", name: "C3 的带隙", value: "" },
      ],
    },
    file,
    dropped,
  );
  expect(out.data).toEqual([
    { quantity: "温度阈值", value: "约 300 °C 以上" },
    { quantity: "数据集规模", value: null },
    { quantity: "恒星形成率", value: "每年 0.2–9 个太阳质量" },
    { quantity: "C2 的吸收率", value: "在 $450~\\mathrm{nm}$ 处为 39 %" },
    { quantity: "第二步收率", value: null },
    { quantity: "C3 的带隙", value: null },
  ]);
  expect(dropped.data_values).toBe(1);

  // Formula altered or stripped is also rejected and counted.
  const formulaDropped = { ...dropped, data_values: 0 };
  const badFormula = checkTranslationDocumentAnswer(
    {
      summary: { text: "四个样品。", key_terms: [] },
      limits: [],
      data: [{ id: "Q4", name: "C2 的吸收率", value: "在 450 nm 处为 39 %" }],
    },
    file,
    formulaDropped,
  );
  expect(badFormula.data[3]).toEqual({ quantity: "C2 的吸收率", value: null });
  expect(formulaDropped.data_values).toBe(1);
});

it("takes an author keyword from a unit of role keywords, skips classification codes, and deduplicates", () => {
  for (const [text, keyword] of [
    ["Keywords", null],
    ["**Key words:**", null],
    ["关键词：", null],
    ["Keywords: perovskite; stability", "perovskite; stability"],
    ["- hole transport;", "hole transport"],
    ["Keyword-based search", "Keyword-based search"],
    ["COVID-19: vaccine efficacy", "COVID-19: vaccine efficacy"],
    ["钙钛矿", "钙钛矿"],
    ["PACC: 8115; 8110; 8120; 8230", null],
    ["**PACS:** 73.20.-r, 68.37.Ef", null],
    ["MSC 2020: 35Q55, 65M06", null],
    ["JEL: C10, G12", null],
    ["CCS: 10010147.10010257", null],
    ["中图分类号：O484.1", null],
    ["文献标识码：A", null],
    ["文章编号：1000-3290(1996)05-0812-06", null],
    ["XYZ: 12.34; 56.78", null],
  ] as const)
    expect(authorKeyword(text)).toBe(keyword);
  expect(
    authorKeywords([
      { text: "PACC: 8115; 8110; 8120; 8230", translation: null },
      { text: "Keywords: Perovskite films", translation: null },
      { text: "perovskite  films;", translation: "钙钛矿薄膜" },
      { text: "Hole transport", translation: "空穴传输" },
      { text: "hole transport.", translation: "空穴输运" },
    ]),
  ).toEqual([
    { item: "Perovskite films", translation: "钙钛矿薄膜" },
    { item: "Hole transport", translation: "空穴传输" },
  ]);
  const texts = ["Keywords", "perovskite", "A body paragraph."];
  let markdown = "";
  const segments = texts.map((t, i) => {
    const start_utf8 = Buffer.byteLength(markdown);
    markdown += t + "\n\n";
    return {
      segment_id: `s${i}`,
      kind: "text",
      start_utf8,
      end_utf8: start_utf8 + Buffer.byteLength(t),
      section_id: null,
    };
  });
  const units = texts.map((t, i) => ({
    unit_id: `s${i}`,
    segment_ids: [`s${i}`],
    source: t,
    source_sha256: createHash("sha256").update(t, "utf8").digest("hex"),
  }));
  const listed = layersPlan(
    units as never,
    { segments, sections: [] },
    Buffer.from(markdown),
    new Map([
      ["s0", "keywords"],
      ["s1", "keywords"],
    ]),
    "Synthetic",
  );
  // Keyword units are no paragraphs.
  expect([...listed.paragraphs.values()].map((p) => p.unit_id)).toEqual(["s2"]);
});

it("locates translated evidence in the unit's translation, or leaves its position empty", () => {
  const points = numberedPoints(notes, document(digest()));
  const translation = "首句。第二句。第三句。";
  const asked = [0, 1].map((i) => ({
    paragraph: PS[i]!,
    point: points[i]!,
    translation,
    evidence: [0],
  }));
  const dropped = {
    points: 0,
    sections: 0,
    reasons: 0,
    labels: 0,
    key_terms: 0,
    evidence: 0,
    places: 0,
    data_values: 0,
  };
  const out = checkTranslationSectionAnswer(
    {
      sections: [
        {
          section_id: "s1",
          statement: "本节测量了四个样品。",
          label: "四个样品",
        },
      ],
      units: [
        {
          id: "p1",
          statement: "样品一出现峰。",
          reason: "",
          label: "样品一",
          key_terms: ["样品"],
          evidence: [{ id: "e1", quote: "第二句。 第三句。" }],
        },
        {
          id: "p2",
          statement: "样品二出现峰。",
          reason: "",
          label: "样品三",
          key_terms: [],
          evidence: [{ id: "e1", quote: "第四句。" }],
        },
      ],
    },
    asked,
    false,
    dropped,
    null,
    GROUP,
  );
  expect(out.points.get("u1")).toEqual({
    statement: "样品一出现峰。",
    reason: null,
    label: "样品一",
    key_terms: ["样品"],
    evidence: [{ start_utf8: 9, end_utf8: 33 }],
  });
  expect(out.points.get("u2")).toMatchObject({ label: null, evidence: [null] });
  expect(out.line).toEqual({
    statement: "本节测量了四个样品。",
    label: "四个样品",
  });
  expect(dropped).toMatchObject({ evidence: 1, labels: 1 });
});

it("leaves a table note out of the paragraphs: not sent, no note, not counted", () => {
  const texts = [
    "The salts were dried and weighed before every measurement of the spectra in water at room temperature, and each was measured three times.",
    "Table 1. Peaks of the salts.",
    "| salt | peak |\n| --- | --- |\n| 1 | 401 nm |",
    "$^{a}$ Measured in water at room temperature after drying every salt for twelve hours under vacuum at 80 °C.",
  ];
  const kinds = ["paragraph", "caption", "table", "footnote"];
  let markdown = "";
  const segments = texts.map((t, i) => {
    const start_utf8 = Buffer.byteLength(markdown);
    markdown += t + "\n\n";
    return {
      segment_id: `s${i}`,
      kind: kinds[i]!,
      start_utf8,
      end_utf8: start_utf8 + Buffer.byteLength(t),
      section_id: null,
    };
  });
  const range = (i: number) => ({
    segment_id: `s${i}`,
    start_utf8: segments[i]!.start_utf8,
    end_utf8: segments[i]!.end_utf8,
  });
  // A table is no unit of the translation; its note is one.
  const units = [0, 1, 3].map((i) => ({
    unit_id: `s${i}`,
    segment_ids: [`s${i}`],
    source: texts[i]!,
    source_sha256: createHash("sha256").update(texts[i]!, "utf8").digest("hex"),
  }));
  const plan = layersPlan(
    units as never,
    {
      segments,
      sections: [],
      layout: {
        schema_version: 1,
        article_info: [],
        figure_groups: [
          {
            group_id: "g1",
            kind: "table",
            objects: [{ ...range(2), row: 0, column: 0 }],
            captions: [range(1)],
            notes: [range(3)],
            rows: [0],
          },
        ],
        footnotes: [],
      },
    },
    Buffer.from(markdown),
    new Map(),
    "Synthetic",
  );
  // The paragraph and the caption are paragraphs; the note is neither sent nor counted.
  expect([...plan.paragraphs.values()].map((p) => p.unit_id)).toEqual([
    "s0",
    "s1",
  ]);
  expect(plan.units.has("s3")).toBe(false);
  expect(plan.annotatable).toBe(1);
  expect(plan.body_code_points).toBe(
    [...texts[0]!].length + [...texts[1]!].length,
  );
  expect(plan.figures.get("f1")).toMatchObject({ kind: "table" });
  const group = plan.groups[0]!;
  const input = sectionInput(plan, group, group.paragraphs, null);
  expect(input).toContain("[p2] caption of f1");
  expect(input).not.toContain("Measured in water");
  // Without the note in the layout it is an ordinary footnote paragraph.
  const plain = layersPlan(
    units as never,
    { segments, sections: [] },
    Buffer.from(markdown),
    new Map(),
    "Synthetic",
  );
  expect(plain.units.has("s3")).toBe(true);
});

it("requires a non-empty note for every paragraph in the translation section prompt and formats fallback section-line input", () => {
  expect(LAYERS_SECTION_SYSTEM).toContain("keeps an empty entry");
  const sectionPrompt = layersTranslationSectionSystem("zh-Hans");
  expect(sectionPrompt).not.toContain("keeps an empty entry");
  expect(sectionPrompt).toContain(
    "Every paragraph in the input already has a note in the original version and must receive a non-empty",
  );
  const linePrompt = layersTranslationSectionLineSystem("zh-Hans");
  expect(linePrompt).toContain("Write in Simplified Chinese");
  const withParagraphs = sectionLineTranslationInput(
    PLAN,
    "译文：Results",
    "The section measures four samples.",
    [{ short: "p1", text: "第一个样品在水中 401 nm 处有峰。" }],
  );
  expect(withParagraphs).toContain("This section: 译文：Results");
  expect(withParagraphs).toContain(
    "Original section line:\nThe section measures four samples.",
  );
  expect(withParagraphs).toContain(
    "Stored translations of its paragraphs:\n[p1] 第一个样品在水中 401 nm 处有峰。",
  );
  const withoutParagraphs = sectionLineTranslationInput(
    PLAN,
    "译文：Results",
    "The section measures four samples.",
  );
  expect(withoutParagraphs).toContain("Original section line:");
  expect(withoutParagraphs).not.toContain("Stored translations");
});

it("treats translated items identical to the original text as missing", () => {
  const points = numberedPoints(notes, document(digest()));
  const asked = [0, 1].map((i) => ({
    paragraph: PS[i]!,
    point: points[i]!,
    translation: `译文：${PS[i]!.source}`,
    evidence: [0],
  }));
  const dropped = {
    points: 0,
    sections: 0,
    reasons: 0,
    labels: 0,
    key_terms: 0,
    evidence: 0,
    places: 0,
    data_values: 0,
  };
  const sec = checkTranslationSectionAnswer(
    {
      sections: [
        {
          section_id: "s1",
          statement: "The section  measures four samples.",
          label: "four samples",
        },
      ],
      units: [
        {
          id: "p1",
          statement: points[0]!.statement,
          reason: "",
          label: "Sample 1",
          key_terms: [],
          evidence: [{ id: "e1", quote: "" }],
        },
        {
          id: "p2",
          statement: "样品二出现峰。",
          reason: "",
          label: "样品二",
          key_terms: [],
          evidence: [{ id: "e1", quote: "" }],
        },
      ],
    },
    asked,
    false,
    dropped,
    "The section measures four samples.",
    GROUP,
  );
  expect(sec.points.has("u1")).toBe(false);
  expect(sec.points.get("u2")?.statement).toBe("样品二出现峰。");
  expect(sec.line).toBeNull();
  expect(dropped).toMatchObject({ points: 1, sections: 1 });

  const lineDropped = { sections: 0, labels: 0 };
  expect(
    checkLineAnswer(
      { section: { statement: "Original line.", label: "Original" } },
      lineDropped,
      "Original line.",
    ),
  ).toBeNull();
  expect(lineDropped.sections).toBe(1);

  const origDoc = document(digest());
  const docFile = {
    digest: {
      ...origDoc.digest,
      limits: [{ text: "Only water was tested.", units: ["u1"] }],
    },
    data: [
      {
        quantity: "Peak of sample 1",
        value: "401 nm",
        source: { kind: "unit" as const, unit_id: "u1" },
      },
    ],
  };
  const docOut = checkTranslationDocumentAnswer(
    {
      summary: { text: origDoc.digest.summary.text, key_terms: [] },
      limits: [{ id: "L1", text: "Only water was tested." }],
      data: [{ id: "Q1", name: "Peak of sample 1" }],
    },
    docFile,
    dropped,
  );
  expect(docOut.digest.summary.text).toBeNull();
  expect(docOut.digest.limits).toEqual([null]);
  expect(docOut.data).toEqual([{ quantity: null, value: null }]);
});

it("resolves document primary language like spec 9.3 and includes it in section and line calls", () => {
  expect(documentMainLanguage("zh-Hans", ["English text"])).toBe("Chinese");
  expect(documentMainLanguage("中文", ["English text"])).toBe("Chinese");
  expect(documentMainLanguage("en", ["中文文本"])).toBe("English");
  expect(documentMainLanguage("de", ["English text"])).toBe("German");
  expect(
    documentMainLanguage(null, [
      "含能材料热解机理与冲击波分解行为的分子动力学研究",
      "Abstract: study",
    ]),
  ).toBe("Chinese");
  expect(documentMainLanguage(null, ["これは日本語のテストです。"])).toBe(
    "Japanese",
  );
  expect(documentMainLanguage(null, ["한국어 논문 본문입니다."])).toBe(
    "Korean",
  );
  expect(documentMainLanguage(null, ["English body text."])).toBeNull();

  expect(LAYERS_SECTION_SYSTEM).toContain("document's primary language");
  expect(LAYERS_SECTION_LINE_SYSTEM).toContain("document's primary language");

  const zhPlan: LayersPlan = { ...PLAN, language: "Chinese" };
  expect(sectionInput(zhPlan, GROUP, PS, null)).toContain(
    "Document language: Chinese",
  );
  expect(
    sectionLineInput(zhPlan, GROUP, [{ short: "p1", statement: "样品一。" }]),
  ).toContain("Document language: Chinese");
});

it("anchors translation section and line calls to original statement, reason and section line", () => {
  const points = numberedPoints(notes, document(digest()));
  const asked = [0, 1].map((i) => ({
    paragraph: PS[i]!,
    point: points[i]!,
    translation: `译文：${PS[i]!.source}`,
    evidence: [0],
  }));
  const markdown = Buffer.from(PARAGRAPHS.join("\n\n"));
  const whole = JSON.parse(
    translationSectionInput(
      PLAN,
      "译文：Results",
      asked,
      markdown,
      null,
      "The section measures four samples.",
    ),
  ) as {
    sections: {
      section_id: string;
      original_section_line?: string;
      paragraphs: {
        id: string;
        original_note: { statement: string; reason: string | null };
      }[];
    }[];
  };
  expect(whole.sections[0]!.section_id).toBe("s1");
  expect(whole.sections[0]!.original_section_line).toBe(
    "The section measures four samples.",
  );
  expect(whole.sections[0]!.paragraphs.map((p) => p.original_note)).toEqual([
    { statement: points[0]!.statement, reason: points[0]!.reason },
    { statement: points[1]!.statement, reason: points[1]!.reason },
  ]);
  const split = JSON.parse(
    translationSectionInput(
      PLAN,
      "译文：Results",
      asked,
      markdown,
      { index: 1, of: 2 },
      "The section measures four samples.",
    ),
  ) as { sections: Record<string, unknown>[] };
  expect(split.sections[0]).not.toHaveProperty("original_section_line");

  const splitLine = sectionLineInput(
    PLAN,
    GROUP,
    [{ short: "p1", statement: "样品一出现峰。" }],
    "译文：Results",
    "The section measures four samples.",
  );
  expect(splitLine).toContain(
    "Original section line:\nThe section measures four samples.",
  );

  const sectionPrompt = layersTranslationSectionSystem("zh-Hans");
  expect(sectionPrompt).toContain("SAME point and the SAME reason");
  expect(sectionPrompt).toContain("not as a word-by-word translation");
  const linePrompt = layersTranslationSectionLineSystem("zh-Hans");
  expect(linePrompt).toContain("SAME point as Original section line");
  expect(linePrompt).toContain("never translating the original line");
});

it("filters per-document glossary into translation section, line and document inputs and prompts", () => {
  const points = numberedPoints(notes, document(digest()));
  const asked = [0].map((i) => ({
    paragraph: PS[i]!,
    point: points[i]!,
    translation: `译文：${PS[i]!.source}`,
    evidence: [0],
  }));
  const markdown = Buffer.from(PARAGRAPHS.join("\n\n"));
  const glossary = [
    { source: "water", translation: "水相介质" },
    { source: "yield", translation: "收率" },
    { source: "perovskite", translation: "钙钛矿" },
  ];
  const sec = JSON.parse(
    translationSectionInput(
      PLAN,
      "译文：Results",
      asked,
      markdown,
      null,
      "The section measures four samples.",
      glossary,
    ),
  ) as { glossary?: { source: string; translation: string }[] };
  // p1 mentions "water" but not "yield" or "perovskite".
  expect(sec.glossary).toEqual([{ source: "water", translation: "水相介质" }]);
  // Without glossary, field is omitted.
  const secNoGlossary = JSON.parse(
    translationSectionInput(PLAN, "译文：Results", asked, markdown, null),
  ) as Record<string, unknown>;
  expect(secNoGlossary).not.toHaveProperty("glossary");

  const splitLine = sectionLineInput(
    PLAN,
    GROUP,
    [{ short: "p1", statement: "样品一出现峰。" }],
    "译文：Results",
    "The section measures four samples.",
    glossary,
  );
  expect(splitLine).toContain("- water => 水相介质");
  expect(splitLine).toContain("- yield => 收率");
  expect(splitLine).not.toContain("perovskite");

  const standaloneLine = sectionLineTranslationInput(
    PLAN,
    "译文：Results",
    "The water stability was confirmed.",
    [],
    glossary,
  );
  expect(standaloneLine).toContain("- water => 水相介质");
  expect(standaloneLine).not.toContain("yield");

  const doc = JSON.parse(
    translationDocumentInput(
      PLAN,
      {
        digest: {
          ...document(digest()).digest,
          summary: {
            text: "Four samples were studied in water.",
            units: ["u1"],
            key_terms: [],
          },
        },
        data: [],
      },
      [],
      glossary,
    ),
  ) as { glossary?: { source: string; translation: string }[] };
  expect(doc.glossary).toEqual([{ source: "water", translation: "水相介质" }]);

  for (const prompt of [
    layersTranslationSectionSystem("zh-Hans"),
    layersTranslationSectionLineSystem("zh-Hans"),
    layersTranslationDocumentSystem("zh-Hans"),
  ])
    expect(prompt).toContain("use the exact listed");
});

it("checks the half-answered threshold per section so a whole omitted section is flagged in underfilled without dropping it", () => {
  const mkGroup = (n: number, ps: LayersParagraph[]): LayersGroup => ({
    section_id: `sec${n}`,
    heading: {
      short: `s${n}`,
      segment_id: `h${n}`,
      section_id: `sec${n}`,
      line: `Section ${n}`,
      level: 1,
    },
    paragraphs: ps,
    figures: [],
    parts: [ps],
  });
  const p = (idx: number, sec: number): LayersParagraph => ({
    ...PS[0]!,
    short: `p${idx}`,
    unit_id: `u${idx}`,
    section_id: `sec${sec}`,
  });
  const g1 = mkGroup(1, [p(1, 1), p(2, 1)]);
  const g2 = mkGroup(2, [p(3, 2), p(4, 2)]);
  const g3 = mkGroup(3, [p(5, 3), p(6, 3)]);
  const batch = [g1, g2, g3].map((group) => ({
    group,
    paragraphs: group.paragraphs,
    part: false,
  }));
  const dropped = emptyDropped();
  // Answer g1 (2/2) and g3 (2/2) completely, omit g2 (0/2) entirely -> overall 4/6 > 50%,
  // yet g2 must be flagged in `underfilled` without bumping dropped.unanswered or dropped.sections.
  const checked = checkSectionsAnswer(
    {
      sections: [
        { section_id: "s1", statement: "Section one line.", label: "one" },
        { section_id: "s3", statement: "Section three line.", label: "three" },
      ],
      units: [1, 2, 5, 6].map((n) => ({
        ...unit(1),
        id: `p${n}`,
      })),
    },
    batch,
    dropped,
  );
  expect(checked.underfilled).toEqual([1]);
  expect(checked.notes.map((n) => n.paragraph.short)).toEqual([
    "p1",
    "p2",
    "p5",
    "p6",
  ]);
  expect([...checked.lines.keys()]).toEqual(["sec1", "sec3"]);
  expect(dropped).toMatchObject({ unanswered: 0, sections: 0 });
  // When every section falls below half, throws LayersAnswerError for a full retry.
  expect(() =>
    checkSectionsAnswer({ sections: [], units: [] }, batch, emptyDropped()),
  ).toThrow(LayersAnswerError);
});
