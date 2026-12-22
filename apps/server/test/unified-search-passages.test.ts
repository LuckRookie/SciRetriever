import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  parseLiteratureId,
  parseMetaLiteratureId,
  sha256,
  type UnifiedSearchHit,
} from "@sciretriever/contracts";
import { createQueryApplication } from "../src/bootstrap/application.js";
import { runCli } from "../src/cli/main.js";
import { SqliteAnnotationStorage } from "../src/storage/structure-annotations.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";
import { archiveFixture } from "./archive-fixture.js";
import {
  finalizeSeededDb,
  indexWithMarkup,
  insertPassageRow,
  makeBibSeeder,
} from "./unified-search-fixture.js";

describe("passage hits quote the paper", () => {
  const IMAGE = `images/${"a1b2".repeat(16)}.png`;
  const BACKGROUND =
    "Preliminary measurements across baseline control runs established stable background signals. ";
  const TEXT = [
    "# Abstract",
    "Fixture Author studies α-Fe₂O₃ catalysis (92.4% yield); the barrier obeys $E_{a}<k_{B}T$ in practice.",
    "# Barriers",
    "An ordinary paragraph about something else.",
    "# Results",
    `![](${IMAGE})`,
    "Figure 1. Microscopy of the Calcined Film.",
    '<table><tr><td colspan="2">Catalyst</td><td>Loss</td></tr><tr><td>Fe<sub>2</sub>O<sub>3</sub></td><td>Zirconia</td><td>&lt; 5%</td></tr></table>',
    `${BACKGROUND.repeat(6)}CENTERED-Token: Α-Fe₂O₃ stays stable. ${BACKGROUND.repeat(6)}`,
    "Notation: <S2> = 0.75, <E>, <sigma>, x<y>z, p<q>r, Ka<Kb>Kc, <r>, 5'-<NNN>-3', vector<int>; <i>n</i>-BuLi, CO<sub>2</sub>, rate<sup>$n$</sup>.",
    "# Conclusion",
    `${BACKGROUND}A crowded field is still summarized by this one sentence.`,
    `${BACKGROUND}Recurring appears once among the many other words of this conclusion.`,
    "# References",
    "[1] Recurring. Synthetic Journal (2025), 12(3), 45-67.",
    ...[2, 3, 4, 5].map((n) => `[${n}] Crowded. Synthetic Journal ${n}.`),
    "",
  ].join("\n\n");
  let e: Awaited<ReturnType<typeof archiveFixture>>;
  let query: Awaited<ReturnType<typeof createQueryApplication>>;
  const catalog = <T>(use: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(join(e.home, "catalog.sqlite"));
    try {
      return use(db);
    } finally {
      db.close();
    }
  };
  const documentRow = (db: DatabaseSync) =>
    db
      .prepare(
        "SELECT * FROM retrieval_entries WHERE kind='document' AND is_default=1 AND translation_sha256 IS NULL AND literature_id=? ORDER BY unit_ordinal LIMIT 1",
      )
      .get(e.id) as Record<string, SQLInputValue>;
  const passages = async (text: string) => {
    const found = await query.unifiedSearch!.search({
      query: text,
      kinds: ["passage"],
    });
    return found.items.filter((item) => item.kind === "passage");
  };

  beforeAll(async () => {
    e = await archiveFixture({ offline: true });
    e.setText(TEXT);
    const bytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Pp0AAAAASUVORK5CYII=",
      "base64",
    );
    e.setResources([
      {
        reference: IMAGE,
        content: {
          artifact: {
            sha256: await sha256(bytes),
            byte_size: bytes.length,
            media_type: "image/png",
          },
          bytes,
        },
      },
    ]);
    e.setTranslation((input) => ({
      translations: input.units.map((u) => ({
        id: u.id,
        translation: u.text.includes("catalysis")
          ? "作者研究 α-Fe₂O₃ 催化（产率 92.4%）；能垒满足 $E_{a}<k_{B}T$。"
          : u.text.includes("CENTERED")
            ? `${"预实验说明背景信号稳定".repeat(40)}钯催化剂前体在低温下仍然活跃`
            : `译文：${u.text.replace(/<[^>]*>/gu, " ")}`,
      })),
    }));
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    await e.submit("passages");
    await e.app.maintenance!.rebuildIndex();
    catalog((db) =>
      db
        .prepare(
          "INSERT OR IGNORE INTO library_collected(literature_id,intake_at) VALUES(?,'2025-01-01T00:00:00.000Z')",
        )
        .run(e.id),
    );
    query = await createQueryApplication(e.home);
  }, 60_000);
  afterAll(async () => {
    await query?.close();
    await e?.close();
  });

  it("keeps case, punctuation, Greek letters, subscripts and formulas", async () => {
    const [hit] = await passages("author catalysis");
    expect(hit!.snippet).toBe(
      "Fixture Author studies α-Fe₂O₃ catalysis (92.4% yield); the barrier obeys $E_{a}<k_{B}T$ in practice.",
    );
    expect(hit!.section_title).toBe("Abstract");
  });

  it("quotes the stored translation for a translated hit", async () => {
    const [hit] = await passages("催化");
    expect(hit).toMatchObject({
      matched: "translation",
      language: "zh-Hans",
      snippet: "作者研究 α-Fe₂O₃ 催化（产率 92.4%）；能垒满足 $E_{a}<k_{B}T$。",
    });
  });

  it("centers a long passage on the matched words", async () => {
    const [hit] = await passages("centered-token");
    expect(hit!.snippet).toContain("CENTERED-Token: Α-Fe₂O₃ stays stable.");
    expect(hit!.snippet).toMatch(/^….+…$/u);
  });

  it("centers a long run of Chinese on the matched characters", async () => {
    const [hit] = await passages("钯催化剂");
    expect(hit!.matched).toBe("translation");
    expect(hit!.snippet).toContain("钯催化剂前体在低温下仍然活跃");
  });

  it("keeps angle brackets that are notation and drops only HTML tags", async () => {
    for (const word of ["sigma", "S2", "vector"])
      expect((await passages(word))[0]?.snippet).toBe(
        "Notation: <S2> = 0.75, <E>, <sigma>, x<y>z, p<q>r, Ka<Kb>Kc, <r>, 5'-<NNN>-3', vector<int>; n-BuLi, CO$_{2}$, rate$n$.",
      );
  });

  it("reads tables as text and finds nothing by markup", async () => {
    const [hit] = await passages("zirconia");
    expect(hit!.snippet).toBe("Catalyst Loss Fe$_{2}$O$_{3}$ Zirconia < 5%");
    for (const word of ["images", "png", "table", "td", "colspan"])
      expect(await passages(word)).toEqual([]);
    expect((await passages("microscopy film"))[0]!.snippet).toBe(
      "Figure 1. Microscopy of the Calcined Film.",
    );
  });

  it("does not take a section title for a passage that never says it", async () => {
    expect((await passages("barriers")).map((hit) => hit.snippet)).toEqual([
      "Barriers",
    ]);
  });

  it("marks reference hits and puts them after the paper's other passages, across pages too", async () => {
    const seen: [string, boolean | undefined][] = [];
    let cursor: string | null = null;
    do {
      const page = await query.unifiedSearch!.search({
        query: "recurring",
        kinds: ["passage"],
        limit: 1,
        cursor,
      });
      for (const item of page.items)
        if (item.kind === "passage")
          seen.push([item.snippet, item.in_references]);
      cursor = page.next_cursor;
    } while (cursor);
    // The reference is the shorter unit, so it ranks first on relevance alone.
    expect(seen).toEqual([
      [
        `${BACKGROUND}Recurring appears once among the many other words of this conclusion.`,
        undefined,
      ],
      ["[1] Recurring. Synthetic Journal (2025), 12(3), 45-67.", true],
    ]);
  });

  it("does not let references crowd out the only body hit", async () => {
    const hits = await passages("crowded");
    expect(hits.map((hit) => hit.in_references)).toEqual([
      undefined,
      true,
      true,
    ]);
    expect(hits[0]!.snippet).toContain("A crowded field is still summarized");
  });

  it.each([1, 2])(
    "neither repeats nor skips a hit when page %i cannot read the annotation",
    async (failing) => {
      const original = SqliteAnnotationStorage.prototype.current;
      let page = 0;
      const spy = vi
        .spyOn(SqliteAnnotationStorage.prototype, "current")
        .mockImplementation(function (
          this: SqliteAnnotationStorage,
          ...args: Parameters<typeof original>
        ) {
          return page === failing
            ? Promise.reject(new Error("synthetic read failure"))
            : original.apply(this, args);
        });
      try {
        const seen: string[] = [];
        let cursor: string | null = null;
        do {
          page++;
          const found = await query.unifiedSearch!.search({
            query: "recurring",
            kinds: ["passage"],
            limit: 1,
            cursor,
          });
          for (const item of found.items)
            if (item.kind === "passage")
              seen.push(item.snippet.includes("[1]") ? "reference" : "body");
          cursor = found.next_cursor;
        } while (cursor);
        expect([...seen].sort()).toEqual(["body", "reference"]);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("refuses a cursor whose rank counted differently", async () => {
    const request = { query: "recurring", kinds: ["passage"], limit: 1 };
    const { next_cursor } = await query.unifiedSearch!.search(request);
    const { payload } = JSON.parse(
      Buffer.from(next_cursor!, "base64url").toString(),
    ) as { payload: string };
    const old = JSON.stringify({
      ...(JSON.parse(payload) as Record<string, unknown>),
      v: 1,
    });
    const cursor = Buffer.from(
      JSON.stringify({
        payload: old,
        checksum: createHash("sha256").update(old).digest("hex"),
      }),
    ).toString("base64url");
    await expect(
      query.unifiedSearch!.search({ ...request, cursor }),
    ).rejects.toMatchObject({ code: "unified-search-cursor-invalid" });
  });

  it("reports a cancellation while a page is being ordered", async () => {
    const controller = new AbortController();
    const spy = vi
      .spyOn(SqliteAnnotationStorage.prototype, "current")
      .mockImplementation(async () => {
        controller.abort();
        return null;
      });
    try {
      await expect(
        query.unifiedSearch!.search(
          { query: "crowded", kinds: ["passage"] },
          controller.signal,
        ),
      ).rejects.toMatchObject({ code: "unified-search-cancelled" });
    } finally {
      spy.mockRestore();
    }
  });

  it("still serves and verifies entries indexed with their markup, until a full-text refresh", async () => {
    await e.app.maintenance!.rebuildIndex();
    const db = new DatabaseSync(join(e.home, "catalog.sqlite"));
    try {
      await indexWithMarkup(e.app, db, e.id);
    } finally {
      db.close();
    }
    expect(await passages("images")).toEqual([]);
    expect((await passages("zirconia"))[0]!.snippet).toBe(
      "Catalyst Loss Fe$_{2}$O$_{3}$ Zirconia < 5%",
    );
    expect(await query.indexRefreshStatus!()).toMatchObject({
      index_state: "ready",
      rule_current: true,
    });
    await e.app.maintenance!.refreshIndex!();
    expect(await passages("table")).toHaveLength(1);
    await expect(e.app.maintenance!.verifyIndex()).resolves.toMatchObject({
      status: "verified",
    });
    // Another writer adds a paper meanwhile; a second run changes nothing.
    const refresh = () =>
      runCli(["maintenance", "refresh-index", "--full-text"], {
        home: e.home,
        json: true,
      });
    const [first] = await Promise.all([
      refresh(),
      e.app.database.putLiterature({
        ...FIXTURE_LITERATURE,
        literature_id: parseLiteratureId(randomUUID()),
        meta_literature_id: parseMetaLiteratureId(randomUUID()),
        metadata: { ...FIXTURE_LITERATURE.metadata, identifiers: [] },
      }),
    ]);
    for (const run of [first, await refresh()]) {
      expect(run.code).toBe(0);
      expect(run.value).toMatchObject({ status: "updated" });
      expect(await passages("table")).toEqual([]);
    }
    expect(await passages("zirconia")).toHaveLength(1);
    await expect(e.app.maintenance!.verifyIndex()).resolves.toMatchObject({
      status: "verified",
    });
  });

  it.each([
    ["one branch", ["passage"]],
    ["all branches", ["bibliography", "passage", "result"]],
  ])(
    "pages %s without a repeat, a gap in rank or an empty page when a version is unreadable",
    async (_name, kinds) => {
      const term = `paging${kinds.length}`;
      catalog((db) => {
        const row = documentRow(db);
        const seed = makeBibSeeder(db);
        const other = db.prepare(
          "UPDATE retrieval_entries SET literature_id=?,meta_literature_id=?,document_version_id=? WHERE entry_id=?",
        );
        db.exec("PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE");
        for (let i = 0; i < 5; i++) {
          const id = randomUUID();
          const meta = seed(id, `${i}`.repeat(64), `${term} ${i}`, "", true);
          // The best passage hit of these papers has no document behind it.
          const entry = insertPassageRow(db, row, {
            ordinal: 0,
            title: "",
            body: term,
          });
          other.run(id, meta, randomUUID(), entry);
        }
        for (let ordinal = 60; ordinal < 63; ordinal++)
          insertPassageRow(db, row, {
            ordinal,
            title: "",
            body: `${term} ${"filler ".repeat(ordinal)}`,
          });
        finalizeSeededDb(db);
        db.exec(
          "UPDATE retrieval_generations SET source_revision=(SELECT revision FROM retrieval_source_revision WHERE singleton=1)",
        );
      });
      const request = { query: term, kinds };
      const whole = await query.unifiedSearch!.search({
        ...request,
        limit: 50,
      });
      const readable = kinds.length === 1 ? 3 : 8;
      expect(whole.items).toHaveLength(readable);
      expect(whole.next_cursor).toBeNull();
      expect(whole.coverage).toBe("partial");
      expect(
        whole.gaps.filter((g) => g.code === "passage-source-unavailable"),
      ).toHaveLength(5);
      const paged: UnifiedSearchHit[] = [];
      let cursor: string | null = null;
      do {
        const page = await query.unifiedSearch!.search({
          ...request,
          limit: 2,
          cursor,
        });
        expect(page.items.length).toBeGreaterThan(0);
        paged.push(...page.items);
        cursor = page.next_cursor;
        // The next page is ranked again from its cursor alone.
        query.unifiedSearch!.clearCache();
      } while (cursor);
      expect(paged).toEqual(whole.items);
      expect(paged.map((item) => item.rank)).toEqual(
        Array.from({ length: readable }, (_, i) => i + 1),
      );
    },
  );
});
