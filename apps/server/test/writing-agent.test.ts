import { copyFile, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  WRITING_AGENT_LIMITS,
  type WritingAgentHere,
  type WritingAgentManuscript,
  type WritingManuscript,
  type WritingNote,
  type WritingNotes,
} from "@sciretriever/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import * as Y from "yjs";
import { encodePortalHeaderValue } from "../src/workbench/access.js";
import { NoteStore } from "../src/writing/note-store.js";
import { startWriting, type WritingAccount } from "./writing-fixture.js";

const TEXT = "One two three.\nOne two four.\nThe gap is wide.\n";
const code = (answer: { readonly json: unknown }) =>
  (answer.json as { code?: string }).code;

const open: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of open.splice(0).reverse()) await close();
});

/** An account's Agent asks, as the portal asks for it; with no name, the account does. */
const asAgent =
  (who: WritingAccount, name: string | null = "Claude 代码") =>
  (method: string, path: string, body?: unknown) =>
    who.call(
      method,
      `agent/${path}`,
      body,
      name === null
        ? {}
        : { "x-sciretriever-agent-name": encodePortalHeaderValue(name) },
    );

/** Ann's manuscript, open to Agents, that Bob reviews, and a page of hers. */
async function paper(agents = true) {
  const writing = await startWriting();
  open.push(() => writing.close());
  const [ann, bob, cy] = ["安妮", "鲍勃", "Cy"].map((name) =>
    writing.account(name),
  ) as [WritingAccount, WritingAccount, WritingAccount];
  const { manuscript_id: id, files } = await ann.create("机密的题名");
  await ann.share(id, bob, "reviewer");
  const set = (who: WritingAccount, on: boolean) =>
    who.call("POST", `manuscripts/${id}`, { agents: on });
  if (agents) expect((await set(ann, true)).status).toBe(200);
  const page = await ann.open(id).ready();
  page.text().delete(0, page.text().length);
  page.text().insert(0, TEXT);
  await page.allSaved();
  const claude = asAgent(bob);
  const file_id = files[0]!.file_id;
  const asked = (quote: string, said: object = {}) => ({
    file_id,
    quote,
    at: page.text().toString().indexOf(quote),
    text: "Why?",
    replacement: null,
    ...said,
  });
  const add = async (quote: string, said?: object, ask = claude) => {
    const answer = await ask(
      "POST",
      `manuscripts/${id}/notes`,
      asked(quote, said),
    );
    expect([answer.status, code(answer)]).toEqual([200, undefined]);
    return answer.json as WritingNote;
  };
  const on = (note: WritingNote, operation: object, ask = claude) =>
    ask("POST", `manuscripts/${id}/notes/${note.note_id}`, operation);
  const settle = (note: WritingNote, state: string, who = ann) =>
    who.call("POST", `manuscripts/${id}/notes/${note.note_id}`, {
      operation: "settle",
      state,
    });
  const notes = async () =>
    ((await ann.call("GET", `manuscripts/${id}/notes`)).json as WritingNotes)
      .notes;
  const read = async (ask = claude) =>
    (await ask("GET", `manuscripts/${id}`)).json as WritingAgentManuscript;
  /** The texts as they are on disk, by path. */
  const texts = async () => {
    const { manuscript, texts: all } = await read();
    return Object.fromEntries(
      manuscript.files.map((file) => [
        file.path,
        all.find((one) => one.file_id === file.file_id)?.text,
      ]),
    );
  };
  return {
    writing,
    ann,
    bob,
    cy,
    id,
    file_id,
    set,
    page,
    claude,
    asked,
    add,
    on,
    settle,
    notes,
    read,
    texts,
  };
}

describe("a database from before Agents", () => {
  const read = (path: string) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const tables = db
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
        .all()
        .map((row) => String(row.name))
        .sort();
      return [
        db.prepare("PRAGMA user_version").get(),
        ...tables.map((table) => [
          table,
          db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all(),
        ]),
      ];
    } finally {
      db.close();
    }
  };

  it.each([1, 2])(
    "of version %i is copied aside and goes on, closed to Agents",
    async (version) => {
      const home = await mkdtemp(join(tmpdir(), "sciretriever-writing-old-"));
      open.push(() => rm(home, { recursive: true, force: true }));
      const root = join(home, ".sciretriever", "writing");
      await mkdir(root, { recursive: true });
      const path = join(root, "writing.sqlite");
      await copyFile(
        resolve(`tests/fixtures/writing/writing-v${version}.sqlite`),
        path,
      );
      const before = read(path);
      const writing = await startWriting({ home });
      open.push(() => writing.stop());
      const copies = (await readdir(root)).filter((name) =>
        name.startsWith("writing.sqlite.v"),
      );
      expect(copies).toEqual([`writing.sqlite.v${version}`]);
      const copy = join(root, copies[0]!);
      expect(read(copy)).toEqual(before);
      expect((await stat(copy)).mode & 0o777).toBe(0o600);

      const ann = writing.account(
        "安妮",
        "00000000-0000-4000-8000-00000000000a",
      );
      const id = "00000000-0000-4000-8000-000000000001";
      expect((await ann.call("GET", `manuscripts/${id}`)).json).toMatchObject({
        agents: false,
      });
      const listed = (await asAgent(ann)("GET", "manuscripts")).json;
      expect(listed).toEqual({
        manuscripts: [],
        not_open: version === 1 ? 2 : 1,
      });
      await ann.call("POST", `manuscripts/${id}`, { agents: true });
      const { notes } = (await asAgent(ann)("GET", `manuscripts/${id}`))
        .json as WritingAgentManuscript;
      if (version === 2)
        expect(notes).toMatchObject([
          {
            quote: "gap",
            agent: null,
            cites: [],
            place: { line: 3 },
            replies: [{ agent: null, text: "The direct one." }],
          },
          { quote: "wide", replacement: "1.4 eV", agent: null, cites: [] },
        ]);
      const page = await ann.open(id).ready();
      const quote = page.text().toString().slice(0, 3);
      const answer = await asAgent(ann)("POST", `manuscripts/${id}/notes`, {
        ...page.noteOn(quote),
        start: undefined,
        end: undefined,
        at: 0,
      });
      expect(answer.json).toMatchObject({ agent: "Claude 代码" });
    },
  );
});

describe("whether Agents may come in", () => {
  it("is off at first; then nothing of the manuscript is seen but that there is one", async () => {
    const p = await paper(false);
    const { ann, bob, cy, id, file_id, set, page, claude, add } = p;
    page.awareness.setLocalState({ cursor: null });
    await expect.poll(() => page.present).toHaveLength(1);
    const nobody = "00000000-0000-4000-8000-000000000000";
    const note = (
      await bob.call("POST", `manuscripts/${id}/notes`, page.noteOn("gap"))
    ).json as WritingNote;
    const paths = (on: string): [string, string, unknown?][] => [
      ["GET", `manuscripts/${on}`],
      ["GET", `manuscripts/${on}/files/${file_id}`],
      ["POST", `manuscripts/${on}/notes`, p.asked("gap")],
      [
        "POST",
        `manuscripts/${on}/notes/${note.note_id}`,
        { operation: "reply", text: "So." },
      ],
      ["DELETE", `manuscripts/${on}/notes/${note.note_id}`],
    ];
    /** Refused everywhere, and just as for none. */
    const unseen = async (who: WritingAccount, listed: object) => {
      const ask = asAgent(who);
      for (const on of [id, nobody])
        for (const [method, path, body] of paths(on)) {
          const answer = await ask(method, path, body);
          expect([path, answer.status, answer.json]).toEqual([
            path,
            404,
            { code: "writing-not-found" },
          ]);
        }
      const answer = await ask("GET", "manuscripts");
      expect(answer.json).toEqual({ manuscripts: [], ...listed });
    };
    await unseen(ann, { not_open: 1 });
    await unseen(bob, { not_open: 1 });
    await unseen(cy, { not_open: 0 });
    expect((await asAgent(ann)("GET", "here")).json).toEqual({
      manuscripts: [],
      not_open: 1,
      not_open_last_used: expect.stringMatching(/^\d{4}-.*Z$/u),
    });

    await set(ann, true);
    expect((await claude("GET", "manuscripts")).json).toMatchObject({
      manuscripts: [{ title: "机密的题名", role: "reviewer", agents: true }],
      not_open: 0,
    });
    const said = await add("gap");
    await unseen(cy, { not_open: 0 });
    // Closed again, and what was said stays.
    await set(ann, false);
    await unseen(bob, { not_open: 1 });
    expect((await p.notes()).map((one) => one.note_id)).toContain(said.note_id);
    await set(ann, true);
    await ann.call("POST", `manuscripts/${id}/delete`);
    await unseen(ann, { not_open: 0 });
    await ann.call("POST", `manuscripts/${id}/restore`);
    await ann.call("DELETE", `manuscripts/${id}/members/${bob.id}`);
    await unseen(bob, { not_open: 0 });
  });

  it("is the owner's to say, whoever that is now", async () => {
    const { ann, bob, id, set, claude } = await paper();
    for (const role of ["viewer", "reviewer", "editor"] as const) {
      await ann.share(id, bob, role);
      expect(code(await set(bob, false))).toBe("writing-forbidden");
    }
    await ann.share(id, bob, "owner");
    expect(code(await set(ann, false))).toBe("writing-forbidden");
    expect((await claude("GET", `manuscripts/${id}`)).status).toBe(200);
    expect((await set(bob, false)).json).toMatchObject({ agents: false });
    // It is no change of the rest.
    expect(
      (await bob.call("GET", `manuscripts/${id}`)).json as WritingManuscript,
    ).toMatchObject({ title: "机密的题名", engine: null });
  });
});

describe("what an Agent may do", () => {
  it("is no more than its account may, and never to change the manuscript", async () => {
    const { ann, bob, id, file_id, claude, add, asked, settle, texts } =
      await paper();
    for (const role of ["viewer", "reviewer", "editor", "owner"] as const) {
      // The last, since then she no longer can.
      await ann.share(id, bob, role);
      const may = role === "viewer" ? 403 : 200;
      const mine = role === "viewer" ? null : await add("gap");
      const anns = await add("wide", {}, asAgent(ann));
      const at = `manuscripts/${id}/notes`;
      for (const [method, path, status, body] of [
        ["GET", "manuscripts", 200],
        ["GET", "here", 200],
        ["GET", `manuscripts/${id}`, 200],
        ["GET", `manuscripts/${id}/files/${file_id}`, 200],
        ["POST", at, may, asked("gap")],
        [
          "POST",
          `${at}/${anns.note_id}`,
          may,
          { operation: "reply", text: "x" },
        ],
        [
          "POST",
          `${at}/${anns.note_id}`,
          403,
          { operation: "edit", text: "x", replacement: null },
        ],
        ["DELETE", `${at}/${anns.note_id}`, 403],
        ...(mine
          ? ([
              [
                "POST",
                `${at}/${mine.note_id}`,
                200,
                { operation: "edit", text: "x", replacement: null },
              ],
              [
                "POST",
                `${at}/${mine.note_id}`,
                400,
                { operation: "settle", state: "resolved" },
              ],
              ["DELETE", `${at}/${mine.note_id}`, 200],
            ] as const)
          : []),
        // There are no such paths, whatever the account may do.
        ["POST", `manuscripts/${id}`, 404, { agents: false }],
        ["POST", `manuscripts/${id}/files`, 404, {}],
        ["POST", `manuscripts/${id}/cite`, 404, {}],
        ["POST", `manuscripts/${id}/compile`, 404],
        ["GET", `manuscripts/${id}/history`, 404],
        ["POST", "manuscripts", 404, { title: "T" }],
        ["GET", "status", 404],
      ] as const)
        expect([
          role,
          method,
          path,
          (await claude(method, path, body)).status,
        ]).toEqual([role, method, path, status]);
      expect((await settle(anns, "resolved")).status).toBe(200);
    }
    expect((await texts())["main.tex"]).toBe(TEXT);
  });

  it("is on its own paths alone, and nobody else has those", async () => {
    const { writing, ann, id, file_id } = await paper();
    for (const path of ["manuscripts", `manuscripts/${id}`, "here"])
      expect((await asAgent(ann, null)("GET", path)).status).toBe(404);
    const name = { "x-sciretriever-agent-name": "Claude" };
    for (const [method, path, body] of [
      ["GET", "manuscripts"],
      ["GET", `manuscripts/${id}`],
      ["GET", `manuscripts/${id}/files/${file_id}`],
      ["POST", `manuscripts/${id}`, { title: "Another" }],
      ["GET", `accounts/${ann.id}/manuscripts`],
      ["GET", "status"],
    ] as const)
      expect([path, (await ann.call(method, path, body, name)).status]).toEqual(
        [path, 404],
      );
    for (const more of [
      { "x-sciretriever-agent-name": "" },
      { ...name, "x-sciretriever-bearer": "1" },
    ])
      for (const path of ["agent/manuscripts", "manuscripts"])
        expect((await ann.call("GET", path, undefined, more)).status).toBe(403);
    const socket = new WebSocket(
      `ws+unix://${writing.socketPath}:/api/writing/manuscripts/${id}/sync`,
      { headers: { ...ann.headers, ...name } },
    );
    const refused = await new Promise((done) => socket.once("error", done));
    expect(String(refused)).toContain("403");
  });
});

describe("reading", () => {
  it("gives the manuscript as it is at one moment, and where the notes are", async () => {
    const { ann, id, page, claude, add, read, file_id } = await paper();
    const upload = (path: string, bytes: Buffer) =>
      ann.call("PUT", `manuscripts/${id}/files?path=${path}`, bytes);
    await upload("own.cls", Buffer.from("% class"));
    await upload("notes.md", Buffer.from("# Later"));
    await upload("a.png", Buffer.from([1, 0, 2]));
    await add("wide");
    await add("three", { replacement: "3" });
    page.text().insert(0, "New.\n");
    page.text().delete(page.text().toString().indexOf("wide"), 4);
    await page.allSaved();
    const now = page.text().toString();

    const all = await read();
    expect(all.manuscript).toMatchObject({
      title: "机密的题名",
      role: "reviewer",
      main_file: null,
    });
    const of = (path: string) =>
      all.manuscript.files.find((file) => file.path === path)!.file_id;
    expect(all.texts).toEqual([
      { file_id, text: now },
      { file_id: of("notes.md"), text: "# Later" },
    ]);
    const at = now.indexOf("three");
    const gone = now.indexOf("The gap is ") + "The gap is ".length;
    expect(all.notes).toMatchObject([
      { quote: "wide", place: { from: gone, to: gone, line: 4 } },
      { quote: "three", place: { from: at, to: at + 5, line: 2 } },
    ]);
    expect(all.compile).toEqual({ latest: null, pdf: null });

    const file = (path: string) =>
      claude("GET", `manuscripts/${id}/files/${of(path)}`);
    expect((await file("own.cls")).json).toEqual({
      file_id: of("own.cls"),
      path: "own.cls",
      text: "% class",
    });
    expect((await file("a.png")).status).toBe(404);
  });

  it("says where its account is, last used first, and nobody else", async () => {
    const { ann, bob, id, page, file_id } = await paper();
    const here = async (who = ann) =>
      (await asAgent(who)("GET", "here")).json as WritingAgentHere;
    // Open, with no cursor said yet.
    expect(await here()).toEqual({
      manuscripts: [
        {
          ...{ manuscript_id: id, title: "机密的题名" },
          ...{ last_used: null, cursors: [] },
        },
      ],
      ...{ not_open: 0, not_open_last_used: null },
    });
    expect(await here(bob)).toEqual({
      ...{ manuscripts: [], not_open: 0, not_open_last_used: null },
    });
    const before = Date.now();
    const long = `${"long line\n".repeat(400)}end`;
    const point = (on: typeof page, anchor: number, head = anchor) => {
      const position = (index: number) =>
        Y.createRelativePositionFromTypeIndex(on.text(), index);
      on.awareness.setLocalState({
        cursor: { file_id, anchor: position(anchor), head: position(head) },
      });
    };
    const second = await ann.open(id).ready();
    const from = TEXT.indexOf("two four");
    // Chosen backwards, over the end of a line.
    point(page, from + 14, from);
    await expect
      .poll(async () => (await here()).manuscripts[0]?.cursors)
      .toEqual([
        {
          file_id,
          path: "main.tex",
          from,
          to: from + 14,
          line: 2,
          last_line: 3,
          selected: "two four.\nThe ",
        },
      ]);
    const used = Date.parse((await here()).manuscripts[0]!.last_used!);
    expect(used).toBeGreaterThanOrEqual(before - 1);
    expect(used).toBeLessThanOrEqual(Date.now() + 1);
    point(second, 0);
    await expect
      .poll(async () =>
        (await here()).manuscripts[0]?.cursors.map((c) => [c.line, c.selected]),
      )
      .toEqual([
        [1, ""],
        [2, "two four.\nThe "],
      ]);
    // It follows what is written before it; a long one is cut.
    page.text().insert(0, long);
    await page.allSaved();
    point(page, 0, long.length);
    await expect
      .poll(async () => (await here()).manuscripts[0]?.cursors[0])
      .toEqual({
        file_id,
        path: "main.tex",
        from: 0,
        to: long.length,
        line: 1,
        last_line: 401,
        selected: long.slice(0, WRITING_AGENT_LIMITS.selected),
      });
    // What is no place in a text is none.
    for (const cursor of [
      { file_id, anchor: { tname: "files" }, head: { tname: "files" } },
      { file_id, anchor: "x", head: null },
      { file_id, anchor: { item: { client: "a", clock: 0 } }, head: {} },
      { file_id: "no", anchor: 1, head: 1 },
      7,
    ]) {
      second.awareness.setLocalState({ cursor });
      await expect
        .poll(async () => (await here()).manuscripts[0]?.cursors.length)
        .toBe(1);
      point(second, 0);
      await expect
        .poll(async () => (await here()).manuscripts[0]?.cursors.length)
        .toBe(2);
    }

    const other = (await ann.create("另一份")).manuscript_id;
    await ann.open(other).ready();
    expect(await here()).toMatchObject({ not_open: 1 });
    expect(JSON.stringify(await here())).not.toContain("另一份");
  });
});

describe("a note by an Agent", () => {
  it("is on the words it read, wherever they are by now, when it is plain which", async () => {
    const { bob, id, page, claude, add, asked, file_id } = await paper();
    const note = await add("two four", { text: "", replacement: "2 4" });
    expect(note).toMatchObject({
      by: { account_id: bob.id, display_name: "鲍勃" },
      agent: "Claude 代码",
      cites: [],
    });
    expect(page.wordsOf(note)).toBe("two four");
    await expect.poll(() => page.notes.get(note.note_id)).toEqual(note);
    // The second of two, by where it is.
    const second = await add("One two", { at: TEXT.lastIndexOf("One two") });
    const before = page.text().toString();
    page.text().insert(0, "Moved. ");
    await page.allSaved();
    expect(
      Y.createAbsolutePositionFromRelativePosition(
        Y.createRelativePositionFromJSON(JSON.parse(second.start)),
        page.doc,
      )!.index,
    ).toBe(7 + TEXT.lastIndexOf("One two"));

    // Read before that was written.
    const late = await add("gap", { at: before.indexOf("gap") });
    expect(page.wordsOf(late)).toBe("gap");
    const refused = async (said: object) =>
      code(await claude("POST", `manuscripts/${id}/notes`, said));
    expect(
      await refused(asked("One two", { at: before.lastIndexOf("One two") })),
    ).toBe("writing-changed-since");
    expect(await refused(asked("gone", { at: 3 }))).toBe(
      "writing-changed-since",
    );
    for (const said of [
      { text: " " },
      { replacement: "gap" },
      { at: -1 },
      { start: "x" },
    ])
      expect(await refused(asked("gap", said))).toBe("writing-input-invalid");
    expect(await refused(asked("gap", { file_id: id }))).toBe(
      "writing-not-found",
    );
    expect(await refused(asked("gap", { file_id }))).toBeUndefined();
  });

  it("is changed and taken back by that Agent; its account may only take it back", async () => {
    const { ann, bob, id, claude, add, on, settle, notes } = await paper();
    const codex = asAgent(bob, "Codex");
    const edit = { operation: "edit", text: "Better.", replacement: null };
    const remove = (note: WritingNote, ask = claude) =>
      ask("DELETE", `manuscripts/${id}/notes/${note.note_id}`);
    const byHand = (who: WritingAccount, note: WritingNote, body?: object) =>
      who.call(
        body ? "POST" : "DELETE",
        `manuscripts/${id}/notes/${note.note_id}`,
        body,
      );
    const note = await add("gap");
    expect((await on(note, edit)).json).toMatchObject({ text: "Better." });
    // Another Agent of his, the same name of someone else's, and himself.
    for (const ask of [codex, asAgent(ann)]) {
      expect(code(await on(note, edit, ask))).toBe("writing-forbidden");
      expect(code(await remove(note, ask))).toBe("writing-forbidden");
    }
    expect(code(await byHand(bob, note, edit))).toBe("writing-forbidden");
    expect((await byHand(bob, note)).status).toBe(200);
    expect(await notes()).toEqual([]);
    // Nor does an Agent touch what he wrote.
    const page = await bob.open(id).ready();
    const his = (
      await bob.call("POST", `manuscripts/${id}/notes`, page.noteOn("gap"))
    ).json as WritingNote;
    expect(code(await on(his, edit))).toBe("writing-forbidden");
    expect(code(await remove(his))).toBe("writing-forbidden");

    // An answer by a person keeps it, one of its own does not.
    const answered = await add("wide");
    await on(answered, { operation: "reply", text: "More." });
    const now = await byHand(bob, answered, {
      operation: "reply",
      text: "Hm.",
    });
    expect((now.json as WritingNote).replies).toMatchObject([
      { agent: "Claude 代码", text: "More." },
      { agent: null, text: "Hm." },
    ]);
    expect(code(await remove(answered))).toBe("writing-changed-since");
    const settled = await add("three");
    await settle(settled, "resolved");
    expect(code(await on(settled, edit))).toBe("writing-changed-since");
    expect(code(await remove(settled))).toBe("writing-changed-since");
  });

  it("is one of a hundred open ones at most", async () => {
    const { ann, id, claude, add, asked, settle } = await paper();
    const first = await add("gap");
    for (let i = 1; i < WRITING_AGENT_LIMITS.open_notes; i++) await add("gap");
    // Whosever Agent it is.
    for (const ask of [claude, asAgent(ann, "Codex")]) {
      const full = await ask("POST", `manuscripts/${id}/notes`, asked("wide"));
      expect([full.status, code(full)]).toEqual([409, "writing-notes-full"]);
    }
    await settle(first, "resolved");
    await add("wide");
  });

  it("is withdrawn with the rest of that Agent's, but for what was answered or settled", async () => {
    const { ann, bob, cy, id, page, add, on, settle, notes } = await paper();
    const withdraw = (who: WritingAccount, agent = "Claude 代码", of = bob) =>
      who.call("POST", `manuscripts/${id}/notes/withdraw`, {
        account_id: of.id,
        agent,
      });
    const gone = [await add("gap"), await add("wide")];
    await on(gone[0]!, { operation: "reply", text: "Its own." });
    const answered = await add("three");
    await ann.call("POST", `manuscripts/${id}/notes/${answered.note_id}`, {
      operation: "reply",
      text: "No.",
    });
    const settled = await add("four");
    await settle(settled, "resolved");
    const codex = await add("The", {}, asAgent(bob, "Codex"));
    const anns = await add("The", {}, asAgent(ann));
    await ann.share(id, cy, "reviewer");
    expect(code(await withdraw(cy))).toBe("writing-forbidden");
    expect((await withdraw(ann)).json).toEqual({ withdrawn: 2 });
    expect((await notes()).map((note) => note.note_id)).toEqual(
      [answered, settled, codex, anns].map((note) => note.note_id),
    );
    for (const { note_id } of gone)
      await expect.poll(() => page.notes.get(note_id)).toBeNull();
    // His own Agent's, though he writes nothing in the text.
    expect((await withdraw(bob, "Codex")).json).toEqual({ withdrawn: 1 });
    expect(code(await withdraw(bob, "Claude 代码", ann))).toBe(
      "writing-forbidden",
    );
    expect((await withdraw(ann, "Nobody")).json).toEqual({ withdrawn: 0 });
  });
});

const SON =
  "@article{x, author = {Son, Young-Woo and Cohen, M.}, title = {Edge gaps}, year = {2006}, doi = {10.1/son}}";
const OTHER =
  "@article{y, author = {Son, Ada}, title = {Another}, year = {2006}, doi = {10.1/other}}";
const as = (bibtex: string, key: string) =>
  bibtex.replace(/\{[xy],/u, `{${key},`);

describe("a note that cites", () => {
  const citing = (...papers: string[]) => ({
    text: "",
    replacement: `The gap~\\citep[see][p. 3]{${papers.map((_, i) => `paper:${i + 1}`).join(", ")}} is`,
    cites: papers.map((bibtex, i) => ({
      placeholder: `paper:${i + 1}`,
      bibtex,
    })),
  });
  const words = (keys: string) =>
    TEXT.replace("The gap is", `The gap~\\citep[see][p. 3]{${keys}} is`);

  it("has the keys at once, and its papers go into the bibliography with the words", async () => {
    const { ann, id, page, add, settle, texts } = await paper();
    const note = await add("The gap is", citing(SON, OTHER));
    expect(note).toMatchObject({
      replacement: "The gap~\\citep[see][p. 3]{Son2006, Son2006a} is",
      cites: [
        { key: "Son2006", label: "Son 2006", bib_file: "refs.bib" },
        { key: "Son2006a", label: "Son 2006", bib_file: "refs.bib" },
      ],
    });
    expect(await texts()).toEqual({ "main.tex": TEXT });
    expect((await settle(note, "accepted")).json).toEqual(
      expect.objectContaining({
        state: "accepted",
        agent: "Claude 代码",
        cites: note.cites,
        settled_by: { account_id: ann.id, display_name: "安妮" },
      }),
    );
    expect(await texts()).toEqual({
      "main.tex": words("Son2006, Son2006a"),
      "refs.bib": `${as(SON, "Son2006")}\n\n${as(OTHER, "Son2006a")}\n`,
    });
    await expect
      .poll(() => page.text().toString())
      .toBe(words("Son2006, Son2006a"));
    // One change, hers.
    const [now] = await ann.history(id);
    expect(now?.by).toEqual([{ account_id: ann.id, display_name: "安妮" }]);
  });

  it("takes another key when that one has gone to another paper meanwhile", async () => {
    const { ann, id, add, settle, texts } = await paper();
    const note = await add("The gap is", citing(SON));
    expect(note.replacement).toContain("{Son2006}");
    await ann.call("POST", `manuscripts/${id}/cite`, { bibtex: OTHER });
    const accepted = (await settle(note, "accepted")).json as WritingNote;
    expect(accepted.replacement).toContain("{Son2006a}");
    expect(accepted.cites).toMatchObject([{ key: "Son2006a" }]);
    expect(await texts()).toEqual({
      "main.tex": words("Son2006a"),
      "refs.bib": `${as(OTHER, "Son2006")}\n\n${as(SON, "Son2006a")}\n`,
    });
  });

  it("uses the key of a paper that is there already, or came in meanwhile", async () => {
    const { ann, id, page, add, settle, texts } = await paper();
    await ann.call(
      "PUT",
      `manuscripts/${id}/files?path=refs.bib`,
      Buffer.from(as(OTHER, "ada")),
    );
    const known = await add("wide", {
      replacement: "wide~\\cite{o}",
      cites: [{ placeholder: "o", bibtex: OTHER }],
    });
    expect(known).toMatchObject({ replacement: "wide~\\cite{ada}", cites: [] });
    const note = await add("The gap is", citing(SON));
    expect(note.cites).toHaveLength(1);
    const bib = `${as(OTHER, "ada")}\n${as(SON, "mine")}\n`;
    await page.ready("refs.bib");
    const refs = page.text("refs.bib");
    refs.insert(refs.length, bib.slice(refs.length));
    await page.allSaved();
    expect((await settle(note, "accepted")).json).toMatchObject({ cites: [] });
    expect(await texts()).toEqual({
      "main.tex": words("mine"),
      "refs.bib": bib,
    });
    // Its words come to be what stands there: it is settled all the same.
    const quote = "\\citep[see][p. 3]{mine}";
    await expect.poll(() => page.text().toString()).toContain(quote);
    const third = "@misc{z, title={Third}, year=2001}";
    const same = await add(quote, {
      replacement: quote.replace("mine", "z"),
      cites: [{ placeholder: "z", bibtex: third }],
    });
    expect(same.replacement).toContain("{Third2001}");
    refs.delete(0, refs.length);
    refs.insert(0, third.replace("z", "mine"));
    await page.allSaved();
    expect((await settle(same, "accepted")).json).toMatchObject({
      state: "accepted",
      replacement: quote,
      cites: [],
    });
    expect((await texts())["main.tex"]).toBe(words("mine"));
  });

  it("changes neither file when it cannot be stored, or the words are others", async () => {
    const { add, settle, notes, texts } = await paper();
    const note = await add("The gap is", citing(SON));
    vi.spyOn(NoteStore.prototype, "settle").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    expect((await settle(note, "accepted")).status).toBe(503);
    expect(await texts()).toEqual({ "main.tex": TEXT });
    expect(await notes()).toEqual([note]);

    expect((await settle(note, "accepted")).status).toBe(200);
    expect(Object.keys(await texts())).toEqual(["main.tex", "refs.bib"]);
  });

  it("is refused when it does not hold together", async () => {
    const { bob, id, page, claude, add, on, asked, texts } = await paper();
    const good = citing(SON);
    const refused = async (said: object) =>
      code(
        await claude(
          "POST",
          `manuscripts/${id}/notes`,
          asked("The gap is", said),
        ),
      );
    const [paperOne] = good.cites;
    for (const said of [
      { ...good, replacement: null, text: "x" },
      // Cited nowhere, only in the running text, or twice given.
      { ...good, replacement: "The gap was" },
      { ...good, replacement: "The gap paper:1 is" },
      { ...good, cites: [paperOne, paperOne] },
      { ...good, cites: [{ placeholder: "a,b", bibtex: SON }] },
    ])
      expect(await refused(said)).toBe("writing-input-invalid");
    expect(
      await refused({
        ...good,
        cites: [{ placeholder: "paper:1", bibtex: "x" }],
      }),
    ).toBe("writing-citation-invalid");
    // A person's note brings no papers.
    const byHand = await bob.call(
      "POST",
      `manuscripts/${id}/notes`,
      page.noteOn("The gap is", good),
    );
    expect(code(byHand)).toBe("writing-input-invalid");

    // Changed, it cites what it now says.
    const note = await add("The gap is", good);
    const edited = (
      await on(note, { operation: "edit", ...citing(OTHER, SON) })
    ).json as WritingNote;
    expect(edited.cites.map((cite) => cite.key)).toEqual([
      "Son2006",
      "Son2006a",
    ]);
    const plain = await on(note, {
      operation: "edit",
      text: "x",
      replacement: null,
    });
    expect(plain.json).toMatchObject({ cites: [], replacement: null });
    expect(await texts()).toEqual({ "main.tex": TEXT });
  });
});
