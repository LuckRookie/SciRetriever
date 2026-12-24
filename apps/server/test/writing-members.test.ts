import {
  WRITING_CLOSE,
  type WritingManuscript,
  type WritingNote,
  type WritingRole,
} from "@sciretriever/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { startWriting, type WritingAccount } from "./writing-fixture.js";

let writing: Awaited<ReturnType<typeof startWriting>>;
let [ann, bob, cy]: WritingAccount[] = [];
beforeAll(async () => {
  writing = await startWriting();
  [ann, bob, cy] = ["安妮", "鲍勃", "Cy"].map((name) => writing.account(name));
});
afterAll(() => writing.close());

const code = (answer: { readonly json: unknown }) =>
  (answer.json as { code?: string }).code;
async function shared(role: WritingRole = "editor") {
  const { manuscript_id: id, files } = await ann!.create();
  expect((await ann!.share(id, bob!, role)).status).toBe(200);
  return { id, file: files[0]!.file_id };
}

describe("what each may do", () => {
  it("is as the table of the design says, on every path", async () => {
    const { id, file } = await shared();
    await ann!.history(id);
    const page = await ann!.open(id).ready();
    const add = async (who: WritingAccount, said?: object) =>
      (
        (
          await who.call(
            "POST",
            `manuscripts/${id}/notes`,
            page.noteOn("begin", said),
          )
        ).json as WritingNote
      ).note_id;
    const read: [string, string, unknown?][] = [
      ["GET", ""],
      ["GET", "/export"],
      ["GET", `/files/${file}`],
      ["GET", "/compile"],
      ["POST", "/compile"],
      ["GET", "/history"],
      ["GET", "/history/changes?from=0&to=1"],
      ["GET", `/history/1/files/${file}`],
      ["GET", "/notes"],
    ];
    const review: typeof read = [["POST", "/notes", page.noteOn("begin")]];
    const write: typeof read = [
      ["POST", "", { engine: "xelatex" }],
      ["POST", "/files", { operation: "create", path: "a.tex" }],
      ["PUT", "/files?path=b.tex", Buffer.from("b")],
      ["POST", "/cite", { bibtex: "@misc{a, title={T}}" }],
      ["POST", "/history/1", { name: "First" }],
      ["POST", "/history/1/restore", {}],
    ];
    const own: typeof read = [
      ["POST", "", { title: "Another" }],
      ["PUT", `/members/${bob!.id}`, { role: "editor" }],
      ["DELETE", `/members/${cy!.id}`],
      ["POST", "/delete"],
      ["POST", "/restore"],
    ];
    const allowed: Record<WritingRole, (typeof read)[]> = {
      viewer: [read],
      reviewer: [read, review],
      editor: [read, review, write],
      owner: [read, review, write, own],
    };
    for (const role of ["viewer", "reviewer", "editor", "owner"] as const) {
      if (role !== "owner") await ann!.share(id, bob!, role);
      await ann!.share(id, cy!, "viewer");
      const who = role === "owner" ? ann! : bob!;
      // Another's note, and then the one of who asks.
      for (const mine of [false, true]) {
        if (mine && role === "viewer") continue;
        const on = (operation: object, said?: object) =>
          add(mine ? who : cy!, said).then((note) =>
            who.call("POST", `manuscripts/${id}/notes/${note}`, operation),
          );
        await ann!.share(id, cy!, "reviewer");
        const other = { text: "", replacement: "start" };
        const writes = role === "editor" || role === "owner";
        const notes = role !== "viewer";
        const removed = add(mine ? who : cy!).then((note) =>
          who.call("DELETE", `manuscripts/${id}/notes/${note}`),
        );
        const settle = (state: string) => ({ operation: "settle", state });
        for (const [name, answer, may] of [
          ["reply", on({ operation: "reply", text: "So." }), notes],
          [
            "edit",
            on({ operation: "edit", text: "x", replacement: null }),
            mine,
          ],
          ["delete", removed, mine],
          ["resolve", on(settle("resolved")), writes || mine],
          ["decline", on(settle("declined"), other), writes || mine],
        ] as const)
          expect([role, mine, name, (await answer).status]).toEqual([
            role,
            mine,
            name,
            may ? 200 : 403,
          ]);
        const accepted = await on(settle("accepted"), other);
        expect([role, "accept", accepted.status]).toEqual([
          role,
          "accept",
          writes ? 200 : 403,
        ]);
        if (writes) {
          await expect.poll(() => page.text().toString()).toContain("start");
          const text = page.text();
          const at = text.toString().indexOf("start");
          text.delete(at, 5);
          text.insert(at, "begin");
          await page.allSaved();
        }
        await ann!.share(id, cy!, "viewer");
      }
      for (const calls of [read, review, write, own])
        for (const [method, path, body] of calls) {
          const answer = await who.call(
            method,
            `manuscripts/${id}${path}`,
            body,
            path.startsWith("/members")
              ? { "x-sciretriever-person-name": "Bob" }
              : {},
          );
          const may = allowed[role].includes(calls);
          expect([role, method, path, answer.status === 403]).toEqual([
            role,
            method,
            path,
            !may,
          ]);
          if (may && path !== "/compile")
            expect([path, answer.status]).toEqual([path, 200]);
        }
    }
  });

  it("holds for what is typed too", async () => {
    for (const role of ["viewer", "reviewer"] as const) {
      const { id } = await shared(role);
      const page = await bob!.open(id).ready();
      page.text().insert(0, "mine");
      await expect.poll(() => page.closed).toBe(WRITING_CLOSE.invalid);
      expect((await ann!.open(id).ready()).text().toString()).not.toContain(
        "mine",
      );
    }
  });
});

describe("members", () => {
  it("come, change and go; there is one owner; the order they came in stays", async () => {
    const { id } = await shared("viewer");
    await ann!.share(id, cy!, "editor");
    const roles = (answer: { readonly json: unknown }) =>
      (answer.json as WritingManuscript).members.map((member) => [
        member.display_name,
        member.role,
      ]);
    expect(code(await ann!.share(id, ann!, "editor"))).toBe(
      "writing-owner-needed",
    );
    const leave = (who: WritingAccount, other = who) =>
      who.call("DELETE", `manuscripts/${id}/members/${other.id}`);
    expect(code(await leave(ann!))).toBe("writing-owner-needed");

    // Nobody the portal does not vouch for.
    expect(
      code(
        await ann!.call("PUT", `manuscripts/${id}/members/x`, {
          role: "editor",
        }),
      ),
    ).toBe("writing-person-not-found");

    expect(roles(await ann!.share(id, bob!, "owner"))).toEqual([
      ["安妮", "editor"],
      ["鲍勃", "owner"],
      ["Cy", "editor"],
    ]);
    expect(code(await ann!.share(id, cy!, "viewer"))).toBe("writing-forbidden");
    expect((await leave(ann!)).json).toEqual({});
    expect((await ann!.call("GET", `manuscripts/${id}`)).status).toBe(404);
    expect(roles(await leave(bob!, cy!))).toEqual([["鲍勃", "owner"]]);
    expect(code(await leave(bob!, cy!))).toBe("writing-person-not-found");
  });

  it("whose standing changes are cut off at once, and what they wrote is kept", async () => {
    const { id } = await shared();
    const mine = await ann!.open(id).ready();
    const theirs = await bob!.open(id).ready();
    theirs.text().insert(0, "before ");
    await theirs.allSaved();
    await ann!.share(id, bob!, "viewer");
    await expect.poll(() => theirs.closed).toBe(WRITING_CLOSE.role);
    const again = await bob!.open(id, theirs.doc).ready();
    expect(again.text().toString()).toMatch(/^before /u);
    // The same again changes nothing.
    await ann!.share(id, bob!, "viewer");
    await ann!.call("DELETE", `manuscripts/${id}/members/${bob!.id}`);
    await expect.poll(() => again.closed).toBe(WRITING_CLOSE.gone);
    const late = bob!.open(id);
    await expect.poll(() => late.closed).toBe(WRITING_CLOSE.gone);
    expect(mine.closed).toBeNull();
    expect(mine.text().toString()).toMatch(/^before /u);

    // Handed over: both read again what they may do.
    await ann!.share(id, bob!, "editor");
    const theirsNow = await bob!.open(id).ready();
    await ann!.share(id, bob!, "owner");
    await expect.poll(() => mine.closed).toBe(WRITING_CLOSE.role);
    await expect.poll(() => theirsNow.closed).toBe(WRITING_CLOSE.role);
  });

  it("who may no longer write do not, by what was still on its way", async () => {
    const { id, file } = await shared();
    const page = await bob!.open(id).ready();
    await ann!.history(id);
    let arrive!: () => void;
    const until = new Promise<void>((done) => (arrive = done));
    const calls: [string, string, unknown][] = [
      ["POST", "", { main_file: file }],
      ["POST", "/files", { operation: "create", path: "z.tex" }],
      ["PUT", "/files?path=u.tex", Buffer.from("text")],
      ["POST", "/cite", { bibtex: "@misc{a, title={T}}" }],
      ["POST", "/history/1", { name: "Bob's" }],
      ["POST", "/history/1/restore", {}],
      ["POST", "/notes", page.noteOn("begin")],
    ];
    const answers = calls.map(([method, path, body]) =>
      bob!.call(method, `manuscripts/${id}${path}`, body, {}, until),
    );
    // One that waits for nothing has gone through after the others began.
    await bob!.call("GET", `manuscripts/${id}`);
    await ann!.share(id, bob!, "viewer");
    arrive();
    expect((await Promise.all(answers)).map((a) => a.status)).toEqual(
      calls.map(() => 403),
    );
  });

  it("are not taken for each other in one browser", async () => {
    const { id } = await shared();
    const doc = new Y.Doc();
    const page = await ann!.open(id, doc).ready();
    await page.goOffline();
    page.text().insert(0, "by ann ");
    // Bob has signed in since; the page is still Ann's.
    const other = bob!.open(id, doc, ann!.id);
    await expect.poll(() => other.closed).toBe(WRITING_CLOSE.account);
    expect((await bob!.open(id).ready()).text().toString()).not.toContain(
      "by ann",
    );
  });
});

describe("who is where", () => {
  const cursor = (at: number) => ({
    cursor: { file_id: "f", anchor: at, head: at },
  });

  it("is told to who is there and who comes, and ends with the page", async () => {
    const { id } = await shared();
    const a = await ann!.open(id).ready();
    const b = await bob!.open(id).ready();
    a.awareness.setLocalState(cursor(1));
    b.awareness.setLocalState(cursor(2));
    await expect
      .poll(() => b.cursors())
      .toEqual({ [a.doc.clientID]: cursor(1) });
    expect(a.present).toEqual([
      {
        account_id: ann!.id,
        display_name: "安妮",
        client_id: a.doc.clientID,
      },
      {
        account_id: bob!.id,
        display_name: "鲍勃",
        client_id: b.doc.clientID,
      },
    ]);
    // Someone new has it all without anyone moving.
    const late = await ann!.open(id).ready();
    await expect
      .poll(() => late.cursors())
      .toEqual({ [a.doc.clientID]: cursor(1), [b.doc.clientID]: cursor(2) });
    expect(late.present).toHaveLength(2);

    b.socket.terminate();
    await expect.poll(() => a.cursors()).toEqual({});
    await expect.poll(() => a.present).toHaveLength(1);
    // Back with the same document, and the same clock as before.
    const back = await bob!.open(id, b.doc).ready();
    back.awareness.setLocalState(cursor(2));
    await expect
      .poll(() => a.cursors())
      .toEqual({ [b.doc.clientID]: cursor(2) });
  });

  it("is said by each only for itself, and a name of one's own means nothing", async () => {
    const { id } = await shared();
    const a = await ann!.open(id).ready();
    const b = await bob!.open(id).ready();
    const c = await ann!.open(id).ready();
    a.awareness.setLocalState(cursor(1));
    await expect.poll(() => c.cursors()).toHaveProperty(`${a.doc.clientID}`);

    // Bob speaks for Ann's page, first alone, then beside his own.
    b.awareness.states.set(a.doc.clientID, cursor(99));
    b.awareness.meta.set(a.doc.clientID, {
      clock: Date.now() * 2,
      lastUpdated: 0,
    });
    b.sendAwareness([a.doc.clientID]);
    b.awareness.setLocalState({ ...cursor(5), user: { name: "安妮" } });
    b.sendAwareness([a.doc.clientID, b.doc.clientID]);
    await expect
      .poll(() => c.cursors())
      .toEqual({ [a.doc.clientID]: cursor(1), [b.doc.clientID]: cursor(5) });
    expect(
      c.present.find((one) => one.client_id === b.doc.clientID)?.display_name,
    ).toBe("鲍勃");
  });
});
