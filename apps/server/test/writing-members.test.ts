import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import {
  WRITING_CLOSE,
  type WritingAgentManuscript,
  type WritingManuscript,
  type WritingNote,
  type WritingOwnedManuscripts,
  type WritingRole,
} from "@sciretriever/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { AccountStore } from "../src/workbench/account-store.js";
import { startPortalHttp } from "../src/workbench/portal-http.js";
import { askWritingForAgent } from "../src/workbench/writing-forward.js";
import { loginAndChangeInitialPassword } from "./portal-client-fixture.js";
import {
  portalLogin,
  WORKBENCH_TEST_PASSWORD,
} from "./workbench-auth-fixture.js";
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
      ["POST", "", { agents: false }],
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

/** The portal over the writing process: an administrator, and four members signed in. */
async function behindPortal() {
  const { home, socketPath } = writing;
  const store = await AccountStore.open(join(home, "accounts"), {
    initialKey: WORKBENCH_TEST_PASSWORD,
    keySource: "configured-password",
  });
  /** How often something was about to be asked of the writing process. */
  let asked = 0;
  const portal = await startPortalHttp({
    home,
    host: "127.0.0.1",
    port: 0,
    store,
    adminKey: WORKBENCH_TEST_PASSWORD,
    authAssets: new Map([["/auth", { contentType: "text/html", body: "x" }]]),
    resolveLibrarySocket: () => Promise.resolve(null),
    verifyClient: () => Promise.resolve({ ok: true }),
    onSessionRevoked: () => undefined,
    writing: {
      socket: () => {
        asked++;
        return Promise.resolve(socketPath);
      },
    },
  });
  const { origin } = portal;
  const admin = {
    id: store.findAdminAccount()!.account_id,
    cookie: await portalLogin(origin),
  };
  const member = async (username: string, displayName: string) => {
    const id = randomUUID();
    await store.createAccount({
      accountId: id,
      username,
      usernameKey: username,
      displayName,
      role: "member",
      libraryHome: join(home, id),
      initialPassword: "first-password-1",
      actorAccountId: admin.id,
    });
    const cookie = await loginAndChangeInitialPassword(
      origin,
      username,
      "first-password-1",
      "second-password-2",
    );
    // What the portal says of it to the writing process.
    return { id, cookie, as: writing.account(displayName, id) };
  };
  /** The path as it is written: nothing here tidies it first. */
  const raw = (
    cookie: string,
    method: string,
    path: string,
    headers: Record<string, string> = { Origin: origin },
  ) =>
    new Promise<{ status: number; code: string; text: string }>(
      (done, fail) => {
        const { hostname, port } = new URL(origin);
        const request = httpRequest(
          {
            hostname,
            port,
            method,
            path,
            headers: { Cookie: cookie, ...headers },
            agent: false,
          },
          (response) => {
            let text = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => (text += chunk));
            response.on("end", () =>
              done({
                status: response.statusCode!,
                code: /"code":"([^"]+)"/u.exec(text)?.[1] ?? "",
                text,
              }),
            );
          },
        );
        request.on("error", fail);
        request.end();
      },
    );
  const audits = (accountId: string) => {
    const read = store.listAuditForAccount(accountId);
    return read.ok
      ? read.page.items.filter((one) => one.action.includes("hand-over"))
      : [];
  };
  return {
    store,
    origin,
    admin,
    raw,
    audits,
    asked: () => asked,
    members: [
      await member("gone", "离开的人"),
      await member("next", "接手的人"),
      await member("third", "第三人"),
      await member("former", "也停用了"),
    ] as const,
    disable: (id: string) =>
      expect(
        store.disableAccount({ targetAccountId: id, actorAccountId: admin.id })
          .ok,
      ).toBe(true),
    async close() {
      await portal.close();
      store.close();
    },
  };
}

let p: Awaited<ReturnType<typeof behindPortal>>;
beforeAll(async () => {
  p = await behindPortal();
});
afterAll(() => p?.close());

describe("what is there for Agents", () => {
  it("is asked for by the portal alone, for an account in use", async () => {
    const third = p.members[2];
    const { manuscript_id: id } = await third.as.create("给 Agent 看的");
    await third.as.call("POST", `manuscripts/${id}`, { agents: true });
    let sockets: (string | null)[] = [];
    const ask = (
      path: string,
      accountId = third.id,
      agent = "Claude 代码",
      said: Pick<
        Parameters<typeof askWritingForAgent>[0],
        "method" | "body"
      > = { method: "GET" },
    ) =>
      askWritingForAgent({
        writing: {
          socket: () =>
            Promise.resolve(
              sockets.length ? sockets.shift()! : writing.socketPath,
            ),
        },
        accounts: p.store,
        accountId,
        agent,
        path,
        ...said,
      });
    const listed = await ask("agent/manuscripts");
    expect(listed).toMatchObject({
      status: 200,
      body: { manuscripts: [{ manuscript_id: id }], not_open: 0 },
    });
    const { files } = (
      (await ask(`agent/manuscripts/${id}`)).body as WritingAgentManuscript
    ).manuscript;
    const note = {
      file_id: files[0]!.file_id,
      quote: "article",
      at: 0,
      text: "为什么？",
      replacement: null,
    };
    const post = { method: "POST", body: note } as const;
    const path = `agent/manuscripts/${id}/notes`;
    expect(await ask(path, third.id, "Claude 代码", post)).toMatchObject({
      status: 200,
      body: { agent: "Claude 代码", by: { display_name: "第三人" } },
    });

    // The process was gone and is there again; or is not.
    sockets = ["/nowhere/w.sock"];
    expect((await ask(path, third.id, "Codex", post)).status).toBe(200);
    sockets = ["/nowhere/w.sock", null];
    expect(await ask("agent/here")).toEqual({
      status: 503,
      body: { code: "writing-unavailable" },
    });

    for (const other of [
      "manuscripts",
      "agent",
      "agent/",
      "agent/../manuscripts",
      "agent/%2e%2e/manuscripts",
      "/agent/manuscripts",
      "agent/manuscripts?deleted=1",
      "agent//manuscripts",
    ])
      expect([other, (await ask(other)).status]).toEqual([other, 404]);
    for (const [account, agent] of [
      [randomUUID(), "Claude"],
      [third.id, ""],
      [third.id, "x".repeat(2_000)],
    ] as const)
      expect(await ask("agent/manuscripts", account, agent)).toEqual({
        status: 403,
        body: { code: "writing-forbidden" },
      });
  });

  it("is not there for a browser or a key, however they ask", async () => {
    const { cookie, as, id: account } = p.members[2];
    const { manuscript_id: id } = await as.create("只给 Agent");
    await as.call("POST", `manuscripts/${id}`, { agents: true });
    const name = {
      Origin: p.origin,
      "X-Sciretriever-Agent-Name": "Claude",
      "X-Sciretriever-Account": account,
    };
    const before = p.asked();
    for (const method of ["GET", "POST", "DELETE"])
      for (const path of [
        "agent",
        "agent/manuscripts",
        `agent/manuscripts/${id}`,
        "agent/here?x=1",
        "manuscripts/../agent/here",
        "%2e%2e/writing/agent/here",
        "agent\\here",
      ]) {
        const answer = await p.raw(
          cookie,
          method,
          `/api/writing/${path}`,
          name,
        );
        expect([method, path, answer.status, answer.code]).toEqual([
          method,
          path,
          404,
          "writing-not-found",
        ]);
      }
    expect(p.asked()).toBe(before);
    for (const path of ["%61gent/here", "Agent/here", "/agent/here"]) {
      const answer = await p.raw(cookie, "GET", `/api/writing/${path}`, name);
      expect([path, answer.status]).toEqual([path, 404]);
    }
    // The name is taken off: this is the person's own request.
    const own = await p.raw(cookie, "GET", "/api/writing/manuscripts", name);
    expect(own.status).toBe(200);
    expect(own.text).toContain("只给 Agent");
    for (const path of ["agent/manuscripts", "manuscripts"])
      expect(
        await p.raw("", "GET", `/api/writing/${path}`, {
          Authorization: "Bearer sra_x",
        }),
      ).toMatchObject({ status: 403, code: "bearer-not-allowed" });
  });
});

describe("the manuscripts of a disabled account", () => {
  const of = (account: string, rest = "") =>
    `/api/writing/accounts/${account}/manuscripts${rest}`;

  it("are handed over by an administrator alone, one at a time, to someone in use", async () => {
    const [gone, next, third, former] = p.members;
    const { cookie } = p.admin;
    const one = (await gone.as.create("机密的题名")).manuscript_id;
    const other = (await gone.as.create("另一份")).manuscript_id;
    const deleted = (await gone.as.create("删掉的")).manuscript_id;
    await gone.as.call("POST", `manuscripts/${deleted}/delete`);
    // Someone else's that he only writes in.
    const theirs = (await third.as.create("别人的")).manuscript_id;
    await third.as.share(theirs, gone.as, "editor");
    await gone.as.share(one, third.as, "reviewer");
    await gone.as.share(one, next.as, "viewer");
    const hand = (id: string, to: string, from = gone.id, who = cookie) =>
      p.raw(who, "PUT", of(from, `/${id}/owner/${to}`));

    // In use, his manuscripts are his own business.
    const before = p.asked();
    for (const answer of [
      await p.raw(cookie, "GET", of(gone.id)),
      await hand(one, next.id),
    ])
      expect([answer.status, answer.code]).toEqual([
        409,
        "account-not-disabled",
      ]);
    p.disable(gone.id);
    p.disable(former.id);
    const nobody = randomUUID();
    for (const [answer, status, code] of [
      [await p.raw(cookie, "GET", of(nobody)), 404, "account-not-found"],
      [await hand(one, next.id, nobody), 404, "account-not-found"],
      [await hand(one, former.id), 404, "writing-person-not-found"],
      [await hand(one, gone.id), 404, "writing-person-not-found"],
      [await hand(one, nobody), 404, "writing-person-not-found"],
      [await p.raw(cookie, "POST", of(gone.id)), 404, "writing-not-found"],
      [
        await p.raw(cookie, "GET", of(gone.id, `/${one}`)),
        404,
        "writing-not-found",
      ],
      [
        await p.raw(cookie, "PUT", of(gone.id, `/${one}/owner/${next.id}`), {
          Origin: "http://evil.example",
        }),
        403,
        "origin-not-allowed",
      ],
    ] as const)
      expect([answer.status, answer.code]).toEqual([status, code]);
    expect(p.asked()).toBe(before);

    // Titles, members and times; neither the deleted one nor another's.
    const listed = await p.raw(cookie, "GET", of(gone.id));
    expect(listed.status).toBe(200);
    const { manuscripts } = JSON.parse(listed.text) as WritingOwnedManuscripts;
    expect(manuscripts.map((item) => item.manuscript_id).sort()).toEqual(
      [one, other].sort(),
    );
    const shown = manuscripts.find((item) => item.manuscript_id === one)!;
    expect(shown).toEqual({
      manuscript_id: one,
      title: "机密的题名",
      updated_at: expect.any(String),
      members: [
        { account_id: gone.id, display_name: "离开的人", role: "owner" },
        { account_id: third.id, display_name: "第三人", role: "reviewer" },
        { account_id: next.id, display_name: "接手的人", role: "viewer" },
      ],
    });
    // Seeing the title opens nothing.
    expect(
      (await p.raw(cookie, "GET", `/api/writing/manuscripts/${one}`)).status,
    ).toBe(404);

    // What is not his is not handed over, deleted or another's or none.
    for (const id of [theirs, deleted, nobody]) {
      const answer = await hand(id, next.id);
      expect([answer.status, answer.code]).toEqual([404, "writing-not-found"]);
    }
    expect(p.audits(gone.id)).toEqual([]);

    // Handed over: the new owner's open page reads again what it may do.
    const page = await next.as.open(one).ready();
    const left = await hand(one, next.id);
    expect(left.status).toBe(200);
    expect(
      (JSON.parse(left.text) as WritingOwnedManuscripts).manuscripts.map(
        (item) => item.manuscript_id,
      ),
    ).toEqual([other]);
    await expect.poll(() => page.closed).toBe(WRITING_CLOSE.role);
    const now = (await next.as.share(one, third.as, "editor"))
      .json as WritingManuscript;
    expect(now.members.map((m) => [m.display_name, m.role])).toEqual([
      ["离开的人", "editor"],
      ["第三人", "editor"],
      ["接手的人", "owner"],
    ]);
    expect((await hand(one, third.id)).code).toBe("writing-not-found");

    // One line of it, on his account, without the title.
    const said = p.audits(gone.id);
    expect(said).toMatchObject([
      {
        action: "account.hand-over-manuscript",
        actor_name: p.store.findAccountById(p.admin.id)!.display_name,
        detail: {
          manuscript_id: one,
          to_account_id: next.id,
          to_display_name: "接手的人",
        },
      },
    ]);
    expect(JSON.stringify(said)).not.toContain("机密");

    // To oneself, who was not in it, to read what is there.
    expect((await hand(other, p.admin.id)).status).toBe(200);
    expect(
      (await p.raw(cookie, "GET", `/api/writing/manuscripts/${other}`)).status,
    ).toBe(200);
  });

  it("are out of anyone else's reach, however the path is written", async () => {
    const third = p.members[2];
    const owner = writing.account("早就走了", randomUUID());
    const { manuscript_id: id } = await owner.create("看不到的题名");
    await p.store.createAccount({
      accountId: owner.id,
      username: "early",
      usernameKey: "early",
      displayName: owner.name,
      role: "member",
      libraryHome: join(writing.home, owner.id),
      initialPassword: "first-password-1",
      actorAccountId: p.admin.id,
    });
    p.disable(owner.id);
    const list = `${owner.id}/manuscripts`;
    const hand = `${list}/${id}/owner/${third.id}`;
    const { cookie } = third;
    for (const [method, rest] of [
      ["GET", list],
      ["PUT", hand],
    ] as const) {
      const before = p.asked();
      for (const path of [
        `/api/writing/accounts/${rest}`,
        `/api/writing/accounts/${rest}/`,
        `/api/writing/accounts//${rest}`,
        `/api/writing/accounts/${rest}?deleted=1`,
        `/api/writing/accounts\\${rest}`,
        `/api/writing/manuscripts/../accounts/${rest}`,
        `/api/writing/manuscripts/%2e%2e/accounts/${rest}`,
        `/api/writing/./accounts/${rest}`,
        `/api/writing/accounts/x/%2E./${rest}`,
        `/api/writing/accounts/${rest.replace("manuscripts", "%6danuscripts")}`,
      ]) {
        const answer = await p.raw(cookie, method, path);
        expect([path, answer.status, answer.code]).toEqual([
          path,
          403,
          "admin-only",
        ]);
      }
      expect(p.asked()).toBe(before);
      // Not those paths at all: nothing answers there, for an administrator either.
      for (const path of [
        `/api/writing/%61ccounts/${rest}`,
        `/api/writing/accounts%2f${rest}`,
        `/api/writing/Accounts/${rest}`,
        `/api/writing//accounts/${rest}`,
        `/api/v1/writing/accounts/${rest}`,
        `/api/writing/accounts`,
      ])
        for (const who of [cookie, p.admin.cookie]) {
          const answer = await p.raw(who, method, path);
          expect([path, answer.status >= 403]).toEqual([path, true]);
          expect(answer.text).not.toContain("题名");
        }
    }
    expect(p.audits(owner.id)).toEqual([]);
    const { members } = (await owner.call("GET", `manuscripts/${id}`))
      .json as WritingManuscript;
    expect(members).toEqual([
      { account_id: owner.id, display_name: owner.name, role: "owner" },
    ]);
  });
});
