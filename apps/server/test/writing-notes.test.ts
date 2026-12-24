import type {
  WritingManuscript,
  WritingNote,
  WritingNotes,
} from "@sciretriever/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { NoteStore } from "../src/writing/note-store.js";
import { startWriting, type WritingAccount } from "./writing-fixture.js";

const TEXT = "One two three. One two four. The gap is wide.";
const code = (answer: { readonly json: unknown }) =>
  (answer.json as { code?: string }).code;

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const item of open.splice(0)) await item.close();
});

/** A manuscript of Ann's with Bob, who reviews it, and a page of hers. */
async function paper() {
  const writing = await startWriting();
  open.push(writing);
  const [ann, bob] = [writing.account("Ann"), writing.account("Bob")];
  const { manuscript_id: id, files } = await ann.create();
  await ann.share(id, bob, "reviewer");
  const page = await ann.open(id).ready();
  page.text().delete(0, page.text().length);
  page.text().insert(0, TEXT);
  await page.allSaved();
  await ann.history(id); // 2
  const post = (who: WritingAccount, path: string, body: unknown) =>
    who.call("POST", `manuscripts/${id}/${path}`, body);
  const add = async (quote: string, said?: object, who = bob) => {
    const answer = await post(who, "notes", page.noteOn(quote, said));
    expect(answer.status).toBe(200);
    return answer.json as WritingNote;
  };
  const settle = (note: WritingNote, state: string, who = ann) =>
    post(who, `notes/${note.note_id}`, { operation: "settle", state });
  const notes = async () =>
    ((await ann.call("GET", `manuscripts/${id}/notes`)).json as WritingNotes)
      .notes;
  /** The note as the server has it now, and its words in the page. */
  const words = async (note: WritingNote) =>
    page.wordsOf((await notes()).find((n) => n.note_id === note.note_id)!);
  const edit = async (from: string, to: string) => {
    const at = page.text().toString().indexOf(from);
    page.text().delete(at, from.length);
    page.text().insert(at, to);
    await page.allSaved();
  };
  return {
    ann,
    bob,
    id,
    page,
    post,
    add,
    settle,
    notes,
    words,
    edit,
    main: files[0]!,
  };
}

describe("a note", () => {
  it("is written, answered, changed, settled and deleted, and every page has it at once", async () => {
    const { ann, bob, id, page, post, add, settle, notes } = await paper();
    const note = await add("gap", { text: "Which one?" });
    expect(note).toMatchObject({
      quote: "gap",
      text: "Which one?",
      replacement: null,
      by: { account_id: bob.id, display_name: "Bob" },
      state: "open",
      settled_by: null,
      edited_at: null,
      replies: [],
    });
    const pushed = () => page.notes.get(note.note_id);
    await expect.poll(pushed).toEqual(note);
    const on = (who: WritingAccount, operation: object) =>
      post(who, `notes/${note.note_id}`, operation);
    await on(bob, { operation: "edit", text: "Which gap?", replacement: null });
    await on(ann, { operation: "reply", text: "The direct one." });
    expect(
      code(await bob.call("DELETE", `manuscripts/${id}/notes/${note.note_id}`)),
    ).toBe("writing-changed-since");
    // With no other words there is nothing to accept or decline.
    for (const state of ["accepted", "declined"])
      expect(code(await settle(note, state))).toBe("writing-input-invalid");
    await settle(note, "resolved");
    const now = (await settle(note, "resolved", bob)).json as WritingNote;
    expect(now).toMatchObject({
      text: "Which gap?",
      state: "resolved",
      settled_by: { display_name: "Ann" },
      replies: [{ by: { display_name: "Ann" }, text: "The direct one." }],
    });
    await expect.poll(pushed).toEqual(now);
    expect(await notes()).toEqual([now]);
    expect(
      code(await on(bob, { operation: "edit", text: "x", replacement: null })),
    ).toBe("writing-changed-since");
    expect((await settle(note, "open", bob)).json).toMatchObject({
      state: "open",
      settled_by: null,
      settled_at: null,
    });

    const second = await add("wide");
    const gone = `manuscripts/${id}/notes/${second.note_id}`;
    expect((await bob.call("DELETE", gone)).json).toEqual({});
    await expect.poll(() => page.notes.get(second.note_id)).toBeNull();
    expect(code(await bob.call("DELETE", gone))).toBe("writing-note-not-found");
  });

  it("is refused where its words are not", async () => {
    const { bob, page, post, main } = await paper();
    const good = page.noteOn("gap");
    const refused = async (body: object) =>
      code(await post(bob, "notes", { ...good, ...body }));
    expect(await refused({ quote: "gas" })).toBe("writing-changed-since");
    expect(await refused({ start: good.end, end: good.start })).toBe(
      "writing-input-invalid",
    );
    expect(await refused({ text: " " })).toBe("writing-input-invalid");
    expect(await refused({ replacement: "gap" })).toBe("writing-input-invalid");
    expect(
      await refused({ file_id: "00000000-0000-4000-8000-000000000000" }),
    ).toBe("writing-not-found");
    // Not a place in this text, or none at all.
    const files = page.doc.getMap<Y.Map<unknown>>("files");
    const other = await post(bob, "notes", {
      ...good,
      start: JSON.stringify({ tname: "files", assoc: 0 }),
    });
    expect(code(other)).toBe("writing-input-invalid");
    for (const start of ["{}", "x", '{"item":{"client":"a","clock":"b"}}'])
      expect(await refused({ start })).toBe("writing-input-invalid");
    // Written, but not here yet.
    expect(await refused({ start: '{"item":{"client":5,"clock":9}}' })).toBe(
      "writing-changed-since",
    );
    expect(files.has(main.file_id)).toBe(true);
  });

  it("stays on its words through what is done around them", async () => {
    const { ann, id, page, post, add, words, edit, main } = await paper();
    const second = await add("two four");
    const gap = await add("gap");
    await edit("One two three. ", "");
    await edit("wide", "narrow");
    // Right beside them, and at the same time from another page.
    const other = await ann.open(id).ready();
    const at = other.text().toString().indexOf("gap");
    other.text().insert(at + 3, "s");
    page.text().insert(at, "band-");
    await Promise.all([page.allSaved(), other.allSaved()]);
    await expect.poll(() => page.text().toString()).toContain("band-gaps");
    expect(await words(second)).toBe("two four");
    expect(await words(gap)).toBe("gap");

    await post(ann, "history/2/restore", {});
    await expect.poll(() => page.text().toString()).toBe(TEXT);
    expect(await words(second)).toBe("two four");
    expect(await words(gap)).toBe("gap");

    await post(ann, "files", { operation: "delete", file_id: main.file_id });
    expect(code(await post(ann, "notes", page.noteOn("wide")))).toBe(
      "writing-not-found",
    );
    await post(ann, "files", { operation: "restore", file_id: main.file_id });
    expect(await words(gap)).toBe("gap");
  });

  it("finds its words again when they are put back, by going back or undoing", async () => {
    const { ann, id, page, post, add, words, edit } = await paper();
    const second = await add("two four");
    const gap = await add("gap");
    // Each in a longer stretch that goes.
    await edit("One two four. The gap", "");
    expect(await words(gap)).toBe("");
    await post(ann, "history/2/restore", {});
    await expect.poll(() => page.text().toString()).toBe(TEXT);
    await expect.poll(() => words(gap)).toBe("gap");
    expect(await words(second)).toBe("two four");

    const undo = new Y.UndoManager(page.text());
    const at = page.text().toString().indexOf("two four");
    page.text().delete(at + 4, 30);
    await page.allSaved();
    expect(await words(second)).toBe("two ");
    undo.undo();
    await page.allSaved();
    expect(page.text().toString()).toBe(TEXT);
    await expect.poll(() => words(second)).toBe("two four");
    await expect.poll(() => words(gap)).toBe("gap");
    // One character alone, which its place begins at.
    undo.stopCapturing();
    page.text().delete(at, 1);
    await page.allSaved();
    expect(await words(second)).toBe("wo four");
    undo.undo();
    await page.allSaved();
    await expect.poll(() => words(second)).toBe("two four");

    // Of two who wrote, each with its own characters.
    const other = await ann.open(id).ready();
    other.text().insert(at, "A new ");
    await other.allSaved();
    await expect.poll(() => page.text().toString()).toContain("A new two");
    const both = await add("new two four");
    page.text().delete(at - 2, 24);
    await page.allSaved();
    expect(await words(both)).toBe("");
    undo.undo();
    await page.allSaved();
    await expect.poll(() => words(both)).toBe("new two four");
    await expect.poll(() => words(second)).toBe("two four");

    // The same words elsewhere are not the ones it was about.
    await edit("The gap", "");
    page.text().insert(0, "A gap. ");
    await page.allSaved();
    expect(await words(gap)).toBe("");
  });
});

describe("writing where there are notes", () => {
  it("does not go through them, however much is put in at once", async () => {
    const { page, add } = await paper();
    await add("gap");
    const read = [
      vi.spyOn(NoteStore.prototype, "notes"),
      vi.spyOn(NoteStore.prototype, "quote"),
      vi.spyOn(NoteStore.prototype, "anchors"),
    ];
    page.text().insert(5, "写作");
    await page.allSaved();
    page.text().delete(5, 2);
    page.text().insert(5, "a longer passage, pasted");
    await page.allSaved();
    for (const spy of read) expect(spy).not.toHaveBeenCalled();
  });
});

describe("accepting", () => {
  it("puts the words in under the name of who accepts, and settles the note", async () => {
    const { ann, bob, id, page, add, settle, main } = await paper();
    const note = await add("The gap is wide", {
      replacement: "The band gap is wide",
    });
    expect((await settle(note, "accepted")).json).toMatchObject({
      state: "accepted",
      by: { display_name: "Bob" },
      settled_by: { display_name: "Ann" },
    });
    await expect
      .poll(() => page.text().toString())
      .toBe(TEXT.replace("The gap", "The band gap"));
    // Twice is once.
    await settle(note, "accepted");
    expect(code(await settle(note, "declined"))).toBe("writing-changed-since");
    const [now] = await ann.history(id);
    expect(now?.by).toEqual([{ account_id: ann.id, display_name: "Ann" }]);
    const { files } = await bob.changes(id, now!.version - 1, now!.version);
    expect(files[0]?.changes?.filter((c) => c.kind !== "keep")).toEqual([
      { kind: "insert", text: "band ", by: ann.id },
    ]);
    expect(files[0]?.file_id).toBe(main.file_id);
  });

  it("changes nothing when the words are others or gone, or it cannot be stored", async () => {
    const { ann, id, page, post, add, settle, notes, edit, main } =
      await paper();
    const refused = async (note: WritingNote) => {
      const before = page.text().toString();
      expect(code(await settle(note, "accepted"))).toBe(
        "writing-changed-since",
      );
      expect(
        (await notes()).find((n) => n.note_id === note.note_id)?.state,
      ).toBe("open");
      expect(
        (
          await ann.call("GET", `manuscripts/${id}/files/${main.file_id}`)
        ).bytes.toString(),
      ).toBe(before);
    };
    const changed = await add("three", { replacement: "3" });
    await edit("hre", "xx");
    await refused(changed);
    const gone = await add("wide", { replacement: "narrow" });
    await edit("wide", "");
    await refused(gone);

    const note = await add("gap", { replacement: "band gap" });
    const before = page.text().toString();
    vi.spyOn(NoteStore.prototype, "settle").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    expect((await settle(note, "accepted")).status).toBe(503);
    expect(
      (
        await ann.call("GET", `manuscripts/${id}/files/${main.file_id}`)
      ).bytes.toString(),
    ).toBe(before);
    expect((await notes()).at(-1)?.state).toBe("open");

    await post(ann, "files", { operation: "delete", file_id: main.file_id });
    expect(code(await settle(note, "accepted"))).toBe("writing-changed-since");
    await post(ann, "files", { operation: "restore", file_id: main.file_id });
    expect((await settle(note, "accepted")).status).toBe(200);
    const manuscript = (await ann.call("GET", `manuscripts/${id}`))
      .json as WritingManuscript;
    expect(manuscript.files).toHaveLength(1);
  });
});
