import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  browserFramePath,
  parseWorkbenchActionRecord,
  type WorkbenchActionRecord,
} from "@sciretriever/contracts";
import { AgentTraceService } from "../src/application/agent-traces.js";
import {
  agentFramesDirectory,
  BrowserStepStore,
  presentBrowserSteps,
} from "../src/application/browser-steps.js";
import { readBrowserSteps } from "../src/storage/sqlite/browser-steps-engine.js";
import {
  createApplication,
  type Application,
} from "../src/bootstrap/application.js";
import { startQueryOnlyWorkbench } from "../src/bootstrap/workbench.js";

const DAY = 24 * 60 * 60 * 1000;
const picture = new Uint8Array([0xff, 0xd8, 1, 2, 3]);
const frame = createHash("sha256").update(picture).digest("hex");
const step = (
  seq: number,
  value: Partial<WorkbenchActionRecord> = {},
): WorkbenchActionRecord =>
  parseWorkbenchActionRecord({
    seq,
    at: new Date().toISOString(),
    actor: "agent",
    kind: "scroll-surface",
    ...value,
  });

let home: string, app: Application, frames: string;
let steps: BrowserStepStore, traces: AgentTraceService;
/** One step as the task page gets it, its record and its picture's address. */
const read = (literature_id = "lit-1", job_id = "job-1") => {
  const catalog = new DatabaseSync(join(home, "catalog.sqlite"), {
    readOnly: true,
  });
  try {
    const { steps } = readBrowserSteps(catalog, {
      ...{ job_id, literature_id, used_until: null },
      now: new Date().toISOString(),
    });
    return presentBrowserSteps(steps).map(
      ({ session_id, action, frame_url }) => ({
        ...{ session_id, ...action, frame_url },
      }),
    );
  } finally {
    catalog.close();
  }
};
const address = (session_id: string) => browserFramePath({ session_id, frame });
const session = (session_id: string, literature_id = "lit-1") =>
  traces.start({
    session_id,
    role: "browser",
    provider: "fixture",
    model: "fake",
    context: { actor: "web:fixture", job_id: "job-1" },
    subject: { literature_id },
  });
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "sciretriever-browser-steps-"));
  app = await createApplication(home);
  await app.jobs!.createJob({
    job_id: "job-1",
    target_kind: "selector",
    selector: { schema_version: 1, goal: "pdf" },
    policy_version: "fixture",
    policy: {},
    idempotency_key: "job-1",
  });
  frames = agentFramesDirectory(join(home, "catalog.sqlite"));
  steps = new BrowserStepStore(app.database, frames);
  traces = new AgentTraceService(app.database, undefined, steps);
});
afterEach(async () => {
  await app.close();
  await rm(home, { recursive: true, force: true });
});

it("reads the steps of one paper in order, while the session runs and after its end", async () => {
  const sink = await session("browser-1");
  await session("browser-other", "lit-2");
  steps.record("browser-1", step(1, { kind: "navigation" }), picture);
  steps.record("browser-other", step(1), null);
  steps.record("browser-1", step(2), picture);
  steps.record("browser-1", step(3, { actor: "human" }), null);
  await steps.close();
  expect(read().map((s) => [s.seq, s.actor, s.frame_url])).toEqual([
    [1, "agent", address("browser-1")],
    [2, "agent", address("browser-1")],
    [3, "human", null],
  ]);
  await sink.finish("completed");
  // Closing the page tells the outcome after the conversation has ended.
  steps.record(
    "browser-1",
    step(4, {
      actor: "platform",
      kind: "download-failed",
      label: "browser-capture-failed",
    }),
    null,
  );
  await steps.close();
  // As the live viewer shows a platform failure.
  expect(read().at(-1)).toMatchObject({ seq: 4, label: "错误" });
  expect(read("lit-1", "job-unknown")).toEqual([]);
  expect(read("lit-3")).toEqual([]);
});

it("the opening of a page shows what the Agent first saw there, not what followed a person", async () => {
  await session("browser-1");
  const on = (page_id: string) => ({
    page_id,
    document_generation: 1,
    viewport: { width: 800, height: 600 },
  });
  const opened = { kind: "navigation", actor: "platform" } as const;
  steps.record("browser-1", step(1, { ...opened, ...on("a") }), null);
  steps.record("browser-1", step(2, on("a")), picture);
  steps.record("browser-1", step(3, { ...opened, ...on("b") }), null);
  steps.record("browser-1", step(4, { actor: "human", ...on("b") }), null);
  steps.record("browser-1", step(5, on("b")), picture);
  await steps.close();
  expect(read().map((s) => s.frame_url !== null)).toEqual([
    true,
    true,
    false,
    false,
    true,
  ]);
});

it("keeps one owner-only file for the steps made on one picture", async () => {
  await session("browser-1");
  for (const seq of [1, 2, 3]) steps.record("browser-1", step(seq), picture);
  await steps.close();
  const directory = join(frames, "browser-1");
  expect(await readdir(directory)).toEqual([`${frame}.jpg`]);
  const mode = async (path: string) => (await stat(path)).mode & 0o777;
  expect(await mode(frames)).toBe(0o700);
  expect(await mode(directory)).toBe(0o700);
  expect(await mode(join(directory, `${frame}.jpg`))).toBe(0o600);
});

it("the steps and the conversation do not use up each other's room", async () => {
  const sink = await session("browser-1");
  await session("browser-2");
  const catalog = new DatabaseSync(join(home, "catalog.sqlite"));
  try {
    catalog.exec(
      `UPDATE agent_sessions SET event_bytes=${2 * 1024 * 1024} WHERE session_id='browser-1'`,
    );
    catalog.exec(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<999) INSERT INTO agent_session_events(session_id,kind,payload_json,created_at,truncated) SELECT 'browser-2','browser-step',json_object('seq',i,'kind','scroll-surface'),'2026-12-29T00:00:00.000Z',0 FROM n",
    );
  } finally {
    catalog.close();
  }
  // The conversation of one is full, the steps of the other nearly.
  sink.event("tool-result", { text: "no room" });
  await sink.flush();
  steps.record("browser-1", step(1), null);
  for (const seq of [1000, 1001]) steps.record("browser-2", step(seq), null);
  await steps.close();
  const seqs = read().map((s) => [s.session_id, s.seq]);
  expect(seqs).toHaveLength(1001);
  expect(seqs.slice(-2)).toEqual([
    ["browser-1", 1],
    ["browser-2", 1000],
  ]);
  const conversation = await app.database.review<{
    session: { event_bytes: number; truncated: number };
    events: unknown[];
  }>("session-read", { session_id: "browser-2" });
  expect(conversation).toMatchObject({
    session: { event_bytes: 0, truncated: 0 },
    events: [],
  });
});

it("a picture or a step that cannot be kept fails nothing", async () => {
  await session("browser-1");
  await writeFile(frames, "a file where the directory should be");
  steps.record("browser-1", step(1), picture);
  steps.record("browser-unknown", step(1), null);
  steps.record("browser-1", step(2), null);
  await steps.close();
  expect(read().map((s) => [s.seq, s.frame_url])).toEqual([
    [1, null],
    [2, null],
  ]);
});

it("pictures go with their session after seven days, and those without one at the next cleaning", async () => {
  const ended = await session("browser-ended");
  await session("browser-crashed");
  for (const id of ["browser-ended", "browser-crashed"])
    steps.record(id, step(1), picture);
  await ended.finish("completed");
  await steps.close();
  await mkdir(join(frames, "browser-orphan"));
  await writeFile(join(frames, "browser-orphan", "x.tmp"), "half");
  await traces.cleanup(new Date(Date.now() + 6 * DAY));
  expect((await readdir(frames)).sort()).toEqual([
    "browser-crashed",
    "browser-ended",
  ]);
  await traces.cleanup(new Date(Date.now() + 8 * DAY));
  expect(await readdir(frames)).toEqual([]);
});

it("gives a picture over HTTP to its library only, and never another file", async () => {
  await session("browser-1");
  steps.record("browser-1", step(1), picture);
  await steps.close();
  const web = await startQueryOnlyWorkbench({ home, assets: new Map() });
  try {
    const at = `${web.origin}/api/v1/query/browser-frames`;
    const found = await fetch(`${web.origin}${address("browser-1")}`);
    expect(found.status).toBe(200);
    expect(found.headers.get("content-type")).toBe("image/jpeg");
    expect(found.headers.get("cache-control")).toMatch(/^private,/u);
    expect(new Uint8Array(await found.arrayBuffer())).toEqual(picture);
    const again = await fetch(`${at}/browser-1/${frame}`, {
      headers: { "If-None-Match": found.headers.get("etag")! },
    });
    expect(again.status).toBe(304);
    const answers = new Set<string>();
    for (const path of [
      `browser-of-another-member/${frame}`,
      `browser-1/${"0".repeat(64)}`,
      `browser-1/${frame}.jpg`,
      `browser-1/${frame}/more`,
      `..%2F..%2Fcatalog.sqlite/${frame}`,
      `browser-1/..%2F..%2F..%2Fcatalog.sqlite`,
      "browser-1",
    ]) {
      const response = await fetch(`${at}/${path}`);
      answers.add(`${response.status} ${await response.text()}`);
    }
    expect([...answers]).toEqual([
      '404 {"protocol_version":1,"code":"browser-frame-not-found"}',
    ]);
  } finally {
    await web.close();
  }
});
