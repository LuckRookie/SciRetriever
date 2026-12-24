import { copyFile, mkdir, mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  WritingChange,
  WritingFileChange,
  WritingManuscript,
} from "@sciretriever/contracts";
import { unzipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { HistoryStore } from "../src/writing/history-store.js";
import { WritingStore } from "../src/writing/store.js";
import { startWriting, type WritingAccount } from "./writing-fixture.js";

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const item of open.splice(0)) await item.close();
});
async function start(...args: Parameters<typeof startWriting>) {
  const writing = await startWriting(...args);
  open.push(writing);
  return writing;
}

const side = (changes: readonly WritingChange[], not: WritingChange["kind"]) =>
  changes
    .filter((change) => change.kind !== not)
    .map((change) => change.text)
    .join("");
const code = (answer: { readonly json: unknown }) =>
  (answer.json as { code?: string }).code;
/** By account id, whom a test calls by name. */
const said = (
  file: WritingFileChange | undefined,
  ...accounts: WritingAccount[]
) =>
  file?.changes
    ?.filter((change) => change.kind !== "keep")
    .map((change) => [
      change.kind,
      change.text,
      accounts.find((account) => account.id === change.by)?.name ?? null,
    ]);

describe("the versions of a manuscript", () => {
  it("say truly who wrote what after writing at once, apart and over each other", async () => {
    const writing = await start();
    const accounts = ["Ann", "Bob", "Cy"].map((name) => writing.account(name));
    const [ann] = accounts;
    const { manuscript_id: id, files } = await ann!.create();
    for (const other of accounts.slice(1))
      await ann!.share(id, other, "editor");
    // Each writes with letters nobody else uses.
    const letters = ["abcdefgh", "ABCDEFGH", "12345678"];
    const docs = accounts.map(() => new Y.Doc());
    const pages = await Promise.all(
      accounts.map((account, i) => account.open(id, docs[i]).ready()),
    );
    pages[0]!.text().delete(0, pages[0]!.text().length);
    await pages[0]!.allSaved();
    await ann!.history(id);

    let seed = 7;
    const roll = (below: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return Math.floor((seed / 0x80000000) * below);
    };
    const scribble = (who: number) => {
      const text = pages[who]!.text();
      for (let i = 0; i < 12; i++) {
        const at = roll(text.length + 1);
        if (roll(3) === 0) text.delete(at, Math.min(roll(9), text.length - at));
        else text.insert(at, letters[who]!.slice(0, 1 + roll(7)));
      }
    };
    for (let round = 0; round < 8; round++) {
      const away = roll(4);
      if (away < 3) await pages[away]!.goOffline();
      for (const who of [0, 1, 2]) scribble(who);
      await Promise.all(
        pages.map((page, who) => (who === away ? null : page.allSaved())),
      );
      // Some of it lies between what one wrote apart and when it arrived.
      if (round % 2) await ann!.history(id);
      if (away < 3) {
        scribble(away);
        pages[away] = await accounts[away]!.open(id, docs[away]).ready();
      }
      if (round % 3 === 0) await ann!.history(id);
    }
    await Promise.all(pages.map((page) => page.allSaved()));
    await expect
      .poll(() => new Set(pages.map((page) => page.text().toString())).size)
      .toBe(1);

    const versions = await ann!.history(id);
    const newest = versions[0]!.version;
    expect(versions.map((v) => v.version)).toEqual(
      Array.from({ length: newest }, (_, i) => newest - i),
    );
    expect(newest).toBeGreaterThan(6);
    const texts = [""];
    for (let v = 1; v <= newest; v++)
      texts.push(
        (
          await ann!.call(
            "GET",
            `manuscripts/${id}/history/${v}/files/${files[0]!.file_id}`,
          )
        ).bytes.toString(),
      );
    expect(texts.at(-1)).toBe(pages[1]!.text().toString());
    for (let from = 1; from < newest; from++)
      for (let to = from + 1; to <= newest; to++) {
        const { files: changed } = await ann!.changes(id, from, to);
        const changes = changed[0]?.changes ?? [];
        if (!changed.length) expect(texts[from]).toBe(texts[to]);
        else {
          expect(side(changes, "insert")).toBe(texts[from]);
          expect(side(changes, "delete")).toBe(texts[to]);
        }
        for (const { kind, text, by } of changes)
          if (kind === "insert") {
            const who = accounts.findIndex((account) => account.id === by);
            expect([...text].every((c) => letters[who]?.includes(c))).toBe(
              true,
            );
          }
      }
  });

  it("are kept while someone writes, when the last page goes, and not for nothing", async () => {
    const writing = await start({ versionMs: 150 });
    const ann = writing.account("Ann");
    const { manuscript_id: id } = await ann.create();
    // Asking for the list would make one; this does not.
    const there = (version: number) =>
      expect
        .poll(
          async () =>
            (
              await ann.call(
                "GET",
                `manuscripts/${id}/history/changes?from=0&to=${version}`,
              )
            ).status,
        )
        .toBe(200);
    await there(1);
    const page = await ann.open(id).ready();
    page.text().insert(0, "while writing ");
    await there(2);
    await writing.stop();

    const later = await start({ home: writing.home });
    const again = later.account("Ann", ann.id);
    const last = await again.open(id).ready();
    last.text().insert(0, "and gone ");
    await last.allSaved();
    await last.goOffline();
    await expect
      .poll(
        async () =>
          (
            await again.call(
              "GET",
              `manuscripts/${id}/history/changes?from=2&to=3`,
            )
          ).status,
      )
      .toBe(200);
    const known = await again.history(id);
    expect(known.map((v) => [v.version, v.reason])).toEqual([
      [3, "written"],
      [2, "written"],
      [1, "created"],
    ]);

    // Written and deleted again, or deleted and undone: nothing came of it.
    const idle = await again.open(id).ready();
    idle.text().insert(0, "x");
    idle.text().delete(0, 1);
    idle.text().delete(0, 4);
    await idle.allSaved();
    idle.text().insert(0, "and ");
    await idle.allSaved();
    expect(await again.history(id)).toEqual(known);
  });

  it("tell whose each change is, of files too, and take a name", async () => {
    const writing = await start();
    const [ann, bob] = [writing.account("Ann"), writing.account("Bob")];
    const { manuscript_id: id, files } = await ann.create();
    await ann.share(id, bob, "editor");
    const main = files[0]!.file_id;
    const a = await ann.open(id).ready();
    const b = await bob.open(id).ready();
    a.text().insert(0, "The gap is wide.\n");
    await a.allSaved();
    await expect.poll(() => b.text().toString()).toContain("wide");
    await ann.history(id);
    b.text().delete(11, 4);
    b.text().insert(11, "4.2 eV");
    await b.allSaved();
    const put = (path: string, bytes: Buffer) =>
      bob.call("PUT", `manuscripts/${id}/files?path=${path}`, bytes);
    await put("gap.png", Buffer.from([1]));
    const [now] = await ann.history(id);
    expect(now).toMatchObject({
      version: 3,
      reason: "written",
      restored: null,
      by: [{ account_id: bob.id, display_name: "Bob" }],
      files: [
        { path: "gap.png", state: "added", inserted: 0, deleted: 0 },
        { file_id: main, state: "changed", inserted: 6, deleted: 4 },
      ],
    });
    const of = async (from: number, to: number, path = "main.tex") =>
      (await ann.changes(id, from, to)).files.find((f) => f.path === path);
    expect(said(await of(2, 3), ann, bob)).toEqual([
      ["delete", "wide", "Bob"],
      ["insert", "4.2 eV", "Bob"],
    ]);
    expect(said(await of(1, 3), ann, bob)).toEqual([
      ["insert", "The gap is ", "Ann"],
      ["insert", "4.2 eV", "Bob"],
      ["insert", ".\n", "Ann"],
    ]);

    // Moved, replaced, deleted.
    const change = (operation: Record<string, unknown>) =>
      bob.call("POST", `manuscripts/${id}/files`, operation);
    await change({ operation: "rename", file_id: main, path: "paper.tex" });
    await put("gap.png", Buffer.from([2]));
    await ann.history(id);
    expect(await of(3, 4, "paper.tex")).toMatchObject({
      path_before: "main.tex",
      state: "changed",
    });
    expect(await of(3, 4, "gap.png")).toMatchObject({
      state: "changed",
      changes: null,
    });
    await change({ operation: "delete", file_id: main });
    await ann.history(id);
    const gone = await of(4, 5, "paper.tex");
    expect(gone?.state).toBe("deleted");
    expect(said(gone, ann, bob)).toEqual([
      ["delete", a.text("paper.tex").toString(), "Bob"],
    ]);
    // Over both its coming and its going there is nothing to tell.
    expect(await of(0, 5, "paper.tex")).toBeUndefined();

    const name = (version: number, value: string | null) =>
      ann.call("POST", `manuscripts/${id}/history/${version}`, { name: value });
    expect((await name(4, "Sent")).json).toMatchObject({
      version: 4,
      name: "Sent",
    });
    expect((await name(4, null)).json).toMatchObject({ name: null });
    expect(code(await name(9, "x"))).toBe("writing-version-not-found");
  });

  it("name all who had a part in a file, not the last alone", async () => {
    const writing = await start();
    const [ann, bob] = [writing.account("Ann"), writing.account("Bob")];
    const { manuscript_id: id, files } = await ann.create();
    await ann.share(id, bob, "editor");
    const main = files[0]!.file_id;
    const change = (who: WritingAccount, operation: Record<string, unknown>) =>
      who.call("POST", `manuscripts/${id}/files`, operation);
    const put = (who: WritingAccount, path: string, byte: number) =>
      who.call(
        "PUT",
        `manuscripts/${id}/files?path=${path}`,
        Buffer.from([byte, 0xff]),
      );
    /** Who had a part in the newest version, and whose its changes are said to be. */
    const newest = async () => {
      const [now] = await ann.history(id);
      const { files: changed, people } = await ann.changes(
        id,
        now!.version - 1,
        now!.version,
      );
      expect(people).toEqual(now!.by);
      return [
        now!.by.map((person) => person.display_name).sort(),
        ...changed.map((file) =>
          said(file, ann, bob)?.map(([kind, , by]) => [kind, by]),
        ),
      ];
    };
    await change(ann, { operation: "delete", file_id: main });
    await newest();
    await change(ann, { operation: "restore", file_id: main });
    await change(bob, { operation: "rename", file_id: main, path: "p.tex" });
    expect(await newest()).toEqual([["Ann", "Bob"], [["insert", "Ann"]]]);
    await put(ann, "a.png", 1);
    const { file_id } = (await put(ann, "b.png", 1)).json as {
      file_id: string;
    };
    await change(bob, { operation: "rename", file_id, path: "c.png" });
    expect((await newest())[0]).toEqual(["Ann", "Bob"]);
    // Bob moves it, then Ann gives it other content where it is.
    await change(bob, { operation: "rename", file_id, path: "d.png" });
    await put(ann, "d.png", 2);
    expect((await newest())[0]).toEqual(["Ann", "Bob"]);
    await change(bob, { operation: "rename", file_id: main, path: "q.tex" });
    await change(ann, { operation: "delete", file_id: main });
    expect(await newest()).toEqual([["Ann", "Bob"], [["delete", "Ann"]]]);
    // There and back again is no part in it.
    await change(bob, { operation: "rename", file_id, path: "e.png" });
    await change(bob, { operation: "rename", file_id, path: "d.png" });
    await put(ann, "a.png", 2);
    expect((await newest())[0]).toEqual(["Ann"]);
  });

  it("wait when one cannot be kept, and writing does not", async () => {
    const writing = await start();
    const ann = writing.account("Ann");
    const { manuscript_id: id } = await ann.create();
    await ann.history(id);
    const page = await ann.open(id).ready();
    page.text().insert(0, "kept ");
    await page.allSaved();
    vi.spyOn(HistoryStore.prototype, "keep").mockRejectedValueOnce(
      new Error("disk full"),
    );
    expect(await ann.history(id)).toHaveLength(1);
    page.text().insert(5, "still ");
    await page.allSaved();
    const [now] = await ann.history(id);
    expect(now).toMatchObject({ version: 2, files: [{ inserted: 11 }] });
  });
});

describe("going back", () => {
  async function paper() {
    const writing = await start();
    const [ann, bob] = [writing.account("Ann"), writing.account("Bob")];
    const { manuscript_id: id, files } = await ann.create();
    await ann.share(id, bob, "editor");
    const page = await ann.open(id).ready();
    const write = async (at: number, cut: number, text: string) => {
      page.text().delete(at, cut);
      page.text().insert(at, text);
      await page.allSaved();
    };
    await write(0, page.text().length, "One two three four five.");
    await ann.history(id); // 2
    const restore = (version: number, body: unknown = {}) =>
      bob.call("POST", `manuscripts/${id}/history/${version}/restore`, body);
    const change = (operation: Record<string, unknown>) =>
      ann.call("POST", `manuscripts/${id}/files`, operation);
    return { ann, bob, id, page, write, restore, change, main: files[0]! };
  }

  it("puts back the whole manuscript, and leaves alone what did not differ", async () => {
    const { ann, id, page, restore, change, main } = await paper();
    await ann.call(
      "PUT",
      `manuscripts/${id}/files?path=a.png`,
      Buffer.from("1"),
    );
    await change({ operation: "create", path: "old.tex" });
    const old = (await ann.call("GET", `manuscripts/${id}`))
      .json as WritingManuscript;
    await ann.history(id); // 3
    await ann.call(
      "PUT",
      `manuscripts/${id}/files?path=a.png`,
      Buffer.from("2"),
    );
    await change({
      operation: "delete",
      file_id: old.files.find((f) => f.path === "old.tex")!.file_id,
    });
    await change({ operation: "create", path: "new.tex" });
    await change({ operation: "rename", file_id: main.file_id, path: "m.tex" });
    const text = page.text("m.tex");
    text.insert(0, "Zero ");
    text.insert(text.length, " Six.");
    text.delete(text.toString().indexOf("two "), 4);
    await page.allSaved();
    // Someone's cursor between two places that go back.
    const cursor = Y.createRelativePositionFromTypeIndex(
      text,
      text.toString().indexOf("three") + 2,
    );

    const answer = await restore(3);
    expect(answer.status).toBe(200);
    const back = answer.json as WritingManuscript;
    expect(back.files.map(({ path, sha256 }) => [path, sha256])).toEqual(
      old.files.map(({ path, sha256 }) => [path, sha256]),
    );
    expect(back.deleted_files).toMatchObject([
      { path: "new.tex", deleted_by: "Bob" },
    ]);
    await expect.poll(() => text.toString()).toBe("One two three four five.");
    const at = Y.createAbsolutePositionFromRelativePosition(cursor, page.doc);
    expect(at?.index).toBe("One two th".length);

    const versions = await ann.history(id);
    expect(versions.slice(0, 2)).toMatchObject([
      {
        version: 5,
        reason: "restored",
        restored: { version: 3, file_id: null, change: false },
        by: [{ display_name: "Bob" }],
      },
      { version: 4, reason: "written", restored: null },
    ]);
    expect((await ann.changes(id, 3, 5)).files).toEqual([]);
    // The same again changes nothing, and is no version.
    await restore(3);
    expect(await ann.history(id)).toEqual(versions);

    // And what was undone can be had again, the new file too.
    const forth = (await restore(4)).json as WritingManuscript;
    expect(forth.files.map((f) => f.path)).toEqual([
      "a.png",
      "m.tex",
      "new.tex",
    ]);
    await expect
      .poll(() => text.toString())
      .toBe("Zero One three four five. Six.");
  });

  it("puts back one file alone, and not over another", async () => {
    const { ann, id, page, write, restore, change, main } = await paper();
    await change({ operation: "create", path: "other.tex" });
    await write(0, 3, "Eins");
    await change({ operation: "delete", file_id: main.file_id });
    await change({ operation: "create", path: "main.tex" });
    const body = { file_id: main.file_id };
    expect(code(await restore(2, body))).toBe("writing-path-taken");
    const taken = (
      (await ann.call("GET", `manuscripts/${id}`)).json as WritingManuscript
    ).files.find((f) => f.path === "main.tex")!;
    await change({ operation: "delete", file_id: taken.file_id });
    const back = (await restore(2, body)).json as WritingManuscript;
    expect(back.files.map((f) => f.path)).toEqual(["main.tex", "other.tex"]);
    await expect
      .poll(() =>
        page.doc
          .getMap<Y.Map<unknown>>("files")
          .get(main.file_id)
          ?.get("text")
          ?.toString(),
      )
      .toBe("One two three four five.");
    expect((await ann.history(id))[0]).toMatchObject({
      restored: { version: 2, file_id: main.file_id, change: false },
      files: [{ path: "main.tex", state: "added" }],
    });
    expect(code(await restore(2, { file_id: taken.file_id }))).toBe(
      "writing-not-found",
    );
    expect(code(await restore(7))).toBe("writing-version-not-found");
  });

  it("takes back one place where it stands now, unless it was changed since", async () => {
    const { ann, id, page, write, restore, main } = await paper();
    await write(4, 3, "2");
    await write(6, 5, "3");
    await ann.history(id); // 3
    const [file] = (await ann.changes(id, 2, 3)).files;
    const index = (text: string) =>
      file!.changes!.findIndex((change) => change.text === text);
    const body = (text: string) => ({
      file_id: main.file_id,
      change: { from: 2, index: index(text) },
    });
    // Elsewhere, and not yet in any version.
    await write(0, 0, "Before. ");
    expect((await restore(3, body("two"))).status).toBe(200);
    await expect
      .poll(() => page.text().toString())
      .toBe("Before. One two 3 four five.");
    expect((await ann.history(id))[0]).toMatchObject({
      restored: { version: 3, file_id: main.file_id, change: true },
    });
    // It is as it was; there is nothing of it left to take back.
    expect(code(await restore(3, body("2")))).toBe("writing-changed-since");
    await write(16, 1, "3.0");
    expect(code(await restore(3, body("3")))).toBe("writing-changed-since");
    expect(
      code(
        await restore(3, {
          file_id: main.file_id,
          change: { from: 2, index: index("One ") },
        }),
      ),
    ).toBe("writing-input-invalid");
  });
});

describe("a deleted file", () => {
  it("counts nowhere, takes what was written in it apart, and comes back", async () => {
    const writing = await start();
    const [ann, bob] = [writing.account("Ann"), writing.account("Bob")];
    const { manuscript_id: id, files } = await ann.create();
    await ann.share(id, bob, "editor");
    const main = files[0]!.file_id;
    const change = async (operation: Record<string, unknown>) =>
      ann.call("POST", `manuscripts/${id}/files`, operation);
    const away = await bob.open(id).ready();
    await away.goOffline();
    away.text().insert(0, "\\cite{offline}");

    const left = (await change({ operation: "delete", file_id: main }))
      .json as WritingManuscript;
    expect(left).toMatchObject({
      files: [],
      main_file: null,
      deleted_files: [{ file_id: main, path: "main.tex", deleted_by: "Ann" }],
    });
    const back = await bob.open(id, away.doc).ready();
    await back.allSaved();
    expect(
      (await ann.call("GET", `manuscripts/${id}/files/${main}`)).status,
    ).toBe(404);
    expect(
      unzipSync((await ann.call("GET", `manuscripts/${id}/export`)).bytes),
    ).toEqual({});
    expect((await ann.call("GET", "manuscripts")).json).toMatchObject({
      manuscripts: [{ cited: 0 }],
    });

    await change({ operation: "create", path: "main.tex" });
    expect(code(await change({ operation: "restore", file_id: main }))).toBe(
      "writing-path-taken",
    );
    const restored = (
      await change({ operation: "restore", file_id: main, path: "old.tex" })
    ).json as WritingManuscript;
    expect(restored.files.map((f) => f.path)).toEqual(["main.tex", "old.tex"]);
    expect(restored.deleted_files).toEqual([]);
    expect(back.text("old.tex").toString()).toMatch(/^\\cite\{offline\}/u);
    expect((await change({ operation: "restore", file_id: main })).status).toBe(
      404,
    );
    const now = (await ann.history(id))[0]!.version;
    const { files: changed } = await ann.changes(id, 1, now);
    expect(
      said(
        changed.find((file) => file.file_id === main),
        ann,
        bob,
      ),
    ).toEqual([["insert", "\\cite{offline}", "Bob"]]);
  });
});

describe("a database of version 1", () => {
  const ids = [1, 2].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
  const V1 = resolve("tests/fixtures/writing/writing-v1.sqlite");
  async function old() {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-writing-v1-"));
    const root = join(home, ".sciretriever", "writing");
    await mkdir(root, { recursive: true });
    await copyFile(V1, join(root, "writing.sqlite"));
    // Of the copy: reading a database leaves files beside it.
    return { home, root, before: read(join(root, "writing.sqlite")) };
  }
  const read = (path: string) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return [
        db.prepare("PRAGMA user_version").get(),
        ...[
          "manuscripts",
          "members",
          "document_merged",
          "document_updates",
        ].map((table) =>
          db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all(),
        ),
      ];
    } finally {
      db.close();
    }
  };

  it("is copied aside, then goes on with all that is known of who wrote", async () => {
    const { home, root, before } = await old();
    const writing = await start({ home });
    const copy = join(root, "writing.sqlite.v1");
    expect(read(copy)).toEqual(before);
    expect((await stat(copy)).mode & 0o777).toBe(0o600);

    const ann = writing.account("安妮", "00000000-0000-4000-8000-00000000000a");
    const bob = writing.account("鲍勃", "00000000-0000-4000-8000-00000000000b");
    await ann.share(ids[0]!, bob, "reviewer");
    const [first, second] = ids;
    expect(await ann.history(first!)).toMatchObject([
      { version: 1, reason: "written", files: [{}, {}, {}] },
    ]);
    const merged = `\\documentclass{article}\n\\begin{document}\nThe gap.\n\\end{document}\n${Array.from({ length: 10 }, (_, i) => `% merged ${i}\n`).join("")}`;
    const [, main] = (await ann.changes(first!, 0, 1)).files;
    expect(said(main, ann, bob)).toEqual([
      ["insert", merged, null],
      ["insert", "% loose, by ann\n", "安妮"],
      ["insert", "% loose, by bob\n", "鲍勃"],
    ]);
    const notes = await ann.call("GET", `manuscripts/${second}/notes`);
    expect(notes.json).toEqual({ notes: [] });
    const page = await ann.open(second!).ready();
    page.text().insert(0, "Zero.\n");
    await page.allSaved();
    // What was there before the page came is a version of its own.
    expect(await ann.history(second!)).toHaveLength(2);
    const of = async (from: number, to: number) =>
      said((await ann.changes(second!, from, to)).files[0], ann, bob);
    expect(await of(0, 1)).toEqual([["insert", "One.\nTwo.\n", "安妮"]]);
    expect(await of(0, 2)).toEqual([["insert", "Zero.\nOne.\nTwo.\n", "安妮"]]);
  });

  it("is left as it was when it cannot be changed", async () => {
    const { root, before } = await old();
    const path = join(root, "writing.sqlite");
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE version_texts(x)");
    db.close();
    expect(() => WritingStore.open(root)).toThrow(/version_texts/u);
    expect(read(path)).toEqual(before);
  });
});
