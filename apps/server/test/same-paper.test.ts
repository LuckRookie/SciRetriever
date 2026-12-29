import { describe, expect, it } from "vitest";
import {
  onePerPaper,
  titleKey,
  type RecordFacts,
} from "../src/literature/same-paper.js";

const TITLE = "Nucleophilic Substitution Reactions of Tetrafluoropyridazine";
interface Given extends Partial<Omit<RecordFacts, "author" | "dois">> {
  readonly author?: string | null;
  readonly doi?: string;
}
const record = (
  literature_id: string,
  { author = "Ada Pattison", doi, ...rest }: Given = {},
): RecordFacts => ({
  ...{ literature_id, title: TITLE, year: 2009, dois: doi ? [doi] : [] },
  author: author
    ? {
        ...{ author_kind: "person", author_display_name: author },
        author_family_name: null,
      }
    : null,
  ...{ preprint: false, volume: null, pages: null, form: null },
  ...{ collected: false, level: "none", abstract: false },
  ...rest,
});
/** `shown@place<other,other` of each listed record, without what is the same. */
const listed = (...records: readonly RecordFacts[]) =>
  onePerPaper(records).map(
    ({ literature_id: id, place, others }) =>
      `${id}${place === id ? "" : `@${place}`}${others.length ? `<${others.map((o) => o.literature_id).join(",")}` : ""}`,
  );
/** Whether two records are taken for one paper, in either order. */
const same = (a: Given, b: Given) => {
  const [x, y] = [record("a", a), record("b", b)],
    [one, other] = [listed(x, y), listed(y, x)];
  expect(one.length).toBe(other.length);
  return one.length === 1;
};

const SUPPORT = { author: null, year: 2016, title: TITLE };
const PAPER = { doi: "10.1021/jo9006943" };
const ENGLISH = { doi: "10.1002/anie.201609741" };
const LONG = `${TITLE} with Amines in Water`;
const PLACE = { volume: "74", pages: "5533-5540" };

describe("records of the same paper", () => {
  it.each<[string, Given, Given]>([
    [
      "supporting files of one paper",
      { ...SUPPORT, doi: `${PAPER.doi}.s001` },
      { ...SUPPORT, doi: `${PAPER.doi}.s002` },
    ],
    [
      "a supporting file and its paper, years apart",
      PAPER,
      { ...SUPPORT, doi: `${PAPER.doi}.s001` },
    ],
    [
      "both editions of Angewandte, though the names are in another order",
      ENGLISH,
      { doi: "10.1002/ange.201609741", author: "Bo Li" },
    ],
    [
      "both editions with DOIs of the old form",
      { doi: "10.1002/1521-3773(20001103)39:21<3823::aid-anie3823>3.0.co;2-3" },
      {
        doi: "10.1002/1521-3757(20001103)112:21<3981::aid-ange3981>3.0.co;2-b",
      },
    ],
    [
      "a PubMed record without authors, on the same pages",
      { ...PAPER, ...PLACE },
      { ...PLACE, author: null, pages: "5533-40" },
    ],
    [
      "a record without authors or pages, when the title tells enough",
      { ...PAPER, ...PLACE, title: LONG },
      { author: null, year: null, title: LONG },
    ],
    [
      "a preprint two years before",
      PAPER,
      { doi: "10.26434/chemrxiv.9252971.v1", preprint: true, year: 2007 },
    ],
    [
      "versions of a preprint",
      { doi: "10.26434/chemrxiv-2023-jm6sb", author: "Ada One" },
      { doi: "10.26434/chemrxiv-2023-jm6sb-v2", author: "Bo Two" },
    ],
    [
      "the abstract in ChemInform",
      PAPER,
      { doi: "10.1002/chin.200950126", year: 2010 },
    ],
    [
      "one chapter with two DOIs",
      { doi: "10.1002/9783527618224.ch4", pages: "478-600" },
      { doi: "10.1002/9783527620777.ch4e", pages: "478-600" },
    ],
    [
      "titles that differ in marks and spaces",
      { ...PAPER, title: "Reduction of CO<sub>2</sub> on Cu–Zn alloys" },
      { title: "Reduction of CO2 on Cu-Zn Alloys." },
    ],
  ])("are %s", (_, a, b) => expect(same(a, b)).toBe(true));

  it.each<[string, Given, Given]>([
    ["other titles", PAPER, { title: LONG }],
    ["another first author", PAPER, { author: "Bo Li" }],
    ["years apart", PAPER, { year: 2012 }],
    [
      "a letter and the full paper",
      { doi: "10.1021/ja710238h", volume: "130", pages: "2722-2723" },
      { doi: "10.1021/jo801794s", volume: "73", pages: "9657-9667" },
    ],
    [
      "a yearly chapter",
      { doi: "10.1016/b978-0-08-100017-5.00004-2", pages: "85-113" },
      {
        doi: "10.1016/b978-0-08-100024-3.00004-0",
        pages: "87-115",
        year: 2010,
      },
    ],
    [
      "supporting files of two papers",
      { ...SUPPORT, doi: "10.1021/jo9006943.s001" },
      { ...SUPPORT, doi: "10.1021/jo9006944.s001" },
    ],
    [
      "a title of many texts",
      { title: "Supporting Information for the Published Article" },
      { title: "Supporting Information for the Published Article" },
    ],
    [
      "a short title",
      { title: "Front Matter", ...PAPER },
      { title: "Front Matter" },
    ],
    [
      "parts of a series",
      { ...PAPER, title: "Pyridazines in Organic Synthesis. Part 1" },
      { title: "Pyridazines in Organic Synthesis. Part II" },
    ],
    [
      "parts told apart by a space alone",
      { ...PAPER, title: "Pyridazines in Organic Synthesis, Part 1: 2 Amines" },
      { title: "Pyridazines in Organic Synthesis, Part 12: Amines" },
    ],
    ["a correction", PAPER, { title: `Correction to ${TITLE}` }],
    [
      "a thesis and the paper from it",
      { ...PAPER, form: "journal-article" },
      { form: "thesis" },
    ],
    [
      "other pages of the volume",
      { ...PAPER, ...PLACE },
      { ...PLACE, pages: "6001-6010" },
    ],
    ["no author on either side", { author: null }, { author: null }],
    ["no titles", { title: "" }, { title: "" }],
  ])("are not %s", (_, a, b) => expect(same(a, b)).toBe(false));

  it("leaves alone what may be of either of two papers", () => {
    expect(
      listed(
        record("letter", { doi: "10.1021/ja710238h" }),
        record("unclear"),
        record("full", { doi: "10.1021/jo801794s" }),
        record("file", { ...SUPPORT, doi: "10.1021/jo801794s.s001" }),
      ),
    ).toEqual(["letter", "unclear", "full<file"]);
  });

  it("shows the best record in the place of the first", () => {
    const file = record("file", { ...SUPPORT, doi: `${PAPER.doi}.s001` }),
      other = record("other", { title: LONG }),
      paper = (id: string, given: Given = {}) =>
        record(id, { ...PAPER, ...given });
    expect(listed(file, other, paper("paper"))).toEqual([
      "paper@file<file",
      "other",
    ]);
    // The library, the material, the paper itself, the abstract, the id.
    const better = [
      { collected: true },
      { level: "text" },
      { level: "original", abstract: true },
      { abstract: true },
      {},
    ];
    for (const [i, given] of better.entries())
      for (const worse of better.slice(i + 1))
        expect(listed(paper("z", worse), paper("y", given))).toEqual(["y@z<z"]);
    expect(listed(paper("b"), paper("a"))).toEqual(["a@b<b"]);
    expect(listed({ ...file, abstract: true }, paper("paper"))).toEqual([
      "paper@file<file",
    ]);
  });

  it("shows each record that is in the library", () => {
    const own = { ...PAPER, collected: true };
    expect(
      listed(
        record("file", { ...SUPPORT, doi: `${PAPER.doi}.s001` }),
        record("first", own),
        record("other", { title: LONG }),
        record("second", { ...own, level: "text" }),
      ),
    ).toEqual(["second@file<file", "first", "other"]);
  });

  it("says what the others are", () => {
    expect(
      onePerPaper([
        record("file", { ...SUPPORT, doi: "10.1021/JO9006943.S001" }),
        record("paper", PAPER),
        record("bare"),
      ])[0],
    ).toEqual({
      ...{ literature_id: "paper", place: "file", kind: "paper" },
      others: [
        { literature_id: "bare", doi: null, kind: "unnumbered" },
        {
          ...{ literature_id: "file", kind: "supporting" },
          doi: "10.1021/jo9006943.s001",
        },
      ],
    });
  });

  it("takes titles as the search for duplicates does", () => {
    expect(titleKey("CO₂ &amp; <i>N</i>-heterocycles")).toBe(
      titleKey("CO2 & N‐Heterocycles"),
    );
    expect(titleKey("—")).toBe("");
  });
});
