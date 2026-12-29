import { expect, it } from "vitest";
import type { Page } from "playwright";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { shortTime } from "../src/app/strings.js";
import { taskActions, taskStateLabel } from "../src/app/data/tasks.js";
import {
  parseIntakeBatchSummary,
  type IntakeBatchSummary,
} from "@sciretriever/contracts";
import {
  openBatchPhase,
  runningBatchCount,
  sendingStopped,
  taskBatches,
} from "../src/app/data/intake-progress.js";
import { createProgressStore } from "../src/app/data/progress.js";

type Env = Parameters<
  NonNullable<NonNullable<Parameters<typeof nextWorkspace>[0]>["setup"]>
>[0];
const pdfTask = async (env: Env, key: string) =>
  (
    await env.app.jobService!.create({
      target_kind: "selector",
      goal: "pdf",
      selector: {
        kind: "literatures",
        literature_ids: [env.parseRequest.literature_id],
      },
      policy_version: "react-history-fixture",
      policy: { max_retries: 0 },
      idempotency_key: key,
    })
  ).job_id;

it("keeps a held task in sight above a long history, and starts, pauses and stops it only as asked", async () => {
  let activeId = "";
  const w = await nextWorkspace({
    setup: async (env) => {
      activeId = await pdfTask(env, "old-active-react-task");
      for (let index = 0; index < 62; index++)
        await env.app.queue!.cancel(
          await pdfTask(env, `ended-react-task-${index}`),
        );
    },
  });
  try {
    const page = w.page;
    const status = async () => (await w.env.app.jobs!.getJob(activeId))?.status;
    await page.goto(`${w.origin}/?view=task`);
    const past = page.getByRole("region", { name: "已结束" }),
      rows = past.locator(".ui-outcome");
    await rows.first().waitFor();
    const shown = await rows.count();
    expect(shown).toBeLessThan(62);
    await page.getByRole("button", { name: "更早的任务" }).click();
    await expect.poll(() => rows.count()).toBeGreaterThan(shown);
    // One paper: the task is named after it.
    const row = page.locator(`[data-outcome="${activeId}"]`);
    expect(await row.locator(".ui-outcome-name").textContent()).toMatch(
      /^获取 PDF · (?!1 篇)/u,
    );
    // Saved, never asked to start.
    expect(await row.locator(".ui-outcome-result").textContent()).toBe(
      "未启动",
    );
    await row.getByRole("link").click();
    const actions = page.locator(".task-head-actions");
    await actions.getByRole("button", { name: "启动", exact: true }).waitFor();
    // Asked to start, it waits its turn and can be paused.
    await w.env.app.jobs!.requestStart(activeId);
    await actions
      .getByRole("button", { name: "暂停", exact: true })
      .click({ timeout: 20_000 });
    await expect.poll(status, { timeout: 20_000 }).toBe("paused");
    await actions.getByRole("button", { name: "继续", exact: true }).waitFor();
    await actions.getByRole("button", { name: "停止", exact: true }).click();
    expect(await status()).toBe("paused");
    await page
      .getByRole("dialog", { name: "停止此任务？" })
      .getByRole("button", { name: "停止", exact: true })
      .click();
    await expect.poll(status, { timeout: 20_000 }).toBe("cancelled");
    await page.reload();
    await page.locator(".task-head").getByText("已取消").waitFor();
    expect(new URL(page.url()).searchParams.get("task")).toBe(activeId);
    expect(w.env.modelCalls).toBe(0);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);

it("words each task state and offers only the controls it can use (page specs “界面用词”, plan 25 block 31)", () => {
  const cases: [string, boolean, string, string[]][] = [
    ["queued", false, "未启动", ["start", "cancel"]],
    ["queued", true, "排队中", ["pause", "cancel"]],
    ["running", true, "进行中", ["pause", "cancel"]],
    ["running", false, "进行中", ["pause", "cancel"]],
    ["paused", true, "已暂停", ["resume", "cancel"]],
    ["interrupted", false, "已中断", ["resume", "cancel"]],
    ["failed", false, "失败", ["retry"]],
    ["completed", true, "已完成", []],
    ["cancelled", false, "已取消", []],
  ];
  for (const [status, start_requested, label, actions] of cases) {
    expect(taskStateLabel({ status, start_requested })).toBe(label);
    expect(taskActions({ status, start_requested })).toEqual(actions);
  }
  // An older server leaves the field out: a queued task reads 未启动.
  expect(taskStateLabel({ status: "queued" })).toBe("未启动");
  // A finished task with skipped failures can be retried.
  expect(taskActions({ status: "completed" }, true)).toEqual(["retry"]);
});

it("writes a time by design core rule 6: today the clock, this year the day, earlier the date", () => {
  const now = new Date(2026, 10, 19, 18, 5);
  expect(shortTime(new Date(2026, 10, 19, 14, 28), now)).toBe("14:28");
  expect(shortTime(new Date(2026, 10, 19, 9, 3), now)).toBe("09:03");
  expect(shortTime(new Date(2026, 0, 2, 14, 28), now)).toBe("1月2日 14:28");
  expect(shortTime(new Date(2026, 10, 18, 23, 59), now)).toBe("11月18日 23:59");
  expect(shortTime(new Date(2025, 10, 19, 14, 28), now)).toBe("2025年11月19日");
  expect(shortTime("not a time", now)).toBe("时间未知");
});

/** The task's detail as it was, until thawed: another tab has moved it on. */
async function freezeDetail(page: Page, id: string) {
  const pattern = new RegExp(`/api/tasks/${id}\\?`, "u");
  const held = new Map<string, string>();
  await page.route(pattern, async (route) => {
    const url = new URL(route.request().url());
    url.searchParams.delete("client_id");
    const known = held.get(url.search);
    if (known)
      return route.fulfill({ contentType: "application/json", body: known });
    const response = await route.fetch();
    held.set(url.search, await response.text());
    return route.fulfill({ response });
  });
  return { thaw: () => page.unroute(pattern) };
}

it("says why a control was refused (processing-terminal, processing-resume-required) and reads the task again", async () => {
  let id = "";
  const w = await nextWorkspace({
    setup: async (env) => {
      id = await pdfTask(env, "react-conflict-task");
    },
  });
  try {
    const page = w.page;
    const head = page.locator(".task-head"),
      actions = () => head.locator(".task-head-actions > .ui-button");
    // The page still shows 未启动 while the task was paused elsewhere.
    let freeze = await freezeDetail(page, id);
    await page.goto(`${w.origin}/?view=task&task=${id}`);
    await head.getByRole("button", { name: "启动", exact: true }).waitFor();
    await w.env.app.queue!.pause(id);
    await freeze.thaw();
    await head.getByRole("button", { name: "启动", exact: true }).click();
    await page
      .locator(".ui-toast", { hasText: "该任务需通过“继续”恢复" })
      .waitFor();
    await head.getByRole("button", { name: "继续", exact: true }).waitFor();
    // Then it ended elsewhere while the page still offers 停止.
    freeze = await freezeDetail(page, id);
    await page.reload();
    await head.getByRole("button", { name: "停止", exact: true }).waitFor();
    await w.env.app.queue!.cancel(id);
    await freeze.thaw();
    await head.getByRole("button", { name: "停止", exact: true }).click();
    await page
      .getByRole("dialog", { name: "停止此任务？" })
      .getByRole("button", { name: "停止", exact: true })
      .click();
    await page.locator(".ui-toast", { hasText: "该任务已结束" }).waitFor();
    await head.getByText("已取消", { exact: true }).waitFor();
    // “更多” alone is left.
    await expect.poll(() => actions().count()).toBe(1);
    expect(w.env.modelCalls).toBe(0);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);

/** An open batch as `/batches/list` gives it. */
const openBatch = (
  n: number,
  fields: Record<string, unknown>,
): IntakeBatchSummary =>
  parseIntakeBatchSummary({
    batch_id: `00000000-0000-4000-8000-0000000000b${n}`,
    kind: "import",
    label: `批次 ${n}`,
    renamed: false,
    origin: "web",
    created_at: `2026-12-07T0${n}:00:00.000Z`,
    finished_at: null,
    state: "collecting",
    result: null,
    confirmation: null,
    confirmed_at: null,
    initiated_by: "local:web",
    source: null,
    progress: null,
    request: { format: "file", file_name: null },
    counts: {
      hits: 0,
      created: 0,
      enriched: 0,
      matched: 0,
      rejected: 0,
      restored: 0,
      conflicts: 0,
      possible_duplicates: 0,
      pending_decision: 0,
      needs_metadata: 0,
    },
    pdf: { has_pdf: 0, unavailable: 0, pending: 0 },
    discovery_run_id: null,
    source_failures: 0,
    folder_ids: [],
    file_items: 3,
    recognition: { state: "idle", recognized: 0, total: 3 },
    ...fields,
    default_label: fields.label ?? `批次 ${n}`,
  });
/** A day's open batch of 补 PDF (technical 03 6.4.2 “开放批次”). */
const dayBatch = (n: number) =>
  openBatch(n, {
    label: "补充文件 2026-12-07",
    state: "running",
    confirmation: "per-item",
    confirmed_at: `2026-12-07T0${n}:00:00.000Z`,
    file_items: 0,
    recognition: null,
    request: { format: "pdf", file_name: null },
  });
const progressOf = (processed: number, total: number) => ({
  phase: "metadata",
  processed_items: processed,
  total_items: total,
  files: { uploaded: 0, existing: 0, conflicts: 0, pending: 0 },
});

it("words an open batch as “进行中” does, and counts all but a stopped sending (page specs “任务”)", () => {
  const recognizing = openBatch(1, {
      file_items: 12,
      recognition: { state: "running", recognized: 5, total: 12 },
    }),
    lookup = openBatch(2, {
      request: { format: "lookup" },
      file_items: 0,
      recognition: null,
    }),
    byCli = openBatch(3, { initiated_by: "local:cli" }),
    stopped = openBatch(4, {}),
    running = openBatch(5, {
      state: "running",
      recognition: null,
      progress: progressOf(120, 3475),
    }),
    topic = openBatch(6, {
      kind: "topic",
      state: "running",
      request: { query: "solid electrolyte" },
      file_items: 0,
      recognition: null,
    });
  expect(
    [recognizing, lookup, byCli, stopped, running, topic].map((batch) =>
      openBatchPhase(batch, false),
    ),
  ).toEqual([
    "recognizing",
    "recognizing",
    "sending",
    "interrupted",
    "importing",
    "discovering",
  ]);
  // Sent from this page now: not stopped.
  expect(openBatchPhase(stopped, true)).toBe("sending");
  expect(sendingStopped(stopped, true)).toBe(false);
  const store = createProgressStore();
  // A day's open batch (补充文件) runs all day: not work in progress.
  const all = [
    recognizing,
    lookup,
    byCli,
    stopped,
    running,
    topic,
    dayBatch(7),
    // Stored as running, read as ended: its owning process died.
    openBatch(8, {
      kind: "topic",
      state: "finished",
      result: "interrupted",
      confirmed_at: "2026-11-20T09:10:30.241Z",
      finished_at: "2026-11-20T09:20:00.000Z",
      request: { query: "solid electrolyte" },
      file_items: 0,
      recognition: null,
    }),
  ];
  expect(taskBatches(all)).toHaveLength(6);
  expect(runningBatchCount(all, store)).toBe(5);
  // This page sending it: in progress; once that item ended, stopped again.
  const item = store.start({
    title: "导入 3 个 PDF",
    stage: "正在上传文件",
    kind: "intake",
    batch: stopped.batch_id,
  });
  expect(runningBatchCount(all, store)).toBe(6);
  store.fail(item, "导入失败");
  expect(runningBatchCount(all, store)).toBe(5);
});
