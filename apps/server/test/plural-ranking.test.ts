import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  parseLibrarySearchRequest,
  parseUnifiedSearchRequest,
  type UnifiedSearchKind,
} from "@sciretriever/contracts";
import { ftsMatchQuery } from "../src/literature/query.js";
import { initializeCurrentCatalog } from "../src/storage/sqlite/catalog-layout.js";
import { libraryPageIds } from "../src/storage/sqlite/library-page.js";
import { evenWays } from "../src/storage/sqlite/library-search-rank.js";
import { StoredLibraryState } from "../src/storage/sqlite/library-state.js";
import { executeUnifiedSearchPlan } from "../src/storage/sqlite/unified-search-engine.js";
import { drainPendingDocFts } from "./unified-search-fixture.js";

const FTS = "literature_search_fts";
const PAPERS = 1_200;
const TITLED = 8;
const DAY = "2026-01-01T00:00:00.000Z";
const id = (n: number, kind = "8000") =>
  `00000000-0000-4000-${kind}-${String(n).padStart(12, "0")}`;
const HASH = "a".repeat(64);
const filler = (n: number, words: number) =>
  Array.from({ length: words }, (_, i) => `f${(n * 7 + i * 13) % 900}`);
/**
 * "water" is in about 30% of the texts and "waters" in 2%, in half of them
 * beside "water"; the last papers have "Water" in the title, all alike long.
 */
const words = (n: number): readonly string[] =>
  n > PAPERS - TITLED
    ? ["water", "water"]
    : n % 100 === 1
      ? ["waters", "water"]
      : n % 100 === 2
        ? ["waters"]
        : n % 10 > 6
          ? ["water"]
          : [];

describe("a rare way of writing a word does not come first", () => {
  const db = new DatabaseSync(":memory:");
  const titled = Array.from({ length: TITLED }, (_, i) => id(PAPERS - i));
  const folder = { id: id(1, "9000"), include_descendants: true };
  const page = (text: string, scope: object, more: object = {}) =>
    libraryPageIds(db, {
      query: parseLibrarySearchRequest({ query: { text, ...scope } }).query,
      ftsQuery: ftsMatchQuery(text),
      ...{ sort: "relevance", after: null, limit: 1_000, rankingKey: text },
      ...more,
    });
  const unified = (kind: UnifiedSearchKind, text: string, scope?: object) =>
    executeUnifiedSearchPlan(db, {
      request: parseUnifiedSearchRequest({
        ...{ query: text, kinds: [kind] },
        ...(scope ? { scope } : {}),
      }),
      ftsQuery: ftsMatchQuery(text),
      resultFtsQuery: "",
      terms: [],
      windowBeforeRowid: null,
    }).ranked.map((ref) => ref.literature_id);

  beforeAll(() => {
    initializeCurrentCatalog(db);
    new StoredLibraryState(db, { max_tags: 6, archive_profile: "vlm-engine" });
    db.function("sr_query_continue", () => 1);
    db.function("sr_normalize", (v) => (v === null ? null : String(v)));
    db.exec("PRAGMA foreign_keys=OFF; BEGIN");
    const insert = (table: string, columns: string) => {
      const names = columns.split(",");
      const statement = db.prepare(
        `INSERT INTO ${table}(${columns}) VALUES(${names.map(() => "?")})`,
      );
      return (...values: (string | number)[]) =>
        Number(statement.run(...values).lastInsertRowid);
    };
    insert(
      "folders",
      "folder_id,name,position,created_at,updated_at",
    )(...([folder.id, "water", 0, DAY, DAY] as const));
    insert(
      "retrieval_generations",
      "generation_id,index_schema_version,unit_rule,source_revision,status,entry_count,fts_count,source_count,content_sha256,posting_sha256,created_at",
    )("g", 1, "markdown-context-v1", 1e9, "ready", 0, 0, 0, HASH, HASH, DAY);
    insert("retrieval_active_generation", "singleton,generation_id")(1, "g");
    const meta = insert(
        "meta_literatures",
        "meta_literature_id,representative_literature_id",
      ),
      literature = insert(
        "literatures",
        "literature_id,meta_literature_id,version_role",
      ),
      metadata = insert(
        "literature_metadata",
        "literature_id,metadata_revision,metadata_sha256,title,publication_year",
      ),
      text = insert(FTS, "rowid,literature_id,title,abstract"),
      collected = insert("library_collected", "literature_id,intake_at"),
      member = insert(
        "folder_members",
        "folder_id,literature_id,added_at,actor",
      ),
      entry = insert(
        "retrieval_entries",
        "generation_id,kind,literature_id,meta_literature_id,metadata_revision,metadata_sha256,document_version_id,representation_sha256,source_asset_id,source_asset_sha256,unit_start_utf8,unit_end_utf8,unit_sha256,section_id,unit_ordinal,is_default",
      ),
      passage = insert("retrieval_fts", "rowid,title,body");
    for (let n = 1; n <= PAPERS; n++) {
      const at = id(n),
        has = words(n),
        inTitle = n > PAPERS - TITLED,
        title = [...(inTitle ? ["water"] : []), ...filler(n, 8)]
          .slice(0, 8)
          .join(" ");
      meta(at, at);
      literature(at, at, "published");
      metadata(at, 1, HASH, title, 2020);
      const rest = inTitle ? has.slice(1) : has;
      text(
        ...([n, at, title] as const),
        [...rest, ...filler(n, 100 - rest.length)].join(" "),
      );
      collected(at, DAY);
      if (has.length || n % 5 === 0) member(folder.id, at, DAY, "user");
      passage(
        entry(
          ...(["g", "document", at, at, 1, HASH, at, HASH, at, HASH] as const),
          ...([0, 900, HASH, "s-1", 0, 1] as const),
        ),
        "results",
        [...has, ...filler(n, 100 - has.length)].join(" "),
      );
    }
    db.exec("COMMIT");
    drainPendingDocFts(db);
  });
  afterAll(() => db.close());

  it.each(["water", "waters"])("in no list: %s", (text) => {
    const first = (ids: readonly (string | null | undefined)[]) =>
      ids.slice(0, TITLED).map(String).sort();
    const expected = [...titled].sort();
    const few = [...titled, ...Array.from({ length: 40 }, (_, i) => id(i + 1))];
    const literature = { literature_ids: few };
    for (const [name, ids] of Object.entries({
      ...Object.fromEntries(
        (
          [
            ["all papers, from the hits", { collection_scope: "all" }],
            ["a folder, from its members", { folder }],
            ["full texts", { collection_scope: "all", match_in: "passage" }],
            ["everywhere", { collection_scope: "all", match_in: "all" }],
          ] as const
        ).map(([at, scope]) => [
          at,
          page(text, scope).rows.map((row) => String(row.literature_id)),
        ]),
      ),
      "a selection": page(
        text,
        { collection_scope: "all" },
        { fullRelevance: true },
      ).rows.map((row) => String(row.literature_id)),
      "unified bibliographies": unified("bibliography", text),
      "unified passages": unified("passage", text),
      "a few papers": unified("bibliography", text, literature),
    }))
      expect(first(ids), name).toEqual(expected);
  });

  it("scores the same from the hits and from the members", () => {
    for (const text of ["water", "water f1", "f13"]) {
      const scores = (scope: object) =>
        new Map(
          page(text, scope).rows.map((row) => [
            row.literature_id,
            Number(row.relevance),
          ]),
        );
      const hits = scores({ collection_scope: "all" });
      const members = scores({ folder });
      expect(members.size).toBeGreaterThan(0);
      for (const [paper, score] of members)
        expect(hits.get(paper)).toBeCloseTo(score, 12);
    }
  });

  it("asks the index for the very same papers", () => {
    const found = (match: string) =>
      db
        .prepare(`SELECT rowid FROM ${FTS} WHERE ${FTS} MATCH ? ORDER BY rowid`)
        .all(match);
    for (const text of ["water", "waters f1", "f13", "H2 water CO2"]) {
      const match = ftsMatchQuery(text);
      expect(found(evenWays(db, FTS, match).match)).toEqual(found(match));
    }
  });

  it("leaves the notations of a formula to bm25()", () => {
    // The very query of the builds that did not know the plural.
    const co2 =
      '("co2" OR "co₂" OR "co sub 2" OR "co 2" OR "co²" OR "co sup 2")';
    const power = '("3" OR "10 ³" OR "10 sup 3")';
    const before = `${co2} AND "reduction" AND "10" AND ${power}`;
    expect(ftsMatchQuery("CO2 reduction 10-3")).toBe(
      before.replace('"reduction"', '("reduction" OR "reductions")'),
    );
    const untouched = { match: before, join: "", less: "" };
    expect(evenWays(db, FTS, before)).toEqual(untouched);
    // Beside a word with a plural the formula stays as it is, too.
    const { match, join } = evenWays(db, FTS, ftsMatchQuery("CO2 water"));
    expect(match).toBe(`${co2} AND ("water" OR ("waters" NOT ("water")))`);
    expect(join).not.toContain('"co');
    // One way of writing: bm25() as it is.
    expect(evenWays(db, FTS, '"f1" AND "f2"')).toEqual({
      ...{ match: '"f1" AND "f2"', join: "", less: "" },
    });
  });
});
