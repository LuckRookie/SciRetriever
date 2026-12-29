import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseLiterature } from "@sciretriever/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createQueryApplication } from "../src/bootstrap/application.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";
import { archiveFixture, syntheticTextPagesPdf } from "./archive-fixture.js";
import { connectOfflineMcp } from "./support/mcp-bugfix-harness.js";
import { finalizeSeededDb, makeBibSeeder } from "./unified-search-fixture.js";

const PYRIDAZINE =
  "Polysubstituted Pyridazinones from Sequential Substitution of Tetrafluoropyridazine";
const TWINS = "Magnesium-Catalyzed Hydroboration of Internal Alkynes";
const BOTH = "Kagome Lattice Magnets with Large Anomalous Hall Effect";
const OWN = "Niobium Catalysis of Amide Coupling Reactions";
/** More papers than a ranking lists, each with two records. */
const MANY = 1_050;

describe("find lists a paper once", () => {
  let e: Awaited<ReturnType<typeof archiveFixture>>,
    mcp: Awaited<ReturnType<typeof connectOfflineMcp>>;
  const ids = new Map<string, string>();
  const find = async (args: Record<string, unknown>) => {
    const reply = await mcp.call(
        "find",
        args.more ? args : { which: "both", ...args },
      ),
      text = (reply.content as { text?: string }[])
        .map((c) => c.text ?? "")
        .join("\n");
    expect(reply.isError, text).not.toBe(true);
    const entries = text.split(/\n(?=▌?\d+\. )/u).slice(1);
    return {
      text,
      head: text.split("\n")[0]!,
      entries,
      dois: entries.map(
        (entry) =>
          [...ids].find(([, id]) => entry.split("\n")[0]!.includes(id))?.[0],
      ),
      more: /more: "([^"]+)"/u.exec(text)?.[1],
    };
  };

  beforeAll(async () => {
    e = await archiveFixture({ offline: true });
    await e.submit("find-same-paper");
    const add = async (
      doi: string,
      title: string,
      {
        year = 2009,
        authors = ["Ada Pattison"],
        collected = false,
        abstract = null as string | null,
      } = {},
    ) => {
      const paper = parseLiterature({
        ...FIXTURE_LITERATURE,
        literature_id: randomUUID(),
        meta_literature_id: randomUUID(),
        metadata: {
          ...FIXTURE_LITERATURE.metadata,
          ...{ title, abstract, publication_year: year, venue: null },
          ...{ volume: null, issue: null, pages: null },
          ...{ publication_form: null, keywords: [] },
          authors: authors.map((display_name) => ({
            ...{ kind: "person" as const, display_name },
            ...{ given_name: null, family_name: null, orcid: null },
            affiliations: [],
          })),
          identifiers: [{ namespace: "doi", value: doi }],
        },
      });
      await e.app.database.putLiterature(paper);
      ids.set(doi, paper.literature_id);
      if (collected)
        await executeMaintenance(e.app, "library-collect", {
          selector: {
            kind: "literatures",
            literature_ids: [paper.literature_id],
          },
        });
    };
    for (let n = 1; n <= 6; n++)
      await add(`10.1021/jo9006943.s00${n}`, PYRIDAZINE, {
        ...{ year: 2016, authors: [] },
      });
    await add("10.1000/other", "Fluorination of Pyridazinones", {
      abstract: "On substitution of tetrafluoropyridazine.",
    });
    await add("10.1002/anie.201902188", TWINS);
    await add("10.1002/ange.201902188", TWINS, { abstract: "In German." });
    await add("10.26434/chemrxiv.1", TWINS, { year: 2008, collected: true });
    await add("10.1000/own.1", BOTH, { collected: true });
    await add("10.1002/chin.201001001", BOTH);
    await add("10.26434/chemrxiv.2", BOTH, { collected: true });
    await add("10.1002/anie.300", OWN);
    await add("10.1002/ange.300", OWN);
    await e.app.maintenance!.ingestPdf({
      literature_id: ids.get("10.1002/anie.300")!,
      bytes: syntheticTextPagesPdf([
        "A page of no interest.",
        "Turquoise vials of the niobium salt were shaken overnight.",
      ]),
    });
    await e.app.pdfTextFill.run();
    const db = new DatabaseSync(join(e.home, "catalog.sqlite"));
    db.function("sr_query_continue", () => 1);
    const seed = makeBibSeeder(db),
      doi = db.prepare(
        "INSERT INTO literature_metadata_identifiers(literature_id,ordinal,namespace,value) VALUES(?,0,'doi',?)",
      );
    db.exec("BEGIN IMMEDIATE");
    for (let n = 0; n < MANY; n++) {
      seed(randomUUID(), "e".repeat(64), `Boehmite sol ${n}`, "Plain.", false);
      for (const journal of ["anie", "ange"]) {
        const id = randomUUID();
        seed(id, "f".repeat(64), `Zirconia gel ${n}`, "Plain.", false);
        doi.run(id, `10.1002/${journal}.9${n}`);
      }
    }
    finalizeSeededDb(db);
    db.close();
    mcp = await connectOfflineMcp(e.home, false);
  }, 180_000);
  afterAll(async () => {
    await mcp?.close();
    await e?.close();
  });

  it("names the records it leaves out, and counts papers", async () => {
    const { head, entries, dois } = await find({ query: PYRIDAZINE });
    expect(head).toContain("全部词都有的 1 篇，其余缺一部分");
    expect(head).toContain("列出第 1–2 篇");
    expect(dois[1]).toBe("10.1000/other");
    expect(dois[0]).toMatch(/^10\.1021\/jo9006943\.s00\d$/u);
    expect(entries[0]).toMatch(
      /\n▌同一篇另有 5 条记录没有列出：补充材料 5 条（10\.1021\/jo9006943\.s00\d、10\.1021\/jo9006943\.s00\d、10\.1021\/jo9006943\.s00\d 等）。\n/u,
    );
    expect(entries[0]).not.toContain(`（${dois[0]}`);
    expect(entries[1]).not.toContain("同一篇");
    const titles = await find({ query: PYRIDAZINE, as: "titles" });
    expect(titles.entries).toHaveLength(2);
    expect(titles.entries[0]).toContain("同一篇另有 5 条记录没有列出：补充");
  });

  it("shows the record of the library, and says what the others are", async () => {
    const { dois, entries } = await find({ query: TWINS });
    expect(dois).toEqual(["10.26434/chemrxiv.1"]);
    expect(entries[0]).toContain(
      "同一篇另有 2 条记录没有列出：正式发表的 1 条（10.1002/anie.201902188），《Angew. Chem.》德文版 1 条（10.1002/ange.201902188）。",
    );
    const pool = await find({ query: TWINS, which: "pool" });
    expect(pool.dois).toEqual(["10.1002/anie.201902188"]);
  });

  it("lists the record whose PDF has the words, with their page, and names the others", async () => {
    const { dois, entries } = await find({
      query: "niobium amide coupling turquoise vials",
    });
    expect(dois).toEqual(["10.1002/anie.300"]);
    expect(entries[0]).toContain(
      "同一篇另有 1 条记录没有列出：《Angew. Chem.》德文版 1 条（10.1002/ange.300）。",
    );
    const { place } =
      /引自正文第 2 页（PDF 自带文字，未校对）：\n▌\[(?<place>p2[^\]]+)\]\nTurquoise vials/u.exec(
        entries[0]!,
      )!.groups!;
    const read = await mcp.call("read", {
      ...{ paper: ids.get("10.1002/anie.300"), place },
    });
    expect(JSON.stringify(read.content)).toContain("Turquoise vials");
  });

  it("shows both when both are in the library", async () => {
    const { dois, text } = await find({ query: BOTH });
    expect([...dois].sort()).toEqual(["10.1000/own.1", "10.26434/chemrxiv.2"]);
    expect(text.match(/同一篇另有 1 条/gu)).toHaveLength(1);
    expect(text).toContain("ChemInform 摘要 1 条（10.1002/chin.201001001）");
  });

  it("shows the very record an identifier names", async () => {
    for (const query of [
      "10.1021/jo9006943.s003",
      "https://doi.org/10.1002/ange.201902188",
    ]) {
      const { dois, text } = await find({ query });
      expect(dois).toEqual([/10\..+/u.exec(query)![0]]);
      expect(text).not.toContain("同一篇");
    }
  });

  it("keeps pages full, and no paper comes twice", async () => {
    const seen: (string | undefined)[] = [];
    let more: string | undefined;
    for (let page = 0; page < 3; page++) {
      if (page === 1) {
        await mcp.close();
        mcp = await connectOfflineMcp(e.home, false);
      }
      const found = await find(
        more
          ? { more }
          : { query: "pyridazinones hydroboration kagome", limit: 2 },
      );
      expect(found.entries.length).toBe(page < 2 ? 2 : 1);
      expect(found.head).toContain(
        `列出第 ${page * 2 + 1}–${Math.min(5, page * 2 + 2)} 篇`,
      );
      seen.push(...found.dois);
      more = found.more;
    }
    expect(more).toBeUndefined();
    expect(new Set(seen).size).toBe(5);
  });

  it("merges within a page of the other lists, and says it counts records", async () => {
    for (const args of [
      { query: "tetrafluoropyridazine" },
      { query: "tetrafluoropyridazine", sort: "title" },
      { query: PYRIDAZINE, sort: "newest" },
    ]) {
      const { head, entries } = await find(args);
      const all = args.query === PYRIDAZINE ? 6 : 7;
      expect(head).toContain(
        `共 ${all} 条记录，列出第 1–${all} 条，同一篇的合成一条后是 ${all - 5} 篇。`,
      );
      expect(entries).toHaveLength(all - 5);
      expect(entries.join("")).toContain("补充材料 5 条（10.1021/");
    }
    // The next page goes on after the records, not after the papers.
    const first = await find({ query: "tetrafluoropyridazine", limit: 4 });
    const next = await find({ more: first.more });
    expect(first.head).toMatch(/列出第 1–4 条/u);
    expect(next.head).toMatch(/列出第 5–7 /u);
  });

  it("fills a ranking of many, and says when it counts records", async () => {
    const q = await createQueryApplication(e.home);
    try {
      const list = (text: string) =>
        q.query!.searchPartly({
          query: { collection_scope: "all" },
          ...{ texts: [text], limit: 200 },
        });
      const single = await list("boehmite sol");
      expect(single).toMatchObject({ total_count: 1_000, full_count: MANY });
      expect(single.full_records).toBeUndefined();
      const page = await list("zirconia gel");
      expect(page).toMatchObject({
        ...{ total_count: 1_000, full_records: true },
      });
      // Papers as far as it read, then records.
      expect(page.full_count).toBeGreaterThan(1_000);
      expect(page.full_count).toBeLessThan(MANY * 2);
      expect(page.papers).toHaveLength(200);
      expect(
        new Set(page.papers.map((p) => p.item.literature.metadata.title)).size,
      ).toBe(200);
    } finally {
      await q.close();
    }
    const { head } = await find({ query: "zirconia gel" });
    expect(head).toMatch(/全部词都有的 \d+ 条记录（没有逐条合并/u);
  });
});
