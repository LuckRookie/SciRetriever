/**
 * Real CNKI exports (literature materials 6.4.14; plan import-and-pdf 06):
 * the same twelve records as EndNote and NoteExpress text, taken from the
 * CNKI export page on 2026-12-10. See fixtures/cnki/README.md.
 */
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectBibliographyFormat } from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import { importAdapters } from "../src/literature/import-adapters.js";

const sample = (name: string) =>
  readFileSync(new URL(`./fixtures/cnki/${name}`, import.meta.url), "utf8");
const FILES = [
  ["endnote.txt", "endnote-tagged"],
  ["noteexpress.txt", "noteexpress"],
] as const;

describe.each(FILES)("CNKI %s", (file, format) => {
  const text = sample(file);
  it("is recognized and read in full, with LF or CRLF", () => {
    expect(detectBibliographyFormat(file, text.slice(0, 200))).toBe(format);
    for (const variant of [text, text.replace(/\n/gu, "\r\n")]) {
      const items = importAdapters().get(format)!.decode(variant, 0).items;
      expect(items).toHaveLength(12);
      expect(items.every((i) => i.record)).toBe(true);
    }
  });

  it("keeps titles, author order, years, DOIs and forms", () => {
    const m = importAdapters()
      .get(format)!
      .decode(text, 0)
      .items.map((i) => i.record!.metadata);
    expect(m.map((r) => r.title?.slice(0, 8))).toEqual([
      "二甲双胍及其衍生",
      "不同碳链比例辛癸",
      "化学键视角下有机",
      "“可信碳链”上链",
      "世界标准日|让腐",
      "碳龙化学:挑战碳",
      "生物炭介导乙醇驱",
      "有机固废碳链延伸",
      "菱镁矿尾矿浮选强",
      "九碳全氟聚醚三乙",
      "曼尼希碱缓蚀剂在",
      "高效捆扎型卟啉染",
    ]);
    // Online-first records carry no year; a newspaper only a date.
    expect(m.map((r) => r.publication_year)).toEqual([
      null,
      2026,
      2026,
      2026,
      2026,
      null,
      2026,
      2026,
      2026,
      2025,
      2022,
      2019,
    ]);
    expect(m[3]!.publication_date).toBe("2026-11-04");
    expect(m[0]!.authors.map((a) => a.display_name)).toEqual([
      "贾有敬",
      "林婷婷",
      "蔡进",
    ]);
    expect(m[10]!.authors.map((a) => a.display_name)).toEqual([
      "张文倩",
      "王秀梅",
      "万晔",
      "龙芷红",
      "白文亮",
      "王晓云",
      "马雪晨",
      "韦潇颖",
    ]);
    expect(m[4]!.authors).toEqual([]);
    // The supervisor is not an author.
    expect(m[8]!.authors.map((a) => a.display_name)).toEqual(["薛中华"]);
    const doi = (r: (typeof m)[number]) =>
      r.identifiers.find((i) => i.namespace === "doi")?.value ?? null;
    expect(m.map(doi)).toEqual([
      null,
      "10.16054/j.cnki.cci.2026.11.009",
      null,
      "10.28704/n.cnki.nshkj.2026.000812",
      null,
      null,
      "10.16606/j.cnki.issn0253-4320.2026.s2.041",
      "10.20237/j.issn.1007-7545.2026.10.008",
      "10.26945/d.cnki.gbjku.2026.000421",
      "10.26914/c.cnkihy.2025.072495",
      "10.26914/c.cnkihy.2022.016498",
      "10.26914/c.cnkihy.2019.081606",
    ]);
    expect(m.map((r) => r.publication_form)).toEqual([
      ...Array(8).fill("journal-article"),
      "thesis",
      ...Array(3).fill("conference-paper"),
    ]);
    expect(m[6]).toMatchObject({ volume: "46", issue: "S2", pages: "252-258" });
    expect(m[8]).toMatchObject({ publisher: "北京科技大学" });
    expect(m[9]!.venue).toBe("2025年中国家用电器技术大会");
    // `<正>` marks the opening of the body, not an abstract: none is kept.
    expect(m.map((r) => r.abstract === null)).toEqual([
      false,
      false,
      true,
      true,
      true,
      true,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
  });
});

it("EndNote: of a conference paper's two %P, the page range is kept", () => {
  const m = importAdapters()
    .get("endnote-tagged")!
    .decode(sample("endnote.txt"), 0)
    .items.map((i) => i.record!.metadata.pages);
  // CNKI writes the page count first; NoteExpress has only the count.
  expect(m.slice(9)).toEqual(["2827-2830", "608-613", "41"]);
});

it("imports both files into one library without duplicates", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-cnki-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    metadata: { lookup_ports: [], topic_search_ports: [] },
  });
  try {
    const first = await app.importSessions.importBibliography(
      Buffer.from(sample("endnote.txt")),
      null,
      "CNKI-EndNote.txt",
      "cli",
    );
    expect(first.format).toBe("endnote-tagged");
    expect(first.items.filter((i) => i.disposition === "created")).toHaveLength(
      12,
    );
    const second = await app.importSessions.importBibliography(
      Buffer.from(sample("noteexpress.txt")),
      null,
      "CNKI-NoteExpress.txt",
      "cli",
    );
    expect(second.format).toBe("noteexpress");
    expect(second.items.filter((i) => i.disposition === "created")).toEqual([]);
    const found = (await app.library.search({ query: {} })).items;
    expect(found).toHaveLength(12);
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 60000);
