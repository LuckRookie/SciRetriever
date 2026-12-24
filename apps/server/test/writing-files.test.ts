import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { strToU8, unzipSync, zipSync, type Zippable } from "fflate";
import type {
  WritingImportResult,
  WritingManuscript,
  WritingManuscriptList,
  WritingManuscriptSummary,
} from "@sciretriever/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startWriting, type WritingAccount } from "./writing-fixture.js";

let writing: Awaited<ReturnType<typeof startWriting>>;
let ann: WritingAccount;
beforeAll(async () => {
  writing = await startWriting();
  ann = writing.account("安妮");
});
afterAll(() => writing.close());

const code = (answer: { readonly json: unknown }) =>
  (answer.json as { code: string }).code;
const importing = (bytes: Uint8Array, title = "Imported") =>
  ann.call(
    "POST",
    `manuscripts/import?title=${encodeURIComponent(title)}`,
    Buffer.from(bytes),
  );
const paths = (manuscript: WritingManuscript) =>
  manuscript.files.map((file) => file.path);

/** Every byte of the central directory's entry for `name` can be set. */
function inDirectory(
  zip: Uint8Array,
  name: string,
  set: (at: number, bytes: Buffer) => void,
) {
  const bytes = Buffer.from(zip);
  const at = bytes.lastIndexOf(name) - 46;
  set(at, bytes);
  return bytes;
}

const TEX =
  "\\documentclass{article}\n\\begin{document}\nHi \\cite{a, b}.\n\\end{document}\n";

describe("importing", () => {
  it("takes what is a manuscript, says what it left out, and exports the same bytes", async () => {
    const png = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 7919) % 251);
    const latin1 = Uint8Array.from([0x63, 0x61, 0x66, 0xe9]);
    const archive: Zippable = {
      "main.tex": strToU8(TEX),
      "refs.bib": strToU8("@article{a, title={T}}\n"),
      "章节/引言.tex": strToU8("\ufeff引言\n"),
      "figures/plot.png": png,
      "figures/plot.pdf": strToU8("%PDF a figure"),
      "old.tex": latin1,
      "data/run.log": strToU8("measured"),
      "main.pdf": strToU8("%PDF"),
      // Compiled by itself and put into the text: a figure.
      "figures/scheme.tex": strToU8(TEX),
      "figures/scheme.pdf": strToU8("%PDF scheme"),
      "main.aux": strToU8("x"),
      "main.bbl": strToU8("x"),
      ".git/config": strToU8("x"),
      "../up.tex": strToU8("x"),
      "/etc/abs.tex": strToU8("x"),
      "link.tex": [strToU8("/etc/passwd"), { os: 3, attrs: 0o120777 << 16 }],
    };
    const answer = await importing(zipSync(archive), "图与 文");
    expect(answer.status).toBe(201);
    const { manuscript, skipped } = answer.json as WritingImportResult;
    expect(manuscript).toMatchObject({
      title: "图与 文",
      role: "owner",
      updated_by: "安妮",
      members: [{ account_id: ann.id, display_name: "安妮", role: "owner" }],
    });
    expect(
      Object.fromEntries(manuscript.files.map((f) => [f.path, f.kind])),
    ).toEqual({
      "main.tex": "text",
      "refs.bib": "text",
      "章节/引言.tex": "text",
      "figures/plot.png": "asset",
      "figures/plot.pdf": "asset",
      "figures/scheme.tex": "text",
      "figures/scheme.pdf": "asset",
      "old.tex": "asset",
      "data/run.log": "asset",
    });
    expect(
      manuscript.files.find((f) => f.file_id === manuscript.main_file)?.path,
    ).toBe("main.tex");
    expect(Object.fromEntries(skipped.map((s) => [s.path, s.reason]))).toEqual({
      "main.pdf": "build-product",
      "main.aux": "build-product",
      "main.bbl": "build-product",
      ".git/config": "hidden",
      "../up.tex": "unsafe-path",
      "/etc/abs.tex": "unsafe-path",
      "link.tex": "link",
    });

    const exported = await ann.call(
      "GET",
      `manuscripts/${manuscript.manuscript_id}/export`,
    );
    expect(exported.headers["content-disposition"]).toContain(
      encodeURIComponent("图与 文.zip"),
    );
    const first = unzipSync(exported.bytes);
    for (const path of paths(manuscript))
      expect(Buffer.from(first[path]!)).toEqual(
        Buffer.from(archive[path] as Uint8Array),
      );
    const again = (await importing(exported.bytes)).json as WritingImportResult;
    expect(again.skipped).toEqual([]);
    const second = unzipSync(
      (
        await ann.call(
          "GET",
          `manuscripts/${again.manuscript.manuscript_id}/export`,
        )
      ).bytes,
    );
    expect(second).toEqual(first);

    const list = (await ann.call("GET", "manuscripts"))
      .json as WritingManuscriptList;
    expect(list.manuscripts[0]).toMatchObject({
      cited: 2,
      missing_citations: 1,
    });
  });

  it("refuses whole an archive that is encrypted, broken or too large, and leaves nothing", async () => {
    const before = await readdir(join(writing.root, "assets"));
    const good = zipSync({
      "a.png": new Uint8Array(1000).fill(7),
      "main.tex": strToU8(TEX),
    });
    const bomb = zipSync({
      "main.tex": strToU8(TEX),
      "b.png": new Uint8Array(30_000_000),
    });
    const refused: [string, Uint8Array, number, string][] = [
      [
        "encrypted",
        inDirectory(good, "main.tex", (at, b) => b.writeUInt16LE(1, at + 8)),
        400,
        "writing-archive-invalid",
      ],
      [
        "another checksum",
        inDirectory(good, "main.tex", (at, b) => b.writeUInt32LE(1, at + 16)),
        400,
        "writing-archive-invalid",
      ],
      // Says 10 bytes, holds thirty million.
      [
        "a bomb that hides",
        inDirectory(bomb, "b.png", (at, b) => b.writeUInt32LE(10, at + 24)),
        400,
        "writing-archive-invalid",
      ],
      [
        "a bomb that says so",
        inDirectory(bomb, "b.png", (at, b) =>
          b.writeUInt32LE(200_000_000, at + 24),
        ),
        413,
        "writing-too-large",
      ],
      [
        "cut off",
        good.subarray(0, good.length - 30),
        400,
        "writing-archive-invalid",
      ],
      ["no zip", strToU8("hello"), 400, "writing-archive-invalid"],
      [
        "2001 files",
        zipSync(
          Object.fromEntries(
            Array.from({ length: 2001 }, (_, i) => [
              `${i}.txt`,
              new Uint8Array(1),
            ]),
          ),
        ),
        413,
        "writing-too-large",
      ],
      [
        "a text over 4 MB",
        zipSync({ "a.tex": new Uint8Array(4 * 1024 * 1024 + 1).fill(97) }),
        413,
        "writing-too-large",
      ],
      [
        "a file that is a folder too",
        zipSync({ a: strToU8("x"), "a/b.tex": strToU8("x") }),
        409,
        "writing-path-taken",
      ],
    ];
    const count = async () =>
      ((await ann.call("GET", "manuscripts")).json as WritingManuscriptList)
        .manuscripts.length;
    const manuscripts = await count();
    for (const [name, bytes, status, expected] of refused) {
      const answer = await importing(bytes);
      expect([name, answer.status, code(answer)]).toEqual([
        name,
        status,
        expected,
      ]);
    }
    expect(await count()).toBe(manuscripts);
    expect(await readdir(join(writing.root, "assets"))).toEqual(before);
    expect(await readdir(join(writing.root, "incoming"))).toEqual([]);
  });

  it("keeps a .bbl that is the only bibliography there is", async () => {
    const { manuscript, skipped } = (
      await importing(
        zipSync({ "main.tex": strToU8(TEX), "main.bbl": strToU8("x") }),
      )
    ).json as WritingImportResult;
    expect(paths(manuscript)).toEqual(["main.bbl", "main.tex"]);
    expect(skipped).toEqual([]);
  });
});

describe("files", () => {
  it("are made, moved and deleted, and no two have one path", async () => {
    const { manuscript_id: id, files } = await ann.create();
    const main = files.find((f) => f.path === "main.tex")!;
    const change = (operation: Record<string, unknown>) =>
      ann.call("POST", `manuscripts/${id}/files`, operation);
    const put = (path: string, bytes: Buffer) =>
      ann.call(
        "PUT",
        `manuscripts/${id}/files?path=${encodeURIComponent(path)}`,
        bytes,
      );

    expect(
      paths(
        (await change({ operation: "create", path: "Main.tex" }))
          .json as WritingManuscript,
      ),
    ).toContain("Main.tex");
    await change({ operation: "create", path: "refs.bib" });
    for (const [path, status] of [
      ["main.tex", 409],
      ["main.tex/a.tex", 409],
      ["../a.tex", 400],
      [".hidden.tex", 400],
      ["a.png", 400],
    ] as const)
      expect((await change({ operation: "create", path })).status).toBe(status);

    const figure = await put("fig/a.svg", Buffer.from("<svg/>"));
    expect(figure.json).toMatchObject({
      path: "fig/a.svg",
      kind: "asset",
      bytes: 6,
    });
    const { file_id } = figure.json as { file_id: string };
    expect((await put("fig/a.svg", Buffer.from("<svg />"))).json).toMatchObject(
      { file_id, bytes: 7 },
    );
    const served = await ann.call("GET", `manuscripts/${id}/files/${file_id}`);
    expect(served.bytes.toString()).toBe("<svg />");
    expect(served.headers["content-security-policy"]).toContain("sandbox");
    expect((await put("fig", Buffer.from("x"))).status).toBe(409);

    // A text and one that is none may take each other's place.
    expect(
      (await put("notes.txt", Buffer.from("a\r\nb\rc"))).json,
    ).toMatchObject({ kind: "text", bytes: 5 });
    expect(
      (await put("notes.txt", Buffer.from([0xff, 0xfe]))).json,
    ).toMatchObject({ kind: "asset", bytes: 2 });
    expect((await put("notes.txt", Buffer.from("again"))).json).toMatchObject({
      kind: "text",
      sha256: null,
    });
    expect(
      (await put("big.tex", Buffer.alloc(4 * 1024 * 1024 + 1, 97))).status,
    ).toBe(413);

    expect(
      paths(
        (
          await change({
            operation: "rename-folder",
            from: "fig",
            to: "text/fig",
          })
        ).json as WritingManuscript,
      ),
    ).toContain("text/fig/a.svg");
    expect(
      (await change({ operation: "rename", file_id, path: "notes.txt" }))
        .status,
    ).toBe(409);
    expect(
      (await change({ operation: "rename-folder", from: "fig", to: "x" }))
        .status,
    ).toBe(404);
    const left = (await change({ operation: "delete-folder", path: "text" }))
      .json as WritingManuscript;
    expect(paths(left)).toEqual([
      "Main.tex",
      "main.tex",
      "notes.txt",
      "refs.bib",
    ]);

    // Chosen, then deleted: the one found takes its place.
    const other = left.files.find((f) => f.path === "Main.tex")!.file_id;
    const update = (body: unknown) =>
      ann.call("POST", `manuscripts/${id}`, body);
    expect(
      (await update({ main_file: other, engine: "xelatex", title: " New " }))
        .json,
    ).toMatchObject({
      main_file: other,
      engine: "xelatex",
      title: "New",
    });
    const refs = left.files.find((f) => f.path === "refs.bib")!.file_id;
    expect(code(await update({ main_file: refs }))).toBe(
      "writing-main-file-needed",
    );
    expect(code(await update({ title: " " }))).toBe("writing-input-invalid");
    expect(
      (await change({ operation: "delete", file_id: other })).json,
    ).toMatchObject({
      main_file: main.file_id,
    });
  });

  it("of a deleted manuscript come back with it", async () => {
    const { manuscript_id: id } = await ann.create();
    const page = await ann.open(id).ready();
    page.text().insert(0, "% last words\n");
    await page.allSaved();
    const deleted = await ann.call("POST", `manuscripts/${id}/delete`);
    expect(
      (deleted.json as WritingManuscriptSummary).deleted_at,
    ).not.toBeNull();
    await expect.poll(() => page.closed).toBe(4404);
    expect((await ann.call("GET", `manuscripts/${id}`)).status).toBe(404);
    const gone = (await ann.call("GET", "manuscripts?deleted=1"))
      .json as WritingManuscriptList;
    expect(gone.manuscripts.map((m) => m.manuscript_id)).toEqual([id]);
    expect(
      (await ann.call("POST", `manuscripts/${id}/restore`)).json,
    ).toMatchObject({ deleted_at: null });
    expect((await ann.open(id).ready()).text().toString()).toMatch(
      /^% last words\n/u,
    );
  });
});

describe("another's manuscript", () => {
  it("looks like none at all, on every path", async () => {
    const eve = writing.account("Eve");
    const { manuscript_id: id, files } = await ann.create();
    const file = files[0]!.file_id;
    const calls: [string, string, unknown?][] = [
      ["GET", ""],
      ["POST", "", { title: "mine" }],
      ["POST", "/delete"],
      ["POST", "/restore"],
      ["GET", "/export"],
      ["POST", "/files", { operation: "create", path: "a.tex" }],
      ["PUT", "/files?path=a.tex", Buffer.from("a")],
      ["GET", `/files/${file}`],
      ["POST", "/cite", { bibtex: "@misc{a, title={T}}" }],
      ["GET", "/compile"],
      ["POST", "/compile"],
      ["GET", "/pdf/x"],
      ["GET", `/place?compile_id=x&file_id=${file}&line=1`],
      ["GET", "/source?compile_id=x&page=1&x=1&y=1"],
      ["PUT", `/members/${eve.id}`, { role: "owner" }],
      ["DELETE", `/members/${ann.id}`],
      ["GET", "/history"],
      ["GET", "/history/changes?from=0&to=1"],
      ["GET", `/history/1/files/${file}`],
      ["POST", "/history/1", { name: "mine" }],
      ["POST", "/history/1/restore", {}],
      ["GET", "/notes"],
      ["POST", "/notes", {}],
      ["POST", "/notes/x", { operation: "reply", text: "x" }],
      ["DELETE", "/notes/x"],
    ];
    for (const [method, path, body] of calls)
      for (const manuscript of [id, "00000000-0000-4000-8000-000000000000"]) {
        const answer = await eve.call(
          method,
          `manuscripts/${manuscript}${path}`,
          body,
        );
        expect([method, path, answer.status, answer.json]).toEqual([
          method,
          path,
          404,
          { code: "writing-not-found" },
        ]);
      }
    const page = eve.open(id);
    await expect.poll(() => page.closed).toBe(4404);
    expect(page.doc.getMap("files").size).toBe(0);
    expect(page.statuses).toEqual([]);
    expect(
      ((await eve.call("GET", "manuscripts")).json as WritingManuscriptList)
        .manuscripts,
    ).toEqual([]);

    const key = await ann.call("GET", `manuscripts/${id}`, undefined, {
      "x-sciretriever-bearer": "1",
    });
    expect([key.status, code(key)]).toEqual([403, "writing-forbidden"]);
  });
});
