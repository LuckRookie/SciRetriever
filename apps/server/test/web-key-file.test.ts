import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli as runBuiltCli } from "../dist/cli/main.js";
import { startProductionWorkbench } from "../src/bootstrap/workbench.js";
import { startWebSupervisor } from "../src/cli/web-supervisor.js";
import { acquireCatalogWriteLock } from "../src/storage/write-admission.js";
import { accountsDbPath } from "../src/workbench/account-store.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import {
  WebKeyFileError,
  resolveWebKeyFile,
  webKeyPath,
} from "../src/workbench/web-key.js";

const assets = new Map([
  ["/", { contentType: "text/html", body: "workspace" }],
  ["/auth", { contentType: "text/html", body: "login" }],
]);

const tempHomes: string[] = [];
async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sciretriever-web-key-"));
  tempHomes.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (tempHomes.length)
    await rm(tempHomes.pop()!, { recursive: true, force: true });
});

function httpCall(
  origin: string,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<{
  status: number;
  headers: import("node:http").IncomingHttpHeaders;
  text: string;
}> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      origin + path,
      { method: options.method ?? "GET", headers: options.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode!,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

describe("Web key file (ADR 0077)", () => {
  it("generates 0600 43-char Base64url key on first start, reuses on restart, tolerates trailing newline, and overwrites when password is set", async () => {
    const home = await makeTempHome();
    const keyFile = webKeyPath(home);

    const first = await resolveWebKeyFile(home);
    expect(first.generated).toBe(true);
    expect(first.keyFile).toBe(keyFile);
    expect(first.key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const rawFirst = await readFile(keyFile, "utf8");
    expect(rawFirst).toBe(first.key);
    expect(rawFirst.endsWith("\n")).toBe(false);
    if (process.platform !== "win32")
      expect((await stat(keyFile)).mode & 0o777).toBe(0o600);

    // Restart reuses the same key.
    const second = await resolveWebKeyFile(home);
    expect(second.generated).toBe(false);
    expect(second.key).toBe(first.key);

    // Tolerates one trailing newline when reading.
    await writeFile(keyFile, `${first.key}\n`, { mode: 0o600 });
    const withNewline = await resolveWebKeyFile(home);
    expect(withNewline.key).toBe(first.key);

    // Configured password overwrites when content differs.
    const fixedPassword = "configured-fixed-password-2026";
    const configured = await resolveWebKeyFile(home, fixedPassword);
    expect(configured.generated).toBe(false);
    expect(configured.key).toBe(fixedPassword);
    expect(await readFile(keyFile, "utf8")).toBe(fixedPassword);
    if (process.platform !== "win32")
      expect((await stat(keyFile)).mode & 0o777).toBe(0o600);
  });

  it("tightens overly permissive mode to 0600 and rejects symlinks, non-regular files, hard links, empty files, and invalid content", async () => {
    // 1. Overly broad mode tightened to 0600
    const homePerm = await makeTempHome();
    const permFile = webKeyPath(homePerm);
    const created = await resolveWebKeyFile(homePerm);
    if (process.platform !== "win32") {
      await chmod(permFile, 0o644);
      expect((await stat(permFile)).mode & 0o777).toBe(0o644);
      const reread = await resolveWebKeyFile(homePerm);
      expect(reread.key).toBe(created.key);
      expect((await stat(permFile)).mode & 0o777).toBe(0o600);
    }

    // 2. Symlink rejected (even when a fixed password is supplied)
    const homeSym = await makeTempHome();
    const symDir = join(homeSym, ".sciretriever");
    await mkdir(symDir, { recursive: true, mode: 0o700 });
    const realTarget = join(homeSym, "outside-key");
    await writeFile(realTarget, "a".repeat(43), { mode: 0o600 });
    await symlink(realTarget, webKeyPath(homeSym));
    await expect(resolveWebKeyFile(homeSym)).rejects.toMatchObject({
      code: "web-key-file-invalid",
      keyFile: webKeyPath(homeSym),
      reason: "symlink",
    });
    await expect(
      resolveWebKeyFile(homeSym, "configured-fixed-password-2026"),
    ).rejects.toBeInstanceOf(WebKeyFileError);

    // 3. Directory (non-regular file) rejected
    const homeDir = await makeTempHome();
    await mkdir(webKeyPath(homeDir), { recursive: true });
    await expect(resolveWebKeyFile(homeDir)).rejects.toMatchObject({
      code: "web-key-file-invalid",
      reason: "not-regular-file",
    });

    // 4. Hard link (nlink > 1) rejected
    if (process.platform !== "win32") {
      const homeLink = await makeTempHome();
      const k = await resolveWebKeyFile(homeLink);
      await link(k.keyFile, join(homeLink, "second-link"));
      await expect(resolveWebKeyFile(homeLink)).rejects.toMatchObject({
        code: "web-key-file-invalid",
        reason: "hard-linked",
      });
    }

    // 5. Empty and invalid contents rejected
    for (const [label, payload, expectedReason] of [
      ["empty", Buffer.from("", "utf8"), "empty"],
      ["only-newline", Buffer.from("\n", "utf8"), "empty"],
      ["too-short", Buffer.from("short", "utf8"), "invalid-content"],
      [
        "multiline",
        Buffer.from(`${"a".repeat(20)}\n${"b".repeat(20)}`, "utf8"),
        "invalid-content",
      ],
      ["bad-utf8", Buffer.from([0xff, 0xfe, 0x00, 0x41]), "invalid-content"],
    ] as const) {
      const h = await makeTempHome();
      await mkdir(join(h, ".sciretriever"), { recursive: true, mode: 0o700 });
      await writeFile(webKeyPath(h), payload, { mode: 0o600 });
      await expect(resolveWebKeyFile(h), `case ${label}`).rejects.toMatchObject(
        {
          code: "web-key-file-invalid",
          keyFile: webKeyPath(h),
          reason: expectedReason,
        },
      );
    }
  });

  it("emits key_file without api_key on CLI web ready, preserves sessions across restart, and refuses bad web-key on CLI startup", async () => {
    const home = await makeTempHome();
    const expectedKeyFile = webKeyPath(home);

    // 1. CLI web ready output contains key_file and login notice, never the key itself.
    let stdoutText = "";
    const stop = new AbortController();
    let check: Promise<void> | undefined;
    const firstRun = await runBuiltCli(["web", "--port", "0"], {
      home,
      stdin: Readable.from([]),
      signal: stop.signal,
      stdout: (text) => {
        stdoutText += text;
        const ready = JSON.parse(text) as {
          url: string;
          key_file: string;
          login: string;
          api_key?: string;
        };
        check = (async () => {
          expect(ready.api_key).toBeUndefined();
          expect(ready.key_file).toBe(expectedKeyFile);
          expect(ready.login).toBe(`Web 密钥在 ${expectedKeyFile}`);
          expect(ready.login).not.toContain(
            "changes when the service restarts",
          );
          const keyOnDisk = await readFile(expectedKeyFile, "utf8");
          expect(keyOnDisk).toMatch(/^[A-Za-z0-9_-]{43}$/);
          expect(stdoutText).not.toContain(keyOnDisk);
        })().finally(() => stop.abort());
      },
    });
    expect(firstRun.code).toBe(0);
    await check;

    // 2. Restarting preserves the same key file and keeps a logged-in browser session valid.
    const keyAfterFirst = await readFile(expectedKeyFile, "utf8");
    const session1 = new ProductionWorkbenchSession(null, undefined);
    const server1 = await startWorkbenchHttp({
      session: session1,
      assets,
      access: { host: "127.0.0.1", home },
    });
    let authCookie = "";
    try {
      expect(server1.keyFile).toBe(expectedKeyFile);
      expect(server1.apiKey).toBe(keyAfterFirst);
      const loginRes = await httpCall(server1.origin, "/auth/login", {
        method: "POST",
        headers: {
          Origin: server1.origin,
          "X-Workbench-Init": "1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ password: keyAfterFirst }),
      });
      expect(loginRes.status).toBe(200);
      authCookie = (loginRes.headers["set-cookie"] ?? [])
        .find((c) => c.startsWith("sr_auth_"))!
        .split(";")[0]!;
    } finally {
      await server1.close();
      await session1.close();
    }

    const session2 = new ProductionWorkbenchSession(null, undefined);
    const server2 = await startWorkbenchHttp({
      session: session2,
      assets,
      access: { host: "127.0.0.1", home },
    });
    try {
      expect(server2.apiKey).toBe(keyAfterFirst);
      const status = await httpCall(server2.origin, "/auth/status", {
        headers: { Cookie: authCookie },
      });
      expect(JSON.parse(status.text)).toMatchObject({ authenticated: true });
    } finally {
      await server2.close();
      await session2.close();
    }

    // 3. CLI refuses startup when web-key is invalid and names the file path in stderr.
    const badHome = await makeTempHome();
    await mkdir(join(badHome, ".sciretriever"), {
      recursive: true,
      mode: 0o700,
    });
    await writeFile(webKeyPath(badHome), "too-short", { mode: 0o600 });
    let stderrText = "";
    const badRun = await runBuiltCli(["web", "--port", "0"], {
      home: badHome,
      stdin: Readable.from([]),
      stderr: (text) => {
        stderrText += text;
      },
    });
    expect(badRun.code).toBe(4);
    const errPayload = JSON.parse(stderrText) as {
      code: string;
      key_file: string;
      next_action: string;
    };
    expect(errPayload.code).toBe("web-key-file-invalid");
    expect(errPayload.key_file).toBe(webKeyPath(badHome));
    expect(errPayload.next_action).toContain(webKeyPath(badHome));
  }, 30_000);

  it("refuses a second instance when home is locked without modifying web-key", async () => {
    const home = await makeTempHome();
    const { keyFile } = await resolveWebKeyFile(home, "first-secret-pass-1234");
    const lock = await acquireCatalogWriteLock(accountsDbPath(home));
    const before = await readFile(keyFile);
    const mtime = (await stat(keyFile)).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    const a = (password: string) => ({ host: "127.0.0.1", password });
    const runs = [
      () =>
        startWebSupervisor({ home, port: 0, access: a("second-pass-5678") }),
      () =>
        startProductionWorkbench({
          home,
          port: 0,
          access: a("third-pass-9012"),
          assets,
        }),
    ];
    try {
      for (const run of runs) {
        await expect(run()).rejects.toMatchObject({ code: "home-in-use" });
        expect(await readFile(keyFile)).toEqual(before);
        expect((await stat(keyFile)).mtimeMs).toBe(mtime);
      }
    } finally {
      await lock.release();
    }
  });
});
