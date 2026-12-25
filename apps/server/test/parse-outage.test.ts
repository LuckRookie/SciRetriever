import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, it } from "vitest";
import { executeQuery } from "../src/entry/query-operations.js";
import { library, main, until, type Loose } from "./read-first-fixture.js";

// A parse service that goes away under a task (spec 9.11).
type Library = Awaited<ReturnType<typeof library>>;
const stages = (f: Library, job: string) =>
  f
    .rows(
      "SELECT stage FROM execution_targets WHERE job_id=? ORDER BY ordinal",
      job,
    )
    .map((r) => r.stage as string);
const begin = async (f: Library, translate: boolean) => {
  if (translate) return f.begin();
  const { job_id } = (await f.tasks.create({
    kind: "parse-documents",
    idempotency_key: "parse-only",
    selector: { kind: "literatures", literature_ids: f.ids },
  })) as { job_id: string };
  await f.tasks.start(job_id);
  return job_id;
};
const archive = async (f: Library) => {
  const { job_id } = await f.e.app.processingTasks!.submit({
    schema_version: 1,
    idempotency_key: "archive",
    operations: f.ids.map((literature_id) => ({
      operation: "build-archive",
      request: { schema_version: 2, literature_id, mode: "full" },
    })),
  });
  await f.tasks.start(job_id);
  return job_id;
};

it("queues every paper that was being parsed when the service went away", async () => {
  // The papers find out one after another: the first pauses the task.
  let asked = 0;
  const f = await library(4, {
    parserReachability: {
      reachable: async () => {
        if (f.service.up) return true;
        await new Promise((resolve) => setTimeout(resolve, 40 * ++asked));
        return f.service.up;
      },
      ask_every_ms: 500,
    },
  });
  try {
    f.service.up = false;
    const job = await begin(f, false);
    await until(async () => (await f.task(job)).job.status === "paused");
    await until(() => !stages(f, job).includes("acquisition"));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(stages(f, job)).toEqual(Array(4).fill("queued"));
    expect(await f.task(job)).toMatchObject({
      pause_reason: "parser-unavailable",
      progress: { total: 4, done: 0 },
      failures: [],
    });
    f.service.up = true;
    await f.ended(job);
    expect(stages(f, job)).toEqual(Array(4).fill("completed"));
    // Waiting takes no paper's place: a task has the attempts for any number of pauses.
    expect(
      f.rows("SELECT max_attempts FROM execution_budgets WHERE job_id=?", job),
    ).toEqual([{ max_attempts: 100_000 }]);
  } finally {
    await f.close();
  }
}, 0);

it.each([
  ["parses", (f: Library) => begin(f, false)],
  ["parses and translates", (f: Library) => begin(f, true)],
  ["archives", archive],
])(
  "gives up the paper that brings the service down five times, in a task that %s",
  async (_name, start) => {
    const f = await library(2, {
      configurationText: "[execution]\nmax_concurrency=1\n",
    });
    try {
      f.service.breaking = (await main(f.e, f.ids[0]!)).asset_id;
      const job = await start(f);
      await f.ended(job);
      expect(f.service.broken).toBe(5);
      expect((await main(f.e, f.ids[0]!)).document_version_id).toBeNull();
      expect((await main(f.e, f.ids[1]!)).document_version_id).toBeTruthy();
    } finally {
      await f.close();
    }
  },
  0,
);

it("does not count the times a paper only waited for the service", async () => {
  const f = await library(1);
  try {
    f.service.up = false;
    const job = await begin(f, true);
    for (let n = 1; n <= 7; n++) {
      await until(
        async () =>
          f.service.refused === n &&
          (await f.task(job)).job.status === "paused",
      );
      if (n < 7)
        await until(() =>
          f.tasks.control(job, "resume").then(
            () => true,
            () => false,
          ),
        );
    }
    f.service.up = true;
    await f.ended(job);
    expect(await f.task(job)).toMatchObject({
      progress: { total: 1, done: 1, translated: 1 },
      failures: [],
    });
  } finally {
    await f.close();
  }
}, 0);

it("leaves out a proofread text of the old format, which cannot be translated", async () => {
  const f = await library(1);
  try {
    await f.ended(await archive(f));
    const count = async () => {
      const { count, reused_count } = (await executeQuery(
        f.query,
        "usage-estimate",
        {
          kind: "parse-documents",
          request: {
            selector: { kind: "literatures", literature_ids: f.ids },
            translate: { target_language: "ja" },
          },
        },
      )) as Loose;
      return { count, reused_count };
    };
    expect(await count()).toEqual({ count: 1, reused_count: 0 });
    // The old format is known by its having no arrangement.
    const db = new DatabaseSync(join(f.e.home, "catalog.sqlite"));
    db.exec("DELETE FROM archive_steps WHERE step='arrange'");
    db.close();
    expect(await count()).toEqual({ count: 0, reused_count: 1 });
  } finally {
    await f.close();
  }
}, 0);
