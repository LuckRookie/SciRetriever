import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  parseSearchEvidenceRequest,
  parseSearchEvidencePassagesRequest,
  type SearchEvidenceItem,
  type SearchEvidenceTextPassage,
  type SearchExcerpt,
} from "@sciretriever/contracts";
import { createQueryApplication } from "../src/bootstrap/application.js";
import { ftsMatchQuery } from "../src/literature/query.js";
import { queryWords, wordMatches } from "../src/literature/query-words.js";
import {
  PassageReader,
  readableExcerpt,
  Recent,
} from "../src/retrieval/unified-search-passages.js";
import { matchSearchEvidence } from "../src/storage/sqlite/search-evidence.js";
import { SqliteWorker } from "../src/storage/sqlite/worker.js";
import { SqliteAnnotationStorage } from "../src/storage/structure-annotations.js";
import { scanMathSpans } from "../src/translation/service.js";
import {
  startQueryOnlyHttp,
  startWorkbenchHttp,
} from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import { archiveFixture } from "./archive-fixture.js";
import {
  drainPendingDocFts,
  finalizeSeededDb,
  insertPassageRow,
  makeBibSeeder,
  runUnifiedRecordsExtract,
} from "./unified-search-fixture.js";
import { workbenchTestAccess } from "./workbench-auth-fixture.js";

const FILLER =
  "Preliminary measurements across baseline control runs established stable background signals. ";
const PARAGRAPH =
  "In this work conventional planning is set against search over whole routes, and the paragraph says at some length why the two differ in practice.";
const FORMULAS = Array.from(
  { length: 12 },
  (_, i) =>
    `mark${String.fromCharCode(97 + i)} holds<sup>${i}7-${i}9</sup> while $E_{${i}} = k_{B} T \\ln Q_{${i}}$ stays low,`,
).join(" ");
const PRICES = `Loading costs $5 per gram of palladium. ${FILLER.repeat(8)}The same catalyst later costs $9.`;
const PRICE_TABLE = `<table><tr><td>Rhodium</td><td>$5</td></tr>${`<tr><td>${FILLER}</td></tr>`.repeat(8)}<tr><td>Iridium</td><td>$9</td></tr></table>`;
const LONG_FORMULA = `The rate law reads $$k = ${"A_{0} + ".repeat(60)}\\text{plateau} + ${"B_{1} + ".repeat(60)}C$$ and then levels off.`;
const TEXT = [
  "# Abstract",
  "Fixture Author studies α-Fe₂O₃ Catalysis with n-BuLi, CO<sub>2</sub> and a résumé of methods.",
  "# Zirconia",
  "Figure 1. Conventional planning model.",
  "<table><tr><td>Conventional planning</td><td>5%</td></tr><tr><td>Tabular entry</td></tr></table>",
  PARAGRAPH,
  "Figure 2. Calcined film.",
  "# Conclusion",
  `Cobalt oxide, cobalt again. ${FILLER.repeat(5)}Its barrier, a high barrier.`,
  "The cobalt sample lowers the barrier.",
  FORMULAS,
  PRICES,
  PRICE_TABLE,
  LONG_FORMULA,
  "# References",
  "[1] Conventional planning. Synthetic Journal (2025).",
  "[2] Solitary. Synthetic Journal (2024).",
  "[3] Solitary. Synthetic J. (2023).",
  "",
].join("\n\n");
/** The words a page would mark. */
const marked = ({ snippet, matches }: SearchExcerpt) =>
  matches.map(([start, end]) => snippet.slice(start, end));

describe("why a paper was found", () => {
  let e: Awaited<ReturnType<typeof archiveFixture>>;
  let query: Awaited<ReturnType<typeof createQueryApplication>>;
  const catalog = <T>(use: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(join(e.home, "catalog.sqlite"));
    db.function("sr_query_continue", () => 1);
    try {
      return use(db);
    } finally {
      db.close();
    }
  };
  const evidence = async (text: string, ids: readonly string[] = [e.id]) =>
    query.unifiedSearch!.evidence.search({ query: text, literature_ids: ids });
  const only = async (text: string): Promise<SearchEvidenceItem> => {
    const { items, gaps } = await evidence(text);
    expect(gaps).toEqual([]);
    return items[0]!;
  };
  const best = async (text: string) =>
    (await only(text)).passages!.best as SearchEvidenceTextPassage;
  const passages = (request: Record<string, unknown>) =>
    query.unifiedSearch!.evidence.passages.search({
      literature_id: e.id,
      ...request,
    });
  const entry = (db: DatabaseSync, text: string) =>
    db
      .prepare(
        "SELECT e.* FROM retrieval_entries e JOIN retrieval_fts f ON f.rowid=e.entry_id WHERE e.kind='document' AND e.is_default=1 AND e.translation_sha256 IS NULL AND retrieval_fts MATCH ? ORDER BY e.unit_ordinal LIMIT 1",
      )
      .get(text) as Record<string, SQLInputValue>;
  const markdown = (id: string) =>
    e.app.documentRead.withVerifiedTextVersion(id, async (_version, bytes) =>
      Buffer.from(bytes),
    );
  const indexed = (db: DatabaseSync) => {
    drainPendingDocFts(db);
    db.exec(
      "UPDATE retrieval_generations SET source_revision=(SELECT revision FROM retrieval_source_revision WHERE singleton=1)",
    );
  };

  beforeAll(async () => {
    e = await archiveFixture({
      offline: true,
      rawBlock: ({ text }) =>
        text.startsWith("Figure")
          ? { type: "caption", source_type: "caption" }
          : undefined,
    });
    e.setText(TEXT);
    e.setTranslation((input) => ({
      translations: input.units.map((u) => ({
        id: u.id,
        translation:
          u.text === PARAGRAPH
            ? "本文把钯催化剂的常规规划与整条路线的搜索作比较。"
            : `译文：${u.text}`,
      })),
    }));
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    await e.submit("evidence");
    const record = (method: string) => ({
      values: { method },
      evidence: { method: [] as string[] },
      missing: { method: null },
    });
    e.setModel(({ segments }) => ({
      records: [
        "**Vapour** deposition",
        "Sol-gel route with vapour drying of the vapour",
        "发光材料（薄膜）的制备",
      ]
        .map(record)
        .map((r) => ({
          ...r,
          evidence: { method: [segments![0]!.segment_id] },
        })),
    }));
    await runUnifiedRecordsExtract(e, "single");
    await runUnifiedRecordsExtract(e, "several");
    await e.app.maintenance!.rebuildIndex();
    query = await createQueryApplication(e.home);
  }, 120_000);
  afterAll(async () => {
    await query?.close();
    await e?.close();
  });

  it("quotes the paper with its case, punctuation and place", async () => {
    const hit = await best("AUTHOR catalysis");
    expect(hit).toMatchObject({
      snippet:
        "Fixture Author studies α-Fe₂O₃ Catalysis with n-BuLi, CO$_{2}$ and a résumé of methods.",
      section_title: "Abstract",
      page: 1,
      text_level: "proofread",
    });
    expect(marked(hit)).toEqual(["Author", "Catalysis"]);
    const unit = (await markdown(hit.document_version_id)).subarray(
      hit.unit_start_utf8,
      hit.unit_end_utf8,
    );
    expect(unit.toString()).toMatch(
      /^Fixture Author studies .* methods\.\s*$/u,
    );
  });

  it.each([
    ["Greek letters", "α-fe₂o₃", ["α", "Fe₂O₃"]],
    ["hyphens", "N-buli", ["n", "BuLi"]],
    ["a subscript", "co 2", ["CO$_{2}$"]],
    ["diacritics", "resume", ["résumé"]],
  ])("marks %s as the index matches them", async (_name, text, words) => {
    expect(marked(await best(text))).toEqual(words);
  });

  it("marks a run of Chinese in a translation, and says it is one", async () => {
    const hit = await best("钯催化剂");
    expect(hit).toMatchObject({ matched: "translation", language: "zh-Hans" });
    expect(marked(hit)).toEqual(["钯催化剂"]);
    // Matched in both languages: one passage, in the original.
    const both = await only("calcined");
    expect(both.passages!.total).toBe(1);
    expect(both.passages!.best!.matched).toBeUndefined();
  });

  it("does not count headings, translated ones included", async () => {
    for (const heading of ["zirconia", "译文 zirconia"])
      expect((await only(heading)).passages).toEqual({
        total: 0,
        references: 0,
        truncated: false,
        best: null,
      });
  });

  it("prefers a paragraph to captions, tables and references", async () => {
    const { passages: found } = await only("conventional planning");
    expect(found).toMatchObject({ total: 4, references: 1 });
    expect(found!.best!.snippet).toBe(PARAGRAPH);
    expect(marked(found!.best!)).toEqual(["conventional", "planning"]);
  });

  it("gives a caption or a table when nothing else matches", async () => {
    expect((await best("calcined")).snippet).toBe("Figure 2. Calcined film.");
    const table = await best("tabular");
    expect(table.snippet).toBe("Conventional planning 5% Tabular entry");
    expect(marked(table)).toEqual(["Tabular"]);
  });

  it("prefers the passage that has the words together", async () => {
    const { passages: found } = await only("cobalt barrier");
    expect(found!.total).toBe(2);
    expect(found!.best!.snippet).toBe("The cobalt sample lowers the barrier.");
  });

  it("says so when only references match", async () => {
    expect((await only("solitary")).passages).toMatchObject({
      total: 2,
      references: 2,
      best: {
        snippet: "[2] Solitary. Synthetic Journal (2024).",
        in_references: true,
      },
    });
  });

  it("neither cuts nor marks part of a formula", async () => {
    const whole = new Set(
      Array.from({ length: 12 }, (_, i) => [
        `$^{${i}7-${i}9}$`,
        `$E_{${i}} = k_{B} T \\ln Q_{${i}}$`,
      ]).flat(),
    );
    for (let i = 0; i < 12; i++) {
      const word = `mark${String.fromCharCode(97 + i)}`;
      const hit = await best(word);
      expect(marked(hit)).toEqual([word]);
      const spans = scanMathSpans(hit.snippet).map(([from, to]) =>
        hit.snippet.slice(from, to),
      );
      expect(spans.length).toBeGreaterThan(3);
      expect(spans.filter((span) => !whole.has(span))).toEqual([]);
      expect(hit.snippet.split("$")).toHaveLength(spans.length * 2 + 1);
    }
    expect(marked(await best("107"))).toEqual(["$^{107-109}$"]);
  });

  it.each([
    ["prices in a paragraph", "palladium catalyst", ["palladium"]],
    ["prices in a table", "iridium", ["Iridium"]],
    ["a formula too long to quote", "plateau", ["（公式）"]],
    ["the text before such a formula", "law", ["law"]],
  ])("keeps an excerpt with %s short", async (_name, text, words) => {
    const hit = await best(text);
    expect(marked(hit)).toEqual(words);
    expect(hit.snippet.length).toBeLessThanOrEqual(302);
    if (text === "plateau" || text === "law")
      expect(hit.snippet).toBe(
        "The rate law reads （公式） and then levels off.",
      );
  });

  it("puts a sign where a formula is too long to quote, never a part of it", () => {
    const long = (mark: string) =>
      `${mark}${"\\frac{a}{b} + ".repeat(30)}\\vec{\\sigma} + ${"c_{1} + ".repeat(30)}d${mark}`;
    const sigma = [[["sigma"]]];
    for (const mark of ["$", "$$"]) {
      // Nothing else is there, or text on both sides, or another formula.
      expect(readableExcerpt(long(mark), sigma)).toEqual({
        snippet: "（公式）",
        matches: [[0, 4]],
      });
      const among = readableExcerpt(
        `${FILLER.repeat(8)}Here ${long(mark)} holds for $x_{1}$ and sigma, ${long(mark)}. ${FILLER.repeat(8)}`,
        sigma,
      );
      expect(among.snippet).toContain("Here （公式） holds for $x_{1}$ and");
      expect(marked(among)).toEqual(["（公式）", "sigma", "（公式）"]);
      expect(among.snippet).not.toMatch(/frac|vec/u);
      expect(among.snippet.length).toBeLessThanOrEqual(302);
    }
    // The whole abstract has room for it.
    expect(readableExcerpt(long("$"), sigma, Infinity).snippet).toBe(long("$"));
    // Between two amounts stands text, however long.
    const prices = `US$5 a gram ${FILLER.repeat(9)}sigma in US$.`;
    expect(readableExcerpt(prices, sigma).snippet).toContain("sigma in US$.");
  });

  it.each([
    ["**分流至 lupinine。**然后", "分流至 lupinine。然后"],
    ["产率：**高**，**选择性**一般", "产率：高，选择性一般"],
    [
      "* **Yield**: 90%\n* **Route** (***short***)",
      "* Yield: 90% * Route (short)",
    ],
    ["## Title\n\nText of **it**.", "Title Text of it."],
    [
      "see [the page](https://a.org/b_(c)) or [us](mailto:a@b.org)",
      "see the page or us",
    ],
    ["**rate $k_{1} * k_{2}$ of** it", "rate $k_{1} * k_{2}$ of it"],
  ])("quotes %j without its Markdown marks", (source, text) => {
    expect(readableExcerpt(source, [[["x"]]]).snippet).toBe(text);
  });

  it.each([
    // Significance and footnotes.
    "*p < 0.05, **p < 0.01, ***p < 0.001",
    "**p<0.01,**q<0.01 and **p < 0.01 vs A, **p < 0.01 vs B",
    "12%**/15%**, 3.1**, 4.2** and (n = 5)**, (n = 6)**",
    "**Corresponding author.\n**These authors contributed equally.",
    "* Corresponding author.\n* These authors contributed equally.",
    "**Significant** at *p < 0.05",
    // Adsorbed states, excited states, antibonding orbitals, axes.
    "*CO–*CO coupling, *COOH/*CO and *OH + *H",
    "π→π*, n→π* and σ→σ* states, (π–π)*, (n–π)*",
    "S**, T** and the a*, b* and c* axes; C*–H and M*",
    // Signs and relations where a line begins.
    "cooled to\n- 80 °C, then\n- 5 °C",
    "stable at\n> 300 °C and\n< 5 bar",
    "2 H2\n+ O2\n= 2 H2O",
    "ΔG =\n- kT ln Q\n- pV",
    // Products, powers, stars of a convolution.
    "a*b, a*b*c, a * b * c, f*g, 2**3 and 4**5, x **2 + y **2",
    "5 * 10^3 * x and 3*10**4",
    // Italics are no surer than the stars above.
    "*R*3*m*, *P*2$_{1}$/*c*, *Fm*3*m*, *in situ*",
    // Underscores, tildes, primes, backslashes, brackets.
    "C_2, x_i and y_i, snake_case_name, __init__, _id_, k_B_T",
    "~5 nm, ~~10 nm to ~~20 nm",
    "5`-ATG-3` and 3`,5`-cAMP",
    "\\_ \\* \\[x\\] \\-5",
    "[Ru(bpy)3](PF6)2, [Fe](a), [12](#r), [x](/y), [a, b](c, d)",
    "$a*b$ and $c*d$, $(\\pm)$-form",
    "1. One\n2) two\n#5 sample",
  ])("changes nothing in %j", (source) => {
    expect(readableExcerpt(source, [[["x"]]]).snippet).toBe(
      source.replace(/\s+/gu, " "),
    );
  });

  it("finds the words in the text as it is written, then drops the marks", () => {
    const shown = (source: string, query: string) =>
      marked(readableExcerpt(source, queryWords(query)));
    expect(shown("**Abstract**We report", "abstract")).toEqual(["Abstract"]);
    expect(shown("the *R*3*m* phase", "R3m")).toEqual(["R*3*m"]);
    expect(shown("the *Fm*3*m* phase", "Fm3m")).toEqual(["Fm*3*m"]);
    expect(shown("a **low yield** of  **it**", "yield it")).toEqual([
      "yield",
      "it",
    ]);
    // Far into a passage, the excerpt still is where the word is.
    const far = `${"**One** more line.\n".repeat(60)}A **rare** word.`;
    expect(shown(far, "rare")).toEqual(["rare"]);
    // What stood in an address is gone.
    const link = "see [the page](https://a.org/rare) here";
    expect(readableExcerpt(link, queryWords("rare"))).toEqual({
      snippet: "see the page here",
      matches: [],
    });
  });

  it("reads thousands of open marks at once", () => {
    for (const mark of ["[", "**", "[a](https://", "** a ", "(**b "]) {
      const started = performance.now();
      readableExcerpt(mark.repeat(50_000), [[["x"]]]);
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  });

  it("takes a subscript for a formula when a digit follows, but not a price", () => {
    const group = "P2<sub>1</sub>2<sub>1</sub>2<sub>1</sub>";
    const text = Array.from(
      { length: 20 },
      (_, i) => `near${i} ${group} at 10<sup>-3</sup>5 bar,`,
    ).join(" ");
    for (let i = 0; i < 20; i++) {
      const quoted = readableExcerpt(text, [[[`near${i}`]]]);
      expect(marked(quoted)).toEqual([`near${i}`]);
      expect(quoted.snippet).toContain("$");
      expect(
        quoted.snippet.replace(/\$_\{1\}\$|\$\^\{-3\}\$/gu, ""),
      ).not.toContain("$");
    }
    expect(
      marked(readableExcerpt(`${group} 10<sup>-3</sup>5`, [[["1"]]])),
    ).toEqual(["$_{1}$", "$_{1}$", "$_{1}$"]);
    expect(marked(readableExcerpt("10<sup>-3</sup>5", [[["3"]]]))).toEqual([
      "$^{-3}$",
    ]);
    for (const prices of [
      "$5 a gram, later $9",
      "$5–$9 a gram",
      "US$5/US$9 a gram",
    ])
      expect(marked(readableExcerpt(prices, [[["5"]]]))).toEqual(["5"]);
  });

  it("counts records of results made from this paper alone, the closest first", async () => {
    const [single, several] = catalog((db) => {
      const ids = db
        .prepare("SELECT result_id FROM processor_results ORDER BY rowid")
        .all()
        .map((row) => String(row.result_id));
      db.exec("PRAGMA foreign_keys=OFF");
      db.prepare(
        "INSERT INTO processor_result_literatures(result_id,literature_id) VALUES(?,?)",
      ).run(ids[1]!, randomUUID());
      return ids;
    });
    expect(several).toBeDefined();
    const { results, passages: text } = await only("vapour");
    expect(text).toMatchObject({ total: 0, best: null });
    expect(results).toMatchObject({
      total: 2,
      truncated: false,
      best: {
        result_id: single,
        processor_id: "records",
        freshness: "current",
      },
    });
    expect(results!.best!.snippet).toBe("method: Vapour deposition");
    expect(marked(results!.best!)).toEqual(
      results!.best!.snippet.match(/vapour/giu),
    );
    expect((await only("nowhere")).results).toEqual({
      total: 0,
      truncated: false,
      best: null,
    });
  });

  it("lists a paper's passages in reading order, references apart", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await passages({
        query: "conventional planning",
        limit: 1,
        cursor,
      });
      expect(page.counts).toEqual({
        total: 4,
        references: 1,
        truncated: false,
      });
      expect(page.items).toHaveLength(1);
      seen.push(page.items[0]!.snippet);
      cursor = page.next_cursor;
    } while (cursor);
    expect(seen).toEqual([
      "Figure 1. Conventional planning model.",
      "Conventional planning 5% Tabular entry",
      PARAGRAPH,
    ]);
    const references = await passages({
      query: "conventional planning",
      group: "references",
    });
    expect(references.items.map((item) => item.snippet)).toEqual([
      "[1] Conventional planning. Synthetic Journal (2025).",
    ]);
    expect(references.next_cursor).toBeNull();
  });

  it("refuses the cursor of another query", async () => {
    const { next_cursor } = await passages({
      query: "solitary",
      group: "references",
      limit: 1,
    });
    expect(next_cursor).not.toBeNull();
    await expect(
      passages({ query: "cobalt", group: "references", cursor: next_cursor }),
    ).rejects.toMatchObject({ code: "unified-search-cursor-invalid" });
    // Both queries match the passage the cursor stands at.
    const first = await passages({ query: "cobalt barrier", limit: 1 });
    await expect(
      passages({ query: "barrier", cursor: first.next_cursor }),
    ).rejects.toMatchObject({ code: "unified-search-cursor-invalid" });
  });

  it("quotes the abstract when a word is in it, for candidates too", async () => {
    const candidate = randomUUID();
    catalog((db) => {
      const seed = makeBibSeeder(db);
      db.exec("BEGIN IMMEDIATE");
      seed(
        candidate,
        "c".repeat(64),
        "Osmium in the title",
        `${FILLER.repeat(5)}Films of Ge<sub>2</sub>Te and Ruthenium-black.`,
        false,
      );
      finalizeSeededDb(db);
      indexed(db);
    });
    const abstract = async (text: string) => {
      const { items, gaps } = await evidence(text, [candidate]);
      expect(gaps).toEqual([]);
      expect(items[0]!.passages).toMatchObject({ total: 0, best: null });
      return items[0]!.abstract;
    };
    const quoted = await abstract("ruthenium osmium");
    expect(marked(quoted!)).toEqual(["Ruthenium"]);
    expect(quoted!.snippet).toMatch(
      /^….*Films of Ge\$_\{2\}\$Te and Ruthenium-black\.$/u,
    );
    expect(await abstract("osmium")).toBeNull();

    // The one paper that is open gets the whole abstract, marked the same way.
    const whole = async (query: string, literature_id: string = candidate) =>
      (await passages({ query, literature_id })).abstract;
    const text = `${FILLER.repeat(5)}Films of Ge$_{2}$Te and Ruthenium-black.`;
    expect((await whole("ruthenium"))!.snippet).toBe(text);
    expect(marked((await whole("ruthenium"))!)).toEqual(["Ruthenium"]);
    expect(marked((await whole("Ge2Te"))!)).toEqual(["Ge$_{2}$Te"]);
    // No hit is not the same as no abstract.
    expect(await whole("osmium")).toEqual({ snippet: text, matches: [] });
    catalog((db) => {
      db.prepare(
        "UPDATE literature_metadata SET abstract=NULL WHERE literature_id=?",
      ).run(candidate);
      indexed(db);
    });
    expect(await whole("osmium")).toBeNull();
    expect(
      await passages({ query: "osmium", literature_id: randomUUID() }),
    ).toMatchObject({
      abstract: null,
      gaps: [{ code: "literature-not-found" }],
    });
  });

  it("reads text drafts the same way", async () => {
    const draft = await archiveFixture({ offline: true });
    try {
      draft.setText(TEXT);
      await draft.app.documentProcessing.parseDocuments(draft.rawParseRequest);
      await draft.app.maintenance!.rebuildIndex();
      const read = await createQueryApplication(draft.home);
      try {
        const { items } = await read.unifiedSearch!.evidence.search({
          query: "cobalt barrier",
          literature_ids: [draft.id],
        });
        expect(items[0]!.passages).toMatchObject({
          total: 2,
          best: {
            snippet: "The cobalt sample lowers the barrier.",
            text_level: "draft",
          },
        });
      } finally {
        await read.close();
      }
    } finally {
      await draft.close();
    }
  });

  it("gives no page where the structure has none", async () => {
    const text = await markdown((await best("catalysis")).document_version_id);
    catalog((db) => {
      const row = entry(db, "catalysis");
      const start = text.indexOf("Author studies");
      insertPassageRow(db, row, {
        ordinal: 900,
        title: "",
        body: "author studies unplaced",
        unitStart: start,
        unitSha: createHash("sha256")
          .update(text.subarray(start, Number(row.unit_end_utf8)))
          .digest("hex"),
      });
      indexed(db);
    });
    expect(await best("unplaced")).toMatchObject({
      page: null,
      snippet: expect.stringMatching(/^Author studies/u) as string,
    });
  });

  it("stops at a bound in a paper with very many matches, and says so", async () => {
    catalog((db) => {
      const row = entry(db, "sample");
      db.exec("BEGIN IMMEDIATE");
      for (let i = 0; i < 1_001; i++)
        insertPassageRow(db, row, {
          ordinal: 1_000 + i,
          title: "",
          body: "plentiful",
        });
      db.exec("COMMIT");
      indexed(db);
    });
    expect((await only("plentiful")).passages).toMatchObject({
      total: 1_000,
      truncated: true,
    });
  });

  /** What a catalog holding `change` would answer. */
  const matched = (
    change: (db: DatabaseSync) => readonly string[],
    query: string,
  ) =>
    catalog((db) => {
      db.exec("PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE");
      const ids = change(db);
      try {
        return matchSearchEvidence(db, {
          literature_ids: ids,
          ftsQuery: ftsMatchQuery(query),
          words: queryWords(query),
          resultTokens: wordMatches(queryWords(query), true),
        });
      } finally {
        db.exec("ROLLBACK");
      }
    });

  it("looks at the primary PDF first, and at translations without giving them room", () => {
    const supplementary = randomUUID();
    let primary = "";
    const { papers, gaps } = matched((db) => {
      const row = entry(db, "sample");
      primary = String(row.document_version_id);
      const add = (document: string, from: number, count: number) => {
        const ids: (number | bigint)[] = [];
        for (let i = 0; i < count; i++)
          ids.push(
            insertPassageRow(
              db,
              { ...row, document_version_id: document },
              { ordinal: from + i, title: "", body: "abundant" },
            ),
          );
        return ids;
      };
      add(supplementary, 0, 700);
      add(primary, 5_000, 600);
      const translate = db.prepare(
        "UPDATE retrieval_entries SET translation_language='zh-Hans',translation_sha256=? WHERE entry_id=?",
      );
      for (const id of add(primary, 5_000, 600))
        translate.run("d".repeat(64), id);
      return [e.id];
    }, "abundant");
    // Not all of them are in the index of full texts yet.
    expect(gaps.map((gap) => gap.code)).toContain("passage-index-partial");
    const { passages: found, passages_truncated } = papers[0]!;
    expect(passages_truncated).toBe(true);
    expect(found).toHaveLength(1_000);
    expect(
      found.slice(0, 600).every((p) => p.document_version_id === primary),
    ).toBe(true);
    expect(
      found.slice(600).every((p) => p.document_version_id === supplementary),
    ).toBe(true);
  });

  it("picks a paper's best record whatever the other papers hold", () => {
    const [paper, other] = [randomUUID(), randomUUID()];
    const best = (ids: readonly string[]) =>
      matched((db) => {
        const add = (literature: string, texts: readonly string[]) => {
          const result = randomUUID();
          for (const [table, columns] of [
            ["processor_results", "comparison_sha256"],
            ["processor_result_freshness", null],
            ["processor_projection_state", null],
          ] as const) {
            const source = db
              .prepare(`SELECT * FROM ${table} LIMIT 1`)
              .get() as Record<string, SQLInputValue>;
            const copy = {
              ...source,
              result_id: result,
              ...(columns ? { [columns]: result.padEnd(64, "0") } : {}),
            };
            db.prepare(
              `INSERT INTO ${table}(${Object.keys(copy).join()}) VALUES(${Object.keys(copy).fill("?").join()})`,
            ).run(...Object.values(copy));
          }
          db.prepare(
            "INSERT INTO processor_result_literatures(result_id,literature_id) VALUES(?,?)",
          ).run(result, literature);
          for (const [i, text] of texts.entries())
            db.prepare(
              "INSERT INTO processor_record_projection(result_id,record_id,ordinal,payload_json) VALUES(?,?,?,?)",
            ).run(result, `r${i}`, i, JSON.stringify({ text }));
        };
        const seed = makeBibSeeder(db);
        for (const id of [paper, other])
          seed(id, id.replaceAll("-", "").repeat(2), "Seeded", "", true);
        add(paper, ["quartz quartz melt", "quartz melt melt"]);
        add(other, Array<string>(20).fill("quartz glass"));
        return ids;
      }, "quartz melt").papers[0]!.results!.best!.record_id;
    expect(best([paper])).toBe("r0");
    expect(best([paper, other])).toBe("r0");
  });

  it("reads a document once for a request that needs more than are kept", async () => {
    const found = await e.app.database.documentVersion(
      (await best("cobalt")).document_version_id,
    );
    const documentVersion = vi.fn(async () => found);
    const reader = new PassageReader(
      { documentVersion },
      { files: e.app.files, annotations: null!, translations: null! },
      [],
      undefined,
      new Recent(1),
    );
    for (const id of ["one", "two", "one"]) await reader.segments(id);
    expect(documentVersion).toHaveBeenCalledTimes(2);
  });

  it("says a paper matches where the library's search finds it, and nowhere else", async () => {
    const paper = Object.fromEntries(
      ["title", "subheading", "supplement", "nothing"].map((name) => [
        name,
        randomUUID(),
      ]),
    ) as Record<"title" | "subheading" | "supplement" | "nothing", string>;
    catalog((db) => {
      const seed = makeBibSeeder(db);
      const [body, reference, heading] = ["sample", "solitary", "zirconia"].map(
        (word) => entry(db, word),
      );
      db.exec("PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE");
      const insert = (table: string, row: Record<string, SQLInputValue>) =>
        db
          .prepare(
            `INSERT INTO ${table}(${Object.keys(row).join()}) VALUES(${Object.keys(row).fill("?").join()})`,
          )
          .run(...Object.values(row));
      const metas = Object.fromEntries(
        Object.entries(paper).map(([name, id], i) => [
          id,
          seed(
            id,
            `${i + 4}`.repeat(64),
            name === "title" ? "Zirconia by itself" : `Seeded ${name}`,
            "Other words.",
            true,
          ),
        ]),
      );
      const add = (
        id: string,
        row: Record<string, SQLInputValue>,
        section: string,
        text: string,
      ) =>
        insertPassageRow(
          db,
          { ...row, literature_id: id, meta_literature_id: metas[id]! },
          { ordinal: Number(row.unit_ordinal), title: section, body: text },
        );
      // The paper's title set as text, and a heading its section does not name.
      add(
        paper.title,
        { ...body!, section_id: null },
        "",
        "zirconia by itself",
      );
      add(paper.subheading, heading!, "", "zirconia");
      add(paper.supplement, reference!, "references", "solitary supplement");
      // A second document of the same paper, from a supplementary PDF.
      const document = randomUUID();
      const version = db
        .prepare("SELECT * FROM document_versions WHERE document_version_id=?")
        .get(body!.document_version_id!) as Record<string, SQLInputValue>;
      const owned = db
        .prepare("SELECT * FROM literature_assets WHERE role='primary-pdf'")
        .get() as Record<string, SQLInputValue>;
      insert("literature_assets", {
        ...owned,
        literature_asset_id: randomUUID(),
        literature_id: paper.supplement,
        role: "supplementary-pdf",
      });
      insert("document_versions", {
        ...version,
        document_version_id: document,
        document_id: randomUUID(),
        literature_id: paper.supplement,
      });
      add(
        paper.supplement,
        { ...body!, document_version_id: document },
        "conclusion",
        "the cobalt sample in the supplement",
      );
      finalizeSeededDb(db);
      indexed(db);
    });
    const ids = [e.id, ...Object.values(paper)];
    const found: Record<string, readonly number[]> = {};
    for (const text of [
      "zirconia",
      "zirconia itself",
      "calcined",
      "钯催化剂",
      "钯催化剂，规划",
      "solitary",
      "cobalt",
      "(cobalt) sample;",
      "co 2",
      "supplement",
      "vapour (",
      "发光材料",
      "发光材料（薄膜）",
      "发光",
      "nowhere",
    ]) {
      const { items } = await evidence(text, ids);
      const listed = async (match_in: "passage" | "result") => {
        const page = await query.query!.search({
          query: { text, match_in, collection_scope: "all" },
          sort: "relevance",
          limit: 100,
        });
        const rows = page.items.map((item) => item.literature.literature_id);
        return ids.map((id) => rows.includes(id as (typeof rows)[number]));
      };
      const [passages, results] = [
        items.map((item) => item.passages!.total),
        items.map((item) => item.results!.total),
      ];
      expect(
        passages.map((n) => n > 0),
        text,
      ).toEqual(await listed("passage"));
      expect(
        results.map((n) => n > 0),
        text,
      ).toEqual(await listed("result"));
      found[text] = [...passages, Number(results[0]! > 0)];
    }
    // Each case is met: passages of each paper, and whether e has results.
    expect(found).toMatchObject({
      zirconia: [0, 0, 1, 0, 0, 0],
      calcined: [1, 0, 0, 0, 0, 0],
      钯催化剂: [1, 0, 0, 0, 0, 0],
      "钯催化剂，规划": [1, 0, 0, 0, 0, 0],
      solitary: [2, 0, 0, 1, 0, 0],
      cobalt: [2, 0, 0, 1, 0, 0],
      "(cobalt) sample;": [1, 0, 0, 1, 0, 0],
      supplement: [0, 0, 0, 2, 0, 0],
      "vapour (": [0, 0, 0, 0, 0, 1],
      发光材料: [0, 0, 0, 0, 0, 1],
      "发光材料（薄膜）": [0, 0, 0, 0, 0, 1],
      nowhere: [0, 0, 0, 0, 0, 0],
    });
  });

  it("calls an index outdated or missing when the library's search does", async () => {
    const states = async () => {
      const { items, gaps } = await evidence("vapour");
      const flags = async (match_in: "passage" | "result") => {
        const { match_index_stale, match_index_unavailable } =
          await query.query!.search({
            query: { text: "vapour", match_in },
            sort: "relevance",
          });
        return { match_index_stale, match_index_unavailable };
      };
      expect(gaps.filter((gap) => gap.literature_id !== null)).toEqual([]);
      return {
        gaps: gaps.map((gap) => gap.code),
        nulls: [items[0]!.passages === null, items[0]!.results === null],
        passage: await flags("passage"),
        result: await flags("result"),
      };
    };
    const during = async (change: string, undo: string) => {
      catalog((db) => db.exec(`PRAGMA foreign_keys=OFF; ${change}`));
      try {
        return await states();
      } finally {
        catalog((db) => db.exec(`PRAGMA foreign_keys=OFF; ${undo}`));
      }
    };
    expect(await states()).toEqual({
      gaps: [],
      nulls: [false, false],
      passage: {},
      result: {},
    });
    expect(
      await during(
        "UPDATE retrieval_source_revision SET revision=revision+1",
        "UPDATE retrieval_source_revision SET revision=revision-1",
      ),
    ).toEqual({
      gaps: ["passage-index-stale"],
      nulls: [false, false],
      passage: { match_index_stale: true },
      result: {},
    });
    const withoutIndex = [
      "CREATE TABLE kept AS SELECT * FROM retrieval_active_generation; DELETE FROM retrieval_active_generation",
      "INSERT INTO retrieval_active_generation SELECT * FROM kept; DROP TABLE kept",
    ] as const;
    expect(await during(...withoutIndex)).toEqual({
      gaps: ["passage-index-unavailable"],
      nulls: [true, false],
      passage: { match_index_unavailable: true },
      result: {},
    });
    // Without documents there is nothing the index could tell.
    expect(
      await during(
        `${withoutIndex[0]}; CREATE TABLE texts AS SELECT * FROM document_defaults; DELETE FROM document_defaults`,
        `${withoutIndex[1]}; INSERT INTO document_defaults SELECT * FROM texts; DROP TABLE texts; UPDATE retrieval_generations SET source_revision=(SELECT revision FROM retrieval_source_revision)`,
      ),
    ).toEqual({ gaps: [], nulls: [false, false], passage: {}, result: {} });
    expect(
      await during(
        "INSERT INTO processor_projection_dirty SELECT result_id,'result' FROM processor_results LIMIT 1",
        "DELETE FROM processor_projection_dirty WHERE kind='result'",
      ),
    ).toEqual({
      gaps: ["result-index-unavailable"],
      nulls: [false, true],
      passage: {},
      result: { match_index_unavailable: true },
    });
  });

  it("leaves out one paper that cannot be read, is deleted or is not in this library", async () => {
    const [unreadable, deleted, elsewhere] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];
    catalog((db) => {
      const row = entry(db, "sample");
      const seed = makeBibSeeder(db);
      db.exec("PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE");
      for (const [i, id] of [unreadable, deleted].entries()) {
        const meta = seed(id, `${i}`.repeat(64), "Seeded", "", true);
        insertPassageRow(
          db,
          {
            ...row,
            literature_id: id,
            meta_literature_id: meta,
            document_version_id: randomUUID(),
          },
          { ordinal: 0, title: "", body: "the cobalt barrier" },
        );
      }
      db.prepare(
        "INSERT INTO library_trash(literature_id,deleted_at,deleted_by) VALUES(?,'2026-01-01T00:00:00.000Z','test')",
      ).run(deleted);
      finalizeSeededDb(db);
      indexed(db);
    });
    const { items, gaps } = await evidence("cobalt barrier", [
      unreadable,
      deleted,
      elsewhere,
      e.id,
    ]);
    expect(
      items.map((item) => [item.literature_id, item.passages?.total]),
    ).toEqual([
      [unreadable, undefined],
      [e.id, 2],
    ]);
    expect(gaps).toEqual([
      { code: "literature-not-found", literature_id: deleted },
      { code: "literature-not-found", literature_id: elsewhere },
      { code: "passage-source-unavailable", literature_id: unreadable },
    ]);
    for (const [id, code] of [
      [unreadable, "passage-source-unavailable"],
      [deleted, "literature-not-found"],
      [elsewhere, "literature-not-found"],
    ])
      expect(
        await passages({ query: "cobalt barrier", literature_id: id }),
      ).toEqual({
        literature_id: id,
        abstract: null,
        counts: null,
        items: [],
        gaps: [{ code, literature_id: id }],
        next_cursor: null,
      });
  });

  it("reports a cancelled request as cancelled", async () => {
    const controller = new AbortController();
    const spy = vi
      .spyOn(SqliteAnnotationStorage.prototype, "state")
      .mockImplementation(async () => {
        controller.abort();
        throw new Error("synthetic read failure");
      });
    try {
      await expect(
        query.unifiedSearch!.evidence.search(
          { query: "cobalt", literature_ids: [e.id] },
          controller.signal,
        ),
      ).rejects.toMatchObject({ code: "unified-search-cancelled" });
    } finally {
      spy.mockRestore();
    }
  });

  it("does not go through all papers for a request nobody waits for", async () => {
    const controller = new AbortController();
    const read = vi.spyOn(SqliteWorker.prototype, "searchEvidence");
    try {
      const search = query.unifiedSearch!.evidence.search(
        {
          query: "cobalt",
          literature_ids: Array.from({ length: 50 }, () => randomUUID()),
        },
        controller.signal,
      );
      await vi.waitFor(() => expect(read).toHaveBeenCalled());
      controller.abort();
      await expect(search).rejects.toMatchObject({
        code: "unified-search-cancelled",
      });
      expect(read.mock.calls.length).toBeLessThan(10);
      expect(read.mock.calls[0]![0].literature_ids.length).toBeLessThan(10);
    } finally {
      read.mockRestore();
    }
  });

  it("serves both reads over HTTP, and only after login in the workbench", async () => {
    const paths = {
      "search-evidence": { query: "solitary", literature_ids: [e.id] },
      "search-evidence-passages": {
        query: "solitary",
        literature_id: e.id,
        group: "references",
      },
    };
    const post = (origin: string, path: string, request: unknown) =>
      fetch(`${origin}/api/v1/query/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ protocol_version: 1, request }),
      });
    const http = await startQueryOnlyHttp({ application: query });
    const session = new ProductionWorkbenchSession(null, undefined);
    const workbench = await startWorkbenchHttp({
      session,
      access: workbenchTestAccess,
      assets: new Map(),
      query: { application: query },
    });
    try {
      const [page, list] = await Promise.all(
        Object.entries(paths).map(async ([path, request]) => {
          const denied = await post(workbench.origin, path, request);
          expect(denied.status).toBe(401);
          const response = await post(http.origin, path, request);
          expect(response.status).toBe(200);
          return ((await response.json()) as { result: unknown }).result;
        }),
      );
      expect(page).toEqual(await evidence("solitary"));
      expect(list).toEqual(
        await passages({ query: "solitary", group: "references" }),
      );
      const refused = await post(http.origin, "search-evidence-passages", {
        ...paths["search-evidence-passages"],
        cursor: "unknown",
      });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({
        code: "unified-search-cursor-invalid",
      });
    } finally {
      await workbench.close();
      await session.close();
      await http.close();
    }
  });

  it("accepts at most 50 different papers and known groups", () => {
    const ids = Array.from({ length: 51 }, () => randomUUID());
    const request = { query: " cobalt ", literature_ids: ids.slice(0, 50) };
    expect(parseSearchEvidenceRequest(request).query).toBe("cobalt");
    for (const wrong of [
      { literature_ids: ids },
      { literature_ids: [] },
      { literature_ids: [ids[0], ids[0]] },
      { query: " " },
      { extra: 1 },
    ])
      expect(() =>
        parseSearchEvidenceRequest({ ...request, ...wrong }),
      ).toThrow();
    const list = { query: "cobalt", literature_id: ids[0] };
    expect(parseSearchEvidencePassagesRequest(list)).toMatchObject({
      group: "body",
      limit: 20,
      cursor: null,
    });
    for (const wrong of [{ group: "all" }, { limit: 51 }, { cursor: "$" }])
      expect(() =>
        parseSearchEvidencePassagesRequest({ ...list, ...wrong }),
      ).toThrow();
  });
});
