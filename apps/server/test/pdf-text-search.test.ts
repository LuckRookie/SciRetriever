import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseLiterature, type LibraryQuery } from "@sciretriever/contracts";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { createQueryApplication } from "../src/bootstrap/application.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import {
  PDF_TEXT_MAX_PAGES,
  PdfTextError,
  type PdfText,
  type PdfTextReader,
  type PdfTextRequest,
} from "../src/proofread/pdf-text.js";
import { queryWords } from "../src/literature/query-words.js";
import { PdfPageReader } from "../src/retrieval/pdf-pages.js";
import type { PageMatch } from "../src/storage/sqlite/search-evidence.js";
import { divideReferences } from "../src/retrieval/pdf-references.js";
import { PdfTextFill } from "../src/retrieval/pdf-text-fill.js";
import {
  entriesOfFile,
  entryOf,
  fileOf,
  partOf,
  PDF_TEXT_RULE,
} from "../src/storage/sqlite/pdf-text-schema.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";
import { archiveFixture, syntheticTextPagesPdf } from "./archive-fixture.js";
import {
  withdrawalFixture,
  withdrawalRecord,
} from "./intake-withdrawal-fixture.js";

/** Lines of one text block of a synthetic page. */
const lines = (...text: string[]) => text.join(") Tj 0 -14 Td (");
const REFERENCES = lines(
  "References",
  "1. A. Smith, Tungsten carbide coatings, J. Test 12 \\(2001\\) 34.",
  "2. B. Jones, Hafnium diboride plates, J. Test 13 \\(2004\\) 56.",
  "3. C. Brown, Zirconium nitride films, J. Test 14 \\(2009\\) 78.",
);

describe("the reference list of a PDF's own text", () => {
  const parts = (text: string, inside = false) =>
    divideReferences(text, inside).stretches.map(
      ({ start, end, references }) => [
        references ? "list" : "body",
        text.slice(start, end).trim().split("\n")[0],
      ],
    );
  const LIST = "1. A, J. B 1, 2 (1999).\n2. C, J. D 3, 4 (2004).";

  it("begins at its heading and ends where the methods follow", () => {
    expect(
      parts(
        `The end.\n■ REFERENCES\n${LIST}\nMethods\nSamples were ground.\nReferences\n${LIST}`,
      ),
    ).toEqual([
      ["body", "The end."],
      ["list", "■ REFERENCES"],
      ["body", "Methods"],
      ["list", "References"],
    ]);
    expect(parts(`结论。\n参考文献\n${LIST}\n附录 A\n数据`)).toEqual([
      ["body", "结论。"],
      ["list", "参考文献"],
      ["body", "附录 A"],
    ]);
  });

  it("is not begun by a contents line or the word in a sentence", () => {
    const contents = `Introduction\nReferences\n${"Some prose without any year in it. ".repeat(30)}`;
    expect(parts(contents)).toEqual([["body", "Introduction"]]);
    expect(parts(`See the references\nin ${LIST}`)).toHaveLength(1);
  });

  it("goes on over pages for as long as there are references", () => {
    expect(parts(LIST, true)).toEqual([["list", "1. A, J. B 1, 2 (1999)."]]);
    const prose = "A new chapter tells of other things. ".repeat(40);
    expect(divideReferences(prose, true).inside).toBe(false);
  });
});

it("tells the PDF, the page and the part from an entry's rowid", () => {
  const part = { page: 640, inside: true, references: false };
  const entry = Number(entryOf(12_345_678, part));
  expect(Number.isSafeInteger(entry)).toBe(true);
  expect([fileOf(entry), partOf(entry)]).toEqual([12_345_678, part]);
  const [first, last] = entriesOfFile(12_345_678);
  expect(first <= BigInt(entry) && BigInt(entry) <= last).toBe(true);
  expect(entriesOfFile(12_345_679)[0]).toBe(last + 1n);
});

describe("finding PDFs that are not parsed by their own text", () => {
  let e: Awaited<ReturnType<typeof archiveFixture>>,
    query: Awaited<ReturnType<typeof createQueryApplication>>;
  const id = {} as Record<
    "nickel" | "cited" | "scan" | "pool" | "late",
    string
  >;
  const catalog = <T>(use: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(join(e.home, "catalog.sqlite"));
    try {
      return use(db);
    } finally {
      db.close();
    }
  };
  const texts = () =>
    catalog((db) =>
      Object.fromEntries(
        db
          .prepare(
            "SELECT la.literature_id AS id,t.outcome,t.page_count FROM pdf_texts t JOIN literature_assets la USING(asset_id)",
          )
          .all()
          .map((row) => [row.id, [row.outcome, row.page_count]]),
      ),
    );
  const count = (table: string) =>
    catalog((db) =>
      Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n),
    );
  const find = async (
    text: string,
    conditions: Partial<LibraryQuery> = { match_in: "passage" },
  ) => {
    const page = await query.query!.search({
      query: { text, ...conditions },
      sort: "relevance",
      limit: 20,
    });
    expect(page.total_count).toBe(page.items.length);
    return page.items.map((item) => String(item.literature.literature_id));
  };
  const evidence = (text: string, ...ids: string[]) =>
    query.unifiedSearch!.evidence.search({ query: text, literature_ids: ids });
  const add = async (n: number, pdf: readonly string[], collect = true) => {
    const paper = parseLiterature({
      ...FIXTURE_LITERATURE,
      literature_id: randomUUID(),
      meta_literature_id: randomUUID(),
      metadata: {
        ...FIXTURE_LITERATURE.metadata,
        title: `Untold paper ${n}`,
        abstract: null,
        identifiers: [{ namespace: "doi", value: `10.1000/own.${n}` }],
      },
    });
    await e.app.database.putLiterature(paper);
    const { literature_id } = paper;
    await e.app.maintenance!.ingestPdf({
      literature_id,
      bytes: syntheticTextPagesPdf(pdf),
    });
    // A PDF brings its paper into the library.
    if (!collect)
      await executeMaintenance(e.app, "library-uncollect", {
        selector: { kind: "literatures", literature_ids: [literature_id] },
      });
    return String(literature_id);
  };

  beforeAll(async () => {
    e = await archiveFixture({ offline: true });
    id.nickel = await add(1, [
      "Introduction to nickel.",
      lines(
        "The deposited nickel grains were recon-",
        "structed at 420 C in dry argon.",
      ),
      lines("Only one crucible cracked.", REFERENCES),
    ]);
    id.cited = await add(2, [
      "Boron is the subject here.",
      REFERENCES.replace("Tungsten", "Nickel"),
    ]);
    id.scan = await add(3, [""]);
    id.pool = await add(4, ["Nickel grains in the pool."], false);
    query = await createQueryApplication(e.home);
  }, 120_000);
  afterAll(async () => {
    await query?.close();
    await e?.close();
  });

  it("says how many are still to be read, then reads them all", async () => {
    expect(await find("nickel grains")).toEqual([]);
    const library = { collection_scope: "collected" as const };
    expect(await query.query!.unreadPdfs(library)).toMatchObject({
      unreadable: 0,
    });
    const { waiting } = await query.query!.unreadPdfs({
      identifiers: [{ namespace: "doi", value: "10.1000/own.1" }],
    });
    expect(waiting).toBe(1);
    await e.app.pdfTextFill.run();
    expect(count("pdf_text_pending")).toBe(0);
    expect(texts()).toMatchObject({
      [id.nickel]: ["read", 3],
      [id.cited]: ["read", 2],
      [id.scan]: ["empty", 1],
    });
    expect(await query.query!.unreadPdfs(library)).toEqual({
      waiting: 0,
      unreadable: 1,
    });
  });

  it("finds a paper by the words of one page, in every place that covers passages", async () => {
    expect(new Set(await find("nickel grains"))).toEqual(
      new Set([id.nickel, id.pool]),
    );
    expect(await find("nickel argon", { match_in: "all" })).toEqual([
      id.nickel,
    ]);
    // Words of two pages, and of the text and the list on one page.
    expect(await find("introduction argon")).toEqual([]);
    expect(await find("crucible hafnium")).toEqual([]);
    // A word broken over two lines, whole and in its parts.
    expect(await find("reconstructed argon")).toEqual([id.nickel]);
    expect(await find("recon structed")).toEqual([id.nickel]);
    expect(await find("nickel argon", { match_in: "bibliography" })).toEqual(
      [],
    );
    expect(
      await find("nickel grains", {
        match_in: "passage",
        collection_scope: "collected",
      }),
    ).toEqual([id.nickel]);
    // For \`check_quote\`: the library's pages alone.
    expect(await query.unifiedSearch!.pdfPages("nickel grains", 5)).toEqual([
      expect.objectContaining({ literature_id: id.nickel, page: 2 }),
    ]);
    const counts = await query.query!.counts({
      text: "nickel grains",
      match_in: "passage",
    });
    expect(counts.total).toBe(2);
    expect(counts.match_in_counts).toMatchObject({
      all: { total_count: 2 },
      bibliography: { total_count: 0 },
      passage: { total_count: 2 },
    });
  });

  it("puts papers that match only in their references last", async () => {
    const found = await find("nickel");
    expect(found).toHaveLength(3);
    expect(found.at(-1)).toBe(id.cited);
    const { papers } = await query.query!.searchPartly({
      query: { match_in: "all" },
      texts: ["nickel tungsten carbide coatings"],
      limit: 10,
    });
    expect(papers.map((p) => p.item.literature.literature_id)).toContain(
      id.cited,
    );
  });

  it("finds a paper by some of the words and quotes the page that has them", async () => {
    const page = await query.query!.searchPartly({
      query: { match_in: "all" },
      texts: ["deposited nickel grains in humid argon"],
      limit: 10,
    });
    const [first] = page.papers;
    expect(first!.item.literature.literature_id).toBe(id.nickel);
    expect(page.absent).toEqual(["humid"]);
    expect(first!.held).toHaveLength(4);
  });

  it("quotes the page as it is printed and says where it stands", async () => {
    const { items, gaps } = await evidence("grains argon", id.nickel, id.cited);
    expect(gaps).toEqual([]);
    expect(items[1]!.passages).toEqual({
      ...{ total: 0, references: 0, truncated: false },
      best: null,
    });
    const best = items[0]!.passages!.best!;
    expect(best).toMatchObject({
      snippet:
        "The deposited nickel grains were recon- structed at 420 C in dry argon.",
      ...{ page: 2, document_version_id: null, section_title: null },
    });
    expect(best).not.toHaveProperty("text_level");
    expect(
      best.matches.map(([start, end]) => best.snippet.slice(start, end)),
    ).toEqual(["grains", "argon"]);
    // The range is of the page's own text, as `read` gives it.
    const asset = {
      asset_id: best.asset_id,
      sha256: (best as { asset_sha256: string }).asset_sha256,
    };
    const { pages } = await query.pdfText!.read(asset, { from: 2, to: 2 });
    expect(pages[0]!.blocks.join("")).toContain("dry argon");
    const listed = await query.unifiedSearch!.evidence.passages.search({
      ...{ query: "hafnium", literature_id: id.nickel },
      group: "references",
    });
    expect(listed.counts).toMatchObject({ total: 1, references: 1 });
    expect(listed.items).toMatchObject([{ page: 3, in_references: true }]);
    expect(listed.items[0]!.snippet).toContain("Hafnium diboride plates");
    // Of several pages only those named, whatever is between them.
    const some = await query.pdfText!.read(asset, {
      ...{ from: 1, to: 3, only: [1, 3] },
    });
    expect(some.pages.map(({ page }) => page)).toEqual([1, 3]);
  });

  it("queues a new PDF by itself, also one an older version attaches", async () => {
    id.late = await add(5, ["Osmium wires were drawn thin."]);
    expect(count("pdf_text_pending")).toBe(1);
    await e.app.pdfTextFill.run();
    expect(await find("osmium wires")).toEqual([id.late]);
    catalog((db) => {
      db.exec("PRAGMA foreign_keys=ON");
      db.prepare(
        "INSERT INTO literature_assets(literature_asset_id,literature_id,asset_id,role,provenance_id,source_url) SELECT 'again',?,asset_id,'supplementary-pdf',provenance_id,NULL FROM literature_assets WHERE literature_id=?",
      ).run(id.pool, id.late);
    });
    // The text is there already: two papers now have it.
    expect(new Set(await find("osmium wires"))).toEqual(
      new Set([id.late, id.pool]),
    );
    const { items } = await evidence("osmium", id.pool);
    expect(items[0]!.passages!.best).toMatchObject({ supplementary: true });
    const before = count("pdf_text_fts");
    await e.app.pdfTextFill.run();
    expect(count("pdf_text_pending")).toBe(0);
    catalog((db) =>
      db.exec(
        "DELETE FROM literature_assets WHERE literature_asset_id='again'",
      ),
    );
    expect(await find("osmium wires")).toEqual([id.late]);
    await e.app.pdfTextFill.run();
    expect(count("pdf_text_fts")).toBe(before);
  });

  it("gives way to a parsed text at once, and comes back when that is gone", async () => {
    const own = String(e.id);
    const [word] = catalog((db) =>
      db
        .prepare(
          "SELECT f.text FROM pdf_text_fts f JOIN pdf_texts t ON t.file_id=f.rowid>>20 JOIN literature_assets la USING(asset_id) WHERE la.literature_id=?",
        )
        .all(own)
        .flatMap((row) => String(row.text).split(" ")),
    );
    expect(await find(word!)).toContain(own);
    await e.submit("own-text");
    const unmatched = () =>
      catalog((db) => {
        db.function("sr_query_continue", () => 1);
        return db
          .prepare(
            "SELECT count(*) AS n FROM pdf_texts t JOIN literature_assets la USING(asset_id) WHERE la.literature_id=?",
          )
          .get(own)!.n;
      });
    const [item] = (await evidence(word!, own)).items;
    expect(item!.passages?.best?.document_version_id).not.toBeNull();
    await e.app.pdfTextFill.run();
    expect(unmatched()).toBe(0);
    catalog((db) => db.exec("DELETE FROM document_defaults"));
    await e.app.pdfTextFill.run();
    expect(unmatched()).toBe(1);
    expect(await find(word!)).toContain(own);
  });
});

it("opens a PDF once for all its pages that are quoted, and keeps them", async () => {
  const asked: PdfTextRequest[] = [];
  const reader = new PdfPageReader({
    read: async (_: unknown, request: PdfTextRequest) => {
      asked.push(request);
      // As when the pages are so full that one call reads two of them.
      const pages = request.only!.slice(0, 2).map((page) => ({
        page,
        blocks: [`Page ${page} tells of gallium at some length.\n`],
        cut: false,
      }));
      return { page_count: 9, pages, bookmarks: [], locked: false };
    },
  } as Pick<PdfTextReader, "read">);
  const match = (asset_id: string, page: number) =>
    ({
      ...{ asset_id, page, asset_sha256: "a".repeat(64) },
      ...{ inside: false, references: false, supplementary: false },
    }) as PageMatch;
  const matches = [
    ...[match("a", 7), match("b", 1), match("a", 2)],
    ...[match("a", 5), match("a", 2)],
  ];
  const words = queryWords("gallium");
  for (let n = 0; n < 2; n++) {
    reader.load(matches);
    const quoted = await Promise.all(
      matches.map((m) => reader.quote(m, words)),
    );
    expect(quoted.map(({ passage }) => passage.snippet.slice(0, 6))).toEqual(
      matches.map(({ page }) => `Page ${page}`),
    );
  }
  expect(asked.map(({ from, to, only }) => [from, to, only])).toEqual([
    [2, 7, [2, 5, 7]],
    [1, 1, [1]],
    [7, 7, [7]],
  ]);
});

describe("reading PDFs in the background", () => {
  let e: Awaited<ReturnType<typeof archiveFixture>>;
  let read: (request: PdfTextRequest, asset: string) => PdfText;
  const asked: string[] = [];
  const db = <T>(use: (db: DatabaseSync) => T): T => {
    const open = new DatabaseSync(join(e.home, "catalog.sqlite"));
    try {
      return use(open);
    } finally {
      open.close();
    }
  };
  const row = (sql: string) => db((open) => open.prepare(sql).get());
  const fill = () =>
    new PdfTextFill(() => e.app.database, {
      read: async (
        { asset_id }: { asset_id: string },
        request: PdfTextRequest,
      ) => {
        asked.push(`${request.from}-${request.to}`);
        return read(request, asset_id);
      },
    } as Pick<PdfTextReader, "read">);
  const book =
    (page_count: number, last = page_count) =>
    ({ from, to }: PdfTextRequest): PdfText => ({
      ...{ page_count, bookmarks: [], locked: false },
      pages: Array.from({ length: Math.min(to, last) - from + 1 }, (_, i) => ({
        page: from + i,
        blocks: [`Page number${from + i} of a long book. `.repeat(60)],
        cut: false,
      })),
    });
  const again = () =>
    db((open) =>
      open.exec(
        "INSERT INTO pdf_text_pending(asset_id) SELECT asset_id FROM literature_assets WHERE true ON CONFLICT DO NOTHING; UPDATE pdf_texts SET rule='older'",
      ),
    );

  beforeAll(async () => {
    e = await archiveFixture({ offline: true });
  }, 120_000);
  afterAll(async () => {
    await e?.close();
  });

  it("reads a book in turns and starts it anew after a stop", async () => {
    const pages = 3 * PDF_TEXT_MAX_PAGES + 5;
    const whole = book(pages);
    let stopped: PdfTextFill | undefined;
    read = (request) => {
      if (request.from > PDF_TEXT_MAX_PAGES) void stopped?.close();
      return whole(request);
    };
    stopped = fill();
    await expect(stopped.run()).rejects.toThrow();
    expect(row("SELECT outcome FROM pdf_texts")).toEqual({
      outcome: "reading",
    });
    expect(row("SELECT count(*) AS n FROM pdf_text_pending")).toEqual({ n: 1 });
    stopped = undefined;
    asked.length = 0;
    await fill().run();
    expect(asked).toEqual(["1-60", "61-120", "121-180", "181-240"]);
    expect(row("SELECT outcome,rule,page_count FROM pdf_texts")).toEqual({
      ...{ outcome: "read", rule: PDF_TEXT_RULE, page_count: pages },
    });
    expect(row("SELECT count(*) AS n FROM pdf_text_fts")).toEqual({ n: pages });
  });

  it("reads all again by another rule and leaves nothing of the old text", async () => {
    db((open) => open.exec("UPDATE pdf_texts SET rule='older'"));
    read = book(2);
    await fill().run();
    expect(row("SELECT outcome,rule,page_count FROM pdf_texts")).toEqual({
      ...{ outcome: "read", rule: PDF_TEXT_RULE, page_count: 2 },
    });
    expect(row("SELECT count(*) AS n FROM pdf_text_fts")).toEqual({ n: 2 });
  });

  it("records a PDF it cannot read and leaves it alone", async () => {
    for (const reason of ["failed", "timeout", "locked"] as const) {
      again();
      read = () => {
        throw new PdfTextError(reason);
      };
      await fill().run();
      expect(row("SELECT outcome FROM pdf_texts")).toEqual({
        outcome: reason === "locked" ? "locked" : "failed",
      });
      expect(row("SELECT count(*) AS n FROM pdf_text_fts")).toEqual({ n: 0 });
      asked.length = 0;
      await fill().run();
      expect(asked).toEqual([]);
    }
  });

  it("keeps a PDF in the queue while its file or the reader is missing", async () => {
    for (const reason of ["file-missing", "reader-missing"] as const) {
      again();
      read = () => {
        throw new PdfTextError(reason);
      };
      asked.length = 0;
      const one = fill();
      await one.run();
      await one.run();
      expect(asked).toHaveLength(reason === "file-missing" ? 1 : 2);
      expect(row("SELECT count(*) AS n FROM pdf_text_pending")).toEqual({
        n: 1,
      });
      read = book(1);
      await fill().run();
      expect(row("SELECT outcome FROM pdf_texts")).toEqual({ outcome: "read" });
    }
  });
});

describe("PDFs that are not read at once", () => {
  let e: Awaited<ReturnType<typeof withdrawalFixture>>;
  let batch: string;
  /** Three PDFs in the queue, the one to be read first at the front. */
  let queued: readonly string[];
  const outcomes = () =>
    Object.fromEntries(
      e
        .rows("SELECT asset_id,outcome FROM pdf_texts")
        .map((row) => [row.asset_id, row.outcome]),
    );
  const pending = () =>
    e
      .rows("SELECT asset_id FROM pdf_text_pending ORDER BY position DESC")
      .map((row) => String(row.asset_id));
  const read = (ids: readonly string[]) =>
    Object.fromEntries(ids.map((id) => [id, "read"]));

  beforeEach(async () => {
    e = await withdrawalFixture();
    const keys = ["a", "b", "c"];
    ({ id: batch } = await e.batch(keys.map((key) => withdrawalRecord(key))));
    for (const [n, { id }] of e
      .rows("SELECT literature_id AS id FROM literature_metadata")
      .entries())
      await e.app.maintenance!.ingestPdf({
        literature_id: String(id) as never,
        bytes: syntheticTextPagesPdf([`Osmium wire ${n} was drawn thin.`]),
      });
    queued = pending();
    expect(queued).toHaveLength(3);
  }, 120_000);
  afterEach(() => e.close());

  it("are read though their batch is withdrawn, so that restoring it needs nothing", async () => {
    await e.app.importSessions.withdraw(batch);
    await e.app.pdfTextFill.run();
    expect(outcomes()).toEqual(read(queued));
    const query = await createQueryApplication(e.home);
    try {
      const found = async () =>
        (await query.unifiedSearch!.pdfPages("osmium wire", 5)).length;
      expect(await found()).toBe(0);
      await e.app.importSessions.restore(batch);
      expect(await found()).toBe(3);
    } finally {
      await query.close();
    }
  });

  it("are not blamed for a fault of the machine", async () => {
    const before = process.env.TMPDIR;
    process.env.TMPDIR = "/nonexistent-folder";
    try {
      await expect(e.app.pdfTextFill.run()).rejects.toThrow();
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
    expect(outcomes()).toEqual({});
    expect(pending()).toEqual(queued);
    await e.app.pdfTextFill.run();
    expect(outcomes()).toEqual(read(queued));
  });

  it("do not hold up the others while their file is missing", async () => {
    const [missing, ...others] = queued;
    const asked: string[] = [];
    let there = false;
    const pdfs = {
      read: async ({ asset_id }: { asset_id: string }): Promise<PdfText> => {
        asked.push(asset_id);
        if (asset_id === missing && !there)
          throw new PdfTextError("file-missing");
        // Something about its paper changes: it is at the front again.
        e.db
          .prepare(
            "UPDATE literature_assets SET source_url=source_url WHERE asset_id=?",
          )
          .run(missing!);
        return {
          ...{ page_count: 1, bookmarks: [], locked: false },
          pages: [{ page: 1, blocks: ["Words enough.\n"], cut: false }],
        };
      },
    } as unknown as Pick<PdfTextReader, "read">;
    const fill = new PdfTextFill(() => e.app.database, pdfs);
    await fill.run();
    await fill.run();
    expect(asked).toEqual([missing, ...others]);
    expect(outcomes()).toEqual(read(others));
    expect(pending()).toEqual([missing]);
    there = true;
    await new PdfTextFill(() => e.app.database, pdfs).run();
    expect(outcomes()).toEqual(read(queued));
  });
});
