import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  parseLibrarySearchRequest,
  type LibraryQuery,
} from "@sciretriever/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createQueryApplication } from "../src/bootstrap/application.js";
import { contentWords, wordAsTyped } from "../src/literature/content-words.js";
import {
  phrasingsOf,
  type PartialSearchRequest,
} from "../src/literature/partial-search.js";
import {
  asksForPeerReviews,
  isPeerReview,
} from "../src/literature/peer-review.js";
import {
  ftsMatchQuery,
  type LibraryPageQuery,
  type PassageOnlyPaper,
} from "../src/literature/query.js";
import {
  libraryPageIds,
  LibraryRelevanceCache,
} from "../src/storage/sqlite/library-page.js";
import { StoredLibraryState } from "../src/storage/sqlite/library-state.js";
import { archiveFixture } from "./archive-fixture.js";
import {
  finalizeSeededDb,
  insertPassageRow,
  makeBibSeeder,
} from "./unified-search-fixture.js";

const typed = (query: string) =>
  contentWords(query).map((word) => wordAsTyped(query, word));
const ways = (query: string) =>
  contentWords(query).map((word) => word.map((way) => way.join(" ")));

describe("the words of a question that count", () => {
  it.each([
    ["how does the gap change with diamond", ["gap", "change", "diamond"]],
    ["金刚石的表面重构如何变化", ["金刚石", "表面重构", "变化"]],
    ["reduction of NO in air", ["reduction", "NO", "air"]],
    ["what is it", ["what", "is", "it"]],
    ["state-of-the-art CO2-to-methanol", ["state", "art", "CO2", "methanol"]],
    ["N-甲基吗啉的合成", ["合成", "N-甲基吗啉"]],
    ["吗啡能稳定吗？金刚石呢", ["吗啡能稳定", "金刚石"]],
    ["doping of ZnO by He, As or In", ["doping", "ZnO", "He", "As", "In"]],
    ["As grown ZnO. In air", ["grown", "ZnO", "air"]],
    [
      "2,4,6-trinitrotoluene films",
      ["2", "4", "6", "trinitrotoluene", "films"],
    ],
    ["1H-1,2,4-triazole", ["1H", "1", "2", "4", "triazole"]],
    ["3-D CL-20 crystals", ["crystals", "3-D", "CL-20"]],
  ])("%s", (query, words) => expect(typed(query)).toEqual(words));

  it("takes a hyphen with a short part for one word, however it is written", () => {
    expect(ways("C–H activation")).toEqual([
      ["activation", "activations"],
      ["c h"],
    ]);
    expect(ways("N-N")).toEqual([["n n"]]);
    expect(ways("CL-20")[0]).toEqual(expect.arrayContaining(["cl 20", "cl20"]));
    expect(ways("co-crystal")[0]).toEqual(
      expect.arrayContaining(["co crystal", "cocrystals"]),
    );
    expect(typed("first-principles")).toEqual(["first", "principles"]);
    expect(typed("Ti-6Al-4V alloy")).toEqual(["alloy", "Ti-6Al-4V"]);
  });

  it("does not write out every way of a long chain of formulas", () => {
    const began = performance.now();
    expect(ways("C1-C2-C3-C4-C5-C6-C7")[0]).toHaveLength(40);
    expect(performance.now() - began).toBeLessThan(200);
  });
});

describe("records of a peer review", () => {
  it.each([
    'Review for "A paper"',
    "Decision letter for “A paper”",
    'Author response for "A paper"',
    'Peer Review #12 of "A paper"',
    "Decision letter: A paper",
    "Author response: A paper",
    "eLife Assessment: A paper",
    "Peer Review Report For: A paper [version 1]",
  ])("%s", (title) => {
    expect(isPeerReview(title)).toBe(true);
    // Whoever searches for the very title wants it.
    expect(asksForPeerReviews([title])).toBe(true);
  });

  it.each([
    "Peer Reviewed: Design Through the 12 Principles of Green Engineering",
    "Peer Reviewed: Applying Green Chemistry",
    "Review for metal and organocatalysis of heterocyclic C-H functionalization",
    "A review of nitration",
    'Comment on "A paper"',
  ])("%s", (title) => {
    expect(isPeerReview(title)).toBe(false);
    expect(asksForPeerReviews([title])).toBe(false);
  });

  it("knows a search for them", () => {
    for (const query of [
      "decision letter nitration",
      "peer reviews of C-H activation",
      "author responses",
      "硝化反应的审稿意见",
    ])
      expect(asksForPeerReviews(["nitration", query]), query).toBe(true);
    expect(asksForPeerReviews(["nitration", "author of a letter"])).toBe(false);
  });
});

/** Common and rare words, for titles put together at random. */
const VOCABULARY = "oxide film growth energy layer phase laser cubic argon";

describe("a search that does without some of the words", () => {
  let e: Awaited<ReturnType<typeof archiveFixture>>;
  let query: Awaited<ReturnType<typeof createQueryApplication>>;
  const names = new Map<string, string>();
  const random: { readonly id: string; readonly title: string }[] = [];
  const catalog = <T>(use: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(join(e.home, "catalog.sqlite"));
    try {
      db.function("sr_query_continue", () => 1);
      return use(db);
    } finally {
      db.close();
    }
  };
  const find = async (
    texts: string | readonly string[],
    conditions: Partial<LibraryQuery> = {},
    rest: Partial<PartialSearchRequest> = {},
  ) => {
    const page = await query.query!.searchPartly({
      query: { collection_scope: "all", match_in: "all", ...conditions },
      texts: [texts].flat(),
      limit: 50,
      ...rest,
    });
    return {
      ...page,
      found: page.papers.map(({ item, lacks }) => {
        const { literature_id } = item.literature;
        return [names.get(literature_id) ?? literature_id, ...lacks].join(" -");
      }),
    };
  };

  beforeAll(async () => {
    e = await archiveFixture({ offline: true });
    e.setText("# Results\n\nPlain body.\n\n# References\n\n[1] Old hafnia.\n");
    await e.submit("partial-search");
    await e.app.maintenance!.rebuildIndex();
    catalog((db) => {
      const rows = db
        .prepare(
          "SELECT e.*,f.body FROM retrieval_entries e JOIN retrieval_fts f ON f.rowid=e.entry_id WHERE e.kind='document' AND e.literature_id=? ORDER BY e.unit_ordinal",
        )
        .all(e.id) as Record<string, SQLInputValue>[];
      const reference = rows.find((r) => String(r.body).includes("hafnia"))!;
      const seed = makeBibSeeder(db);
      db.exec("BEGIN IMMEDIATE");
      const add = (
        name: string,
        title: string,
        { abstract = "Plain.", collected = true } = {},
      ) => {
        const id = randomUUID();
        names.set(id, name);
        const meta = seed(id, "f".repeat(64), title, abstract, collected);
        return { literature_id: id, meta_literature_id: meta };
      };
      const passage = (
        paper: ReturnType<typeof add>,
        body: string,
        inReferences = false,
      ) =>
        insertPassageRow(
          db,
          {
            ...reference,
            ...paper,
            ...(inReferences ? {} : { document_version_id: randomUUID() }),
          },
          {
            ordinal: inReferences ? Number(reference.unit_ordinal) : 7,
            title: "discussion",
            body,
          },
        );
      add("full", "First-principles reconstruction of the diamond surface");
      add("no-recon", "First-principles study of a diamond surface");
      add("no-diamond", "Surface reconstruction from first principles");
      add("only-common", "Surface of a pond");
      add("candidate", "Diamond surface reconstruction", { collected: false });
      add("in-title", "Tellurium nanowires");
      add("in-abstract", "A long story", {
        abstract: "Among other things tellurium and nanowires are named.",
      });
      add("synonym", "Exfoliated phosphorene");
      add("twice", "Phosphorene, or black phosphorus monolayer");
      const kagome = "Kagome lattice magnets";
      for (const [name, title, collected] of [
        ["paper", kagome, false],
        ["kept", `Decision letter for "${kagome}"`, true],
        ["not one", `Peer Reviewed: ${kagome}`, false],
        ["no quotes", `Review for ${kagome}`, false],
        ["review", `Review for "${kagome}"`, false],
        ["decision", `Decision letter for “${kagome}”`, false],
        ["answer", `Author response: ${kagome}`, false],
        ["numbered", `Peer Review #2 of "${kagome}"`, false],
        ["assessment", `eLife Assessment: ${kagome}`, false],
        ["report", `Peer Review Report For: ${kagome}`, false],
      ] as const)
        add(name, title, { collected });
      const gone = add("gone", "Diamond surface thrown away");
      db.prepare(
        "INSERT INTO library_trash(literature_id,deleted_at,deleted_by) VALUES(?,'2026-01-01T00:00:00.000Z','test')",
      ).run(gone.literature_id);
      passage(add("body", "Yttria ceramics"), "sintered with scandia here");
      passage(add("cited", "Yttria coatings"), "sintered with scandia", true);
      passage(add("apart", "Surface of a salt"), "ferrioxalate dissolves");
      add("oxalate", "Ferrioxalate");
      for (let i = 0; i < 40; i++) add(`filler ${i}`, `Surface note ${i}`);
      for (let i = 0; i < 10; i++) {
        add(`first ${i}`, `First-principles note ${i}`);
        add(`recon ${i}`, `Reconstruction note ${i}`);
      }
      const words = VOCABULARY.split(" ");
      let state = 7;
      const next = () => (state = (state * 48271) % 2147483647) / 2147483647;
      for (let i = 0; i < 400; i++) {
        const title = words
          .filter((_, rank) => next() < 0.6 / (rank + 1))
          .join(" ");
        const { literature_id: id } = add(`random ${i}`, title || "blank");
        random.push({ id, title });
      }
      finalizeSeededDb(db);
      db.exec(
        "UPDATE retrieval_generations SET source_revision=(SELECT revision FROM retrieval_source_revision)",
      );
    });
    query = await createQueryApplication(e.home);
  }, 60_000);
  afterAll(async () => {
    await query?.close();
    await e?.close();
  });

  it("puts papers with all words first, and a rare word missed behind a common one", async () => {
    const page = await find(
      "how does the diamond surface reconstruction from first principles",
    );
    expect(page.found.slice(0, 4)).toEqual([
      "full",
      "no-recon -reconstruction",
      "no-diamond -diamond",
      "candidate -first -principles",
    ]);
    expect(page.full_count).toBe(1);
    // "surface" is in most titles here and says next to nothing.
    expect(page.found.join()).not.toMatch(/only-common|filler/u);
  });

  it("leaves lists of the library itself at every word", async () => {
    const text = "diamond surface reconstruction first principles";
    const { items } = await query.query!.search({
      query: { text, collection_scope: "all", match_in: "all" },
      sort: "relevance",
    });
    expect(items.map((i) => names.get(i.literature.literature_id))).toEqual([
      "full",
    ]);
  });

  it("prefers words in the title to words in passing", async () => {
    expect((await find("tellurium nanowires")).found).toEqual([
      "in-title",
      "in-abstract",
    ]);
  });

  it("names words that are nowhere, and finds the rest", async () => {
    const page = await find("tellurium nanowires qwertyuiop");
    expect(page.absent).toEqual(["qwertyuiop"]);
    expect(page.full_count).toBe(0);
    expect(page.found).toEqual(["in-title", "in-abstract"]);
    expect((await find("qwertyuiop asdfghjkl")).total_count).toBe(0);
  });

  it("merges phrasings and tells which of them found a paper", async () => {
    const page = await find(["phosphorene", "---", "black phosphorus"]);
    expect(page.found).toEqual(["twice", "synonym"]);
    expect(page.papers.map((p) => p.phrasings)).toEqual([[0, 2], [0]]);
    expect(page.full_count).toBe(2);
  });

  it("keeps the other conditions", async () => {
    const text = "diamond surface reconstruction";
    const at = async (conditions: Partial<LibraryQuery>) =>
      (await find(text, conditions)).found.map((f) => f.split(" ")[0]);
    expect(await at({ collection_scope: "candidates" })).toEqual(["candidate"]);
    expect(await at({ collection_scope: "collected" })).not.toContain(
      "candidate",
    );
    expect(await at({})).not.toContain("gone");
    expect(await at({ publication_year_from: 2025 })).toEqual([]);
    const { found } = await find(text, { deleted: true, match_in: null });
    expect(found).toEqual(["gone -reconstruction"]);
  });

  it("adds what a passage holds to the title, but a reference only at the end", async () => {
    const page = await find("yttria scandia sintered");
    expect(page.found[0]).toBe("body");
    expect(page.papers[0]!.held).toHaveLength(2);
    expect(page.found.at(-1)).toMatch(/^cited/u);
    const inText = await find("yttria scandia", { match_in: "passage" });
    expect(inText.found).toEqual(["body", "cited"]);
    expect(inText.absent).toEqual(["yttria"]);
    expect(
      (await find("yttria scandia", { match_in: "result" })).found,
    ).toEqual([]);
  });

  it("knows what the bibliography adds to a passage before it ranks", async () => {
    // "surface" is too common to lead to a paper: it is looked for in those found.
    const page = await find("ferrioxalate surface");
    expect(page.found).toEqual(["apart", "oxalate -surface"]);
    expect(page.full_count).toBe(1);
  });

  it("goes on where a page ended, also after a restart", async () => {
    const all = (await find("oxide film cubic argon")).papers.length;
    expect(all).toBe(50);
    const whole: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 60; page++) {
      if (page === 3) {
        await query.close();
        query = await createQueryApplication(e.home);
      }
      const { papers, next_cursor, total_count } = await find(
        "oxide film cubic argon",
        {},
        { limit: 11, ...(cursor ? { cursor } : {}) },
      );
      whole.push(...papers.map((p) => p.item.literature.literature_id));
      if (!next_cursor) {
        expect(whole).toHaveLength(total_count);
        break;
      }
      cursor = next_cursor;
    }
    expect(new Set(whole).size).toBe(whole.length);
    await expect(find("oxide", {}, { cursor: "eA" })).rejects.toMatchObject({
      code: "literature-query",
    });
  });

  const SHOWN = ["kept", "no quotes", "not one", "paper"];
  it("leaves out candidates that are records of a peer review, and counts them", async () => {
    const all = await find("kagome magnets");
    expect(all.found).toHaveLength(10);
    expect(all.peer_reviews).toBeUndefined();
    for (const texts of [
      "kagome magnets",
      ["kagome magnets", "kagome lattice"],
    ]) {
      const page = await find(texts, {}, { leaveOutPeerReviews: true });
      expect([...page.found].sort()).toEqual(SHOWN);
      expect(page).toMatchObject({
        ...{ total_count: 4, full_count: 4, peer_reviews: 6 },
      });
    }
    expect(
      await find("tellurium", {}, { leaveOutPeerReviews: true }),
    ).toMatchObject({ total_count: 2, peer_reviews: 0 });
  });

  it("leaves them out of every page, also after a restart", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 4; page++) {
      if (page === 2) {
        await query.close();
        query = await createQueryApplication(e.home);
      }
      const { found, next_cursor, total_count } = await find(
        ["kagome magnets", "lattice"],
        {},
        {
          ...{ limit: 1, leaveOutPeerReviews: true },
          ...(cursor ? { cursor } : {}),
        },
      );
      expect(total_count).toBe(4);
      seen.push(...found);
      cursor = next_cursor ?? undefined;
    }
    expect(cursor).toBeUndefined();
    expect(seen.map((name) => name.split(" -")[0]).sort()).toEqual(SHOWN);
  });

  it.each(["bibliography", "all"] as const)(
    "leaves them out of a list in any order too, looking in %s",
    async (match_in) => {
      const list = async (
        sort: string,
        leaveOut: boolean,
        cursor?: string | null,
      ) =>
        query.query!.search(
          {
            query: { text: "kagome", collection_scope: "all", match_in },
            ...{ sort, limit: 3 },
            ...(cursor ? { cursor } : {}),
          },
          undefined,
          "browse",
          leaveOut,
        );
      const named = ({ items }: Awaited<ReturnType<typeof list>>) =>
        items.map((i) => names.get(i.literature.literature_id));
      for (const sort of ["relevance", "title-asc"]) {
        const page = await list(sort, true);
        expect(page).toMatchObject({ total_count: 4, peer_reviews: 6 });
        const next = await list(sort, true, page.next_cursor);
        expect([...named(page), ...named(next)].sort()).toEqual(SHOWN);
        // The library's own lists stay as they are.
        const own = await list(sort, false);
        expect(own.total_count).toBe(10);
        expect(own).not.toHaveProperty("peer_reviews");
      }
    },
  );

  const direct = (
    texts: string | readonly string[],
    cache = new LibraryRelevanceCache(),
    rest: Partial<LibraryPageQuery> = {},
  ) =>
    catalog((db) => {
      const phrasings = phrasingsOf([texts].flat());
      const text = phrasings[0]!.text;
      new StoredLibraryState(db, {
        max_tags: 6,
        archive_profile: "vlm-engine",
      });
      const { query: parsed } = parseLibrarySearchRequest({
        query: {
          ...{ text, collection_scope: "all" },
          match_in: rest.judged ? "all" : "bibliography",
        },
      });
      return libraryPageIds(
        db,
        {
          query: parsed,
          ...{ ftsQuery: ftsMatchQuery(text), sort: "relevance", after: null },
          ...{ limit: 1_000, rankingKey: "key" },
          phrasings: phrasings.map(({ phrasing }) => phrasing),
          ...rest,
        },
        cache,
      );
    });
  const window = (limit: number) => new LibraryRelevanceCache(limit);
  it("finds what comparing every title would, though it reads the rare words only", () => {
    const papers = catalog((db) =>
      Number(
        db.prepare("SELECT count(*) AS n FROM literature_search_fts").get()!.n,
      ),
    );
    const holds = (title: string, word: string) =>
      title.split(" ").includes(word);
    for (const text of [
      "oxide argon",
      "oxide film cubic argon",
      "film growth energy",
      "oxide film growth energy layer phase laser cubic argon",
    ]) {
      const words = text.split(" ");
      const weight = words.map((word) =>
        Math.log(
          1 + papers / random.filter((r) => holds(r.title, word)).length,
        ),
      );
      const total = weight.reduce((a, b) => a + b);
      const expected = random.filter(
        ({ title }) =>
          words.reduce(
            (sum, word, i) => sum + (holds(title, word) ? weight[i]! : 0),
            0,
          ) /
            total >=
          0.3,
      );
      const { rows, partial } = direct(text);
      expect(rows.map((r) => r.literature_id).sort(), text).toEqual(
        expected.map((r) => r.id).sort(),
      );
      const full = expected.filter((r) =>
        words.every((w) => holds(r.title, w)),
      );
      expect(partial!.full_count, text).toBe(full.length);
      expect(
        rows
          .slice(0, full.length)
          .map((r) => r.literature_id)
          .sort(),
        text,
      ).toEqual(full.map((r) => r.id).sort());
    }
  });

  it("says so when even the rarest word is too common to read, and keeps what has all", () => {
    const { rows, partial } = direct("oxide film", window(5));
    expect(partial!.incomplete).toBe(true);
    expect(partial!.full_count).toBeGreaterThan(0);
    expect(rows.length).toBeGreaterThanOrEqual(5);
    expect(direct("oxide film").partial!.incomplete).toBeUndefined();
  });

  it("says so too when fewer words lead to papers than should", () => {
    const text = "oxide film cubic argon";
    expect(direct(text).partial!.incomplete).toBeUndefined();
    expect(direct(text, window(40)).partial!.incomplete).toBe(true);
  });

  it("reads no more for several phrasings than for one", () => {
    const incomplete = (texts: readonly string[]) =>
      direct(texts, window(45)).partial!.incomplete;
    expect(incomplete(["cubic"])).toBeUndefined();
    expect(incomplete(["argon"])).toBeUndefined();
    expect(incomplete(["cubic", "argon"])).toBe(true);
  });

  it("keeps of a ranking what its pages show, also when references were judged", () => {
    const cache = new LibraryRelevanceCache();
    const kept = (id: string | undefined) =>
      Object.keys(cache.get(id!, "key")!.partial!).sort();
    const listed = [
      ...["absent", "flags", "full_count", "incomplete"],
      ...["peer_reviews", "rows"],
    ];
    expect(kept(direct("oxide film", cache).ranking_id)).toEqual(listed);
    const judge = (papers: readonly PassageOnlyPaper[], id?: string) =>
      direct("yttria scandia", cache, {
        judged: {
          papers: papers.map(({ literature_id, passages }) => ({
            ...{ literature_id, references_only: false },
            in_references: passages,
          })),
          ranking_id: id ?? null,
        },
      });
    const asked = judge([]);
    expect(asked.unjudged).toHaveLength(2);
    const judged = judge(asked.unjudged!, asked.ranking_id);
    expect(judged.rows).toHaveLength(2);
    expect(kept(judged.ranking_id)).toEqual(listed);
    expect(kept(asked.ranking_id)).toEqual(listed);
  });
});
