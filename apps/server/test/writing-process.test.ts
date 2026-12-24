import { execFile, fork, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type {
  WritingManuscript,
  WritingManuscriptList,
  WritingNote,
  WritingNotes,
  WritingPeople,
} from "@sciretriever/contracts";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import * as Y from "yjs";
import { WritingProcess } from "../src/cli/writing-process.js";
import type { PortalProxy } from "../src/workbench/portal-proxy.js";
import {
  forwardWritingHttp,
  forwardWritingWebSocket,
} from "../src/workbench/writing-forward.js";
import { WritingAccount, WritingPage } from "./writing-fixture.js";
import {
  createPortalMemberAccount,
  loginAndChangeInitialPassword,
  attachPortalClient,
} from "./portal-client-fixture.js";
import { client, start } from "./web-supervisor-fixture.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

describe("killed at any moment", () => {
  beforeAll(async () => {
    await promisify(execFile)("pnpm", ["exec", "tsc", "-b"], {
      cwd: resolve("."),
      timeout: 90_000,
    });
  }, 120_000);

  async function home() {
    const path = await mkdtemp(join(tmpdir(), "sciretriever-writing-kill-"));
    cleanup.push(() => rm(path, { recursive: true, force: true }));
    return path;
  }
  async function launch(at: string): Promise<ChildProcess> {
    const child = fork(resolve("apps/server/dist/writing/main.js"), [], {
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    cleanup.push(() => kill(child));
    child.send({ command: "start", home: at, socket_path: join(at, "w.sock") });
    await new Promise<void>((done, fail) => {
      child.once("message", () => done());
      child.once("exit", () => fail(new Error("writing did not start")));
    });
    return child;
  }
  async function kill(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exit = new Promise((done) => child.once("exit", done));
    child.kill("SIGKILL");
    await exit;
  }

  it("has every change it said was saved, deletions too, and a sound document", async () => {
    const at = await home();
    const ann = new WritingAccount(join(at, "w.sock"), "Ann");
    let child = await launch(at);
    const { manuscript_id: id } = await ann.create();
    let expected = "";
    let doc = new Y.Doc();
    for (let round = 0; round < 6; round++) {
      const page = await ann.open(id, doc).ready();
      const text = page.text();
      if (round === 0) text.delete(0, text.length);
      const write = () => {
        for (let i = 0; i < 20; i++) text.insert(text.length, `${round}.${i} `);
      };
      // What an odd round ends with is a deletion and nothing else.
      const deletion = round % 2 === 1;
      if (deletion) {
        write();
        await page.allSaved();
      }
      // Killed in the instant the last change is said to be saved.
      const before = page.sent;
      page.socket.on("message", () => {
        if (page.saved === page.sent && page.sent > before)
          child.kill("SIGKILL");
      });
      const exit = new Promise((done) => child.once("exit", done));
      if (deletion) text.delete(0, 4);
      else write();
      expected = text.toString();
      await exit;
      child = await launch(at);
      // A page that never saw any of it.
      doc = new Y.Doc();
      const fresh = await ann.open(id, doc).ready();
      expect(fresh.text().toString()).toBe(expected);
      await fresh.goOffline();
    }
  });

  it("has a history without a gap or a repetition", async () => {
    const at = await home();
    const ann = new WritingAccount(join(at, "w.sock"), "Ann");
    let child = await launch(at);
    const { manuscript_id: id, files } = await ann.create();
    let written = "";
    for (let round = 0; round < 8; round++) {
      const page = await ann.open(id).ready();
      const text = page.text();
      if (round === 0) text.delete(0, text.length);
      for (let i = 0; i < 40; i++) text.insert(text.length, `${round}.${i} `);
      written = text.toString();
      await page.allSaved();
      // Killed while a version is being made, at one moment or another.
      const asked = ann.history(id).catch(() => null);
      await new Promise((done) => setTimeout(done, round));
      await kill(child);
      await asked;
      child = await launch(at);
    }
    const versions = await ann.history(id);
    const newest = versions[0]!.version;
    expect(versions.map((v) => v.version)).toEqual(
      Array.from({ length: newest }, (_, i) => newest - i),
    );
    let before = "";
    for (let v = 1; v <= newest; v++) {
      const { files: changed } = await ann.changes(id, v - 1, v);
      const pieces = (not: string) =>
        changed[0]!
          .changes!.filter((change) => change.kind !== not)
          .map((change) => change.text)
          .join("");
      expect(pieces("insert")).toBe(before);
      before = pieces("delete");
    }
    expect(before).toBe(written);
    const now = await ann.call(
      "GET",
      `manuscripts/${id}/files/${files[0]!.file_id}`,
    );
    expect(now.bytes.toString()).toBe(written);
  });

  it("has an accepted note with its words in the text, or neither", async () => {
    const at = await home();
    const ann = new WritingAccount(join(at, "w.sock"), "Ann");
    let child = await launch(at);
    const { manuscript_id: id } = await ann.create();
    for (let round = 0; round < 10; round++) {
      const page = await ann.open(id).ready();
      page.text().insert(0, `old${round} `);
      await page.allSaved();
      const { note_id } = (
        await ann.call(
          "POST",
          `manuscripts/${id}/notes`,
          page.noteOn(`old${round}`, { replacement: `new${round}` }),
        )
      ).json as WritingNote;
      const asked = ann
        .call("POST", `manuscripts/${id}/notes/${note_id}`, {
          operation: "settle",
          state: "accepted",
        })
        .catch(() => null);
      await new Promise((done) => setTimeout(done, round / 2));
      await kill(child);
      const answered = (await asked)?.status === 200;
      child = await launch(at);
      const { notes } = (await ann.call("GET", `manuscripts/${id}/notes`))
        .json as WritingNotes;
      const { state } = notes.find((note) => note.note_id === note_id)!;
      const text = (await ann.open(id).ready()).text().toString();
      const accepted = state === "accepted";
      expect(text.includes(`new${round} `)).toBe(accepted);
      expect(text.includes(`old${round} `)).toBe(!accepted);
      if (answered) expect(accepted).toBe(true);
    }
  });

  it("is sound also when nothing was said yet, and takes what the page still has", async () => {
    const at = await home();
    const ann = new WritingAccount(join(at, "w.sock"), "Ann");
    let child = await launch(at);
    const { manuscript_id: id } = await ann.create();
    const page = await ann.open(id).ready();
    for (let round = 0; round < 5; round++) {
      const now = await ann.open(id, page.doc).ready();
      for (let i = 0; i < 200; i++) now.text().insert(0, `${round}.${i} `);
      await new Promise((done) => setTimeout(done, round * 3));
      await kill(child);
      child = await launch(at);
      const read = await ann.call("GET", `manuscripts/${id}`);
      expect((read.json as WritingManuscript).files).toHaveLength(1);
    }
    const last = await ann.open(id, page.doc).ready();
    const other = await ann.open(id).ready();
    await expect
      .poll(() => other.text().toString())
      .toBe(last.text().toString());
    expect(other.text().toString()).toContain("4.199 ");

    // Asked to stop, it goes by itself with the plain files written.
    last.text().insert(0, "% the end\n");
    await last.allSaved();
    const exit = new Promise((done) => child.once("exit", done));
    child.send({ command: "stop" });
    expect(await exit).toBe(0);
    const root = join(at, ".sciretriever", "writing");
    expect(await readFile(join(root, "files", id, "main.tex"), "utf8")).toMatch(
      /^% the end\n/u,
    );
    expect((await stat(join(root, "writing.sqlite"))).mode & 0o777).toBe(0o600);
    expect((await stat(root)).mode & 0o777).toBe(0o700);
  });
});

describe("behind the portal", () => {
  it("is unavailable when it does not start, and is tried again", async () => {
    let asked = 0;
    const writing = new WritingProcess(
      "/nowhere",
      () => Promise.resolve(`/nowhere/${++asked}`),
      { entry: resolve("no-such-file.js"), restartMs: 0 },
    );
    expect(await writing.socket()).toBeNull();
    expect(await writing.socket()).toBeNull();
    expect(asked).toBe(2);
    await writing.stop();
  });

  it("does not connect a page whose session ended while the process started", async () => {
    const connected: string[] = [];
    const answer = async (allowed: boolean) => {
      const socket = new PassThrough();
      forwardWritingWebSocket({
        writing: { socket: () => Promise.resolve("w.sock") },
        proxy: {
          forwardWebSocket: () => {
            connected.push(String(allowed));
            socket.end();
          },
        } as unknown as PortalProxy,
        request: {} as IncomingMessage,
        identity: { accountId: "a", role: "member", actor: "a" },
        socket,
        head: Buffer.alloc(0),
        allowed: () => allowed,
      });
      return text(socket);
    };
    expect(await answer(false)).toMatch(/^HTTP\/1\.1 503 /u);
    expect(await answer(true)).toBe("");
    expect(connected).toEqual(["true"]);

    // Nor is what it asked for by HTTP carried out.
    const statuses: number[] = [];
    await forwardWritingHttp({
      writing: { socket: () => Promise.resolve("w.sock") },
      proxy: {
        forwardHttp: () => Promise.reject(new Error("forwarded")),
      } as unknown as PortalProxy,
      request: {
        method: "GET",
        url: "/api/writing/status",
        headers: {},
      } as IncomingMessage,
      response: {
        writeHead: (status: number) => statuses.push(status),
        end: () => undefined,
      } as unknown as ServerResponse,
      origin: "http://x",
      identity: { accountId: "a", role: "member", actor: "a" },
      accounts: {
        listAccounts: () => [],
        findAccountById: () => null,
        recordAudit: () => undefined,
      },
      allowed: () => false,
    });
    expect(statuses).toEqual([401]);
  });

  it("does not hold up the portal's stop while it waits to start again", async () => {
    const module = pathToFileURL(
      resolve("apps/server/dist/cli/writing-process.js"),
    ).href;
    // By itself, since an event loop with nothing left ends before the rest runs.
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { WritingProcess } from ${JSON.stringify(module)};
         const writing = new WritingProcess("/nowhere", async () => "/nowhere/s", {
           entry: "/no-such-file.js", restartMs: 600_000 });
         await writing.socket();
         const waiting = writing.socket();
         await writing.stop();
         console.log("answered", await waiting);`,
      ],
      { timeout: 20_000 },
    );
    expect(stdout).toBe("answered null\n");
  });

  it("serves whoever is signed in, comes back when it dies, and outlives the library", async () => {
    const { server } = await start(false, { writing: { restartMs: 200 } });
    cleanup.push(() => server.close());
    const admin = await client(server);
    const { origin } = admin;
    const call = (
      cookie: string,
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = { Origin: origin },
    ) =>
      fetch(`${origin}/api/writing/${path}`, {
        method,
        headers: { Cookie: cookie, ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    expect(await (await fetch(`${origin}/auth/status`)).json()).toMatchObject({
      writing: true,
    });

    // The page's own fetch sends the library's credentials along; they mean nothing here.
    const made = await call(admin.cookie, "POST", "manuscripts?client_id=x", {
      title: "Ours",
    });
    expect(made.status).toBe(201);
    const manuscript = (await made.json()) as WritingManuscript;
    const id = manuscript.manuscript_id;
    expect(manuscript.members).toEqual([
      { account_id: server.accountId, display_name: "管理员", role: "owner" },
    ]);

    // Another origin, a key, and no session get nowhere.
    for (const headers of [{ Origin: "http://evil.example" }, {}] as Record<
      string,
      string
    >[])
      expect(
        (
          await call(
            admin.cookie,
            "POST",
            `manuscripts/${id}/delete`,
            {},
            headers,
          )
        ).status,
      ).toBe(403);
    expect(
      (
        await call("", "GET", "manuscripts", undefined, {
          Authorization: "Bearer sra_x",
        })
      ).status,
    ).toBe(403);
    expect((await call("", "GET", "manuscripts")).status).toBe(401);

    const connect = (cookie: string, doc = new Y.Doc()) =>
      new WritingPage(
        new WebSocket(
          `${origin.replace("http", "ws")}/api/writing/manuscripts/${id}/sync?client_id=x`,
          {
            headers: { Cookie: cookie, Origin: origin },
          },
        ),
        doc,
      );
    const page = await connect(admin.cookie).ready();
    page.text().insert(0, "% kept\n");
    await page.allSaved();

    // Another account sees none of it, and a name of its own sending changes nothing.
    const authCookie = admin.cookie.split("; ")[0]!;
    const adminClient = await attachPortalClient(origin, authCookie);
    const bobId = await createPortalMemberAccount(adminClient, {
      username: "bob",
      displayName: "鲍勃",
      initialPassword: "first-password-1",
    });
    const bob = await loginAndChangeInitialPassword(
      origin,
      "bob",
      "first-password-1",
      "second-password-2",
    );
    const forged = await call(bob, "GET", "manuscripts", undefined, {
      "X-Sciretriever-Account": server.accountId,
      "X-Sciretriever-Display-Name": "x",
    });
    expect((await forged.json()) as WritingManuscriptList).toEqual({
      manuscripts: [],
    });
    expect((await call(bob, "GET", `manuscripts/${id}`)).status).toBe(404);
    const theirs = connect(bob);
    await expect.poll(() => theirs.closed).toBe(4404);

    // Who there is, the portal says; a name sent along vouches for nobody.
    const people = async (cookie: string) =>
      ((await (await call(cookie, "GET", "people")).json()) as WritingPeople)
        .people;
    const both = [
      { account_id: server.accountId, display_name: "管理员" },
      { account_id: bobId, display_name: "鲍勃" },
    ];
    expect(await people(bob)).toHaveLength(2);
    expect(await people(bob)).toEqual(expect.arrayContaining(both));
    const share = (accountId: string, role = "editor") =>
      call(
        admin.cookie,
        "PUT",
        `manuscripts/${id}/members/${accountId}`,
        { role },
        { Origin: origin, "X-Sciretriever-Person-Name": "x" },
      );
    const joined = (await (await share(bobId)).json()) as WritingManuscript;
    expect(joined.members.map((m) => [m.display_name, m.role])).toEqual([
      ["管理员", "owner"],
      ["鲍勃", "editor"],
    ]);
    expect((await call(bob, "GET", `manuscripts/${id}`)).status).toBe(200);
    const nobody = await share("00000000-0000-4000-8000-000000000000");
    expect([nobody.status, await nobody.json()]).toEqual([
      404,
      { code: "writing-person-not-found" },
    ]);
    expect(
      (await call(bob, "DELETE", `manuscripts/${id}/members/${bobId}`)).status,
    ).toBe(200);

    // The library hangs: a manuscript is still listed, opened, written and saved.
    process.kill(server.ready.pid, "SIGSTOP");
    expect(
      await (await call(admin.cookie, "GET", "manuscripts")).json(),
    ).toEqual({
      manuscripts: [expect.objectContaining({ manuscript_id: id })],
    });
    const opened = await connect(admin.cookie).ready();
    opened.text().insert(0, "% without the library\n");
    await opened.allSaved();
    await opened.goOffline();

    // It dies and starts again: writing goes on on the same line.
    process.kill(server.ready.pid, "SIGKILL");
    page.text().insert(0, "% meanwhile\n");
    await page.allSaved();
    expect(page.closed).toBeNull();

    // The writing process dies: the next request is answered, nothing is lost.
    const { stdout } = await promisify(execFile)("pgrep", [
      "-P",
      String(process.pid),
      "-f",
      "dist/writing/main.js",
    ]);
    process.kill(Number(stdout.trim()), "SIGKILL");
    const again = await call(admin.cookie, "GET", `manuscripts/${id}`);
    expect(again.status).toBe(200);
    await expect.poll(() => page.closed).not.toBeNull();
    const back = await connect(admin.cookie).ready();
    expect(back.text().toString()).toMatch(
      /^% meanwhile\n% without the library\n% kept\n/u,
    );

    // A disabled account's pages close at once.
    const own = (await (
      await call(bob, "POST", "manuscripts", {
        title: "Bob's",
      })
    ).json()) as WritingManuscript;
    const bobs = new WritingPage(
      new WebSocket(
        `${origin.replace("http", "ws")}/api/writing/manuscripts/${own.manuscript_id}/sync`,
        {
          headers: { Cookie: bob, Origin: origin },
        },
      ),
      new Y.Doc(),
    );
    await bobs.ready();
    // The library that knew the first one is gone.
    const later = await attachPortalClient(origin, authCookie);
    expect(
      (await later.call(`/api/accounts/${bobId}/disable`, {})).status,
    ).toBe(200);
    await expect.poll(() => bobs.closed).not.toBeNull();
    expect(await people(admin.cookie)).toEqual([both[0]]);
    expect((await share(bobId)).status).toBe(404);
    expect(back.closed).toBeNull();
    const logout = await fetch(`${origin}/auth/logout`, {
      method: "POST",
      headers: {
        Cookie: admin.cookie,
        Origin: origin,
        "X-Workbench-Init": "1",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(logout.status).toBe(200);
    await expect.poll(() => back.closed).not.toBeNull();
  }, 60_000);
});
