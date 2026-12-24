import { chmod, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  WRITING_CLOSE,
  WRITING_DOC,
  WRITING_SYNC,
  type WritingManuscript,
  type WritingManuscriptList,
} from "@sciretriever/contracts";
import * as encoding from "lib0/encoding";
import { writeUpdate } from "y-protocols/sync";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { FileMirror } from "../src/writing/mirror.js";
import { Rooms, type Peer } from "../src/writing/rooms.js";
import { WritingStore } from "../src/writing/store.js";
import { startWriting } from "./writing-fixture.js";

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const item of open.splice(0)) await item.close();
});
async function start(...args: Parameters<typeof startWriting>) {
  const writing = await startWriting(...args);
  open.push(writing);
  return writing;
}

describe("the shared document", () => {
  it("brings together what two pages wrote apart, and loses neither", async () => {
    const writing = await start();
    const ann = writing.account("Ann");
    const { manuscript_id } = await ann.create();
    const [a, b] = [ann.open(manuscript_id), ann.open(manuscript_id)];
    await a.ready();
    await b.ready();
    a.text().insert(0, "shared ");
    await a.allSaved();
    await expect.poll(() => b.text().toString()).toContain("shared ");

    await a.goOffline();
    await b.goOffline();
    a.text().insert(7, "from a ");
    b.text().insert(7, "from b ");
    a.text().insert(0, "% ");
    const [c, d] = [
      ann.open(manuscript_id, a.doc),
      ann.open(manuscript_id, b.doc),
    ];
    await c.allSaved();
    await d.allSaved();
    await expect.poll(() => c.text().toString()).toBe(d.text().toString());
    await expect.poll(() => c.text().toString()).toContain("from b ");
    expect(d.text().toString()).toContain("from a ");
    expect(d.text().toString()).toMatch(/^% shared /u);
  });

  it("refuses a page that changes anything but text, and keeps the rest", async () => {
    const writing = await start();
    const ann = writing.account("Ann");
    const { manuscript_id, files } = await ann.create();
    const fileId = files[0]!.file_id;
    const other = await ann.open(manuscript_id).ready();
    const breaks: ((doc: Y.Doc) => void)[] = [
      (doc) => doc.getMap(WRITING_DOC.files).delete(fileId),
      (doc) =>
        doc
          .getMap<Y.Map<unknown>>(WRITING_DOC.files)
          .get(fileId)!
          .set(WRITING_DOC.path, "../x.tex"),
      (doc) =>
        doc.getMap(WRITING_DOC.files).set("new", new Y.Map([["path", "a"]])),
      (doc) => doc.getMap("elsewhere").set("a", 1),
      (doc) =>
        (
          doc
            .getMap<Y.Map<unknown>>(WRITING_DOC.files)
            .get(fileId)!
            .get("text") as Y.Text
        ).insertEmbed(0, { hidden: true }),
    ];
    for (const [i, breakIt] of breaks.entries()) {
      const page = await ann.open(manuscript_id).ready();
      // In one go: what was sent before the refused change is kept.
      page.text().insert(0, `kept${i} `);
      breakIt(page.doc);
      await expect.poll(() => page.closed).toBe(WRITING_CLOSE.invalid);
      expect(page.saved).toBeLessThan(page.sent);
    }
    const garbage = await ann.open(manuscript_id).ready();
    garbage.socket.send(Buffer.from([0, 2, 3, 255, 255, 255]));
    await expect.poll(() => garbage.closed).toBe(WRITING_CLOSE.invalid);

    await expect
      .poll(() => other.text().toString())
      .toMatch(/^kept4 kept3 kept2 kept1 kept0 /u);
    expect(other.closed).toBeNull();
    const now = (await ann.call("GET", `manuscripts/${manuscript_id}`))
      .json as WritingManuscript;
    expect(now.files.map((file) => [file.file_id, file.path])).toEqual([
      [fileId, "main.tex"],
    ]);
  });

  it("does not count a change it cannot place until all that is missing has come", async () => {
    const writing = await start();
    const ann = writing.account("Ann");
    const { manuscript_id } = await ann.create();
    const page = await ann.open(manuscript_id).ready();
    // The first of two changes is lost on the way.
    const updates: Uint8Array[] = [];
    page.synced = false;
    page.doc.on("update", (update: Uint8Array) => updates.push(update));
    page.text().insert(0, "one ");
    page.text().insert(4, "two ");
    page.synced = true;
    const told: number[] = [];
    page.socket.on("message", (data: Buffer) => {
      if (data[0] === WRITING_SYNC.saved) told.push(data[1]!);
    });
    page.sent++;
    page.send((encoder) => writeUpdate(encoder, updates[1]!));
    await expect.poll(() => page.text().toString()).toMatch(/^one two /u);
    // The process asked for the rest, and only that answer counts both.
    await expect.poll(() => told).toEqual([3]);
    expect(page.sent).toBe(3);
    const file = await ann.call(
      "GET",
      `manuscripts/${manuscript_id}/files/${[...page.doc.getMap("files").keys()][0]}`,
    );
    expect(file.bytes.toString()).toMatch(/^one two /u);
  });

  it("tells nobody of a change that could not be written", async () => {
    const writing = await start();
    await writing.stop();
    const store = WritingStore.open(writing.root);
    store.remember("ann", "Ann");
    const doc = new Y.Doc();
    const text = new Y.Text("start");
    doc.getMap("files").set(
      "f",
      new Y.Map<unknown>([
        ["path", "a.tex"],
        ["kind", "text"],
        ["text", text],
      ]),
    );
    store.create({
      manuscript_id: "m",
      title: "t",
      account_id: "ann",
      document: Y.encodeStateAsUpdate(doc),
      assets: [],
    });
    const rooms = new Rooms(store, new FileMirror(writing.root, (s) => s));
    const heard: Uint8Array[][] = [[], []];
    const codes: number[] = [];
    const peers = heard.map(
      (messages): Peer => ({
        accountId: "ann",
        displayName: "Ann",
        canWrite: true,
        send: (message) => messages.push(message),
        close: (code) => codes.push(code),
      }),
    );
    for (const peer of peers) rooms.join("m", peer);
    const before = heard.map((messages) => messages.length);
    let update!: Uint8Array;
    doc.on("update", (value: Uint8Array) => (update = value));
    text.insert(5, " more");
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, WRITING_SYNC.sync);
    writeUpdate(encoder, update);
    const append = store.append.bind(store);
    store.append = () => {
      throw new Error("disk full");
    };
    rooms.receive("m", peers[0]!, encoding.toUint8Array(encoder));
    await expect.poll(() => codes).toEqual([1011, 1011]);
    expect(heard.map((messages) => messages.length)).toEqual(before);

    store.append = append;
    const [file] = rooms.files("m");
    expect(file).toMatchObject({ text: "start" });
    await rooms.close();
    store.close();
  });

  it("makes a version's changes one, and reads the same back", async () => {
    const writing = await start();
    const ann = writing.account("Ann");
    const { manuscript_id } = await ann.create();
    const page = await ann.open(manuscript_id).ready();
    for (let i = 0; i < 60; i++) {
      page.text().insert(0, String(i % 10));
      await page.allSaved();
    }
    const written = page.text().toString();
    await page.goOffline();
    await ann.history(manuscript_id);
    await writing.stop();
    const store = WritingStore.open(writing.root);
    const { updates } = store.document(manuscript_id);
    expect(updates).toHaveLength(1);
    const doc = new Y.Doc();
    for (const update of updates) Y.applyUpdate(doc, update);
    const [file] = doc.getMap<Y.Map<unknown>>("files").values();
    expect(String(file!.get("text"))).toBe(written);
    store.close();
  });
});

describe("the plain files", () => {
  it("follow every change, and never through a link", async () => {
    const writing = await start();
    const ann = writing.account("Ann");
    const { manuscript_id: id, files } = await ann.create();
    const plain = (path: string) => join(writing.root, "files", id, path);
    const text = (path: string) =>
      readFile(plain(path), "utf8").catch(() => null);
    const page = await ann.open(id).ready();
    page.text().insert(0, "% first\n");
    await expect.poll(() => text("main.tex")).toMatch(/^% first\n/u);

    const outside = join(writing.home, "outside.txt");
    await writeFile(outside, "mine");
    await ann.call(
      "PUT",
      `manuscripts/${id}/files?path=fig/a.png`,
      Buffer.from([1, 2]),
    );
    await expect
      .poll(() =>
        stat(plain("fig/a.png")).then(
          (s) => s.size,
          () => 0,
        ),
      )
      .toBe(2);
    await symlink(outside, plain("notes.txt"));
    await ann.call(
      "PUT",
      `manuscripts/${id}/files?path=notes.txt`,
      Buffer.from("notes"),
    );
    await expect.poll(() => text("notes.txt")).toBe("notes");
    expect(await readFile(outside, "utf8")).toBe("mine");

    await ann.call("POST", `manuscripts/${id}/files`, {
      operation: "rename",
      file_id: files[0]!.file_id,
      path: "text/paper.tex",
    });
    await ann.call("POST", `manuscripts/${id}/files`, {
      operation: "delete-folder",
      path: "fig",
    });
    await expect.poll(() => text("text/paper.tex")).toMatch(/^% first\n/u);
    await expect.poll(() => text("main.tex")).toBeNull();
    await expect
      .poll(() =>
        stat(plain("fig")).then(
          () => true,
          () => false,
        ),
      )
      .toBe(false);
  });

  it("that cannot be written do not stop writing, and are made up for later", async () => {
    const writing = await start();
    const ann = writing.account("Ann");
    const { manuscript_id: id } = await ann.create();
    const folder = join(writing.root, "files", id);
    await expect
      .poll(() =>
        stat(join(folder, "main.tex")).then(
          () => true,
          () => false,
        ),
      )
      .toBe(true);
    await chmod(folder, 0o500);
    const page = await ann.open(id).ready();
    page.text().insert(0, "\\cite{a}");
    await page.allSaved();
    await new Promise((done) => setTimeout(done, 800));
    await chmod(folder, 0o700);
    // The list wants the counts, which that change did not get to.
    const list = (await ann.call("GET", "manuscripts"))
      .json as WritingManuscriptList;
    expect(list.manuscripts[0]).toMatchObject({
      cited: 1,
      missing_citations: 1,
    });
    expect(await readFile(join(folder, "main.tex"), "utf8")).toMatch(
      /^\\cite\{a\}/u,
    );
  });
});
