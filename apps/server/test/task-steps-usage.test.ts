import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { SCHEMA_MANIFEST_V13 } from "../src/storage/sqlite/schema.js";
import {
  projectTaskUsage,
  readActiveTargets,
  readModelUsage,
} from "../src/storage/sqlite/task-steps.js";

const TABLES = ["agent_sessions", "task_model_usage"];

function catalog() {
  const db = new DatabaseSync(":memory:");
  for (const sql of SCHEMA_MANIFEST_V13)
    if (TABLES.some((t) => sql.startsWith(`CREATE TABLE ${t}(`))) db.exec(sql);
  return db;
}
function session(
  db: DatabaseSync,
  id: string,
  status: "running" | "completed",
  calls: number,
  input: number,
  output: number,
) {
  db.prepare(
    "INSERT INTO agent_sessions(session_id,role,provider,model,actor,job_id,literature_id,subject_json,status,started_at,calls,input_tokens,output_tokens) VALUES(?,'proofreading','fixture','fixture','local:web','job-1','lit-1','{}',?,?,?,?,?)",
  ).run(id, status, "2026-12-15T08:00:00.000Z", calls, input, output);
}

/**
 * Page specs “解析全文与加工任务的逐篇结果 · 进行中”: a running task's usage
 * adds what its steps have recorded; a call still waiting for its usage does
 * not turn the whole line into “未记录”.
 */
it("a running session's dispatched call without usage yet leaves the recorded usage as it is", () => {
  const db = catalog();
  // 整理 finished: two calls, usage recorded when its session ended.
  db.prepare(
    "INSERT INTO task_model_usage(job_id,literature_id,role,calls,input_tokens,output_tokens) VALUES('job-1','lit-1','proofreading',2,12000,3000)",
  ).run();
  // 校订 page 5: dispatched, the provider has not answered.
  session(db, "proofread-5", "running", 1, 0, 0);
  expect(projectTaskUsage(readModelUsage(db, "job-1"))).toEqual({
    calls: 2,
    input_tokens: 12000,
    output_tokens: 3000,
  });
  expect(projectTaskUsage(readModelUsage(db, "job-1", "lit-1"))).toEqual({
    calls: 2,
    input_tokens: 12000,
    output_tokens: 3000,
  });
});

it("a running session's answered calls count, and the first call before any usage writes no line", () => {
  const db = catalog();
  session(db, "proofread-1", "running", 1, 0, 0);
  // Nothing recorded yet: no calls, no line (not “未记录”).
  expect(projectTaskUsage(readModelUsage(db, "job-1"))).toEqual({
    calls: 0,
    input_tokens: 0,
    output_tokens: 0,
  });
  session(db, "proofread-2", "running", 3, 4000, 900);
  expect(projectTaskUsage(readModelUsage(db, "job-1"))).toEqual({
    calls: 3,
    input_tokens: 4000,
    output_tokens: 900,
  });
});

it("finished calls that never reported usage still read as unrecorded", () => {
  const db = catalog();
  db.prepare(
    "INSERT INTO task_model_usage(job_id,literature_id,role,calls,input_tokens,output_tokens) VALUES('job-1','lit-1','proofreading',2,0,0)",
  ).run();
  session(db, "proofread-3", "running", 1, 0, 0);
  expect(projectTaskUsage(readModelUsage(db, "job-1"))).toEqual({
    calls: 2,
    input_tokens: null,
    output_tokens: null,
  });
});

const PROGRESS_TABLES = [
  "task_steps",
  "execution_targets",
  "execution_events",
  "archive_steps",
  "literature_metadata",
];
/**
 * Page specs “进行中” (review R06): the summary names the targets at work over
 * the whole task, not only the 50 rows of task-run's first page.
 */
it("names the whole task's targets at work in task order, wherever the paper list pages them", () => {
  // Only the read model's tables; the rows they point to are not needed here.
  const db = new DatabaseSync(":memory:", {
    enableForeignKeyConstraints: false,
  });
  for (const sql of SCHEMA_MANIFEST_V13)
    if (PROGRESS_TABLES.some((t) => sql.startsWith(`CREATE TABLE ${t}(`)))
      db.exec(sql);
  const target = (n: number, stage: string) =>
    db
      .prepare(
        "INSERT INTO execution_targets(target_id,job_id,ordinal,literature_id,stage) VALUES(?,?,?,?,?)",
      )
      .run(`target-${n}`, "job-1", n, `lit-${n}`, stage);
  const running = (n: number) =>
    db
      .prepare(
        "INSERT INTO task_steps(job_id,literature_id,asset_id,step,status,reason,calls,input_tokens,output_tokens,elapsed_ms,updated_at) VALUES('job-1',?,?,'proofread','running',NULL,0,0,0,0,?)",
      )
      .run(
        `lit-${n}`,
        `asset-${n}`,
        `2026-12-15T08:00:${String(n).padStart(2, "0")}.000Z`,
      );
  for (let n = 0; n < 60; n++) target(n, n < 50 ? "completed" : "queued");
  // The first page (targets 0–49) has nothing at work; 50 and 52 do.
  for (const n of [50, 52]) {
    db.prepare(
      "UPDATE execution_targets SET stage='analysis' WHERE ordinal=?",
    ).run(n);
    running(n);
  }
  const first = readActiveTargets(db, "job-1");
  expect(first.count).toBe(2);
  expect(first.items.map((i) => i.target_id)).toEqual([
    "target-50",
    "target-52",
  ]);
  expect(first.items[0]).toMatchObject({
    literature_id: "lit-50",
    step: "proofread",
    started_at: "2026-12-15T08:00:50.000Z",
    title: null,
    pages: null,
  });
  // At work on both pages: three named in task order, all counted; a step
  // left running on an ended target is not at work.
  for (const n of [5, 49]) {
    db.prepare(
      "UPDATE execution_targets SET stage='analysis' WHERE ordinal=?",
    ).run(n);
    running(n);
  }
  running(3);
  const across = readActiveTargets(db, "job-1");
  expect(across.count).toBe(4);
  expect(across.items.map((i) => i.target_id)).toEqual([
    "target-5",
    "target-49",
    "target-50",
  ]);
});
