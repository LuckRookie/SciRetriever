import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApplication } from "../src/bootstrap/application.js";
import { machineBusinessRoutes } from "../src/bootstrap/machine-routes.js";
import { startWebSupervisor } from "../src/cli/web-supervisor.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import {
  attachPortalClient,
  type PortalClient,
} from "./portal-client-fixture.js";
import {
  portalLogin,
  workbenchLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

const SCRIPT = resolve("skills/sciretriever/scripts/connection.py");
const WAITING = 3;
const GRANT = "/api/agent/grant";

const newRequest = () => {
  const secret = randomBytes(32).toString("base64url");
  return {
    secret,
    request: createHash("sha256").update(secret).digest("base64url"),
  };
};
const machinePost = (url: string, request: unknown, key?: string) =>
  fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Sciretriever-Protocol-Version": "1",
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify({ protocol_version: 1, request }),
  });
const claim = (origin: string, secret: string) =>
  machinePost(`${origin}/api/v1/intake/connect/claim`, { secret });
const answer = async (sent: Promise<Response>) => {
  const response = await sent;
  return { status: response.status, body: (await response.json()) as unknown };
};

/** The Agent's side: one command, run as often as it takes. */
function agent(home: string, origin: string) {
  const said: string[] = [];
  const directory = join(home, ".config", "sciretriever");
  const run = (...flags: string[]) =>
    new Promise<{ code: number; text: string }>((done) => {
      const command = ["-I", "-B", SCRIPT, "setup", "--address", origin];
      const child = execFile(
        "python3",
        [...command, "--skill-dir", join(home, "skill"), ...flags],
        { env: { PATH: process.env.PATH, HOME: home }, timeout: 60_000 },
        (_error, stdout, stderr) => {
          const text = stdout + stderr;
          said.push(text);
          console.info(
            `$ connection.py setup ${flags.join(" ")}\n${text.replaceAll(home, "<HOME>")}[exit ${child.exitCode}]`,
          );
          done({ code: child.exitCode ?? -1, text });
        },
      );
    });
  return {
    run,
    said: () => said.join(""),
    ask: async (...flags: string[]) => {
      const { code, text } = await run("--approve", ...flags);
      expect(code, text).toBe(WAITING);
      const page = new URL(/网址：(\S+)/u.exec(text)![1]!);
      expect(page.origin + page.pathname).toBe(`${origin}/connect/agent`);
      const request = page.searchParams.get("request")!;
      const secret = (
        JSON.parse(
          await readFile(join(directory, "approval.json"), "utf8"),
        ) as {
          secret: string;
        }
      ).secret;
      return { page, request, secret, text };
    },
    connection: async () =>
      JSON.parse(
        await readFile(join(directory, "connection.json"), "utf8"),
      ) as { key_file: string },
    ownKeyFile: join(directory, "web-key"),
  };
}
/** Everything that would show a file was written, even with the same bytes. */
const untouched = async (file: string) => {
  const { ino, mtimeMs, ctimeMs, mode } = await stat(file);
  return { bytes: await readFile(file, "utf8"), ino, mtimeMs, ctimeMs, mode };
};
const readKey = async (file: string) => (await readFile(file, "utf8")).trim();

describe("an Agent connected on the page, in a multi-account service", () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  let home: string, origin: string, web: PortalClient;
  let nowMs = Date.now();
  const tierOf = async (key: string) =>
    answer(machinePost(`${origin}/api/v1/intake/account`, {}, key));
  const grant = (body: unknown) => answer(web.call(GRANT, body));

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "sciretriever-agent-connect-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const data = join(home, ".sciretriever");
    await mkdir(data, { mode: 0o700 });
    await writeFile(
      join(data, "config.toml"),
      `[paths]
catalog_path = ${JSON.stringify(join(data, "catalog.sqlite"))}
artifact_root = ${JSON.stringify(join(data, "artifacts"))}
[accounts]
data_root = ${JSON.stringify(join(home, "accounts"))}
`,
      { mode: 0o600 },
    );
    const server = await startWebSupervisor({
      home,
      port: 0,
      access: workbenchTestAccess,
      workerEntry: resolve("apps/server/dist/cli/web-worker.js"),
      now: () => new Date(nowMs),
    });
    cleanups.push(() => server.close());
    origin = new URL(
      server.ready.urls.find((u) => u.startsWith("http://127.0.0.1:"))!,
    ).origin;
    web = await attachPortalClient(origin, await portalLogin(origin));
  }, 60_000);
  afterAll(async () => {
    for (const close of cleanups.splice(0).reverse()) await close();
  });

  it("moves a connection on the service's key to a read-only key of its own, and never writes the service's file", async () => {
    const codex = agent(home, origin);
    const serviceKeyFile = join(home, ".sciretriever", "web-key");
    const first = await codex.run();
    expect(first.code, first.text).toBe(0);
    expect((await codex.connection()).key_file).toBe(serviceKeyFile);
    const before = await untouched(serviceKeyFile);

    const asked = await codex.ask("--name", "Claude Code");
    expect(asked.page.searchParams.get("name")).toBe("Claude Code");
    expect(asked.request).toBe(
      createHash("sha256").update(asked.secret).digest("base64url"),
    );
    // Nobody has allowed it yet; the earlier connection is still the one in use.
    const again = await codex.ask("--name", "Claude Code");
    expect(again.page.href).toBe(asked.page.href);
    expect(again.text).toContain("还没有允许");
    expect((await codex.connection()).key_file).toBe(serviceKeyFile);

    const body = { request: asked.request, name: "Claude Code", tier: "read" };
    expect(await grant(body)).toEqual({
      status: 200,
      body: {
        granted: true,
        key_name: "Claude Code",
        tier: "read",
        expires_at: new Date(nowMs + 10 * 60 * 1000).toISOString(),
      },
    });
    expect(await grant(body)).toEqual({
      status: 409,
      body: { code: "agent-request-used" },
    });

    const done = await codex.run("--approve", "--name", "Claude Code");
    expect(done.code, done.text).toBe(0);
    expect((await codex.connection()).key_file).toBe(codex.ownKeyFile);
    const key = await readKey(codex.ownKeyFile);
    expect(key).toMatch(/^sra_[A-Za-z0-9_-]{43}$/u);
    expect((await stat(codex.ownKeyFile)).mode & 0o777).toBe(0o600);
    expect((await stat(join(home, "skill", "SKILL.md"))).isFile()).toBe(true);
    expect(await tierOf(key)).toMatchObject({
      status: 200,
      body: { result: { account: { username: "admin" }, tier: "read" } },
    });
    expect(await untouched(serviceKeyFile)).toEqual(before);

    const audit = await (await web.call("/api/account/audit?limit=5")).text();
    expect((JSON.parse(audit) as { items: unknown[] }).items[0]).toMatchObject({
      action: "account.agent-grant",
      detail: {
        key_id: expect.any(String) as string,
        key_name: "Claude Code",
        tier: "read",
        summary: "允许 Agent 连接，建钥匙 Claude Code",
      },
    });
    for (const text of [codex.said(), audit])
      for (const hidden of [asked.secret, key, before.bytes.trim()])
        expect(text).not.toContain(hidden);
  }, 120_000);

  it("wants a signed-in page and exactly a request, a name and a tier", async () => {
    const { request } = newRequest();
    const whole = { request, name: "Codex", tier: "organize-intake" };
    const send = (query: string, headers: Record<string, string>) =>
      answer(
        fetch(`${origin}${GRANT}${query}`, {
          method: "POST",
          headers: {
            Origin: origin,
            "Content-Type": "application/json",
            ...headers,
          },
          body: JSON.stringify(whole),
        }),
      );
    const client = `?client_id=${web.grant.client_id}`;
    expect((await send(client, {})).status).toBe(401);
    expect((await send("", { Cookie: web.cookie })).status).toBe(401);
    expect((await send(client, { Cookie: web.cookie })).status).toBe(403);
    for (const wrong of [
      { request },
      { request, name: "Codex" },
      { request, tier: "read" },
      { ...whole, request: "short" },
      { ...whole, name: " " },
      { ...whole, name: "n".repeat(65) },
      { ...whole, tier: "admin" },
      { ...whole, browser: "Chrome" },
    ])
      expect(await grant(wrong), JSON.stringify(wrong)).toEqual({
        status: 400,
        body: { code: "agent-grant-invalid" },
      });
    // None of these used the request up.
    expect(await grant(whole)).toMatchObject({
      status: 200,
      body: { key_name: "Codex", tier: "organize-intake" },
    });
  });

  it("numbers a name that is taken, drops a key nobody fetched in ten minutes, and stops at twenty", async () => {
    const names = async (name: string) =>
      (await grant({ request: newRequest().request, name, tier: "read" })).body;
    const long = "钥".repeat(21);
    expect(await names("Antigravity")).toMatchObject({
      key_name: "Antigravity",
    });
    expect(await names("antigravity")).toMatchObject({
      key_name: "antigravity (2)",
    });
    expect(await names("Antigravity")).toMatchObject({
      key_name: "Antigravity (3)",
    });
    expect(await names(long)).toMatchObject({ key_name: long });
    expect(await names(long)).toMatchObject({
      key_name: `${"钥".repeat(20)} (2)`,
    });

    const late = newRequest();
    const body = { request: late.request, name: "Late", tier: "read" };
    expect((await grant(body)).status).toBe(200);
    nowMs += 10 * 60 * 1000;
    expect(await answer(claim(origin, late.secret))).toEqual({
      status: 404,
      body: { protocol_version: 1, code: "extension-request-unknown" },
    });
    expect(await grant(body)).toEqual({
      status: 409,
      body: { code: "agent-request-used" },
    });

    let last = await names("Full");
    for (let i = 0; i < 20 && "key_name" in (last as object); i++)
      last = await names("Full");
    expect(last).toEqual({ code: "agent-key-limit" });
    const { keys } = (await (await web.call("/api/account/keys")).json()) as {
      keys: { kind: string }[];
    };
    expect(keys.filter((k) => k.kind === "agent-key")).toHaveLength(20);
  }, 60_000);
});

it("hands a single-library service's Web key over by the same command", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-agent-single-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: { maintain: false },
  });
  const server = await startWorkbenchHttp({
    session: new ProductionWorkbenchSession(null, undefined),
    assets: new Map([
      ["/", { contentType: "text/html", body: "workbench" }],
      ["/auth", { contentType: "text/html", body: "auth-shell" }],
    ]),
    access: { host: "127.0.0.1", home },
    machine: {
      routes: machineBusinessRoutes(
        app,
        undefined,
        new URL("../dist/agent-access/", import.meta.url),
      ),
    },
  });
  try {
    const { origin } = server;
    const webKey = server.apiKey!;
    const serviceKeyFile = join(home, ".sciretriever", "web-key");
    const before = await untouched(serviceKeyFile);
    const codex = agent(home, origin);
    const { page, request, secret } = await codex.ask();
    expect(page.searchParams.get("name")).toBe("Agent");
    const shell = await fetch(page);
    expect([shell.status, await shell.text()]).toEqual([200, "auth-shell"]);

    const web = await attachPortalClient(
      origin,
      await workbenchLogin(origin, webKey),
    );
    expect(
      await answer(web.call(GRANT, { request, name: "Agent", tier: "read" })),
    ).toEqual({ status: 400, body: { code: "agent-grant-invalid" } });
    expect(await answer(web.call(GRANT, { request }))).toEqual({
      status: 200,
      body: {
        granted: true,
        key_name: null,
        tier: null,
        expires_at: expect.any(String) as string,
      },
    });
    expect(await answer(web.call(GRANT, { request }))).toEqual({
      status: 409,
      body: { code: "agent-request-used" },
    });
    const done = await codex.run("--approve");
    expect(done.code, done.text).toBe(0);
    expect((await codex.connection()).key_file).toBe(codex.ownKeyFile);
    expect(await readKey(codex.ownKeyFile)).toBe(webKey);
    expect(await untouched(serviceKeyFile)).toEqual(before);
    for (const hidden of [secret, webKey])
      expect(codex.said()).not.toContain(hidden);
  } finally {
    await server.close();
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 60_000);
