import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  parseUnifiedSearchRequest,
  type LibraryMatchLocation,
} from "@sciretriever/contracts";
import { createQueryApplication } from "../src/bootstrap/application.js";
import { queryWords } from "../src/literature/query-words.js";
import { findPapers } from "../src/mcp/find/finder.js";
import { checkQuote } from "../src/mcp/quote/checker.js";
import { archiveFixture } from "./archive-fixture.js";
import {
  finalizeSeededDb,
  makeBibSeeder,
  runUnifiedRecordsExtract,
} from "./unified-search-fixture.js";

const QUOTE = "Thin oxide layers grow on copper surface at low pressure.";
/** The forms a word is found in, as typed first. */
const forms = (word: string) =>
  queryWords(word).flatMap((ways) => ways.map((way) => way.join(" ")));

describe("the singular and the plural of a word", () => {
  it.each([
    "nanoribbon nanoribbons",
    "edge edges",
    "alloy alloys",
    "process processes",
    "loss losses",
    "matrix matrices",
    "quartz quartzes",
    "branch branches",
    "mesh meshes",
    "virus viruses",
    "vacancy vacancies",
    "gas gases",
    "lens lenses",
    "bias biases",
    "cache caches",
    "calorie calories",
    "analysis analyses",
    "axis axes",
    "index indices indexes",
    "spectrum spectra",
    "phenomenon phenomena",
    "datum data",
    "formula formulae formulas",
    "base bases",
    "dose doses",
    "topic topics",
    "ceramic ceramics",
    "dielectric dielectrics",
    "heteroaromatic heteroaromatics",
    "mimic mimics",
    "tetrahedron tetrahedra",
    "stimulus stimuli",
    "plateau plateaus",
    "thesis theses",
    "movie movies",
    "mof mofs",
    "résumé résumés",
  ])("are one word: %s", (group) => {
    for (const word of group.split(" "))
      expect(forms(word)).toEqual(expect.arrayContaining(group.split(" ")));
  });

  it.each(
    (
      "this is was has its as his species series physics kinetics mechanics " +
      "dynamics basis news means does thus plus various trans dos sers gaas " +
      "hydrodynamics optoelectronics genomics energetics photovoltaics " +
      "an kinetic mean new doe menu taxi analyse axe these anie marie 材料"
    ).split(" "),
  )("%s stands for itself alone", (word) => {
    expect(queryWords(word)).toHaveLength(1);
    expect(queryWords(word)[0]).toHaveLength(1);
  });

  it("are other words than these", () => {
    for (const [word, other] of [
      ["dose", "dos"],
      ["base", "basis"],
      ["gas", "ga"],
      ["glass", "glas"],
      ["case", "cas"],
      ["lens", "len"],
      ["gaa", "gaas"],
      ["wax", "waxs"],
      ["han", "hans"],
      ["any", "anie"],
      ["mary", "marie"],
      ["davy", "davies"],
      ["evan", "evans"],
      ["luca", "lucas"],
      ["jess", "jesse"],
      ["these", "theses"],
    ])
      expect(forms(word!)).not.toContain(other);
  });

  it("find the same whichever is typed", () => {
    const stems = "a b ax gas lens glass bas dos phas vir foc body cach die cal"
      .concat(" mean new top kinet metr basis series matrix index epoch data")
      .concat(" thes jess luca mar davi an calor plateau stimul diffract")
      .split(" ");
    const endings = ",s,es,ses,y,ies,ie,e,us,uses,is,ises,ss,sses,x,xes,z,zes"
      .concat(",ch,ches,sh,shes,ic,ics,ices,ous,a,as,um,on,o,os,i,ys,ae,ey")
      .split(",");
    for (const stem of stems)
      for (const ending of endings) {
        const typed = forms(stem + ending);
        expect(typed[0] ?? stem + ending).toBe(stem + ending);
        for (const form of typed)
          expect([form, [...forms(form)].sort()]).toEqual([
            form,
            [...typed].sort(),
          ]);
      }
  });
});

describe("a search takes the singular and the plural for one word", () => {
  let e: Awaited<ReturnType<typeof archiveFixture>>;
  let query: Awaited<ReturnType<typeof createQueryApplication>>;
  const papers = {
    one: randomUUID(),
    many: randomUUID(),
    aside: randomUUID(),
    other: randomUUID(),
  };
  const listed = async (text: string, match_in?: LibraryMatchLocation) => {
    const { items } = await query.query!.search({
      query: {
        text,
        collection_scope: "all",
        ...(match_in ? { match_in } : {}),
      },
      sort: "relevance",
    });
    return items.map((item) => String(item.literature.literature_id));
  };
  const typed = ["graphene nanoribbon edge", "graphene nanoribbons edges"];
  const marked = ({
    snippet,
    matches,
  }: {
    snippet: string;
    matches: readonly (readonly [number, number])[];
  }) => matches.map(([from, to]) => snippet.slice(from, to));

  beforeAll(async () => {
    e = await archiveFixture({ offline: true });
    e.setText(
      "# Abstract\n\nGraphene nanoribbons with one zigzag edge.\n\n# Conclusion\n\nThe edges hold.\n",
    );
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    await e.submit("plurals");
    e.setModel(({ segments }) => ({
      records: [
        {
          values: { method: "Etched the edges of a graphene nanoribbon" },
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
      const filler = "background signals of baseline runs ".repeat(20);
      for (const [i, [id, title, abstract]] of (
        [
          [papers.one, "Edge states of a graphene nanoribbon", "None."],
          [papers.many, "Edges of graphene nanoribbons", "None."],
          [
            papers.aside,
            "Carbon films",
            `${filler}graphene nanoribbons and an edge ${filler}`,
          ],
          [papers.other, "Graphene sheets", "Nothing else."],
        ] as const
      ).entries())
        seed(id, String(i).padStart(64, "0"), title, abstract, true);
      for (let i = 0; i < 30; i++)
        seed(randomUUID(), `f${i}`.padStart(64, "0"), "Unrelated", "", true);
      // One paper is quoted; the others have its words in the other number.
      for (let i = 0; i < 41; i++)
        seed(
          randomUUID(),
          `b${i}`.padStart(64, "0"),
          i ? `Growth ${i}` : "The quoted one",
          i
            ? "Thin oxides layer grow on copper surfaces at low pressures."
            : `${filler}${QUOTE} ${filler}`,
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
    for (const open of [query, e]) await open?.close();
  });

  it.each(typed)("in the bibliography, titles first: %s", async (text) => {
    const found = await listed(text, "bibliography");
    expect(found.slice(0, 2).sort()).toEqual([papers.one, papers.many].sort());
    expect(found.slice(2)).toEqual([papers.aside]);
    expect(await listed(text, "all")).toContain(e.id);
  });

  it.each(typed)("in full texts and results, all marked: %s", async (text) => {
    expect(await listed(text, "passage")).toEqual([e.id]);
    expect(await listed(text, "result")).toEqual([e.id]);
    const { items } = await query.unifiedSearch!.evidence.search({
      query: text,
      literature_ids: [e.id, papers.aside],
    });
    const { passages, results } = items[0]!;
    expect(marked(passages!.best!)).toEqual([
      "Graphene",
      "nanoribbons",
      "edge",
    ]);
    expect(marked(results!.best!)).toEqual(["edges", "graphene", "nanoribbon"]);
    expect(marked(items[1]!.abstract!)).toEqual([
      "graphene",
      "nanoribbons",
      "edge",
    ]);
    const { items: context } = await query.context!.search({
      query: text,
      scope: { kind: "library" },
      kinds: ["document"],
      versions: { kind: "default" },
      budget: { max_items: 10, max_bytes: 16384, token_limit: null },
      continuation: null,
    });
    expect(context.map((item) => item.text).join()).toContain("nanoribbons");
  });

  it("but not where `check_quote` looks for the very words", async () => {
    const { content } = await checkQuote(
      query,
      { quote: QUOTE },
      new AbortController().signal,
    );
    const { text } = content[0] as { text: string };
    expect(text).toContain("一字不差");
    expect(text).toContain("The quoted one");
  });

  describe("and takes no cursor of a build that read the words otherwise", () => {
    const sha = (value: string) =>
      createHash("sha256").update(value).digest("hex");
    /** The cursor with the fingerprint it had before 2026-12-23. */
    const before = (cursor: string, request: object) => {
      const { payload } = JSON.parse(
        Buffer.from(cursor, "base64url").toString(),
      ) as { payload: string };
      const old = JSON.stringify({
        ...(JSON.parse(payload) as object),
        fingerprint: sha(JSON.stringify(request)),
      });
      return Buffer.from(
        JSON.stringify({ payload: old, checksum: sha(old) }),
      ).toString("base64url");
    };
    /** Its own cursor goes on, the old one does not. */
    const goesOn = async (
      search: (cursor: string) => Promise<{ items: readonly unknown[] }>,
      cursor: string | null | undefined,
      old: (cursor: string) => string,
      code: string,
    ) => {
      expect(cursor).toBeTypeOf("string");
      expect((await search(cursor!)).items).toHaveLength(1);
      await expect(search(old(cursor!))).rejects.toMatchObject({ code });
    };

    it("in the unified search", async () => {
      const {
        query: text,
        kinds,
        scope,
      } = parseUnifiedSearchRequest({
        ...{ query: "graphene nanoribbon", kinds: ["bibliography"] },
      });
      const named = { query: text, kinds, scope };
      const request = { ...named, limit: 1 };
      await goesOn(
        (cursor) => query.unifiedSearch!.search({ ...request, cursor }),
        (await query.unifiedSearch!.search(request)).next_cursor,
        (cursor) => before(cursor, named),
        "unified-search-cursor-invalid",
      );
    });

    it("in `search_context`", async () => {
      // Both paragraphs of the one full text have the word.
      const request = {
        query: "edge",
        scope: { kind: "library" },
        kinds: ["document"],
        versions: { kind: "default" },
        budget: { max_items: 1, max_bytes: 16384, token_limit: null },
      };
      const search = (continuation: string | null) =>
        query.context!.search({ ...request, continuation });
      await goesOn(
        search,
        (await search(null)).continuation,
        (cursor) => before(cursor, request),
        "context-cursor-invalid",
      );
    });

    it("in the passages of a paper", async () => {
      const request = { query: "edge", literature_id: e.id, limit: 1 };
      const { passages } = query.unifiedSearch!.evidence;
      await goesOn(
        (cursor) => passages.search({ ...request, cursor }),
        (await passages.search(request)).next_cursor,
        (cursor) => {
          const text = Buffer.from(cursor, "base64url").toString(),
            seen = text.slice(text.indexOf("\0")),
            name = sha(JSON.stringify(["edge", e.id, "body"]));
          return Buffer.from(name + seen).toString("base64url");
        },
        "unified-search-cursor-invalid",
      );
    });
  });

  it("in `find`, which says so when nothing is there", async () => {
    const find = async (words: string) =>
      (
        (
          await findPapers(
            query,
            { query: words },
            new AbortController().signal,
          )
        ).content[0] as { text: string }
      ).text;
    const found = await find("graphene nanoribbon edge");
    expect(found).toContain("全部词都有的 4 篇");
    expect(found).toContain("命中：标题");
    expect(await find("zeolites")).toContain("单数和复数算同一个词");
  });
});
