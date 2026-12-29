import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { createTaskOperations } from "../../server/src/entry/task-operations.js";
import { workbenchPdf } from "../../server/src/workbench/synthetic-fixture.js";
import {
  libraryStatus,
  nextWorkspace,
  selectAllLoaded,
} from "./next-workspace-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";

/**
 * ADR 0089: a task that parses and translates, on served replies, where it
 * is followed: “进行中” and the task page, over one paper and over many, and
 * while the parsing service is not running. Screenshots go to
 * SCIRETRIEVER_READ_FIRST_SHOTS when it is set.
 */
const SHOTS = process.env.SCIRETRIEVER_READ_FIRST_SHOTS;
async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(SHOTS, `${name}-1440.png`) });
}
type Json = Record<string, unknown>;
interface Fake {
  status: "running" | "paused" | "completed";
  progress: Json;
  targets: Json[];
}
/** Saves a real task over `ids`, then serves it as `fake` says it stands. */
async function servedTask(
  w: Awaited<ReturnType<typeof nextWorkspace>>,
  ids: string[],
  fake: Fake,
) {
  const { job_id: id } = await createTaskOperations(w.env.app)!.create({
    kind: "parse-documents",
    idempotency_key: randomUUID(),
    selector: { kind: "literatures", literature_ids: ids },
  });
  const page = w.page;
  const summaryOf = (summary: Json): Json => ({
    ...summary,
    status: fake.status,
    ...(fake.status === "completed"
      ? { finished_at: new Date().toISOString() }
      : {}),
  });
  const stand = (job: Json): Json => ({
    ...job,
    status: fake.status,
    start_requested: true,
    selector: {
      ...(job.selector as Json),
      translate: { target_language: "zh-Hans" },
    },
    ...(fake.status === "paused" ? { pause_reason: "parser-unavailable" } : {}),
    progress: fake.progress,
    ...(job.summary ? { summary: summaryOf(job.summary as Json) } : {}),
  });
  await page.route(
    (url) => url.pathname === "/api/tasks",
    async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch().catch(() => null);
      if (!response) return;
      const value = (await response.json()) as { tasks: Json[] };
      const group = new URL(route.request().url()).searchParams.get(
        "status_group",
      );
      value.tasks = value.tasks
        .map((job) => (job.job_id === id ? stand(job) : job))
        // The active list has no paused task.
        .filter((job) => group !== "active" || job.status === "running");
      await route.fulfill({ response, json: value });
    },
  );
  await page.route(
    (url) => url.pathname === `/api/tasks/${id}`,
    async (route) => {
      const response = await route.fetch().catch(() => null);
      if (!response) return;
      const value = (await response.json()) as { task: Json };
      const job = stand(value.task.job as Json);
      const first = (value.task.targets as Json[])[0]!;
      Object.assign(value.task, {
        job,
        progress: fake.progress,
        ...(value.task.summary
          ? { summary: summaryOf(value.task.summary as Json) }
          : {}),
        ...(job.pause_reason ? { pause_reason: job.pause_reason } : {}),
        targets: fake.targets.map((target, i) => ({
          ...first,
          ...(i ? { target_id: randomUUID(), ordinal: i } : {}),
          ...target,
        })),
      });
      await route.fulfill({ response, json: value });
    },
  );
  return id;
}
const item = (page: Page) =>
  page
    .getByRole("region", { name: "进行中" })
    .getByRole("listitem", { name: /^解析全文 · / });
/**
 * What the item says; “进行中” folds after a while, and on the task page only
 * the ring beside 任务 opens it.
 */
async function said(page: Page): Promise<string> {
  for (const opener of [".progress-chip", ".navigation-task-count"]) {
    const one = page.locator(opener);
    if (!(await item(page).isVisible()) && (await one.isVisible()))
      await one.click().catch(() => undefined);
  }
  return (await item(page).isVisible()) ? item(page).innerText() : "";
}

it("follows one paper from its PDF to its translation in 进行中, 打开 once it can be read, and on the task page (ADR 0089)", async () => {
  const w = await nextWorkspace({
    setup: async (e) => {
      await e.app.maintenance!.ingestPdf({
        literature_id: missingId,
        bytes: workbenchPdf("10.1000/unparsed"),
      });
    },
  });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    // The three ways, as the dialog says them.
    await libraryStatus(page, "整理未完成");
    await selectAllLoaded(page);
    await page
      .getByRole("region", { name: "文献选择" })
      .getByRole("button", { name: /^解析全文 \d+$/ })
      .click();
    const dialog = page.getByRole("dialog", { name: "解析全文" });
    await page.route(
      (url) => url.pathname === "/api/v1/query/usage-estimate",
      async (route) => {
        const { request } = route.request().postDataJSON() as {
          request: { kind: string };
        };
        if (request.kind !== "parse-documents") return route.continue();
        await route.fulfill({
          json: {
            protocol_version: 1,
            result: {
              schema_version: 1,
              kind: "parse-documents",
              count: 1,
              total_pdf_pages: 12,
              total: {
                input_tokens: { median: 45_000, p90: 45_000 },
                output_tokens: { median: 22_800, p90: 22_800 },
              },
            },
          },
        });
      },
    );
    for (const [way, name] of [
      ["解析并校对", "dialog-proofread"],
      ["只解析", "dialog-parse"],
      ["解析并翻译", "dialog-translate"],
    ] as const) {
      await dialog.getByRole("tab", { name: way }).click();
      await dialog
        .getByRole("button", { name: new RegExp(`^${way} 1 篇$`, "u") })
        .waitFor();
      if (way !== "只解析")
        await dialog.locator(".usage-estimate").waitFor({ timeout: 20_000 });
      await shot(page, name);
    }
    await dialog.getByRole("button", { name: "取消", exact: true }).click();

    const fake: Fake = {
      status: "running",
      progress: { total: 1, done: 0, published: 0, translated: 0 },
      targets: [{ status: "running", stage: "parsing", disposition: null }],
    };
    const id = await servedTask(w, [missingId], fake);
    await page.reload();
    await expect
      .poll(() => said(page), { timeout: 20_000 })
      .toContain("正在解析 PDF");
    const open = item(page).getByRole("button", { name: "打开", exact: true });
    expect(await open.count()).toBe(0);
    await shot(page, "progress-1-parsing");
    // Its text can be read: said at once, with the way to it.
    fake.progress = { ...fake.progress, published: 1 };
    fake.targets = [
      {
        status: "running",
        stage: "translating",
        disposition: null,
        translation: { units: 40, translated: 12 },
      },
    ];
    await expect
      .poll(() => said(page), { timeout: 20_000 })
      .toContain("全文可读，正在翻译 12 / 40 段");
    await open.waitFor();
    await shot(page, "progress-2-translating");
    // The same words on the task's own page.
    await page.evaluate((task) => {
      history.pushState(null, "", `?view=task&task=${task}`);
      dispatchEvent(new PopStateEvent("popstate"));
    }, id);
    const head = page.locator(".task-head");
    await head
      .getByText("全文可读，正在翻译 12 / 40 段")
      .waitFor({ timeout: 20_000 });
    await shot(page, "task-one-translating");
    await page.goBack();
    await page.locator(".paper-row").first().waitFor();
    fake.status = "completed";
    fake.progress = { total: 1, done: 1, published: 1, translated: 1 };
    fake.targets = [
      { status: "completed", stage: "completed", disposition: "completed" },
    ];
    await expect
      .poll(() => said(page), { timeout: 20_000 })
      .toContain("已译完");
    await shot(page, "progress-3-translated");
    await open.click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("literature"))
      .toBe(missingId);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 150_000);

it("counts many papers in both lanes, and waits for the parsing service in words, with the way to it (ADR 0089)", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    const fake: Fake = {
      status: "running",
      progress: { total: 20, done: 5, published: 8, translated: 5 },
      targets: [
        { status: "completed", stage: "completed", disposition: "completed" },
        {
          status: "running",
          stage: "translating",
          disposition: null,
          translation: { units: 40, translated: 12 },
        },
        { status: "running", stage: "parsing", disposition: null },
      ],
    };
    await servedTask(w, [w.env.parseRequest.literature_id, missingId], fake);
    await page.goto(`${w.origin}/?view=task`);
    const count = "全文 8 · 已译 5 / 20";
    await expect.poll(() => said(page), { timeout: 20_000 }).toContain(count);
    const row = page.locator("[data-outcome]").first();
    await expect.poll(() => row.innerText()).toContain(count);
    await shot(page, "tasks-many");
    await row.getByRole("link").click();
    const head = page.locator(".task-head");
    await head.getByText(count).waitFor();
    await shot(page, "task-many-detail");

    // The service stops: the task waits, nothing failed.
    fake.status = "paused";
    const note = "解析服务没有运行，恢复后自动继续";
    await expect.poll(() => said(page), { timeout: 20_000 }).toContain(note);
    expect(await said(page)).not.toContain("失败");
    await head.getByText(note).waitFor({ timeout: 20_000 });
    await shot(page, "task-parser-paused");
    await said(page);
    await item(page).getByRole("button", { name: "前往设置" }).click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("setting"))
      .toBe("fulltext");
    // Back: it goes on by itself, its count with it.
    fake.status = "running";
    await expect.poll(() => said(page), { timeout: 20_000 }).toContain(count);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 150_000);
