import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { SCHEMA_MANIFEST_V13 } from "../src/storage/sqlite/schema.js";
import {
  readActiveTargets,
  readTaskSteps,
} from "../src/storage/sqlite/task-steps.js";
import { archiveFixture } from "./archive-fixture.js";

type Json = Record<string, unknown>;
type Proofread = NonNullable<
  Awaited<ReturnType<typeof archiveFixture>>["app"]["archiveText"]
>["proofread"];
type PageReport = NonNullable<Parameters<Proofread>[4]>;

/**
 * Page specs “解析全文与加工任务的逐篇结果 · 进行中” (review R05, R06): while
 * the real orchestrator's proofread step runs, task-run gives the pages the
 * step's progress events have reported, and its first page names the targets
 * at work, without the page events restarting the step's clock.
 */
it("reads a running proofread's pages from its progress events, and the targets at work, into task-run", async () => {
  const e = await archiveFixture();
  try {
    const text = e.app.archiveText!;
    const original = text.proofread.bind(text);
    const seen: Json[] = [];
    let job = "";
    const read = async () =>
      (await e.app.database.review<Json>("task-run", {
        job_id: job,
        offset: 0,
        limit: 50,
      }))!;
    // The step reports four of eighteen pages, as the page service does,
    // and task-run is read before the step returns.
    text.proofread = async (asset, mode, retry, signal, onPage) => {
      seen.push(await read());
      const report: PageReport = onPage!;
      for (let accepted = 1; accepted <= 4; accepted++) {
        await report(
          // The orchestrator reads only a page's index, status and stop.
          {
            page_index: accepted - 1,
            status: "accepted",
            stop: null,
          } as unknown as Parameters<PageReport>[0],
          false,
          {
            calls: accepted,
            compaction_calls: 0,
            input_tokens: 100 * accepted,
            output_tokens: 50 * accepted,
            usage_complete: true,
            elapsed_ms: 10,
          },
          {
            required: 18,
            accepted,
            failed: 0,
            reused: 0,
            pending: 18 - accepted,
          },
        );
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      seen.push(await read());
      return original(asset, mode, retry, signal, onPage);
    };
    const submitted = e.app.processingTasks!.submit({
      schema_version: 1,
      idempotency_key: "task-run-progress",
      operations: [
        {
          operation: "build-archive",
          request: {
            schema_version: 2,
            literature_id: e.id,
            mode: "full",
            from_step: null,
          },
        },
      ],
    });
    job = (await submitted).job_id;
    await e.app.processingTasks!.run(job);
    expect(seen).toHaveLength(2);
    const [before, after] = seen as [Json, Json];
    const proofread = (page: Json) => {
      const item = (page.items as Json[])[0]!;
      return ((item.archive as Json).steps as Json[]).find(
        (s) => s.step === "proofread",
      )!;
    };
    // No page reported yet: running, no count to show.
    expect(proofread(before)).toMatchObject({
      status: "running",
      pages: null,
    });
    // Four of eighteen, from the latest event of this attempt.
    expect(proofread(after)).toMatchObject({
      status: "running",
      pages: { required: 18, accepted: 4, pending: 14 },
    });
    // The whole task's targets at work, with the step's start kept.
    const active = (page: Json) => page.active as Json;
    expect(active(after)).toMatchObject({
      count: 1,
      items: [
        {
          literature_id: e.id,
          step: "proofread",
          pages: { required: 18, accepted: 4 },
        },
      ],
    });
    const started = (page: Json) =>
      ((active(page).items as Json[])[0] as Json).started_at;
    expect(started(after)).toBe(started(before));
    expect(typeof started(after)).toBe("string");
    // Ended: nothing at work, and the finished step keeps its own pages.
    const ended = await read();
    expect(active(ended)).toEqual({ count: 0, items: [] });
    expect(proofread(ended).status).toBe("done");
  } finally {
    await e.close();
  }
}, 120_000);

const STEP_READ_TABLES = [
  "task_steps",
  "execution_targets",
  "execution_events",
  "archive_steps",
  "literature_metadata",
];

function openStepReadDb() {
  const db = new DatabaseSync(":memory:", {
    enableForeignKeyConstraints: false,
  });
  for (const sql of SCHEMA_MANIFEST_V13) {
    if (STEP_READ_TABLES.some((t) => sql.startsWith(`CREATE TABLE ${t}(`)))
      db.exec(sql);
  }
  return db;
}

function unionMs(
  intervals: readonly {
    readonly started_at: string;
    readonly ended_at: string | null;
  }[],
  nowIso: string,
): number {
  const spans = intervals
    .map(
      (i) =>
        [Date.parse(i.started_at), Date.parse(i.ended_at ?? nowIso)] as const,
    )
    .filter(([s, e]) => !Number.isNaN(s) && !Number.isNaN(e) && e >= s)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curStart = -1;
  let curEnd = -1;
  for (const [s, e] of spans) {
    if (curStart < 0) {
      curStart = s;
      curEnd = e;
    } else if (s <= curEnd) {
      curEnd = Math.max(curEnd, e);
    } else {
      total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  if (curStart >= 0) total += curEnd - curStart;
  return total;
}

it("returns real working intervals per step across pause, resume and reuse without shifting reused steps (M09)", () => {
  const db = openStepReadDb();
  const baseMs = Date.parse("2026-12-15T10:00:00.000Z");
  const ts = (sec: number) => new Date(baseMs + sec * 1000).toISOString();
  let seq = 0;

  const upsertStep = (
    step: string,
    status: string,
    elapsedSec: number,
    atSec: number,
  ) => {
    db.prepare(
      "INSERT INTO task_steps(job_id,literature_id,asset_id,step,status,reason,calls,input_tokens,output_tokens,elapsed_ms,updated_at) VALUES('job-1','lit-1','asset-1',?,?,NULL,1,100,50,?,?) ON CONFLICT(job_id,literature_id,asset_id,step) DO UPDATE SET status=excluded.status,elapsed_ms=task_steps.elapsed_ms+excluded.elapsed_ms,updated_at=excluded.updated_at",
    ).run(step, status, elapsedSec * 1000, ts(atSec));
  };
  const emitProgress = (
    runId: string,
    step: string,
    phase: string,
    atSec: number,
    pageIndex: number | null = null,
  ) => {
    const s = seq++;
    db.prepare(
      "INSERT INTO execution_events(event_id,job_id,sequence,kind,payload_json,created_at) VALUES(?,?,?,'archive-progress',?,?)",
    ).run(
      `${runId}:asset-1:${step}:${s}`,
      "job-1",
      s,
      JSON.stringify({
        schema_version: 2,
        run_id: runId,
        attempt_id: `${runId}:asset-1:${step}`,
        literature_id: "lit-1",
        asset_id: "asset-1",
        step,
        phase,
        page_index: pageIndex,
        usage: {
          calls: 1,
          compaction_calls: 0,
          input_tokens: 100,
          output_tokens: 50,
          usage_complete: true,
          elapsed_ms: 0,
        },
      }),
      ts(atSec),
    );
  };

  // Run 1: layers 0-10s, translate 10-30s, align 20-40s (paused at 40s),
  // plus a pure-reuse tags step (completed without started) and a per-page stopped event on align.
  upsertStep("tags", "done", 0, 0);
  emitProgress("run-1", "tags", "completed", 0);

  upsertStep("layers", "running", 0, 0);
  emitProgress("run-1", "layers", "started", 0);
  upsertStep("layers", "done", 10, 10);
  emitProgress("run-1", "layers", "completed", 10);

  upsertStep("translate", "running", 0, 10);
  emitProgress("run-1", "translate", "started", 10);
  upsertStep("align", "running", 0, 20);
  emitProgress("run-1", "align", "started", 20);
  // Per-page stopped event must not close the step's working interval.
  emitProgress("run-1", "align", "stopped", 25, 1);
  upsertStep("translate", "done", 20, 30);
  emitProgress("run-1", "translate", "completed", 30);
  upsertStep("align", "pending", 20, 40);
  emitProgress("run-1", "align", "stopped", 40);

  const readByStep = () => {
    const steps = readTaskSteps(db, "job-1", "lit-1") as (Json & {
      intervals?: { started_at: string; ended_at: string | null }[];
    })[];
    return new Map(steps.map((s) => [String(s.step), s]));
  };

  // Observation 1: paused at 40s -> union is 40s.
  const at40 = readByStep();
  expect(at40.get("tags")?.intervals).toEqual([]);
  expect(at40.get("layers")?.intervals).toEqual([
    { started_at: ts(0), ended_at: ts(10) },
  ]);
  expect(at40.get("translate")?.intervals).toEqual([
    { started_at: ts(10), ended_at: ts(30) },
  ]);
  expect(at40.get("align")?.intervals).toEqual([
    { started_at: ts(20), ended_at: ts(40) },
  ]);
  expect(
    unionMs(
      [
        ...(at40.get("layers")!.intervals ?? []),
        ...(at40.get("translate")!.intervals ?? []),
        ...(at40.get("align")!.intervals ?? []),
      ],
      ts(40),
    ),
  ).toBe(40_000);

  // Run 2: resumed at 100s -> layers & translate reused (0ms, no started event), align starts again.
  upsertStep("layers", "done", 0, 100);
  emitProgress("run-2", "layers", "completed", 100);
  upsertStep("translate", "done", 0, 100);
  emitProgress("run-2", "translate", "completed", 100);
  upsertStep("align", "running", 0, 100);
  emitProgress("run-2", "align", "started", 100);

  // Observation 2: at 100s after reuse & align resume -> old intervals untouched, align has open interval, union is still 40s.
  const at100 = readByStep();
  expect(at100.get("layers")?.intervals).toEqual([
    { started_at: ts(0), ended_at: ts(10) },
  ]);
  expect(at100.get("translate")?.intervals).toEqual([
    { started_at: ts(10), ended_at: ts(30) },
  ]);
  expect(at100.get("align")?.intervals).toEqual([
    { started_at: ts(20), ended_at: ts(40) },
    { started_at: ts(100), ended_at: null },
  ]);
  expect(
    unionMs(
      [
        ...(at100.get("layers")!.intervals ?? []),
        ...(at100.get("translate")!.intervals ?? []),
        ...(at100.get("align")!.intervals ?? []),
      ],
      ts(100),
    ),
  ).toBe(40_000);

  // Observation 3: align completes at 110s -> union is 50s.
  upsertStep("align", "done", 10, 110);
  emitProgress("run-2", "align", "completed", 110);

  const at110 = readByStep();
  expect(at110.get("layers")?.intervals).toEqual([
    { started_at: ts(0), ended_at: ts(10) },
  ]);
  expect(at110.get("translate")?.intervals).toEqual([
    { started_at: ts(10), ended_at: ts(30) },
  ]);
  expect(at110.get("align")?.intervals).toEqual([
    { started_at: ts(20), ended_at: ts(40) },
    { started_at: ts(100), ended_at: ts(110) },
  ]);
  expect(
    unionMs(
      [
        ...(at110.get("layers")!.intervals ?? []),
        ...(at110.get("translate")!.intervals ?? []),
        ...(at110.get("align")!.intervals ?? []),
      ],
      ts(110),
    ),
  ).toBe(50_000);
});

it("lists all running steps per active paper in step order without consuming extra target slots (N01)", () => {
  const db = openStepReadDb();
  for (let n = 0; n < 4; n++) {
    db.prepare(
      "INSERT INTO execution_targets(target_id,job_id,ordinal,literature_id,stage) VALUES(?,?,?,?,?)",
    ).run(`target-${n}`, "job-1", n, `lit-${n}`, "analysis");
    db.prepare(
      "INSERT INTO literature_metadata(literature_id,metadata_revision,metadata_sha256,title) VALUES(?,1,?,?)",
    ).run(`lit-${n}`, "0".repeat(64), `Paper ${n}`);
  }
  const addRunning = (
    lit: string,
    asset: string,
    step: string,
    updatedAt: string,
  ) => {
    db.prepare(
      "INSERT INTO task_steps(job_id,literature_id,asset_id,step,status,reason,calls,input_tokens,output_tokens,elapsed_ms,updated_at) VALUES('job-1',?,?,?,'running',NULL,0,0,0,0,?)",
    ).run(lit, asset, step, updatedAt);
  };

  // Paper 0 runs align + translate in parallel; align has an earlier updated_at to verify step-order sorting.
  addRunning("lit-0", "asset-0", "align", "2026-12-15T08:00:05.000Z");
  addRunning("lit-0", "asset-0", "translate", "2026-12-15T08:00:10.000Z");

  // Paper 1 runs proofread with live page counts.
  addRunning("lit-1", "asset-1", "proofread", "2026-12-15T08:00:11.000Z");
  db.prepare(
    "INSERT INTO archive_steps(literature_id,asset_id,step,status,input_sha256,output_json,reason,elapsed_ms,calls,input_tokens,output_tokens,updated_at) VALUES('lit-1','asset-1','proofread','running','sha',?,NULL,0,0,0,0,'2026-12-15T08:00:11.000Z')",
  ).run(
    JSON.stringify({ schema_version: 2, attempt_id: "r1:asset-1:proofread" }),
  );
  db.prepare(
    "INSERT INTO execution_events(event_id,job_id,sequence,kind,payload_json,created_at) VALUES('ev-1','job-1',0,'archive-progress',?,'2026-12-15T08:00:12.000Z')",
  ).run(
    JSON.stringify({
      schema_version: 2,
      attempt_id: "r1:asset-1:proofread",
      literature_id: "lit-1",
      asset_id: "asset-1",
      step: "proofread",
      phase: "page-accepted",
      page_index: 4,
      pages: { required: 18, accepted: 5, pending: 13 },
    }),
  );

  // Papers 2 and 3 also running (4 total active papers; only first 3 named in items).
  addRunning("lit-2", "asset-2", "layers", "2026-12-15T08:00:13.000Z");
  addRunning("lit-3", "asset-3", "arrange", "2026-12-15T08:00:14.000Z");

  const active = readActiveTargets(db, "job-1") as unknown as {
    count: number;
    items: (Json & { steps?: { step: string; pages?: Json }[] })[];
  };

  expect(active.count).toBe(4);
  expect(active.items).toHaveLength(3);
  expect(active.items[0]).toMatchObject({
    target_id: "target-0",
    literature_id: "lit-0",
    title: "Paper 0",
    step: "translate",
    started_at: "2026-12-15T08:00:10.000Z",
    pages: null,
    steps: [{ step: "translate" }, { step: "align" }],
  });
  expect(active.items[1]).toMatchObject({
    target_id: "target-1",
    literature_id: "lit-1",
    title: "Paper 1",
    step: "proofread",
    pages: { required: 18, accepted: 5, pending: 13 },
    steps: [
      {
        step: "proofread",
        pages: { required: 18, accepted: 5, pending: 13 },
      },
    ],
  });
  expect(active.items[2]).toMatchObject({
    target_id: "target-2",
    literature_id: "lit-2",
    step: "layers",
    steps: [{ step: "layers" }],
  });
});
