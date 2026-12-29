import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { WebSupervisor } from "../src/cli/web-supervisor.js";
import {
  type Client,
  applying,
  generation,
  pause,
  read,
  save,
  WORK,
} from "./web-auto-apply-fixture.js";
import {
  apply,
  client,
  start,
  startParsing,
} from "./web-supervisor-fixture.js";
import { portalLogin } from "./workbench-auth-fixture.js";

// Saves of several people (technical 01, 4.3.3): each library waits for itself.
/** A new account that has set its own password. */
async function account(
  server: WebSupervisor,
  admin: Client,
  username: string,
  role: "admin" | "member",
) {
  const initial = `${username}-initial-1`,
    password = `${username}-password-2`;
  const created = (await (
    await admin.call("/api/accounts", {
      username,
      display_name: username,
      role,
      initial_password: initial,
    })
  ).json()) as { account: { id: string } };
  const changed = await fetch(`${admin.origin}/api/account/password`, {
    method: "POST",
    headers: {
      Origin: admin.origin,
      Cookie: await portalLogin(admin.origin, username, initial),
      "X-Workbench-Init": "1",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      current_password: initial,
      new_password: password,
    }),
  });
  expect(changed.status).toBe(200);
  return {
    id: created.account.id,
    signIn: () => client(server, username, password),
  };
}
it("keeps a member's save waiting through the administrator's, and starts a library that failed to start when it is asked for", async () => {
  const ready: { account_id?: string; generation: number }[] = [];
  const { home, server } = await start(true, {
    onDiagnostic: (d) => {
      if (d.code === "web-worker-ready") ready.push(d);
    },
  });
  const admin = await client(server);
  const { id, signIn } = await account(server, admin, "alice", "member");
  const member = await signIn();
  const place = (await (
    await admin.call("/api/accounts/data-root")
  ).json()) as { path: string };
  const theirs = join(place.path, id);
  const service = (name: string) => ({
    [name]: {
      api: "openai-chat-completions",
      base_url: `https://${name}.example/v1`,
    },
  });
  const task = await startParsing(member, theirs);
  await save(member, { providers: service("mine") });
  expect((await applying(member)).state).toBe("pending");
  // The administrator's change reaches the member's configuration too.
  await save(admin, { tags: { max_per_literature: 9 } });
  await writeFile(join(home, "scenario"), "startup-failed");
  await expect
    .poll(
      async () => (await admin.call("/api/configuration/read")).status,
      WORK,
    )
    .toBe(503);
  // Their generation did not start; once what stopped it is over, a visit
  // starts it, but not at once.
  await writeFile(join(home, "scenario"), "");
  expect((await admin.call("/api/configuration/read")).status).toBe(503);
  await expect
    .poll(
      async () => (await admin.call("/api/configuration/read")).status,
      WORK,
    )
    .toBe(401);
  const back = await client(server);
  expect((await read(back)).runtime_configuration_current).toBe(true);
  expect((await applying(back)).state).toBe("applied");
  expect((await applying(member)).state).toBe("pending");
  await writeFile(join(theirs, "finish-parsing"), "");
  const generations = () => ready.filter((d) => d.account_id === id).length;
  await expect
    .poll(async () => (await member.call("/api/workspace")).status, WORK)
    .toBe(401);
  await expect.poll(generations, WORK).toBe(2);
  const next = await signIn();
  expect(await (await next.call(`/api/tasks/${task}`)).json()).toMatchObject({
    task: { job: { status: "completed" } },
  });
  expect(await read(next)).toMatchObject({
    runtime_configuration_current: true,
    snapshot: { configuration: { providers: service("mine") } },
  });
  // Their own file edited while a save waits: that is theirs to apply.
  await save(next, { providers: service("second") });
  const path = join(theirs, ".sciretriever", "config.toml");
  await writeFile(
    `${path}.edited`,
    (await readFile(path, "utf8")).replaceAll(
      "second.example",
      "third.example",
    ),
    { mode: 0o600 },
  );
  await rename(`${path}.edited`, path);
  await pause();
  expect((await applying(next)).state).toBe("idle");
  expect(generations()).toBe(2);
}, 150_000);

it("applies a second administrator's save to their library and to the system's, each when it is idle", async () => {
  const seen: { code: string; account_id?: string }[] = [];
  const { home, server } = await start(true, {
    onDiagnostic: (d) => seen.push(d),
  });
  const admin = await client(server);
  const { id, signIn } = await account(server, admin, "bob", "admin");
  const generations = () =>
    seen.filter((d) => d.code === "web-worker-ready" && d.account_id === id)
      .length;
  /** Runs what is saved, and says so on the settings page and in the header. */
  const current = async (c: Client) => {
    expect(await read(c)).toMatchObject({
      runtime_configuration_current: true,
    });
    expect((await c.config("sources")).body.result).toMatchObject({
      restart_required: false,
    });
  };
  let second = await signIn();
  await current(second);

  // The first administrator's library is busy; theirs is not.
  await startParsing(admin, home);
  await save(second, { tags: { max_per_literature: 9 } });
  expect((await applying(second)).state).toBe("pending");
  await expect.poll(generations, WORK).toBe(2);
  second = await signIn();
  expect((await applying(second)).state).toBe("applied");
  await current(second);
  expect((await applying(admin)).state).toBe("pending");
  expect(server.ready.generation).toBe(1);

  // An edited file is theirs to apply, and the library starts with it.
  const path = join(home, ".sciretriever", "config.toml");
  await writeFile(
    `${path}.edited`,
    `${await readFile(path, "utf8")}\n[sources.acquisition.unpaywall]\ncontact_email="changed@example.test"\n`,
    { mode: 0o600 },
  );
  await rename(`${path}.edited`, path);
  expect((await second.config("sources")).body.result).toMatchObject({
    restart_required: true,
  });
  expect((await apply(second)).response.status).toBe(202);
  await expect.poll(generations, WORK).toBe(3);
  second = await signIn();
  expect((await applying(second)).state).toBe("applied");
  await current(second);

  await save(second, { tags: { max_per_literature: 7 } });
  await writeFile(join(home, "finish-parsing"), "");
  await generation(server).toBe(2);
  const first = await client(server);
  await current(first);
  expect((await read(first)).snapshot.configuration.tags).toMatchObject({
    max_per_literature: 7,
  });
  // The system's restart may close their library once more, when it is idle.
  await vi.waitFor(async () => current(await signIn()), WORK);
  expect(seen.filter((d) => /fail|mismatch|crash/.test(d.code))).toEqual([]);
}, 150_000);
