import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LibraryMatchLocation } from "@sciretriever/contracts";
import { createQueryApplication } from "../src/bootstrap/application.js";
import { ftsMatchQuery, queryTerms } from "../src/literature/query.js";
import { ftsIndexText } from "../src/literature/unicode-casefold.js";
import { readableText } from "../src/retrieval/readable-text.js";
import { archiveFixture } from "./archive-fixture.js";
import {
  finalizeSeededDb,
  makeBibSeeder,
  runUnifiedRecordsExtract,
} from "./unified-search-fixture.js";

/** One thing in the ways a text prints it, and as an excerpt shows it. */
const WRITTEN = {
  CO2: [
    ["CO2", "CO2"],
    ["CO₂", "CO₂"],
    ["CO<sub>2</sub>", "CO$_{2}$"],
    ["$\\mathrm{CO}_2$", "$\\mathrm{CO}_2$"],
    ["$\\mathrm{CO_2}$", "$\\mathrm{CO_2}$"],
  ],
  Fe2O3: [
    ["Fe2O3", "Fe2O3"],
    ["Fe₂O₃", "Fe₂O₃"],
    ["Fe<sub>2</sub>O<sub>3</sub>", "Fe$_{2}$O$_{3}$"],
    ["$\\mathrm{Fe}_2\\mathrm{O}_3$", "$\\mathrm{Fe}_2\\mathrm{O}_3$"],
    ["$\\mathrm{Fe_2O_3}$", "$\\mathrm{Fe_2O_3}$"],
  ],
  P212121: [
    ["P212121", "P212121"],
    ["P2₁2₁2₁", "P2₁2₁2₁"],
    ["P2<sub>1</sub>2<sub>1</sub>2<sub>1</sub>", "P2$_{1}$2$_{1}$2$_{1}$"],
    ["$P2_12_12_1$", "$P2_12_12_1$"],
  ],
  B3LYP: [["B3LYP", "B3LYP"]],
  "10-3": [
    ["10-3", "10-3"],
    ["10⁻³", "10⁻³"],
    ["10<sup>-3</sup>", "10$^{-3}$"],
    ["$10^{-3}$", "$10^{-3}$"],
  ],
} as const;
const FILLER =
  "Preliminary measurements across baseline control runs established stable background signals. ";
type Formula = keyof typeof WRITTEN;
const FORMULAS = Object.keys(WRITTEN) as Formula[];
const PRINTED = FORMULAS.flatMap((formula) =>
  WRITTEN[formula].map(([source, shown], i) => ({
    formula,
    source,
    shown,
    id: randomUUID(),
    // Words of their own in each, so that a hit tells which it is.
    word: `${formula.replace(/[^a-z]/giu, "").toLowerCase()}case${"abcde"[i]}`,
  })),
);
const TYPED = PRINTED.map(({ formula, source }) => [source, formula] as const);

describe("a formula is found however it is written", () => {
  let e: Awaited<ReturnType<typeof archiveFixture>>;
  let query: Awaited<ReturnType<typeof createQueryApplication>>;
  const listed = async (text: string, match_in?: LibraryMatchLocation) => {
    const { items } = await query.query!.search({
      query: {
        text,
        collection_scope: "all",
        ...(match_in ? { match_in } : {}),
      },
      sort: "relevance",
      limit: 100,
    });
    return items.map((item) => String(item.literature.literature_id)).sort();
  };
  const idsOf = (formula: Formula) =>
    PRINTED.filter((p) => p.formula === formula)
      .map((p) => p.id)
      .sort();

  beforeAll(async () => {
    e = await archiveFixture({ offline: true });
    e.setText(
      [
        "# Abstract",
        ...PRINTED.map((p) => `The ${p.word} of ${p.source} was measured.`),
        "# Conclusion",
        "The hydrogen evolved in 2 h.",
        "",
      ].join("\n\n"),
    );
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    await e.submit("formulas");
    e.setModel(({ segments }) => ({
      records: [
        {
          values: {
            method: `${FILLER.repeat(5)}Uptake of TiO<sub>2</sub> films`,
          },
          evidence: { method: [segments![0]!.segment_id] },
          missing: { method: null },
        },
      ],
    }));
    await runUnifiedRecordsExtract(e, "result");
    await e.app.maintenance!.rebuildIndex();
    const db = new DatabaseSync(join(e.home, "catalog.sqlite"));
    try {
      const seed = makeBibSeeder(db);
      db.exec("BEGIN IMMEDIATE");
      for (const [i, p] of PRINTED.entries())
        seed(
          p.id,
          String(i).padStart(64, "0"),
          `Study of ${p.source} films`,
          "Nothing else.",
          true,
        );
      seed(
        randomUUID(),
        "e".repeat(64),
        "Oxide films",
        `${FILLER.repeat(5)}Films of ZrO<sub>2</sub> were grown.`,
        true,
      );
      finalizeSeededDb(db);
      db.exec(
        "UPDATE retrieval_generations SET source_revision=(SELECT revision FROM retrieval_source_revision)",
      );
    } finally {
      db.close();
    }
    query = await createQueryApplication(e.home);
  }, 120_000);
  afterAll(async () => {
    await query?.close();
    await e?.close();
  });

  it.each(TYPED)("%s finds every %s", async (text, formula) => {
    const ids = idsOf(formula);
    expect(await listed(text)).toEqual(ids);
    expect(await listed(text, "bibliography")).toEqual(ids);
    expect(await listed(text, "passage")).toEqual([e.id]);
    const unified = await query.unifiedSearch!.search({
      query: text,
      kinds: ["bibliography", "passage"],
      limit: 50,
    });
    const found = (kind: string) =>
      unified.items
        .filter((item) => item.kind === kind)
        .map((item) => (item as { literature_id: string }).literature_id);
    expect(found("bibliography").sort()).toEqual(ids);
    expect(found("passage")).toContain(e.id);

    const { items } = await query.unifiedSearch!.evidence.passages.search({
      query: text,
      literature_id: e.id,
    });
    const written = PRINTED.filter((p) => p.formula === formula);
    expect(items.map((item) => item.snippet)).toEqual(
      written.map((p) => `The ${p.word} of ${p.shown} was measured.`),
    );
    for (const [i, { snippet, matches }] of items.entries()) {
      const { shown } = written[i]!;
      const from = snippet.indexOf(shown);
      // 10-3 is two words; what stands between them is not marked.
      expect([matches[0]![0], matches.at(-1)![1]]).toEqual([
        from,
        from + shown.length,
      ]);
      if (formula !== "10-3") expect(matches).toHaveLength(1);
    }
  });

  it.each(["TiO2", "TiO₂", "TiO$_{2}$"])(
    "%s finds a result that has it as HTML",
    async (text) => {
      expect(await listed(text, "result")).toEqual([e.id]);
      const { items } = await query.unifiedSearch!.evidence.search({
        query: text,
        literature_ids: [e.id],
      });
      const { snippet, matches } = items[0]!.results!.best!;
      expect(matches.map(([from, to]) => snippet.slice(from, to))).toEqual([
        "TiO$_{2}$",
      ]);
    },
  );

  it.each([
    ["ZrO2", "bibliography", "ZrO$_{2}$"],
    ["ZrO<sub>2</sub>", "bibliography", "ZrO$_{2}$"],
    ["TiO2", "result", "TiO$_{2}$"],
    ["TiO<sub>2</sub>", "result", "TiO$_{2}$"],
  ] as const)(
    "quotes %s where it stands in a %s",
    async (text, kind, shown) => {
      const { items } = await query.unifiedSearch!.search({
        query: text,
        kinds: [kind],
      });
      expect(items).toHaveLength(1);
      expect(items[0]!.snippet).toContain(shown);
      expect(items[0]!.snippet.length).toBeLessThanOrEqual(302);
    },
  );

  /** Whether a text that holds `written` is found, as indexed in each place. */
  const finds = (text: string, written: string) => {
    using db = new DatabaseSync(":memory:");
    db.exec("CREATE VIRTUAL TABLE texts USING fts5(body)");
    const add = db.prepare("INSERT INTO texts VALUES(?)");
    add.run(ftsIndexText(readableText(`Data of ${written} here`)));
    add.run(ftsIndexText(`Data of ${written} here`));
    return db
      .prepare("SELECT rowid FROM texts WHERE texts MATCH ? ORDER BY rowid")
      .all(ftsMatchQuery(text)).length;
  };
  it.each([
    "$^{13}$C",
    "<sup>13</sup>C NMR",
    "¹³C",
    "$^{1}$H",
    "$^1$H",
    "$^{18}$F",
    "$^{31}$P NMR",
    "$^{235}$U",
    "$^{1}$O$_{2}$",
    "$^{13}\\mathrm{C}$",
    "$_{2}$",
    "Ca(OH)$_{2}$",
    "[Fe(CN)$_{6}$]$^{3-}$",
    "$\\mathrm{Fe}\\mathrm{O}_2$",
    "La$_{0.7}$Sr$_{0.3}$MnO$_{3}$",
    "films$^{27-29}$",
    "x$_{1}^{2}$",
    "5 × 10$^{-10}$ cm$^{2}$ s$^{-1}$",
    "$\\mathrm{SO_4^{2-}}$",
    ...PRINTED.map((p) => p.source),
  ])("finds what is copied from a text: %s", (written) => {
    expect(finds(written, written)).toBe(2);
  });
  it("sets a number before the letters apart only when it is typed raised", () => {
    expect(finds("¹³C", "$^{13}$C")).toBe(2);
    expect(finds("13C", "13 C")).toBe(0);
    expect(finds("Ca(OH)₂", "Ca(OH)<sub>2</sub>")).toBe(2);
  });

  it("takes a hyphen for a charge only at the end of a formula", () => {
    for (const word of ["T10", "PM10", "C60", "C12", "B12"])
      expect(finds(`${word}-based`, `${word[0]} = 1.0 based`)).toBe(0);
    expect(finds("T10-based", "t = 1.0 h, based on")).toBe(0);
    expect(finds("M06-2X", "m 0 6 2x")).toBe(0);
    for (const text of ["SO42-", "SO42-, CO32-", "SO42- adsorption"])
      expect(ftsMatchQuery(text)).toContain('"so 4 2"');
    // The word's own sign, not that of one it is part of.
    expect(ftsMatchQuery("KSO42- SO42")).not.toContain('"so 4 2"');
  });

  it("reads a very long query in linear time", () => {
    const length = 100_000;
    const start = performance.now();
    for (const text of ["a", "1", "a1", "₂", "a-1 ", "$_{", "<sub>"])
      ftsMatchQuery(text.repeat(length / text.length));
    expect(performance.now() - start).toBeLessThan(5_000);
  });

  it("adds no notation to words in which no letter meets a digit", async () => {
    for (const [text, match] of [
      [
        "Photocatalysis water 2024",
        '"photocatalysis" AND ("water" OR "waters") AND "2024"',
      ],
      ["发光材料，规划", '"发 光 材 料" AND "规 划"'],
      ["2,4,6-TNT", '"2" AND "4" AND "6" AND ("tnt" OR "tnts")'],
      ["physics AND 5-kinetics", '"physics" AND "5" AND "kinetics"'],
      ["$5 or $9", '"5" AND "9"'],
    ] as const) {
      expect(ftsMatchQuery(text)).toBe(match);
      expect(queryTerms(text)).toEqual(
        match
          .match(/[^"() ]+(?=[" ])/gu)!
          .filter((t) => t !== "AND" && t !== "OR"),
      );
    }
    // An isotope is not "2 h", and a basis set not "31 g".
    expect(await listed("2H", "passage")).toEqual([]);
    expect(ftsMatchQuery("6-31G")).not.toContain('"31 g"');
  });
});
