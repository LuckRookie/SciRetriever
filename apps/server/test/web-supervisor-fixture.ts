import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeAll, expect } from "vitest";
import {
  startWebSupervisor,
  type WebSupervisor,
} from "../src/cli/web-supervisor.js";
import { portalLogin, workbenchTestAccess } from "./workbench-auth-fixture.js";

/** A supervised service in its own home, and a signed-in client of it. */
beforeAll(async () => {
  await promisify(execFile)("pnpm", ["exec", "tsc", "-b"], {
    cwd: resolve("."),
    timeout: 90000,
  });
  await promisify(execFile)(
    process.execPath,
    ["scripts/build-workbench-assets.mjs"],
    { cwd: resolve("."), timeout: 90000 },
  );
}, 120000);
const servers: { server: WebSupervisor; home: string }[] = [];
afterEach(async () => {
  for (const r of servers.splice(0)) {
    await writeFile(join(r.home, "allow-close"), "");
    await writeFile(join(r.home, "finish-parsing"), "");
    await writeFile(join(r.home, "finish-probe"), "");
    await writeFile(join(r.home, "cancel-transfer"), "");
    await writeFile(join(r.home, "finish-transfer-cleanup"), "");
    await r.server.close();
    await rm(r.home, { recursive: true, force: true });
  }
});
export async function start(
  fixture = false,
  options: Partial<Parameters<typeof startWebSupervisor>[0]> = {},
) {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-web-supervisor-"));
  await mkdir(join(home, ".sciretriever"), { mode: 0o700 });
  await writeFile(
    join(home, ".sciretriever", "config.toml"),
    '[execution]\nmax_concurrency=1\n[sources.acquisition]\nmode="custom"\nproviders=[]\n',
    { mode: 0o600 },
  );
  const server = await startWebSupervisor({
    home,
    port: 0,
    access: workbenchTestAccess,
    workerEntry: fixture
      ? fileURLToPath(
          new URL("./fixtures/web-lifecycle-worker.mjs", import.meta.url),
        )
      : resolve("apps/server/dist/cli/web-worker.js"),
    ...options,
  });
  servers.push({ home, server });
  return { home, server };
}
export async function client(
  server: WebSupervisor,
  username?: string,
  password?: string,
) {
  const origin = new URL(
    server.ready.urls.find((u) => u.startsWith("http://127.0.0.1:"))!,
  ).origin;
  const auth = await portalLogin(origin, username, password),
    root = await fetch(origin, { headers: { Cookie: auth } }),
    cookie = `${auth}; ${root.headers
      .getSetCookie()
      .map((s) => s.split(";")[0])
      .join("; ")}`;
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
  const grant = (await init.json()) as { client_id: string; csrf: string };
  const call = async (path: string, value?: unknown) =>
    fetch(`${origin}${path}?client_id=${grant.client_id}`, {
      method: value === undefined ? "GET" : "POST",
      headers: {
        Origin: origin,
        Cookie: cookie,
        "Content-Type": "application/json",
        "X-Workbench-Csrf": grant.csrf,
      },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    });
  const config = async (name: string, value?: unknown) => {
    const response = await call(`/api/configuration/${name}`, value);
    return {
      status: response.status,
      body: (await response.json()) as Record<string, unknown>,
    };
  };
  /** What a request made without `call` needs. */
  const headers = {
    Origin: origin,
    Cookie: cookie,
    "X-Workbench-Csrf": grant.csrf,
    "X-Sciretriever-Client-Id": grant.client_id,
    "X-Sciretriever-Protocol-Version": "1",
  };
  return { origin, cookie, grant, headers, call, config };
}
export async function apply(c: Awaited<ReturnType<typeof client>>) {
  const d = (await c.config("sources")).body.result as {
    binding_revision: string;
    runtime: { runtime_id: string };
  };
  const request = {
    request_id: randomUUID(),
    runtime_id: d.runtime.runtime_id,
    target_binding_revision: d.binding_revision,
  };
  return { request, response: await c.config("apply", request) };
}
/** A parsing task of the fixture worker, saved without being started. */
export async function createParsing(
  c: Awaited<ReturnType<typeof client>>,
  home: string,
) {
  const seed = JSON.parse(
    await readFile(join(home, "seed.json"), "utf8"),
  ) as object;
  const response = await c.call("/api/tasks", {
    kind: "processing",
    request: {
      schema_version: 1,
      idempotency_key: randomUUID(),
      operations: [
        {
          operation: "parse-documents",
          request: { ...seed, profiles: ["pipeline"] },
        },
      ],
    },
  });
  expect(response.status).toBe(201);
  const { task } = (await response.json()) as { task: { job_id: string } };
  return task.job_id;
}
/** The same, started: it runs until `finish-parsing`. */
export async function startParsing(
  c: Awaited<ReturnType<typeof client>>,
  home: string,
) {
  const id = await createParsing(c, home);
  expect((await c.call(`/api/tasks/${id}/start`, {})).status).toBe(202);
  return id;
}
