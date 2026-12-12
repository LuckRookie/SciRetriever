import { expect, it } from "vitest";
import {
  ContractValidationError,
  documentLayersFileVersion,
  layersLabelFits,
  layersLabelInStatement,
  layersReasonFits,
  layersStatementFits,
  markKeyTerms,
  matchKeyTerm,
  parseDocumentLayersFile,
  parseDocumentLayersSummary,
  sentenceNumbers,
  splitSentences,
  splitSentencesUtf8,
} from "../src/index.js";

const sentences = (text: string, whole = false) =>
  splitSentences(text, { whole }).map((s) => text.slice(s.start, s.end));
const marked = (text: string, term: string) =>
  matchKeyTerm(text, term).map((r) => text.slice(r.start, r.end));

it("splits sentences at sentence ends only (the rules of sentence-split-v1, kept in v2)", () => {
  expect(sentences("First result. Second result! Third? Last.")).toEqual([
    "First result.",
    "Second result!",
    "Third?",
    "Last.",
  ]);
  // A period needs whitespace and an upper-case letter, a digit or a quote after it.
  expect(sentences("It rose. then fell. 3 samples followed.")).toEqual([
    "It rose. then fell.",
    "3 samples followed.",
  ]);
  expect(sentences('He wrote. "Quoted" next.')).toEqual([
    "He wrote.",
    '"Quoted" next.',
  ]);
  // Abbreviations, numbers and ellipses do not split.
  expect(
    sentences(
      "Salts, e.g. NaCl, were used (Fig. 2). Smith et al. Reported it. See Eq. 3 vs. No. 5 and Dr. Who.",
    ),
  ).toEqual([
    "Salts, e.g. NaCl, were used (Fig. 2).",
    "Smith et al. Reported it.",
    "See Eq. 3 vs. No. 5 and Dr. Who.",
  ]);
  expect(sentences("The yield was 3.12 g. It was pure.")).toEqual([
    "The yield was 3.12 g.",
    "It was pure.",
  ]);
  expect(sentences("Wait...for it. Then go")).toEqual([
    "Wait...for it.",
    "Then go",
  ]);
  // Closing quotes and brackets join the sentence before them; an opening
  // bracket is not among the starts of a sentence the rule names.
  expect(sentences('They said "stop." Then (it worked.) Next.')).toEqual([
    'They said "stop."',
    "Then (it worked.)",
    "Next.",
  ]);
  // Semicolons, colons and line breaks never split.
  expect(sentences("One; two: three\nfour. Five.")).toEqual([
    "One; two: three\nfour.",
    "Five.",
  ]);
  // Chinese sentence ends, with closing quotes kept.
  expect(sentences("我们合成了化合物。产率很高！为什么？“好。”结束")).toEqual([
    "我们合成了化合物。",
    "产率很高！",
    "为什么？",
    "“好。”",
    "结束",
  ]);
  // Inline math stays in its sentence; display math is a sentence of its own.
  expect(
    sentences("We use $a. B$ here. Then $$x = 1. Y$$ and more. End."),
  ).toEqual([
    "We use $a. B$ here.",
    "Then",
    "$$x = 1. Y$$",
    "and more.",
    "End.",
  ]);
  // Headings and captions are one sentence.
  expect(sentences("Figure 1. Spectra. Of samples.", true)).toEqual([
    "Figure 1. Spectra. Of samples.",
  ]);
});

it("splits after a citation that follows a period and before a formula that opens a sentence (sentence-split-v2)", () => {
  // A bracket citation right after the period belongs to the sentence before.
  expect(
    sentences("Pd allows hydrogenation.[48] Among them, Ru is cheap."),
  ).toEqual(["Pd allows hydrogenation.[48]", "Among them, Ru is cheap."]);
  expect(sentences("It was shown.[9, 11–12] 3 groups agree.")).toEqual([
    "It was shown.[9, 11–12]",
    "3 groups agree.",
  ]);
  // A superscript citation, right after the period or after a space.
  expect(sentences("It binds metals.$^{4,5}$ The salts were dried.")).toEqual([
    "It binds metals.$^{4,5}$",
    "The salts were dried.",
  ]);
  expect(sentences("It binds metals. $^{4}$ The salts were dried.")).toEqual([
    "It binds metals. $^{4}$",
    "The salts were dried.",
  ]);
  expect(sentences("It was heated to 120 °C. $^{12}$ It melted.")).toEqual([
    "It was heated to 120 °C. $^{12}$",
    "It melted.",
  ]);
  // A formula opens the next sentence.
  expect(sentences("The yield was high. $T_g$ rose to 120 °C.")).toEqual([
    "The yield was high.",
    "$T_g$ rose to 120 °C.",
  ]);
  // No split where the period has no whitespace after it, or the citation
  // is not followed by the start of a sentence.
  expect(sentences("The product (88% yield).MP 120 °C.")).toEqual([
    "The product (88% yield).MP 120 °C.",
  ]);
  expect(sentences("It was shown.[4] and confirmed.")).toEqual([
    "It was shown.[4] and confirmed.",
  ]);
  expect(sentences("Ends with a citation.[48]")).toEqual([
    "Ends with a citation.[48]",
  ]);
  // A bracket citation after a space is not taken for one.
  expect(sentences("It was shown. [4] The rest.")).toEqual([
    "It was shown. [4] The rest.",
  ]);
  // Abbreviations, initials, decimals, ellipses and URLs stay as in v1.
  expect(
    sentences(
      "Smith et al.[4] Reported it. See Fig. $2$ here. By J. $x$ again. A ratio of 3.[4] is odd. Wait... [5] More. See https://doi.org/10.1/x.[3] The end.",
    ),
  ).toEqual([
    "Smith et al.[4] Reported it.",
    "See Fig. $2$ here.",
    "By J. $x$ again.",
    "A ratio of 3.[4] is odd.",
    "Wait... [5] More.",
    "See https://doi.org/10.1/x.[3] The end.",
  ]);
  // A period inside a formula is no sentence end.
  expect(sentences("We set $a = 1. [2] B$ and go. End.")).toEqual([
    "We set $a = 1. [2] B$ and go.",
    "End.",
  ]);
  // Versioned sentence-split-v2 behavior for `$$` mid-paragraph stays unchanged.
  expect(sentences("Lead $$a. B$$ tail.")).toEqual([
    "Lead",
    "$$a. B$$",
    "tail.",
  ]);
  expect(sentences("See result. $$a. B")).toEqual(["See result.", "$$a.", "B"]);
});

it("gives UTF-8 ranges and the sentence numbers a range touches", () => {
  const text = "首句。Second one. Third.";
  const ranges = splitSentencesUtf8(text);
  expect(ranges).toEqual([
    { start_utf8: 0, end_utf8: 9 },
    { start_utf8: 9, end_utf8: 20 },
    { start_utf8: 21, end_utf8: 27 },
  ]);
  // A range starting inside a sentence counts that sentence.
  expect(sentenceNumbers(ranges, 12, 27)).toEqual([2, 3]);
});

it("matches key terms by key-term-match-v1", () => {
  // Case does not matter.
  expect(marked("Raman Spectra and raman spectra", "raman spectra")).toEqual([
    "Raman Spectra",
    "raman spectra",
  ]);
  // A plural with s or es.
  expect(
    marked("one crystal, two crystals; process and processes", "crystal"),
  ).toEqual(["crystal", "crystals"]);
  expect(marked("processes", "process")).toEqual(["processes"]);
  // Never inside a word.
  expect(marked("crystalline, nanocrystal, crystallize", "crystal")).toEqual(
    [],
  );
  expect(marked("tetrazoles", "azole")).toEqual([]);
  // Chinese matches character by character, inside longer words too.
  expect(marked("含能材料与高能含能材料", "含能材料")).toEqual([
    "含能材料",
    "含能材料",
  ]);
  expect(marked("用TiO2薄膜", "TiO2")).toEqual(["TiO2"]);
  // Several terms never overlap; the first term wins.
  expect(
    markKeyTerms("thermal stability of salts", [
      "thermal stability",
      "stability",
    ]),
  ).toEqual([{ start: 0, end: 17, term: 0 }]);
});

const D = "a".repeat(64);
const note = (number: number, extra: Record<string, unknown> = {}) => ({
  number,
  unit_id: `u${number}`,
  statement: `Sample ${number} showed a peak near 401 nm.`,
  reason: null,
  evidence: [
    { kind: "sentence", unit_id: `u${number}`, start_utf8: 0, end_utf8: 10 },
  ],
  key_terms: [],
  section_id: null,
  primary: number <= 3,
  label: `sample ${number}`,
  kind: "result",
  relations: [],
  basis:
    number <= 3
      ? { kind: "sentence", unit_id: `u${number}`, start_utf8: 0, end_utf8: 10 }
      : null,
  ...extra,
});
const DROPPED = [
  "unanswered",
  "points",
  "evidence",
  "key_terms",
  "kinds",
  "labels",
  "reasons",
  "see",
  "sections",
  "relations",
  "primary",
  "digest_units",
  "data",
  "places",
  "limits",
];
const file = (extra: Record<string, unknown> = {}) => ({
  schema_version: 4,
  literature_id: "lit-1",
  asset_id: "asset-1",
  document_version_id: "doc-1",
  annotation_id: D,
  content_version: D,
  sentence_rule: "sentence-split-v2",
  digest: {
    summary: { text: "Four samples.", units: [], key_terms: [] },
    limits: [],
    advice: {
      text: null,
      not_given: null,
      units: [],
      key_terms: [],
      places: [],
    },
  },
  sections: [
    {
      section_id: null,
      statement: "Four samples peak near 401 nm.",
      label: "Four samples",
    },
  ],
  points: [1, 2, 3, 4].map((n) => note(n)),
  data: [],
  model: "fixture/model",
  prompt_version: "reading-layers-v3",
  dropped: Object.fromEntries(DROPPED.map((k) => [k, 0])),
  translation: null,
  ...extra,
});

it("parses a version 4 layers file: one note per paragraph, its basis its first evidence", () => {
  expect(parseDocumentLayersFile(file()).points).toHaveLength(4);
  expect(documentLayersFileVersion(file({ schema_version: 3 }))).toBe(3);
  // Version 3 (evidence by sentence numbers) is not the current layout: it reads as stale, never parsed.
  expect(() => parseDocumentLayersFile(file({ schema_version: 3 }))).toThrow();
  // The split rule only numbers sentences for display: an earlier known rule
  // does not make a file unreadable, an unknown one is not a file of ours.
  expect(
    parseDocumentLayersFile(file({ sentence_rule: "sentence-split-v1" }))
      .sentence_rule,
  ).toBe("sentence-split-v1");
  expect(() =>
    parseDocumentLayersFile(file({ sentence_rule: "sentence-split-v9" })),
  ).toThrow();
  const four = [1, 2, 3, 4].map((n) => note(n));
  const bad = (points: unknown[]) => () =>
    parseDocumentLayersFile(file({ points }));
  // At most two located ranges, besides a caption's own figure.
  const range = (start: number) => ({
    kind: "sentence",
    unit_id: "u4",
    start_utf8: start,
    end_utf8: start + 5,
  });
  expect(
    parseDocumentLayersFile(
      file({
        points: [
          ...four.slice(0, 3),
          note(4, {
            evidence: [range(0), range(10), { kind: "block", segment_id: "f" }],
          }),
        ],
      }),
    ).points[3]!.evidence,
  ).toHaveLength(3);
  expect(
    bad([
      ...four.slice(0, 3),
      note(4, { evidence: [range(0), range(10), range(20)] }),
    ]),
  ).toThrow();
  // A note's sentence evidence lies in its own paragraph.
  const elsewhere = {
    kind: "sentence",
    unit_id: "u9",
    start_utf8: 0,
    end_utf8: 10,
  };
  expect(
    bad([
      note(1, { evidence: [elsewhere], basis: elsewhere }),
      ...four.slice(1),
    ]),
  ).toThrow();
  // A primary note's basis is its first evidence; others have none.
  expect(bad([note(1, { basis: null }), ...four.slice(1)])).toThrow();
  // Two notes on one paragraph, a label not in its statement, an overlong statement.
  expect(bad([...four.slice(0, 3), note(4, { unit_id: "u1" })])).toThrow();
  expect(bad([...four.slice(0, 3), note(4, { label: "elsewhere" })])).toThrow();
  expect(
    bad([
      ...four.slice(0, 3),
      note(4, { statement: Array(21).fill("w").join(" ") }),
    ]),
  ).toThrow();
  // `see` names figures only; the other words name notes only.
  expect(
    bad([
      ...four.slice(0, 3),
      note(4, {
        relations: [
          { word: "follows", targets: [{ kind: "block", segment_id: "f" }] },
        ],
      }),
    ]),
  ).toThrow();
});

it("reads keywords: absent in an earlier version 4 file, never repeated or overlong; the translation part's by index", () => {
  const digest = (keywords?: unknown) => ({
    ...file().digest,
    ...(keywords === undefined ? {} : { keywords }),
  });
  // Written before 2026-11-29: no keywords, read as none.
  expect(parseDocumentLayersFile(file()).digest.keywords).toEqual([]);
  expect(
    parseDocumentLayersFile(
      file({ digest: digest(["perovskite films", "hole transport"]) }),
    ).digest.keywords,
  ).toEqual(["perovskite films", "hole transport"]);
  for (const bad of [
    ["Hole  transport", "hole transport"],
    ["k".repeat(41)],
    [""],
    Array.from({ length: 7 }, (_, i) => `keyword ${i}`),
  ])
    expect(() =>
      parseDocumentLayersFile(file({ digest: digest(bad) })),
    ).toThrow();
  const part = (keywords?: unknown) => ({
    target_language: "zh-Hans",
    translation_sha256: D,
    model: "fixture/model",
    prompt_version: "reading-layers-translation-v12",
    digest: {
      summary: { text: null, key_terms: [] },
      ...(keywords === undefined ? {} : { keywords }),
      limits: [],
      advice: { text: null, key_terms: [], places: [] },
    },
    sections: [null],
    points: [null, null, null, null],
    data: [],
    dropped: {
      points: 0,
      sections: 0,
      reasons: 0,
      labels: 0,
      key_terms: 0,
      evidence: 0,
      places: 0,
    },
  });
  const two = digest(["perovskite films", "hole transport"]);
  expect(
    parseDocumentLayersFile(
      file({ digest: two, translation: part(["钙钛矿薄膜", null]) }),
    ).translation!.digest.keywords,
  ).toEqual(["钙钛矿薄膜", null]);
  // A translation part without keywords has none for each.
  expect(
    parseDocumentLayersFile(file({ digest: two, translation: part() }))
      .translation!.digest.keywords,
  ).toEqual([null, null]);
  expect(() =>
    parseDocumentLayersFile(file({ digest: two, translation: part(["一"]) })),
  ).toThrow();
});

it("parses translated data rows in both v10 object shape and legacy string-or-null shape", () => {
  const rows = [
    {
      quantity: "PCE of C1",
      value: "5.01 %",
      source: { kind: "unit" as const, unit_id: "u1" },
    },
    {
      quantity: "Dataset size",
      value: "3.4M samples",
      source: { kind: "unit" as const, unit_id: "u1" },
    },
  ];
  const makePart = (data: unknown, withDroppedValues = true) => ({
    target_language: "zh-Hans",
    translation_sha256: D,
    model: "fixture/model",
    prompt_version: "reading-layers-translation-v12",
    digest: {
      summary: { text: null, key_terms: [] },
      keywords: [],
      limits: [],
      advice: { text: null, key_terms: [], places: [] },
    },
    sections: [null],
    points: [null, null, null, null],
    data,
    dropped: {
      points: 0,
      sections: 0,
      reasons: 0,
      labels: 0,
      key_terms: 0,
      evidence: 0,
      places: 0,
      ...(withDroppedValues ? { data_values: 1 } : {}),
    },
  });
  // Legacy version 4 file: data is (string | null)[] and dropped has no data_values.
  const legacy = parseDocumentLayersFile(
    file({ data: rows, translation: makePart(["C1 光电效率", null], false) }),
  );
  expect(legacy.translation!.data).toEqual([
    { quantity: "C1 光电效率", value: null },
    { quantity: null, value: null },
  ]);
  expect(legacy.translation!.dropped.data_values).toBe(0);
  // v10 file: data rows carry both nullable quantity and nullable value.
  const current = parseDocumentLayersFile(
    file({
      data: rows,
      translation: makePart([
        { quantity: "C1 光电效率", value: null },
        { quantity: "数据集规模", value: "3.4M 样本" },
      ]),
    }),
  );
  expect(current.translation!.data).toEqual([
    { quantity: "C1 光电效率", value: null },
    { quantity: "数据集规模", value: "3.4M 样本" },
  ]);
  expect(current.translation!.dropped.data_values).toBe(1);
});

it("measures notes, reasons and labels by CJK characters or words, and finds a label in its statement", () => {
  expect(layersStatementFits("图".repeat(40))).toBe(true);
  expect(layersStatementFits("图".repeat(41))).toBe(false);
  expect(layersStatementFits(Array(21).fill("w").join(" "))).toBe(false);
  expect(layersReasonFits(Array(30).fill("w").join(" "))).toBe(true);
  expect(layersLabelFits("热稳定性与密度")).toBe(true);
  expect(layersLabelFits("thermal stability of salts")).toBe(false);
  expect(
    layersLabelInStatement("Thermal  stability rises.", "thermal stability"),
  ).toBe(true);
  expect(
    layersLabelInStatement("Thermal stability rises.", "stability falls"),
  ).toBe(false);
});

it("enforces exact-key equivalence on reading-layers summaries and files", () => {
  const assertInvalid = (run: () => unknown): void => {
    try {
      run();
      expect.unreachable("expected ContractValidationError");
    } catch (error) {
      expect(error).toBeInstanceOf(ContractValidationError);
      expect(error).toMatchObject({
        code: "invalid-contract",
        message: "contract validation failed",
        path: [],
        fields: [],
      });
    }
  };
  const summary = {
    state: "complete",
    points: 3,
    target_language: "zh-Hans",
    reason: null,
  };
  const parsedSummary = parseDocumentLayersSummary(summary, false);
  expect(Object.isFrozen(parsedSummary)).toBe(true);
  for (const bad of [
    [],
    { state: "complete", points: 3, target_language: "zh-Hans" },
    { ...summary, extra: 1 },
    { ...summary, "points,reason": 3 },
    { ...summary, "points\u0000": 3 },
  ])
    assertInvalid(() => parseDocumentLayersSummary(bad, false));

  const validFile = file();
  const parsedFile = parseDocumentLayersFile(validFile);
  expect(Object.isFrozen(parsedFile)).toBe(true);
  expect(Object.isFrozen(parsedFile.digest)).toBe(true);
  for (const bad of [
    [],
    { ...validFile, extra: 1 },
    { ...validFile, "points,sections": [] },
    { ...validFile, "points\u0000": [] },
  ])
    assertInvalid(() => parseDocumentLayersFile(bad));
});
