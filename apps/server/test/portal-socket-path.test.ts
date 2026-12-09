import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  startWebSupervisor,
  WebSupervisorError,
  type WebSupervisor,
} from "../src/cli/web-supervisor.js";
import {
  accountSocketPath,
  portalRunDir,
} from "../src/workbench/account-store.js";
import {
  ensurePrivateSocketDir,
  MAX_UNIX_SOCKET_PATH_BYTES,
  PortalSocketDirError,
  resolveAccountSocketPath,
} from "../src/workbench/socket-path.js";
import { portalLogin, workbenchTestAccess } from "./workbench-auth-fixture.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn().catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function allocateFreePort(): Promise<number> {
  return new Promise((done, fail) => {
    const srv = createNetServer();
    srv.once("error", fail);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) fail(err);
        else done(port);
      });
    });
  });
}

async function assertPortBindable(port: number): Promise<void> {
  await new Promise<void>((done, fail) => {
    const srv = createNetServer();
    srv.once("error", fail);
    srv.listen(port, "127.0.0.1", () => {
      srv.close((err) => {
        if (err) fail(err);
        else done();
      });
    });
  });
}

async function createDeepHome(base: string): Promise<string> {
  const deepHome = join(
    base,
    "nested-home-segment-alpha",
    "nested-home-segment-beta",
    "nested-home-segment-gamma",
    "workspace-home",
  );
  await mkdir(join(deepHome, ".sciretriever"), {
    recursive: true,
    mode: 0o700,
  });
  await writeFile(
    join(deepHome, ".sciretriever", "config.toml"),
    '[execution]\nmax_concurrency=1\n[sources.acquisition]\nmode="custom"\nproviders=[]\n',
    { mode: 0o600 },
  );
  return deepHome;
}

describe("Private socket path resolution & directory security", () => {
  it("keeps the default <home>/.sciretriever/run/<account_id>.sock path when <= 100 bytes", async () => {
    const home = await makeTempDir("sr-s-");
    const accountId = randomUUID();
    const expected = accountSocketPath(home, accountId);
    expect(Buffer.byteLength(expected, "utf8")).toBeLessThanOrEqual(
      MAX_UNIX_SOCKET_PATH_BYTES,
    );

    const resolved = await resolveAccountSocketPath(home, accountId);
    expect(resolved.fallback).toBe(false);
    expect(resolved.hashed).toBe(false);
    expect(resolved.socketPath).toBe(expected);
    expect(resolved.dirPath).toBe(portalRunDir(home));
  });

  it("switches to $XDG_RUNTIME_DIR/sciretriever when default path exceeds 100 bytes, else /tmp/sciretriever-<uid>", async () => {
    const base = await makeTempDir("sr-deep-");
    const deepHome = await createDeepHome(base);
    const xdgRoot = await makeTempDir("sr-xdg-");
    const tmpRoot = await makeTempDir("sr-tmp-");
    const accountId = randomUUID();

    expect(
      Buffer.byteLength(accountSocketPath(deepHome, accountId), "utf8"),
    ).toBeGreaterThan(107);

    // 1. Prefer $XDG_RUNTIME_DIR/sciretriever/
    const viaXdg = await resolveAccountSocketPath(deepHome, accountId, {
      xdgRuntimeDir: xdgRoot,
      tmpDir: tmpRoot,
    });
    expect(viaXdg.fallback).toBe(true);
    expect(viaXdg.hashed).toBe(false);
    expect(viaXdg.dirPath).toBe(join(xdgRoot, "sciretriever"));
    expect(viaXdg.socketPath).toBe(
      join(xdgRoot, "sciretriever", `${accountId}.sock`),
    );
    expect(Buffer.byteLength(viaXdg.socketPath, "utf8")).toBeLessThanOrEqual(
      MAX_UNIX_SOCKET_PATH_BYTES,
    );
    if (process.platform !== "win32") {
      expect((await lstat(viaXdg.dirPath)).mode & 0o777).toBe(0o700);
    }

    // 2. Fallback to <tmpDir>/sciretriever-<uid>/ when XDG_RUNTIME_DIR is absent
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const viaTmp = await resolveAccountSocketPath(deepHome, accountId, {
      xdgRuntimeDir: null,
      tmpDir: tmpRoot,
      uid,
    });
    expect(viaTmp.fallback).toBe(true);
    expect(viaTmp.hashed).toBe(false);
    expect(viaTmp.dirPath).toBe(join(tmpRoot, `sciretriever-${uid}`));
    expect(Buffer.byteLength(viaTmp.socketPath, "utf8")).toBeLessThanOrEqual(
      MAX_UNIX_SOCKET_PATH_BYTES,
    );
    if (process.platform !== "win32") {
      expect((await lstat(viaTmp.dirPath)).mode & 0o777).toBe(0o700);
    }
  });

  it("falls back to a short hash filename when <account_id>.sock exceeds 100 bytes inside the short dir", async () => {
    const base = await makeTempDir("sr-hash-");
    const deepHome = await createDeepHome(base);
    // Construct an XDG_RUNTIME_DIR where <dir>/sciretriever/<36-char-uuid>.sock > 100 bytes
    // while <dir>/sciretriever/<16-hex>.sock <= 100 bytes.
    const xdgRoot = join(base, "xdg-medium-length-dir-for-hash-check");
    await mkdir(xdgRoot, { recursive: true, mode: 0o700 });
    const accountId = randomUUID();

    const directCandidate = join(xdgRoot, "sciretriever", `${accountId}.sock`);
    expect(Buffer.byteLength(directCandidate, "utf8")).toBeGreaterThan(
      MAX_UNIX_SOCKET_PATH_BYTES,
    );

    const resolved = await resolveAccountSocketPath(deepHome, accountId, {
      xdgRuntimeDir: xdgRoot,
    });
    expect(resolved.fallback).toBe(true);
    expect(resolved.hashed).toBe(true);
    expect(resolved.dirPath).toBe(join(xdgRoot, "sciretriever"));
    expect(Buffer.byteLength(resolved.socketPath, "utf8")).toBeLessThanOrEqual(
      MAX_UNIX_SOCKET_PATH_BYTES,
    );
    expect(resolved.socketPath).toMatch(/\/[0-9a-f]{16}\.sock$/u);
  });

  it("refuses pre-existing private directory with non-0700 permissions without modifying it", async () => {
    if (process.platform === "win32") return;
    const xdgRoot = await makeTempDir("sr-badperm-");
    const badDir = join(xdgRoot, "sciretriever");
    await mkdir(badDir, { mode: 0o755 });
    await chmod(badDir, 0o755);

    await expect(ensurePrivateSocketDir(badDir)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PortalSocketDirError &&
        err.code === "socket-dir-invalid" &&
        err.reason.includes("0700") &&
        err.reason.includes("0755"),
    );
    // Must not silently chmod an existing directory with wrong permissions.
    expect((await lstat(badDir)).mode & 0o777).toBe(0o755);
  });

  it("refuses pre-existing symlink, non-directory, or wrong-UID private directory", async () => {
    if (process.platform === "win32") return;
    const root = await makeTempDir("sr-badtype-");

    // 1. Symlink pointing to a valid 0700 real directory
    const targetDir = join(root, "real-dir");
    await mkdir(targetDir, { mode: 0o700 });
    const linkPath = join(root, "sciretriever-link");
    await symlink(targetDir, linkPath);
    await expect(ensurePrivateSocketDir(linkPath)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PortalSocketDirError &&
        err.code === "socket-dir-invalid" &&
        err.reason.includes("符号链接"),
    );

    // 2. Regular file
    const filePath = join(root, "sciretriever-file");
    await writeFile(filePath, "not a dir", { mode: 0o700 });
    await expect(ensurePrivateSocketDir(filePath)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PortalSocketDirError &&
        err.code === "socket-dir-invalid" &&
        err.reason.includes("不是目录"),
    );

    // 3. UID mismatch
    const ownDir = join(root, "sciretriever-uid");
    await mkdir(ownDir, { mode: 0o700 });
    await chmod(ownDir, 0o700);
    const currentUid =
      typeof process.getuid === "function" ? process.getuid() : 0;
    await expect(
      ensurePrivateSocketDir(ownDir, { uid: currentUid + 1 }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PortalSocketDirError &&
        err.code === "socket-dir-invalid" &&
        err.reason.includes("不属于当前用户"),
    );
  });
});

describe("Portal startup with deep HOME, invalid private socket dir, and admin startup failures", () => {
  it("starts portal cleanly with a deep HOME (>107-byte default socket path), uses 0700 short dir, and forwards login + API requests", async () => {
    const base = await makeTempDir("sr-deep-e2e-");
    const deepHome = await createDeepHome(base);
    const xdgRoot = await makeTempDir("sr-xdg-e2e-");

    const server: WebSupervisor = await startWebSupervisor({
      home: deepHome,
      port: 0,
      access: workbenchTestAccess,
      workerEntry: resolve("apps/server/dist/cli/web-worker.js"),
      runtimeEnv: { xdgRuntimeDir: xdgRoot },
    });
    cleanups.push(() => server.close());

    expect(
      Buffer.byteLength(accountSocketPath(deepHome, server.accountId), "utf8"),
    ).toBeGreaterThan(107);
    expect(dirname(server.socketPath)).toBe(join(xdgRoot, "sciretriever"));
    expect(Buffer.byteLength(server.socketPath, "utf8")).toBeLessThanOrEqual(
      MAX_UNIX_SOCKET_PATH_BYTES,
    );

    if (process.platform !== "win32") {
      const dirStat = await lstat(dirname(server.socketPath));
      expect(dirStat.isSymbolicLink()).toBe(false);
      expect(dirStat.isDirectory()).toBe(true);
      expect(dirStat.mode & 0o777).toBe(0o700);

      const sockStat = await stat(server.socketPath);
      expect(sockStat.isSocket()).toBe(true);
      expect(sockStat.mode & 0o777).toBe(0o600);
    }

    const origin = new URL(
      server.ready.urls.find((u) => u.startsWith("http://127.0.0.1:"))!,
    ).origin;

    // Login and verify request forwarding through the short Unix socket.
    const authCookie = await portalLogin(origin);
    const root = await fetch(origin, { headers: { Cookie: authCookie } });
    expect(root.status).toBe(200);
    const wbCookie = root.headers
      .getSetCookie()
      .map((s) => s.split(";")[0]!)
      .join("; ");
    const cookie = `${authCookie}; ${wbCookie}`;
    const init = await fetch(`${origin}/api/clients`, {
      method: "POST",
      headers: {
        Origin: origin,
        Cookie: cookie,
        "X-Workbench-Init": "1",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(init.status).toBe(201);
    const grant = (await init.json()) as { client_id: string };
    const ws = await fetch(
      `${origin}/api/workspace?client_id=${grant.client_id}`,
      {
        headers: {
          Origin: origin,
          Cookie: cookie,
        },
      },
    );
    expect(ws.status).toBe(200);
    const wsBody = (await ws.json()) as {
      workspace?: { catalog_path?: string };
    };
    expect(typeof wsBody.workspace?.catalog_path).toBe("string");
  }, 30_000);

  it("refuses portal startup with clear reason when private socket dir has wrong permissions or is a symlink", async () => {
    if (process.platform === "win32") return;
    const base = await makeTempDir("sr-refuse-");
    const deepHome = await createDeepHome(base);

    // Case 1: 0755 permissions
    const xdgBadPerm = await makeTempDir("sr-xdg-perm-");
    const badDir = join(xdgBadPerm, "sciretriever");
    await mkdir(badDir, { mode: 0o755 });
    await chmod(badDir, 0o755);

    await expect(
      startWebSupervisor({
        home: deepHome,
        port: 0,
        access: workbenchTestAccess,
        workerEntry: resolve("apps/server/dist/cli/web-worker.js"),
        runtimeEnv: { xdgRuntimeDir: xdgBadPerm },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof WebSupervisorError &&
        err.code === "socket-dir-invalid" &&
        typeof err.reason === "string" &&
        err.reason.includes("0700"),
    );

    // Case 2: symlink
    const xdgBadLink = await makeTempDir("sr-xdg-link-");
    const realTarget = join(base, "real-target-0700");
    await mkdir(realTarget, { mode: 0o700 });
    await symlink(realTarget, join(xdgBadLink, "sciretriever"));

    await expect(
      startWebSupervisor({
        home: deepHome,
        port: 0,
        access: workbenchTestAccess,
        workerEntry: resolve("apps/server/dist/cli/web-worker.js"),
        runtimeEnv: { xdgRuntimeDir: xdgBadLink },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof WebSupervisorError &&
        err.code === "socket-dir-invalid" &&
        typeof err.reason === "string" &&
        err.reason.includes("符号链接"),
    );
  });

  it("exits non-zero with readable failure reason and releases the TCP port when admin library fails startup", async () => {
    const home = await makeTempDir("sr-broken-cli-");
    await mkdir(join(home, ".sciretriever"), { recursive: true, mode: 0o700 });
    // Intentionally broken config.toml
    await writeFile(
      join(home, ".sciretriever", "config.toml"),
      "[execution\nbroken === toml",
      { mode: 0o600 },
    );
    const port = await allocateFreePort();

    const child = spawn(
      process.execPath,
      [
        resolve("apps/server/dist/cli/main.js"),
        "web",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
      ],
      {
        env: {
          ...process.env,
          HOME: home,
          SCIRETRIEVER_WEB_PASSWORD: "test-password-at-least-12-chars",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const stderrChunks: Buffer[] = [];
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    const exited = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((done, fail) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        fail(new Error("Portal CLI process hung instead of exiting"));
      }, 15_000);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        done({ code, signal });
      });
      child.once("error", (err) => {
        clearTimeout(timer);
        fail(err);
      });
    });

    expect(exited.signal).toBeNull();
    expect(exited.code).not.toBe(0);

    const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
    const lastJsonLine = stderrText
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("{"))
      .at(-1);
    expect(lastJsonLine).toBeTruthy();
    const payload = JSON.parse(lastJsonLine!) as {
      code?: string;
      reason?: string;
    };
    expect(payload.code).toBe("configuration-invalid");
    expect(typeof payload.reason).toBe("string");
    expect(payload.reason!.length).toBeGreaterThan(0);

    // Port must be completely released immediately after CLI exit.
    await assertPortBindable(port);
  }, 25_000);

  it("forces stuck admin worker shutdown and releases port instead of hanging after startup-failed", async () => {
    const home = await makeTempDir("sr-stuck-worker-");
    await mkdir(join(home, ".sciretriever"), { recursive: true, mode: 0o700 });
    const stuckWorker = join(home, "stuck-worker.mjs");
    // Sends startup-failed with a clear reason, then deliberately keeps its event loop open.
    await writeFile(
      stuckWorker,
      `
process.on("message", (msg) => {
  if (msg && msg.command === "start") {
    process.send({
      version: 1,
      generation: msg.generation,
      event: "startup-failed",
      code: "web-socket-listen-failed",
      reason: "文献库内部 Unix socket 监听失败（EINVAL，路径可能过长或无效）。",
    });
    setInterval(() => {}, 60_000);
  }
});
`,
      { mode: 0o600 },
    );

    const port = await allocateFreePort();
    const startedAt = Date.now();
    await expect(
      startWebSupervisor({
        home,
        port,
        access: workbenchTestAccess,
        workerEntry: stuckWorker,
        stopTimeoutMs: 250,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof WebSupervisorError &&
        err.code === "web-socket-listen-failed" &&
        typeof err.reason === "string" &&
        err.reason.includes("EINVAL"),
    );
    expect(Date.now() - startedAt).toBeLessThan(8000);
    await assertPortBindable(port);
  }, 15_000);
});
