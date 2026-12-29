import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createTaskPage } from "../src/entry/task-page.js";
import { initializeCatalogSchema } from "../src/storage/sqlite/catalog-schema.js";
import { ExecutionRepository } from "../src/storage/execution/repository.js";
import { CatalogWriteAdmission } from "../src/storage/write-admission.js";
import { SqliteWorker } from "../src/storage/sqlite/worker.js";
import {
  readTaskRoute,
  writeTaskRoute,
  type TaskHttpOptions,
} from "../src/workbench/task-http.js";
import { SELECTORS, taskPageCatalog } from "./task-page-fixture.js";

let home: string,
  worker: SqliteWorker,
  admission: CatalogWriteAdmission,
  tasks: TaskHttpOptions;
let reachable: boolean | null, asked: number;
let catalog: ReturnType<typeof taskPageCatalog>;
const detail: Record<string, unknown> = {};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "sciretriever-task-page-"));
  const path = join(home, "library.sqlite");
  await initializeCatalogSchema(path);
  catalog = taskPageCatalog(path);
  admission = new CatalogWriteAdmission(path);
  worker = new SqliteWorker(path, admission);
  reachable = null;
  asked = 0;
  const unused = async () => {
    throw new Error("not part of these reads");
  };
  tasks = {
    list: async (...given) => ({ plain: given }),
    read: async () => detail,
    create: unused,
    start: unused,
    control: unused,
    page: createTaskPage(new ExecutionRepository(worker), {
      records: worker,
      parserReachable: async () => {
        asked++;
        return reachable;
      },
    }),
  };
});
afterEach(async () => {
  catalog.db.close();
  await worker.close();
  await admission.close();
  await rm(home, { recursive: true, force: true });
});
const get = (path: string) =>
  readTaskRoute(
    tasks,
    new URL(path, "http://fixture"),
    new AbortController().signal,
  );
const refused = async (path: string) =>
  expect(get(path)).rejects.toMatchObject({ name: "ContractValidationError" });

it("serves the list with batches, filters and a cursor, and refuses what it does not know", async () => {
  for (let n = 0; n < 3; n++)
    catalog.job(`job-${n}`, {
      selector: SELECTORS.pdf,
      status: n === 2 ? "failed" : "completed",
      created: n,
      finished: n + 1,
    });
  catalog.batch(randomUUID(), { created: 0, finished: 2.5 });
  const first = (await get("/api/tasks?view=page&status_group=past&limit=2"))
    .body as {
    tasks: { job_id: string; summary: unknown }[];
    batches: unknown[];
    initiators: string[];
    next_cursor: string;
  };
  expect(first.tasks.map((task) => task.job_id)).toEqual(["job-2"]);
  expect(first.tasks[0]!.summary).toMatchObject({ kind: "acquire-pdf" });
  expect(first.batches).toHaveLength(1);
  expect(first.initiators).toEqual(["person"]);
  const second = await get(
    `/api/tasks?view=page&status_group=past&limit=2&cursor=${first.next_cursor}`,
  );
  expect(second.body).toMatchObject({
    tasks: [{ job_id: "job-1" }, { job_id: "job-0" }],
    batches: [],
    next_cursor: null,
  });
  expect(second.body).not.toHaveProperty("initiators");
  // What Agents ask with stays the plain list, which knows no such filter.
  await expect(get("/api/tasks?status_group=ended&limit=5")).resolves.toEqual({
    status: 200,
    body: { plain: [5, undefined, "ended"] },
  });
  await refused("/api/tasks?kind=acquire-pdf");
  await refused("/api/tasks?view=other");
  expect(
    (await get("/api/tasks?view=page&status_group=past&status=failed")).body,
  ).toMatchObject({ tasks: [{ job_id: "job-2" }] });
  expect(
    (await get("/api/tasks?view=page&status_group=current&status=failed")).body,
  ).toMatchObject({ tasks: [], next_cursor: null });
  for (const query of [
    "status_group=constructor",
    "status=gone",
    "kind=nothing",
    "limit=0",
    "cursor=invalid",
    // One order's cursor says nothing in the other.
    `cursor=${first.next_cursor}`,
    `q=${"x".repeat(201)}`,
  ])
    await refused(`/api/tasks?view=page&${query}`);
});

it("says the parser is down only while a task waits for it and it does not answer", async () => {
  expect((await get("/api/task-attention")).body).toMatchObject({ count: 0 });
  expect(asked).toBe(0);
  catalog.job("waits", {
    selector: SELECTORS.parse,
    status: "paused",
    created: 0,
    targets: [{ literature: "paper", disposition: "pending" }],
  });
  catalog.event("waits", "attempt-paused-for-assistance", {
    failure: { code: "parser-unavailable" },
  });
  expect((await get("/api/task-attention")).body).toMatchObject({
    count: 1,
    items: [{ kind: "service", service: "parser", job_ids: ["waits"] }],
  });
  reachable = true;
  expect((await get("/api/task-attention")).body).toMatchObject({ count: 0 });
});

it("remembers what was ignored, a task and a batch, and refuses one that is not there", async () => {
  const batch = randomUUID();
  catalog.job("failed", {
    selector: SELECTORS.topic("rings"),
    status: "failed",
    created: 0,
    finished: 1,
    targets: [{ disposition: "failed", failure: "processing-failed" }],
  });
  catalog.batch(batch, { created: 0, finished: 1, result: "interrupted" });
  const count = async () =>
    ((await get("/api/task-attention")).body as { count: number }).count;
  expect(await count()).toBe(2);
  const ignore = (value: unknown) =>
    writeTaskRoute(tasks, "/api/task-attention/ignore", value);
  await expect(ignore({ job_ids: ["failed", "nobody"] })).rejects.toMatchObject(
    { code: "processing-not-found" },
  );
  expect(await count()).toBe(2);
  expect(await ignore({ job_ids: ["failed"] })).toEqual({
    status: 200,
    body: { ignored: 1 },
  });
  expect(await count()).toBe(1);
  await ignore({ batch_ids: [batch] });
  expect(await count()).toBe(0);
  await expect(ignore({ task_ids: ["failed"] })).rejects.toMatchObject({
    name: "ContractValidationError",
  });
});

it("answers for an unknown paper as for an unknown task", async () => {
  catalog.job("job", {
    selector: SELECTORS.pdf,
    created: 0,
    targets: [{ literature: "a" }, { literature: "b" }, { literature: "c" }],
  });
  const papers = (await get("/api/tasks/job/papers?limit=2")).body as {
    items: unknown[];
    next_cursor: string;
  };
  expect(papers).toMatchObject({ total: 3, unsuccessful: 0 });
  expect(papers.items).toHaveLength(2);
  expect(
    (await get(`/api/tasks/job/papers?limit=2&cursor=${papers.next_cursor}`))
      .body,
  ).toMatchObject({ items: [{ target_id: "job-2" }], next_cursor: null });
  await expect(get("/api/tasks/job/papers/job-1")).resolves.toMatchObject({
    body: { process: { paper: { target_id: "job-1" } } },
  });
  for (const path of [
    "/api/tasks/job/papers/other-1",
    "/api/tasks/other/papers/job-1",
    "/api/tasks/other/papers",
  ])
    await expect(get(path)).rejects.toMatchObject({
      code: "processing-not-found",
    });
  await refused("/api/tasks/job/papers?cursor=9.9");
});

it("leaves a task read without the page's view as it is", async () => {
  await expect(get("/api/tasks/any")).resolves.toEqual({
    status: 200,
    body: { task: detail },
  });
});

it("tells for each source of a discovery what it found, what was new and why it is not all", async () => {
  catalog.job("topic", {
    selector: SELECTORS.topic("rings"),
    created: 0,
    targets: [{}],
  });
  Object.assign(detail, {
    job: { job_id: "topic" },
    source_results: {
      metadata: {
        sources: [
          { source: "crossref", included: 5, new_literatures: 3 },
          { source: "openalex", included: 2 },
        ],
      },
    },
    results: [
      {
        result: {
          source_results: [
            { provider_name: "crossref", outcome: "SCAN_LIMIT_REACHED" },
            { provider_name: "openalex", outcome: "EXHAUSTED" },
            {
              provider_name: "core",
              outcome: "FAILED",
              problem: {
                technical_details: { diagnostics: [{ code: "rate-limited" }] },
              },
            },
          ],
        },
      },
    ],
  });
  expect((await get("/api/tasks/topic?view=page")).body).toMatchObject({
    task: {
      summary: { kind: "topic-discovery" },
      discovery_sources: [
        {
          source: "crossref",
          found: 5,
          new: 3,
          incomplete: { reason: "scan-limit", code: null },
        },
        { source: "openalex", found: 2, new: null, incomplete: null },
        {
          source: "core",
          found: 0,
          new: 0,
          incomplete: { reason: "failed", code: "rate-limited" },
        },
      ],
    },
  });
});
