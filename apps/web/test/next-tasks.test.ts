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
import { badgeTones } from "../src/app/components/status.js";

it("keeps active tasks discoverable beyond a full history page and confirms cancellation without starting external work", async () => {
  let activeId = "";
  const w = await nextWorkspace({
    path: "/?view=task",
    ready: ".tasks-page",
    setup: async (env) => {
      const create = (key: string) =>
        env.app.jobService!.create({
          target_kind: "selector",
          goal: "pdf",
          selector: {
            kind: "literatures",
            literature_ids: [env.parseRequest.literature_id],
          },
          policy_version: "react-history-fixture",
          policy: { max_retries: 0 },
          idempotency_key: key,
        });
      activeId = (await create("old-active-react-task")).job_id;
      for (let index = 0; index < 102; index++)
        await env.app.queue!.cancel(
          (await create(`ended-react-task-${index}`)).job_id,
        );
    },
  });
  try {
    await w.page.getByRole("button", { name: "加载更多任务" }).waitFor();
    expect(w.env.modelCalls).toBe(0);
    await w.page.getByRole("button", { name: "加载更多任务" }).click();
    await expect
      .poll(() =>
        w.page
          .getByRole("status")
          .filter({ hasText: "已显示 103 个任务" })
          .count(),
      )
      .toBe(1);
    await w.page.getByRole("button", { name: "进行中", exact: true }).click();
    await expect
      .poll(() =>
        w.page
          .getByRole("status")
          .filter({ hasText: "已显示 1 个任务" })
          .count(),
      )
      .toBe(1);
    await w.page.getByRole("searchbox", { name: "筛选任务" }).fill(activeId);
    // One paper: the task is named after it (page specs “任务与 Agent 会话”).
    await w.page
      .locator(`[data-task-id="${activeId}"] .task-open`)
      .filter({ hasText: /^获取 PDF · (?!1 篇)/u })
      .click();
    const drawer = w.page.getByRole("region", { name: "任务详情" });
    // Saved, never asked to start: 未启动 offers 启动 and 取消任务 only.
    await drawer.getByText("未启动", { exact: true }).first().waitFor();
    expect(
      await drawer
        .locator(".task-actions")
        .first()
        .getByRole("button")
        .allTextContents(),
    ).toEqual(["启动", "取消任务"]);
    // Asked to start, it waits its turn as 排队中 and can be paused.
    await w.env.app.jobs!.requestStart(activeId);
    await drawer
      .getByText("排队中", { exact: true })
      .first()
      .waitFor({ timeout: 20_000 });
    await drawer.getByRole("button", { name: "暂停", exact: true }).click();
    // Background work started here can outlast the 1 s poll default under Full load.
    await expect
      .poll(async () => (await w.env.app.jobs!.getJob(activeId))?.status, {
        timeout: 20_000,
      })
      .toBe("paused");
    await drawer.getByRole("button", { name: "继续", exact: true }).waitFor();
    await drawer.getByText("已暂停", { exact: true }).first().waitFor();
    await drawer.getByRole("button", { name: "取消任务", exact: true }).click();
    expect((await w.env.app.jobs!.getJob(activeId))?.status).toBe("paused");
    await w.page
      .getByRole("dialog", { name: "取消此任务？" })
      .getByRole("button", { name: "取消任务", exact: true })
      .click();
    // Background work started here can outlast the 1 s poll default under Full load.
    await expect
      .poll(async () => (await w.env.app.jobs!.getJob(activeId))?.status, {
        timeout: 20_000,
      })
      .toBe("cancelled");
    await expect
      .poll(() => drawer.getByText("已取消", { exact: true }).count())
      .toBeGreaterThan(0);
    await w.page.reload();
    await w.page
      .getByRole("region", { name: "任务详情" })
      .getByText("已取消", { exact: true })
      .first()
      .waitFor();
    expect(new URL(w.page.url()).searchParams.get("task")).toBe(activeId);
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

/** A task as the list gives it; `papers` literature ids name what it works on. */
const listed = (
  n: number,
  status: string,
  papers: readonly string[],
  extra: Record<string, unknown> = {},
) => ({
  job_id: `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`,
  status,
  start_requested: false,
  actor_label: "网页登录",
  selector: {
    goal: "pdf",
    selector: { kind: "literatures", literature_ids: papers },
  },
  progress: { done: 0, total: papers.length },
  created_at: new Date().toISOString(),
  ...extra,
});
const others = (count: number) =>
  Array.from(
    { length: count },
    (_, i) => `00000000-0000-4000-8000-00000000a${String(i).padStart(3, "0")}`,
  );

it("lists each state's word, names tasks after their paper or count, draws progress only for more than one item and hides a uniform 发起方", async () => {
  let paper = "";
  const w = await nextWorkspace({
    path: "/?view=task",
    ready: ".tasks-page",
    setup: async (env) => {
      paper = env.parseRequest.literature_id;
    },
  });
  try {
    const page = w.page;
    const ten = others(10);
    let tasks = [
      listed(1, "queued", [paper]),
      listed(2, "queued", ten, { start_requested: true }),
      listed(3, "running", ten, {
        progress: { done: 3, total: 10, published: 5 },
      }),
      listed(4, "paused", ten),
      listed(5, "interrupted", ten),
      listed(6, "failed", ten),
      listed(7, "completed", ten, {
        progress: { done: 10, total: 10, published: 10 },
      }),
      listed(8, "cancelled", ten),
    ];
    await page.route("**/api/tasks?*", (route) =>
      route.fulfill({ json: { tasks, next_cursor: null } }),
    );
    await page.reload();
    const row = (n: number) =>
      page.locator(`.task-table [data-task-id="${listed(n, "", []).job_id}"]`);
    await row(1).waitFor();
    const words = [
      "未启动",
      "排队中",
      "进行中",
      "已暂停",
      "已中断",
      "失败",
      "已完成",
      "已取消",
    ];
    for (const [index, word] of words.entries())
      expect(
        await row(index + 1)
          .locator(".ui-badge")
          .textContent(),
      ).toBe(word);
    // One paper: its title once read; several: how many.
    await expect
      .poll(() => row(1).locator(".task-open").textContent())
      .toMatch(/^获取 PDF · (?!1 篇)./u);
    expect(await row(2).locator(".task-open").textContent()).toBe(
      "获取 PDF · 10 篇",
    );
    // A one-item task has no progress bar; ten items have one.
    expect(await row(1).locator(".task-progress-track").count()).toBe(0);
    expect(await row(3).locator(".task-progress-track").count()).toBe(1);
    expect(await row(3).textContent()).toContain("3/10");
    // A parse over many papers: the published full texts after the count,
    // left out when they are the count (page specs “任务”).
    expect(await row(3).locator(".task-time").first().textContent()).toBe(
      "3/10 · 全文 5",
    );
    expect(await row(7).textContent()).toContain("10/10");
    expect(await row(7).textContent()).not.toContain("全文");
    // Everyone was started from the same place: no 发起方 column.
    const headers = () =>
      page.locator(".task-table thead th").allTextContents();
    expect(await headers()).toEqual(["任务", "进度", "状态", "开始"]);
    // The start time is today's clock, the full time on hover.
    const time = row(1).locator("time");
    expect(await time.textContent()).toMatch(/^\d{2}:\d{2}$/u);
    expect(await time.getAttribute("title")).toMatch(/\d{4}/u);
    // Two places: the column comes back.
    tasks = [
      ...tasks.slice(0, 7),
      listed(8, "cancelled", ten, { actor_label: "命令行" }),
    ];
    await page.getByRole("button", { name: "刷新任务", exact: true }).click();
    await expect
      .poll(headers)
      .toEqual(["任务", "发起方", "进度", "状态", "开始"]);
    expect(w.errors).toEqual([]);
    // The detail writes it after its count too (its read carries
    // progress.published), by the same rule.
    const three = tasks[2]!;
    await page.route(
      (url) => url.pathname === `/api/tasks/${three.job_id}`,
      (route) =>
        route.request().method() === "GET"
          ? route.fulfill({
              json: {
                task: {
                  job: three,
                  progress: three.progress,
                  start_requested: true,
                  targets: ten.map((id, i) => ({
                    target_id: `target-${i}`,
                    literature_id: id,
                    ordinal: i,
                    stage: i < 3 ? "completed" : "queued",
                  })),
                  results: [],
                  skipped: [],
                  failures: [],
                  events: [],
                },
              },
            })
          : route.fallback(),
    );
    await row(3).locator(".task-open").click();
    await expect
      .poll(() => page.getByRole("region", { name: "任务详情" }).textContent())
      .toContain("已处理 3 / 10 项 · 全文 5");
  } finally {
    await w.close();
  }
}, 60000);

/** Serve the detail as first read until `thaw`, so the panel goes stale. */
async function freezeDetail(page: Page, id: string) {
  let frozen: string | null = null,
    on = true;
  await page.route(`**/api/tasks/${id}`, async (route) => {
    if (route.request().method() !== "GET" || !on) return route.fallback();
    if (frozen === null) frozen = await (await route.fetch()).text();
    return route.fulfill({
      body: frozen,
      contentType: "application/json",
    });
  });
  return {
    thaw: async () => {
      on = false;
      await page.unroute(`**/api/tasks/${id}`);
    },
  };
}

it("says why a control was refused (processing-terminal, processing-resume-required) and reads the task again", async () => {
  let id = "";
  const w = await nextWorkspace({
    path: "/?view=task",
    ready: ".tasks-page",
    setup: async (env) => {
      id = (
        await env.app.jobService!.create({
          target_kind: "selector",
          goal: "pdf",
          selector: {
            kind: "literatures",
            literature_ids: [env.parseRequest.literature_id],
          },
          policy_version: "react-conflict-fixture",
          policy: { max_retries: 0 },
          idempotency_key: "react-conflict-task",
        })
      ).job_id;
    },
  });
  try {
    const page = w.page;
    const drawer = page.getByRole("region", { name: "任务详情" });
    const actions = () =>
      drawer.locator(".task-actions").first().getByRole("button");
    // The panel still shows 未启动 while the task was paused elsewhere.
    let freeze = await freezeDetail(page, id);
    await page.goto(`${w.origin}/?view=task&task=${id}`);
    await drawer.getByText("未启动", { exact: true }).first().waitFor();
    // Nobody started it: no time has been used.
    expect(await drawer.locator(".task-summary-time").textContent()).toMatch(
      /^未启动/u,
    );
    await w.env.app.queue!.pause(id);
    await freeze.thaw();
    await drawer.getByRole("button", { name: "启动", exact: true }).click();
    await drawer
      .getByRole("status")
      .filter({ hasText: "该任务需通过“继续”恢复" })
      .waitFor();
    await drawer.getByText("已暂停", { exact: true }).first().waitFor();
    expect(await actions().allTextContents()).toEqual(["继续", "取消任务"]);
    // Then it ended elsewhere while the panel still offers 取消任务.
    freeze = await freezeDetail(page, id);
    await page.reload();
    await drawer.getByText("已暂停", { exact: true }).first().waitFor();
    await w.env.app.queue!.cancel(id);
    await freeze.thaw();
    await drawer.getByRole("button", { name: "取消任务", exact: true }).click();
    await page
      .getByRole("dialog", { name: "取消此任务？" })
      .getByRole("button", { name: "取消任务", exact: true })
      .click();
    await drawer
      .getByRole("status")
      .filter({ hasText: "该任务已结束" })
      .waitFor();
    await drawer.getByText("已取消", { exact: true }).first().waitFor();
    expect(await actions().count()).toBe(0);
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
    default_label: `批次 ${n}`,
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

it("words an open batch as “进行中” does, and counts all but a stopped sending (page specs “任务与 Agent 会话”)", () => {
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

it("lists the open batches on the task page before the tasks, opens a batch's page from its row, puts a stopped sending under 有问题 and counts the rest (Owner 2026-12-07: “列进任务页”)", async () => {
  const w = await nextWorkspace({ path: "/?view=task", ready: ".tasks-page" });
  try {
    const page = w.page;
    // Taken in for an Agent, discovering by topic, and a stopped sending.
    const importing = openBatch(3, {
        label: "我的文库",
        origin: "mcp",
        initiated_by: "local:mcp",
        state: "running",
        recognition: null,
        progress: progressOf(120, 3475),
      }),
      discovering = openBatch(2, {
        kind: "topic",
        request: { query: "solid electrolyte" },
        label: "固态电解质",
        origin: "cli",
        initiated_by: "local:cli",
        state: "running",
        file_items: 0,
        recognition: null,
      }),
      stopped = openBatch(1, { label: "PhysRevB 等 3 个文件" });
    const batches = [stopped, importing, dayBatch(4), discovering];
    await page.route(
      (url: URL) => url.pathname === "/api/v1/intake/batches/list",
      (route) => {
        const { states } = (
          route.request().postDataJSON() as { request: { states: string[] } }
        ).request;
        return route.fulfill({
          json: {
            protocol_version: 1,
            result: {
              // The list's rows carry the two counts a summary leaves out.
              items: batches
                .filter((b) => states.includes(b.state))
                .map((b) => ({
                  ...b,
                  full_text: {
                    total: 0,
                    obtained: 0,
                    missing: 0,
                    exhausted: 0,
                  },
                  estimates: { acquire_pdf: 0, parse: 0 },
                })),
              next_cursor: null,
            },
          },
        });
      },
    );
    await page.route("**/api/tasks?*", (route) =>
      route.fulfill({ json: { tasks: [], next_cursor: null } }),
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.reload();
    const rows = page.locator(".task-table tbody tr");
    const row = (batch: IntakeBatchSummary) =>
      page.locator(`.task-table [data-batch-id="${batch.batch_id}"]`);
    const shown = () =>
      rows.evaluateAll((list) =>
        list.map((tr) => [
          tr.querySelector(".task-open")?.textContent,
          tr.querySelector(".task-col-progress")?.textContent,
          tr.querySelector(".ui-badge")?.textContent,
        ]),
      );
    const chip = (name: string) =>
      page.locator(".tasks-toolbar").getByRole("button", { name, exact: true });
    const count = page.locator(".tasks-count");
    // 全部: newest first, named and worded as in “进行中”.
    await expect.poll(shown).toEqual([
      ["导入 · 我的文库", "120/3475", "正在入库"],
      ["导入 · 固态电解质", "—", "正在发现"],
      ["导入 · PhysRevB 等 3 个文件", "—", "已中断"],
    ]);
    expect(await count.textContent()).toBe("已显示 3 个任务");
    // 已中断 in the failed colour, the rest in the running one.
    expect(
      await row(stopped).locator(".ui-badge").getAttribute("data-tone"),
    ).toBe(badgeTones.failed);
    expect(
      await row(importing).locator(".ui-badge").getAttribute("data-tone"),
    ).toBe(badgeTones.running);
    // No 发起方 column for batches alone.
    expect(
      await page.locator(".task-table thead th").allTextContents(),
    ).toEqual(["任务", "进度", "状态", "开始"]);
    // Two in progress, beside 任务 and in the header; the stopped one not.
    await expect
      .poll(() =>
        page
          .getByRole("complementary", { name: "主导航" })
          .locator(".navigation-count, .navigation-task-count")
          .allTextContents(),
      )
      .toContain("2 进行中");
    expect(await page.locator(".task-page .ui-page-count").textContent()).toBe(
      "2 个进行中",
    );
    await chip("进行中").click();
    await expect
      .poll(() => shown().then((list) => list.map((r) => r[0])))
      .toEqual(["导入 · 我的文库", "导入 · 固态电解质"]);
    expect(await count.textContent()).toBe("已显示 2 个任务");
    await chip("有问题").click();
    await expect
      .poll(() => shown().then((list) => list.map((r) => r[0])))
      .toEqual(["导入 · PhysRevB 等 3 个文件"]);
    await chip("已结束").click();
    await page.getByText("尚无任务", { exact: true }).waitFor();
    // The search finds a batch by its name.
    await chip("全部").click();
    await page.getByRole("searchbox", { name: "筛选任务" }).fill("固态");
    await expect
      .poll(() => shown().then((list) => list.map((r) => r[0])))
      .toEqual(["导入 · 固态电解质"]);
    expect(await count.textContent()).toBe("已显示 3 个任务，符合筛选 1 个");
    await page.getByRole("searchbox", { name: "筛选任务" }).fill("");
    // Narrow: the cards keep the batch rows.
    await page.setViewportSize({ width: 600, height: 900 });
    await row(importing).getByText("导入 · 我的文库").waitFor();
    expect(await row(importing).isVisible()).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });
    // The row opens the batch's page, not the detail panel.
    await row(importing).locator("td").nth(2).click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("session"))
      .toBe(importing.batch_id);
    expect(new URL(page.url()).searchParams.get("view")).toBe("disc");
    expect(await page.getByRole("region", { name: "任务详情" }).count()).toBe(
      0,
    );
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
