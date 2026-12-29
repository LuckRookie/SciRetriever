import { expect, it } from "vitest";
import {
  encodingProblem,
  extensionCounts,
  fileHeaders,
  hiddenInFolder,
  namesFile,
  planDrop,
  refusedInWindow,
  skippedListing,
  sortDrop,
  type DroppedFile,
} from "../src/app/data/intake-drop.js";
import { initiator, readSummary } from "../src/app/data/imports.js";

const file = (name: string, content: string | Uint8Array<ArrayBuffer>) =>
  new File([content], name);

it("recognizes PDFs by name or content, exports by the contract's rules, and nothing else (page specs “入库 · 文件”)", async () => {
  const sorted = await sortDrop([
    { file: file("paper.PDF", "not really"), path: null },
    { file: file("scan_0041", "%PDF-1.7\n..."), path: null },
    { file: file("library.bib", "@article{a,title={A}}"), path: null },
    { file: file("export.txt", "TY  - JOUR\nTI  - A\nER  - \n"), path: null },
    // An export by its name: the contract reads `.json` as CSL JSON.
    {
      file: file(
        "items.json",
        '[{"type":"article-journal","title":"A title"}]',
      ),
      path: null,
    },
    // No extension: the opening tells the format.
    { file: file("cnki", "\n%0 Journal Article\n%T A\n"), path: null },
    { file: file("notes.txt", "salt, flour"), path: null },
    {
      file: file("figure.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47])),
      path: null,
    },
  ]);
  expect(sorted.pdfs.map((d) => d.file.name)).toEqual([
    "paper.PDF",
    "scan_0041",
  ]);
  expect(sorted.exports.map((d) => [d.file.name, d.format])).toEqual([
    ["library.bib", "bibtex"],
    ["export.txt", "ris"],
    ["items.json", "csl-json"],
    ["cnki", "endnote-tagged"],
  ]);
  expect(sorted.unknown.map((d) => d.file.name)).toEqual([
    "notes.txt",
    "figure.png",
  ]);
  // Four exports on their own are four batches, after the PDFs' one
  // (technical 03 6.4.19): the drop as a whole is never refused.
  const plan = planDrop(sorted);
  expect(
    plan.batches.map((b) => [
      b.export?.file.name ?? null,
      b.pdfs.map((p) => p.file.name),
    ]),
  ).toEqual([
    [null, ["paper.PDF", "scan_0041"]],
    ["cnki", []],
    ["export.txt", []],
    ["items.json", []],
    ["library.bib", []],
  ]);
  expect(plan.skipped.map((d) => d.file.name)).toEqual([
    "notes.txt",
    "figure.png",
  ]);
  // Only files it cannot take: no batch at all.
  expect(
    planDrop({ pdfs: [], unknown: sorted.unknown, exports: [] }).batches,
  ).toEqual([]);
});

// “中文” in GB18030, inside an otherwise ASCII NoteExpress record.
const gb18030 = (before: string, after: string) =>
  new Uint8Array([
    ...new TextEncoder().encode(before),
    0xd6,
    0xd0,
    0xce,
    0xc4,
    ...new TextEncoder().encode(after),
  ]);

it("reads EndNote and NoteExpress exports from the file to the format the batch is made with (literature materials 6.4.14)", async () => {
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?>\n<xml><records><record><titles><title>A</title></titles></record></records></xml>';
  const sorted = await sortDrop([
    { file: file("library.enw", "%0 Journal Article\n%T A\n"), path: null },
    { file: file("library.xml", xml), path: null },
    {
      file: file(
        "CNKI-NoteExpress.txt",
        gb18030("{Reference Type}: Journal Article\r\n{Title}: ", "\r\n"),
      ),
      path: null,
    },
    // An `.net` is NoteExpress by its name alone.
    { file: file("library.net", "{Title}: B\n"), path: null },
  ]);
  expect(
    sorted.exports.map((d) => [d.file.name, d.format, d.encoding]),
  ).toEqual([
    ["library.enw", "endnote-tagged", "utf-8"],
    ["library.xml", "endnote-xml", "utf-8"],
    ["CNKI-NoteExpress.txt", "noteexpress", "gb18030"],
    ["library.net", "noteexpress", "utf-8"],
  ]);
  // The batch's data is the decoded text, not the bytes read as UTF-8.
  expect(sorted.exports[2]!.text).toBe(
    "{Reference Type}: Journal Article\r\n{Title}: 中文\r\n",
  );
  for (const exported of sorted.exports)
    expect(encodingProblem(exported, exported.format!)).toBeNull();
});

it("leaves a loose XML it cannot read to a format chosen by hand, and says why a chosen format refuses the encoding", async () => {
  const other = '<?xml version="1.0"?>\n<catalog><book/></catalog>';
  const loose = await sortDrop([
    { file: file("catalog.xml", other), path: null },
  ]);
  expect(loose.exports.map((d) => [d.file.name, d.format])).toEqual([
    ["catalog.xml", null],
  ]);
  // Inside a folder it is only a file not recognized.
  const inFolder = await sortDrop([
    { file: file("catalog.xml", other), path: "Library/catalog.xml" },
  ]);
  expect(inFolder.exports).toEqual([]);
  expect(inFolder.unknown.map((d) => d.file.name)).toEqual(["catalog.xml"]);
  // GB18030 is read for the text formats; CSL JSON takes UTF-8 only.
  const [json] = (
    await sortDrop([
      {
        file: file("items.json", gb18030('[{"type":"book","title":"', '"}]')),
        path: null,
      },
    ])
  ).exports;
  expect([json!.format, json!.encoding]).toEqual(["csl-json", "gb18030"]);
  expect(encodingProblem(json!, "csl-json")).toBe(
    "此文件不是 UTF-8 编码，CSL JSON 仅接受 UTF-8；请另存为 UTF-8 后再放入，或选择其他格式。",
  );
  expect(encodingProblem(json!, "ris")).toBeNull();
});

it("reads a batch's annotations as they stand only where the batch has them (literature materials 6.4.13)", () => {
  const base = {
    records: {},
    files: {},
    excluded: [{ kind: "annotation-standalone-file", count: 2 }],
  };
  const reasons = {
    "unsupported-kind": 1,
    "annotation-other-file": 0,
    "pdf-differs": 3,
    "file-missing": 0,
    "position-invalid": 0,
    "comment-too-long": 0,
    "quote-invalid": 0,
    "already-imported": 4,
  };
  // Not a Zotero batch: the four counts only, no detail.
  expect(
    readSummary({
      ...base,
      annotations: { supported: 0, unsupported: 0, imported: 0, deferred: 0 },
    }).annotations.detail,
  ).toBeNull();
  // A Zotero batch without annotations has nothing to show either.
  expect(
    readSummary({
      ...base,
      annotations: {
        supported: 0,
        unsupported: 0,
        imported: 0,
        deferred: 0,
        importable: 0,
        by_reason: Object.fromEntries(
          Object.keys(reasons).map((reason) => [reason, 0]),
        ),
      },
    }).annotations.detail,
  ).toBeNull();
  expect(
    readSummary({
      ...base,
      annotations: {
        supported: 9,
        unsupported: 1,
        imported: 5,
        deferred: 2,
        importable: 7,
        by_reason: reasons,
      },
    }).annotations.detail,
  ).toEqual({
    importable: 7,
    imported: 5,
    // In the contract's order, those that occurred.
    reasons: [
      ["unsupported-kind", 1],
      ["pdf-differs", 3],
      ["already-imported", 4],
    ],
  });
});

it("names each file and gives its folder path only in the form the service takes", () => {
  const pdf = file("paired one.pdf", "%PDF-");
  expect(fileHeaders({ file: pdf, path: null })).toEqual({
    "X-Sciretriever-File-Name": "paired%20one.pdf",
  });
  expect(
    fileHeaders({ file: pdf, path: "My Library/files/7/paired one.pdf" }),
  ).toEqual({
    "X-Sciretriever-File-Name": "paired%20one.pdf",
    "X-Sciretriever-Relative-Path":
      "My%20Library%2Ffiles%2F7%2Fpaired%20one.pdf",
  });
  for (const path of [
    "a/../paired one.pdf",
    "a//paired one.pdf",
    "a/other.pdf",
  ])
    expect(fileHeaders({ file: pdf, path })).not.toHaveProperty(
      "X-Sciretriever-Relative-Path",
    );
  // A folder's system files are left out; a loose file of that name is not.
  expect(
    hiddenInFolder({ file: file(".DS_Store", ""), path: "a/.DS_Store" }),
  ).toBe(true);
  expect(hiddenInFolder({ file: file(".DS_Store", ""), path: null })).toBe(
    false,
  );
  // So is everything in a hidden folder (technical 03 6.4.18).
  expect(
    hiddenInFolder({ file: pdf, path: "papers/.trash/paired one.pdf" }),
  ).toBe(true);
  expect(hiddenInFolder({ file: pdf, path: "papers/a/paired one.pdf" })).toBe(
    false,
  );
});

/** A file at `path`: in a folder when the path has one, loose otherwise. */
const at = (
  path: string,
  content: string | Uint8Array<ArrayBuffer> = "%PDF-1.4\n",
): DroppedFile => ({
  file: file(path.split("/").pop()!, content),
  path: path.includes("/") ? path : null,
});
const binary = (seed: number) =>
  new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, seed, 0, 0, 0]);
const unrelatedBib = "@article{x,\n  title = {A paper not in this folder}\n}\n";

it("tells whether an export names a file: its name as a path's last part, in any case, after a separator, a colon, a brace, white space or a line's start, ending where the path or field ends (technical 03 6.4.19)", () => {
  const zotero =
    "@article{a,\n  file = {Full Text PDF:files/12/A Paper.pdf:application/pdf}\n}";
  expect(namesFile(zotero, "A Paper.pdf")).toBe(true);
  expect(namesFile(zotero, "a paper.PDF")).toBe(true);
  expect(namesFile("L1  - a.pdf\r\nER  -", "a.pdf")).toBe(true);
  expect(namesFile("a.pdf is first", "a.pdf")).toBe(true);
  expect(namesFile("TY  - JOUR\na.pdf", "a.pdf")).toBe(true);
  expect(namesFile("file = {a.pdf}", "a.pdf")).toBe(true);
  expect(namesFile("C:\\Papers\\a.pdf", "a.pdf")).toBe(true);
  expect(namesFile("internal-pdf:a.pdf", "a.pdf")).toBe(true);
  // A longer name that only ends in it, or another file, is not it.
  expect(namesFile("files/12/data.pdf", "a.pdf")).toBe(false);
  expect(namesFile("files/12/_a.pdf", "a.pdf")).toBe(false);
  expect(namesFile("files/12/b.pdf", "a.pdf")).toBe(false);
  // It ends where the path or field ends, not inside a longer name.
  expect(namesFile("files/12/a.pdf.bak", "a.pdf")).toBe(false);
  expect(namesFile('"files/12/a.pdf",', "a.pdf")).toBe(true);
  expect(namesFile("anything", "")).toBe(false);
});

it("puts every PDF of a folder with slides, CAJ, archives and two stray exports into one file batch with the folder layout; the exports are listed as not used (technical 03 6.4.19)", async () => {
  const files = [
    ...Array.from({ length: 240 }, (_, i) =>
      at(`资料/${i % 3 ? "含能" : "其他"}/paper-${i}.pdf`),
    ),
    ...Array.from({ length: 5 }, (_, i) =>
      at(`资料/知网/paper-${i}.caj`, binary(i)),
    ),
    ...Array.from({ length: 3 }, (_, i) =>
      at(`资料/课件/lecture-${i}.ppt`, binary(10 + i)),
    ),
    at("资料/备份/old.rar", binary(20)),
    at("资料/备份/older.rar", binary(21)),
    at("资料/readme.md", "# 说明\n"),
    at("资料/My Library.bib", unrelatedBib),
    at("资料/含能/references.bib", unrelatedBib),
  ];
  const plan = planDrop(await sortDrop(files));
  expect(plan.batches).toHaveLength(1);
  expect(plan.batches[0]).toMatchObject({ export: null, pathFolders: true });
  expect(plan.batches[0]!.pdfs).toHaveLength(240);
  expect(plan.unused.map((d) => d.path)).toEqual([
    "资料/My Library.bib",
    "资料/含能/references.bib",
  ]);
  expect(plan.ambiguous).toBe(false);
  const listing = skippedListing(plan)!;
  expect(listing.summary).toBe(
    "已跳过 13 个非 PDF 文件 · caj 5 · ppt 3 · bib 2 · 其他 3",
  );
  expect(listing.groups.map((g) => [g.title, g.lines.length])).toEqual([
    [null, 11],
    ["书目导出文件，未使用", 2],
  ]);
  // Each file by its path in what was dropped.
  expect(listing.groups[0]!.lines).toContain("资料/备份/old.rar");
  expect(listing.groups[1]!.lines).toEqual([
    "资料/My Library.bib",
    "资料/含能/references.bib",
  ]);
  expect(listing.foot).toMatch(/^支持 PDF；/u);
});

it("still takes a folder's PDFs in by its layout when one stray export is beside them", async () => {
  const plan = planDrop(
    await sortDrop([
      at("papers/a.pdf"),
      at("papers/sub/b.pdf"),
      at("papers/library.bib", unrelatedBib),
    ]),
  );
  expect(
    plan.batches.map((b) => [
      b.export,
      b.pdfs.map((p) => p.path),
      b.pathFolders,
    ]),
  ).toEqual([[null, ["papers/a.pdf", "papers/sub/b.pdf"], true]]);
  expect(plan.unused.map((d) => d.file.name)).toEqual(["library.bib"]);
  expect(skippedListing(plan)!.summary).toBe("已跳过 1 个非 PDF 文件 · bib 1");
});

it("sends the PDFs a Zotero export with files names along with it, with no folder layout; other PDFs beside it form the file batch", async () => {
  const bib =
    "@article{a,\n  title = {A},\n  file = {Full Text PDF:files/12/a.pdf:application/pdf;Snapshot:files/12/a.html:text/html}\n}\n" +
    "@article{b,\n  title = {B},\n  file = {Full Text PDF:files/13/b.pdf:application/pdf}\n}\n";
  const plan = planDrop(
    await sortDrop([
      at("Exported Items/Exported Items.bib", bib),
      at("Exported Items/files/12/a.pdf"),
      at("Exported Items/files/12/a.html", "<html></html>"),
      at("Exported Items/files/13/b.pdf"),
      at("Exported Items/extra/c.pdf"),
    ]),
  );
  expect(
    plan.batches.map((b) => [
      b.export?.file.name ?? null,
      b.pdfs.map((p) => p.path),
      b.pathFolders,
    ]),
  ).toEqual([
    [null, ["Exported Items/extra/c.pdf"], true],
    [
      "Exported Items.bib",
      ["Exported Items/files/12/a.pdf", "Exported Items/files/13/b.pdf"],
      false,
    ],
  ]);
  // The snapshot it names waits for the batch's file list: not skipped.
  expect(plan.skipped).toEqual([]);
  expect(plan.unused).toEqual([]);
  expect(skippedListing(plan)).toBeNull();
});

it("makes a batch of each export put in on its own, in the order of their names", async () => {
  const ris = (title: string) => `TY  - JOUR\nTI  - ${title}\nER  - \n`;
  const plan = planDrop(
    await sortDrop([at("zeta.ris", ris("Z")), at("alpha.ris", ris("A"))]),
  );
  expect(
    plan.batches.map((b) => [b.export!.file.name, b.export!.format, b.pdfs]),
  ).toEqual([
    ["alpha.ris", "ris", []],
    ["zeta.ris", "ris", []],
  ]);
});

it("pairs with no export when two name the files: the PDFs go in the file batch, a loose export gives only its records, one in a folder is not used", async () => {
  const names = (key: string) =>
    `@article{${key},\n  title = {X},\n  file = {:lib/x.pdf:application/pdf}\n}\n`;
  const plan = planDrop(
    await sortDrop([
      at("mine.bib", names("a")),
      at("lib/theirs.bib", names("b")),
      at("lib/x.pdf"),
    ]),
  );
  expect(plan.ambiguous).toBe(true);
  expect(
    plan.batches.map((b) => [
      b.export?.file.name ?? null,
      b.pdfs.map((p) => p.path),
      b.pathFolders,
    ]),
  ).toEqual([
    [null, ["lib/x.pdf"], true],
    ["mine.bib", [], false],
  ]);
  expect(plan.unused.map((d) => d.path)).toEqual(["lib/theirs.bib"]);
});

it("counts skipped files by their three commonest extensions and the rest as 其他; an export that cannot go skips only itself", async () => {
  expect(
    extensionCounts([
      "a.caj",
      "b.caj",
      "c.CAJ",
      "d.ppt",
      "e.ppt",
      "f.rar",
      "g.zip",
      "h.md",
      "README",
    ]),
  ).toEqual([
    ["caj", 3],
    ["ppt", 2],
    ["md", 1],
    ["其他", 3],
  ]);
  expect(extensionCounts(["a.caj", "b.ppt"])).toEqual([
    ["caj", 1],
    ["ppt", 1],
  ]);
  // In the window no one can choose a format: a loose export it cannot
  // tell is skipped under why; the PDF beside it goes in.
  const plan = planDrop(
    await sortDrop([
      at("catalog.xml", '<?xml version="1.0"?>\n<catalog/>'),
      at("a.pdf"),
    ]),
    refusedInWindow,
  );
  expect(plan.batches.map((b) => [b.export, b.pdfs.length])).toEqual([
    [null, 1],
  ]);
  expect(skippedListing(plan)).toMatchObject({
    summary: "已跳过 1 个非 PDF 文件 · xml 1",
    groups: [
      {
        title: "格式无法识别，请打开“添加文献”，从该页放入并选择格式",
        lines: ["catalog.xml"],
      },
    ],
  });
});

it("names who started a batch: with the Web key the extension for collected pages and an Agent otherwise, by its name where it is kept; the rest as a task does", () => {
  const by = (
    initiated_by: string,
    rest: Partial<Parameters<typeof initiator>[0]> = {},
  ) =>
    initiator({
      initiated_by,
      source: null,
      request: {},
      ...rest,
    } as Parameters<typeof initiator>[0]);
  expect(
    by("web-key", {
      source: {
        system: "web-page",
        library_id: "web-page",
        identity: "local",
        name: "网页收藏",
      },
    }),
  ).toBe("浏览器扩展");
  expect(by("web-key", { request: { format: "web-page" } })).toBe("浏览器扩展");
  expect(
    by("web-key", {
      source: {
        system: "zotero",
        library_id: "users/4242",
        identity: "global",
        name: "我的文库",
      },
    }),
  ).toBe("Agent");
  expect(by("device:00000000-0000-4000-8000-0000000000e1")).toBe("Agent");
  expect(by("agent:Antigravity")).toBe("Antigravity");
  expect(by("account:a1/local:web")).toBe("本人");
  expect(by("local:web")).toBe("本人");
  expect(by("local:cli")).toBe("命令行");
  expect(by("local:mcp")).toBe("Agent");
});
