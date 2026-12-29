import { once } from "node:events";
import { readFile, rename, writeFile } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { expect, it, vi } from "vitest";
import { RestartAdmission } from "../src/application/restart-admission.js";
import { workbenchPdf } from "../src/workbench/synthetic-fixture.js";
import {
  applying,
  generation,
  pause,
  read,
  save,
  WORK,
} from "./web-auto-apply-fixture.js";
import {
  client,
  createParsing,
  start,
  startParsing,
} from "./web-supervisor-fixture.js";

// A saved configuration applies by itself (technical 01, 4.3.3): the worker
// waits for the library to be idle without a lock, then hands over.
it("takes and finishes new work while a long task runs, then applies the save with no page open", async () => {
  const { home, server } = await start(true);
  const c = await client(server);
  const long = await startParsing(c, home);
  await save(c, { tags: { max_per_literature: 7 } });
  expect(await applying(c)).toMatchObject({
    state: "pending",
    can_cancel: false,
  });
  await pause();
  expect((await applying(c)).blockers.running).toBeGreaterThan(0);
  // Submitted and started after the save: nothing refuses it.
  const later = await startParsing(c, home);
  expect(server.ready.generation).toBe(1);
  await writeFile(join(home, "finish-parsing"), "");
  await generation(server).toBe(2);
  const next = await client(server);
  for (const id of [long, later])
    expect(await (await next.call(`/api/tasks/${id}`)).json()).toMatchObject({
      task: { job: { status: "completed" } },
    });
  expect((await read(next)).runtime_configuration_current).toBe(true);
}, 90_000);

it("applies several saves once, with the last values, a source's missing key among them, past a task nobody started", async () => {
  const { home, server } = await start(true);
  const c = await client(server);
  const saved = await createParsing(c, home);
  for (const limit of [3, 4, 5])
    await save(c, { tags: { max_per_literature: limit } });
  const { catalog_revision } = (await c.config("sources")).body.result as {
    catalog_revision: string;
  };
  const key = await c.config("source-save", {
    source: "elsevier",
    baseline: catalog_revision,
    parameters: { action: "keep" },
    credentials: [
      { field: "api_key", action: "replace", value: "synthetic-key" },
    ],
    test_after_save: false,
  });
  expect(key.status, JSON.stringify(key.body)).toBe(200);
  await generation(server).toBe(2);
  const next = await client(server);
  expect(await (await next.call(`/api/tasks/${saved}`)).json()).toMatchObject({
    task: { job: { status: "queued" }, start_requested: false },
  });
  const { snapshot, runtime_configuration_current } = await read(next);
  expect(snapshot.configuration.tags!.max_per_literature).toBe(5);
  expect(runtime_configuration_current).toBe(true);
  expect((await next.config("sources")).body.result).toMatchObject({
    restart_required: false,
  });
  // Saved again as it is, nothing is to apply.
  await save(next, { tags: { max_per_literature: 5 } });
  expect((await applying(next)).state).toBe("applied");
  await pause();
  expect(server.ready.generation).toBe(2);
}, 90_000);

it("leaves a new file location, alone or with other changes, and an edited file to a person", async () => {
  const { home, server } = await start(true);
  const c = await client(server);
  const left = async () => {
    await pause();
    expect((await applying(c)).state).toBe("idle");
    expect((await c.config("sources")).body.result).toMatchObject({
      restart_required: true,
    });
    expect(server.ready.generation).toBe(1);
  };
  const { artifact_root } = (await read(c)).snapshot.configuration.paths!;
  await save(c, { paths: { artifact_root: join(home, "elsewhere") } });
  await left();
  await save(c, { tags: { max_per_literature: 8 } });
  await left();
  // The location put back, the rest applies; edited meanwhile, it does not.
  await save(c, { paths: { artifact_root } });
  expect((await applying(c)).state).toBe("pending");
  const path = join(home, ".sciretriever", "config.toml"),
    text = await readFile(path, "utf8");
  await writeFile(
    `${path}.edited`,
    `${text}\n[sources.acquisition.unpaywall]\ncontact_email="changed@example.test"\n`,
    { mode: 0o600 },
  );
  await rename(`${path}.edited`, path);
  await left();
}, 90_000);

it("says why a save cannot be applied, keeps serving, and applies the next save", async () => {
  const { server } = await start(true);
  const c = await client(server);
  await save(c, {
    providers: {
      remote: {
        api: "openai-chat-completions",
        base_url: "https://model.example/v1",
      },
    },
    models: {
      "remote/m": { reasoning: "default", image: false, stream: false },
    },
    analyze: { model: "remote/m" },
  });
  await expect.poll(async () => (await applying(c)).state, WORK).toBe("failed");
  expect((await applying(c)).reason).toContain("没有填密钥");
  await pause();
  expect((await applying(c)).state).toBe("failed");
  expect(server.ready.generation).toBe(1);
  expect((await c.call("/api/workspace")).status).toBe(200);
  const saved = await c.config("credential", {
    edit: {
      namespace: "model",
      target: "remote",
      kind: "set",
      value: "synthetic-key",
    },
    baseline: (await read(c)).snapshot.revision,
  });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  await generation(server).toBe(2);
}, 90_000);

it("lets an upload and then a download end first", async () => {
  const { server } = await start(true);
  const c = await client(server);
  await c.call("/api/import", {
    format: "csl-json",
    content: JSON.stringify([
      {
        id: "x",
        type: "article-journal",
        title: "Big paper",
        DOI: "10.1000/x",
      },
    ]),
  });
  const found = (await (
    await fetch(
      `${c.origin}/api/v1/query/search?client_id=${c.grant.client_id}`,
      {
        method: "POST",
        headers: { ...c.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          protocol_version: 1,
          request: { query: { collection_scope: "all", text: "Big paper" } },
        }),
      },
    )
  ).json()) as {
    page: { items: { literature: { literature_id: string } }[] };
  };
  const { literature_id } = found.page.items[0]!.literature;
  // A PDF too big for the buffers between the library and a slow reader.
  const small = Buffer.from(workbenchPdf()),
    pdf = Buffer.concat([
      small,
      Buffer.from(`\n%${"x".repeat(40 * 1024 * 1024)}\n`),
      small.subarray(small.lastIndexOf("startxref")),
    ]);
  let ended = false;
  const upload = request(
    `${c.origin}/api/maintenance/ingest-pdf?client_id=${c.grant.client_id}`,
    {
      method: "POST",
      headers: {
        ...c.headers,
        "Content-Type": "application/pdf",
        "Content-Length": pdf.length,
        "X-Literature-Id": literature_id,
      },
    },
  );
  const answer = once(upload, "response").finally(() => (ended = true));
  upload.write(pdf.subarray(0, 1024));
  await save(c, { tags: { max_per_literature: 7 } });
  await pause();
  expect(ended).toBe(false);
  expect((await applying(c)).state).toBe("pending");
  expect(server.ready.generation).toBe(1);
  // The download begins before the upload's place is free.
  upload.end(pdf.subarray(1024));
  const [stored] = (await answer) as [IncomingMessage];
  const { receipt } = JSON.parse(await text(stored)) as {
    receipt: { asset_id: string; sha256: string };
  };
  const download = request(
    `${c.origin}/api/v1/query/material-bytes/${literature_id}/${receipt.asset_id}/${receipt.sha256}`,
    { headers: c.headers },
  );
  download.end();
  const [body] = (await once(download, "response")) as [IncomingMessage];
  expect(body.statusCode).toBe(200);
  await pause();
  expect((await applying(c)).state).toBe("pending");
  expect(server.ready.generation).toBe(1);
  let size = 0;
  for await (const chunk of body) size += (chunk as Buffer).length;
  expect(size).toBe(pdf.length);
  await generation(server).toBe(2);
}, 90_000);

it("waits for another process without a lock, and gives the locks back when work turns up in between", async () => {
  const { home, server } = await start(true);
  const c = await client(server);
  const gate = new RestartAdmission(home),
    acquire = RestartAdmission.prototype.acquire;
  const exclusive: string[] = [];
  let elsewhere = await gate.acquire("activity", "shared"),
    squeeze = true;
  const spy = vi
    .spyOn(RestartAdmission.prototype, "acquire")
    .mockImplementation(async function (this: RestartAdmission, phase, mode) {
      const lease = await acquire.call(this, phase, mode);
      if (this.home === home && mode === "exclusive") {
        exclusive.push(phase);
        // Another process begins just after the first look found none.
        if (squeeze) {
          squeeze = false;
          elsewhere = await acquire.call(gate, "activity", "shared");
        }
      }
      return lease;
    });
  try {
    await save(c, { tags: { max_per_literature: 7 } });
    await pause();
    expect(await applying(c)).toMatchObject({
      state: "pending",
      blockers: { foreground: 1 },
    });
    expect(exclusive).toEqual([]);
    await elsewhere.release();
    await expect.poll(() => exclusive, WORK).toEqual(["intent"]);
    await expect
      .poll(async () => (await applying(c)).state, WORK)
      .toBe("pending");
    await (await gate.acquire("intent", "shared")).release();
    await pause();
    expect(exclusive).toEqual(["intent"]);
    expect(server.ready.generation).toBe(1);
    await elsewhere.release();
    await generation(server).toBe(2);
  } finally {
    await elsewhere.release();
    spy.mockRestore();
  }
}, 90_000);
