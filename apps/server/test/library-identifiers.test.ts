import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  parseLibrarySearchRequest,
  type Identifier,
  type LibrarySort,
} from "@sciretriever/contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeCurrentCatalog } from "../src/storage/sqlite/catalog-layout.js";
import {
  libraryCounts,
  libraryPageIds,
} from "../src/storage/sqlite/library-page.js";
import { StoredLibraryState } from "../src/storage/sqlite/library-state.js";

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const doi = (value: string): Identifier => ({ namespace: "doi", value });
/** A paper by its number: its identifiers; the last is only a candidate. */
const PAPERS: readonly (readonly Identifier[])[] = [
  [doi("10.5555/one"), { namespace: "pmid", value: "31234567" }],
  [doi("10.5555/shared"), { namespace: "arxiv", value: "2401.01234" }],
  [doi("10.5555/shared")],
  // The same value under another name is another identifier.
  [{ namespace: "pmid", value: "2401" }],
  [{ namespace: "pmcid", value: "2401" }],
  [],
  [doi("10.5555/candidate")],
];

describe("the library's papers by identifier (technical 06)", () => {
  let db: DatabaseSync;
  beforeAll(() => {
    db = new DatabaseSync(":memory:");
    initializeCurrentCatalog(db);
    new StoredLibraryState(db, { max_tags: 6, archive_profile: "vlm-engine" });
    db.function("sr_query_continue", () => 1);
    db.function("sr_normalize", { deterministic: true }, (v) =>
      typeof v === "string" ? v.toLowerCase() : "",
    );
    const run = (sql: string, ...values: SQLInputValue[]) =>
      db.prepare(sql).run(...values);
    db.exec("BEGIN");
    for (const [at, identifiers] of PAPERS.entries()) {
      const paper = id(at + 1),
        day = `2026-09-0${at + 1}T00:00:00.000Z`;
      run("INSERT INTO meta_literatures VALUES(?,?)", paper, paper);
      run("INSERT INTO literatures VALUES(?,?,'published')", paper, paper);
      run(
        "INSERT INTO literature_metadata(literature_id,metadata_revision,metadata_sha256,title) VALUES(?,1,?,?)",
        paper,
        "a".repeat(64),
        `Paper ${at + 1}`,
      );
      for (const [ordinal, { namespace, value }] of identifiers.entries())
        run(
          "INSERT INTO literature_metadata_identifiers(literature_id,ordinal,namespace,value) VALUES(?,?,?,?)",
          paper,
          ordinal,
          namespace,
          value,
        );
      if (at === PAPERS.length - 1) continue;
      run(
        "INSERT INTO library_collected(literature_id,intake_at) VALUES(?,?)",
        paper,
        day,
      );
      run(
        "INSERT OR REPLACE INTO library_collection_times(literature_id,collected_at) VALUES(?,?)",
        paper,
        day,
      );
    }
    db.exec("COMMIT");
  });
  afterAll(() => db.close());

  const query = (
    identifiers: readonly Identifier[],
    scope: Record<string, unknown> = { collection_scope: "collected" },
  ) => parseLibrarySearchRequest({ query: { ...scope, identifiers } }).query;
  const page = (
    identifiers: readonly Identifier[],
    sort: LibrarySort = "title-asc",
    scope?: Record<string, unknown>,
  ) =>
    libraryPageIds(db, {
      query: query(identifiers, scope),
      ftsQuery: null,
      sort,
      after: null,
      limit: 50,
    });
  /** The condition as it was: every paper compared with every identifier. */
  const compared = (identifiers: readonly Identifier[]) =>
    db
      .prepare(
        "SELECT l.literature_id FROM library_collected l WHERE EXISTS(SELECT 1 FROM literature_metadata_identifiers i JOIN json_each(?) wanted ON i.namespace=json_extract(wanted.value,'$.namespace') AND i.value=json_extract(wanted.value,'$.value') WHERE i.literature_id=l.literature_id) ORDER BY l.literature_id",
      )
      .all(JSON.stringify(query(identifiers).identifiers))
      .map((row) => row.literature_id);

  it.each<[string, readonly Identifier[], readonly number[]]>([
    ["none that match", [doi("10.5555/none")], []],
    ["one", [doi("10.5555/one")], [1]],
    [
      "two of one paper",
      [doi("10.5555/one"), { namespace: "pmid", value: "31234567" }],
      [1],
    ],
    ["one named twice", [doi("10.5555/one"), doi("10.5555/one")], [1]],
    ["one two papers have", [doi("10.5555/shared")], [2, 3]],
    ["a DOI in capitals", [doi("https://doi.org/10.5555/ONE")], [1]],
    ["a number of one kind", [{ namespace: "pmid", value: "2401" }], [4]],
    [
      "several papers' and none's",
      [
        doi("10.5555/none"),
        { namespace: "arxiv", value: "arXiv:2401.01234v2" },
        doi("10.5555/one"),
      ],
      [1, 2],
    ],
    ["a candidate's, in the library", [doi("10.5555/candidate")], []],
  ])("finds the same papers as before: %s", (_, identifiers, papers) => {
    const wanted = papers.map(id);
    expect(compared(identifiers)).toEqual(wanted);
    for (const sort of ["title-asc", "added-desc", "intake-desc"] as const) {
      const found = page(identifiers, sort);
      expect(found.rows.map((row) => row.literature_id).sort()).toEqual(wanted);
      expect(found.total_count).toBe(wanted.length);
    }
    expect(libraryCounts(db, query(identifiers), null).total).toBe(
      wanted.length,
    );
  });

  it("finds a candidate's where candidates are searched too", () => {
    expect(
      page([doi("10.5555/candidate")], "title-asc", {}).rows.map(
        (row) => row.literature_id,
      ),
    ).toEqual([id(7)]);
  });

  it("starts from the identifiers' own index, in the page and in every count", () => {
    const identifiers = [doi("10.5555/one"), doi("10.5555/none")];
    /** What SQLite reads, step by step, for each statement with them. */
    const plans = (read: () => unknown) => {
      const prepare = vi.spyOn(db, "prepare");
      read();
      const statements = [...new Set(prepare.mock.calls.map(([sql]) => sql))];
      prepare.mockRestore();
      return statements
        .filter((sql) => sql.includes("literature_metadata_identifiers"))
        .map((sql) =>
          db
            .prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .all()
            .map((row) => String(row.detail)),
        );
    };
    const byTitle = plans(() => page(identifiers)),
      counts = plans(() => libraryCounts(db, query(identifiers), null)),
      newest = plans(() => page(identifiers, "added-desc"));
    // A total and the rows; the counts.
    expect([byTitle.length, counts.length, newest.length]).toEqual([2, 1, 2]);
    for (const plan of [...byTitle, ...counts, ...newest])
      expect(plan).toContain(
        "SEARCH i USING COVERING INDEX literature_metadata_identifier_lookup (namespace=? AND value=?)",
      );
    // Only the papers found are read. Newest first still walks the library.
    for (const plan of [...byTitle, ...counts])
      expect(
        plan.filter((step) => /^SCAN (?:l|m|lc|ct)\b/u.test(step)),
      ).toEqual([]);
  });
});
