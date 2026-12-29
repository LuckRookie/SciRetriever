import {
  selectAllLoaded,
  showAllLibraryStatuses,
} from "./next-workspace-fixture.js";
import {
  workbenchTestAccess,
  loginWorkbenchPage,
} from "../../server/test/workbench-auth-fixture.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nextAssets, motionOptions } from "./next-workspace-fixture.js";
import { readingAssets } from "./reading-assets-fixture.js";
import { chromium } from "playwright";
import { describe, expect, it } from "vitest";
import {
  createApplication,
  createQueryApplication,
} from "../../server/src/bootstrap/application.js";
import { coreProcessingFixture } from "../../server/test/core-processing-fixture.js";
import { taskHttpAdapters } from "../../server/src/bootstrap/workbench.js";
import { TypeScriptConfigurationOwner } from "../../server/src/configuration/owner.js";
import {
  startWorkbenchHttp,
  type WorkbenchStaticAsset,
} from "../../server/src/workbench/http.js";
import { WorkbenchSession } from "../../server/src/workbench/session.js";
import { FIXTURE_LITERATURE } from "../../server/src/workbench/synthetic-fixture.js";

async function taskAssets(): Promise<Map<string, WorkbenchStaticAsset>> {
  return new Map([...(await readingAssets()), ...(await nextAssets())]);
}

describe("durable task workbench", () => {
  it("recovers empty, failed, stale, cancelled and completed task states", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-jobs-ui-"));
    const application = await createApplication(home, {});
    await application.database.putLiterature(FIXTURE_LITERATURE);
    // The paper is in hand: the library lists the collected papers
    // (ADR 0065 §2, page specs “文献库”).
    await application.database.collectLiteratures([
      FIXTURE_LITERATURE.literature_id,
    ]);
    const session = new WorkbenchSession(
      FIXTURE_LITERATURE.literature_id,
      {
        id: "jobs-ui-page",
        title: async () => "Task fixture",
        url: () => "http://127.0.0.1/task-fixture",
        close: async () => {},
        snapshot: async () => ({
          document_generation: 1,
          url: "http://127.0.0.1/task-fixture",
          title: "Task fixture",
          viewport: { width: 800, height: 600, device_scale_factor: 1 },
          screenshot: null,
        }),
        apply: async () => {},
      },
      {
        max_actions: 2,
        max_model_calls: 1,
        max_retries: 1,
        max_bytes: 1024,
        deadline_ms: 10_000,
      },
    );
    await session.refresh();
    const configuration = new TypeScriptConfigurationOwner(home);
    const assets = await taskAssets();
    const query = await createQueryApplication(home);
    let failNextRun = true;
    let runCalls = 0;
    let releaseRun!: () => void;
    let runGate = Promise.resolve();
    const adapters = taskHttpAdapters(application);
    const server = await startWorkbenchHttp({
      access: workbenchTestAccess,
      session,
      query: { application: query },
      configuration,
      library: {
        queries: application.library,
        artifacts: application.literatureArtifacts,
      },
      ...adapters,
      tasks: {
        ...adapters.tasks!,
        start: async (jobId) => {
          runCalls += 1;
          if (failNextRun) {
            failNextRun = false;
            throw new Error("synthetic run failure");
          }
          await runGate;
          await application.queue!.runUntilIdle(jobId, async () => "completed");
          return { started: true, task: await application.jobs!.getJob(jobId) };
        },
      },
      assets,
    });
    const browser = await chromium.launch({
      ...(process.env.SCIRETRIEVER_BROWSER_EXECUTABLE
        ? { executablePath: process.env.SCIRETRIEVER_BROWSER_EXECUTABLE }
        : {}),
      headless: true,
    });
    try {
      const page = await browser.newPage({
        ...motionOptions(),
        viewport: { width: 1280, height: 900 },
      });
      page.setDefaultTimeout(20_000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await loginWorkbenchPage(page, server.origin);
      await page.goto(`${server.origin}/?view=task`);
      await page.getByText("尚无任务", { exact: true }).waitFor();
      const head = page.locator(".task-head");
      const result = head.locator(".task-head-line");
      const create = async () => {
        await page
          .getByLabel("主导航", { exact: true })
          .getByRole("button", { name: /^文献库( \d+)?$/u })
          .click();
        await showAllLibraryStatuses(page);
        await selectAllLoaded(page);
        await page
          .getByRole("region", { name: "文献选择" })
          .getByRole("button", { name: /^获取 PDF \d+$/ })
          .click();
        const form = page.getByRole("dialog", {
          name: "获取 PDF",
          exact: true,
        });
        await form
          .getByRole("button", { name: "高级选项", exact: true })
          .click();
        await form.getByLabel("尝试上限", { exact: true }).fill("12");
        await form.getByLabel("重试上限", { exact: true }).fill("1");
        // A run does not stop for people (ADR 0079): no 受阻时 choice.
        expect(await form.getByRole("button", { name: /受阻时/ }).count()).toBe(
          0,
        );
        await form
          .getByRole("checkbox", { name: "保存后立即执行", exact: true })
          .press("Space");
        await form.getByRole("button", { name: /^获取 \d+ 篇$/ }).click();
        await form
          .getByRole("button", { name: "查看任务", exact: true })
          .click();
        // The attempt budget is not shown; “复制诊断信息” copies it (design
        // core rule 8, Owner 2026-12-12).
        await result.getByText("未启动").waitFor();
        await page
          .context()
          .grantPermissions(["clipboard-read", "clipboard-write"], {
            origin: server.origin,
          });
        await head.getByRole("button", { name: "更多", exact: true }).click();
        await page
          .getByRole("menuitem", { name: "复制诊断信息", exact: true })
          .click();
        await expect
          .poll(async () => {
            const copied = JSON.parse(
              await page.evaluate(() => navigator.clipboard.readText()),
            );
            return [copied.budget?.attempts, copied.budget?.max_attempts];
          })
          .toEqual([0, 12]);
      };
      const control = (name: string) =>
        head.getByRole("button", { name, exact: true });
      await create();
      expect(runCalls).toBe(0);
      // Saved and never asked to start: only 启动 and 停止, and “更多”.
      const actions = head.locator(".task-head-actions > .ui-button");
      expect(await actions.allTextContents()).toEqual(["启动", "停止", ""]);
      // Asked to start, it waits its turn (排队中) and can be paused.
      await application.jobs!.requestStart(
        new URL(page.url()).searchParams.get("task")!,
      );
      await control("暂停").click();
      await control("继续").waitFor();
      await control("停止").click();
      await page
        .getByRole("dialog", { name: "停止此任务？", exact: true })
        .getByRole("button", { name: "停止", exact: true })
        .click();
      await result.getByText("已取消").waitFor();
      expect(await actions.count()).toBe(1);
      await create();
      await control("启动").click();
      await expect
        .poll(() => page.getByRole("alert").allTextContents())
        .toContainEqual(expect.stringContaining("任务操作未被接受"));
      expect(await control("启动").isEnabled()).toBe(true);
      runGate = new Promise<void>((resolve) => {
        releaseRun = resolve;
      });
      await control("启动").evaluate((button) => {
        (button as HTMLButtonElement).click();
        (button as HTMLButtonElement).click();
      });
      await expect.poll(() => runCalls).toBe(2);
      releaseRun();
      await expect
        .poll(() => actions.allTextContents(), { timeout: 20_000 })
        .toEqual(["打开阅读", ""]);
      const completedId = new URL(page.url()).searchParams.get("task")!;
      await page.reload();
      await head.waitFor();
      expect(new URL(page.url()).searchParams.get("task")).toBe(completedId);
      await page.keyboard.press("Escape");
      const rows = page.locator(".ui-outcome");
      await expect.poll(() => rows.count(), { timeout: 20_000 }).toBe(2);
      // A list that cannot be read again keeps what it has.
      const failed = (route: import("playwright").Route) =>
        route.fulfill({ status: 503, json: { code: "fixture" } });
      const list = (url: URL) =>
        url.pathname === "/api/tasks" && url.searchParams.has("view");
      await page.route(list, failed);
      const refused = page.waitForResponse(
        (response) => list(new URL(response.url())) && !response.ok(),
        { timeout: 40_000 },
      );
      await refused;
      expect(await rows.count()).toBe(2);
      await page.unroute(list, failed);
      expect(
        await application.jobs!.listTargets(
          (await application.jobs!.listJobs())[0]!.job_id,
        ),
      ).toHaveLength(1);
      expect(errors).toEqual([]);
      await page.setViewportSize({ width: 390, height: 844 });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(390);
    } finally {
      await browser.close();
      await server.close();
      await session.close();
      await query.close();
      await application.close();
      await rm(home, { recursive: true, force: true });
    }
  }, 90000);
  it("runs fixed processing operations, preserves partial results on failure and retries only the missing operation", async () => {
    const env = await coreProcessingFixture();
    env.setParseHook(async () => {
      if (env.parseCalls === 2)
        throw new Error("synthetic transient parser failure");
    });
    const session = new WorkbenchSession(
      FIXTURE_LITERATURE.literature_id,
      {
        id: "processing-ui-page",
        title: async () => "Processing fixture",
        url: () => "http://127.0.0.1/processing-fixture",
        close: async () => {},
        snapshot: async () => ({
          document_generation: 1,
          url: "http://127.0.0.1/processing-fixture",
          title: "Processing fixture",
          viewport: { width: 800, height: 600, device_scale_factor: 1 },
          screenshot: null,
        }),
        apply: async () => {},
      },
      {
        max_actions: 2,
        max_model_calls: 1,
        max_retries: 1,
        max_bytes: 1024,
        deadline_ms: 10_000,
      },
    );
    await session.refresh();
    const query = await createQueryApplication(env.home);
    const server = await startWorkbenchHttp({
      access: workbenchTestAccess,
      session,
      query: { application: query },
      configuration: new TypeScriptConfigurationOwner(env.home),
      library: {
        queries: env.app.library,
        artifacts: env.app.literatureArtifacts,
      },
      ...taskHttpAdapters(env.app),
      assets: await taskAssets(),
    });
    const browser = await chromium.launch({
      ...(process.env.SCIRETRIEVER_BROWSER_EXECUTABLE
        ? { executablePath: process.env.SCIRETRIEVER_BROWSER_EXECUTABLE }
        : {}),
      headless: true,
    });
    try {
      const page = await browser.newPage({
        ...motionOptions(),
        viewport: { width: 1280, height: 900 },
      });
      page.setDefaultTimeout(20_000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await loginWorkbenchPage(page, server.origin);
      const head = page.locator(".task-head");
      const result = head.locator(".task-head-line");
      // The raw request goes in by the application (the Web's raw-request
      // form is gone); the task page takes it from there.
      const submit = async (key: string, count: number) => {
        const { job_id } = await env.app.processingTasks!.submit({
          schema_version: 1,
          idempotency_key: key,
          operations: Array.from({ length: count }, () => ({
            operation: "parse-documents",
            request: {
              ...env.rawParseRequest,
              profiles: ["pipeline"],
              force: true,
            },
          })),
        });
        await page.goto(`${server.origin}/?view=task&task=${job_id}`);
        await result.getByText("未启动").waitFor();
        return job_id;
      };
      const control = (name: string) =>
        head.getByRole("button", { name, exact: true });
      const jobId = await submit("web-partial-processing", 2);
      expect(env.parseCalls).toBe(0);
      await control("启动").click();
      // Background work started here can outlast the 1 s poll default under Full load.
      await expect
        .poll(
          async () => (await env.app.processingTasks!.read(jobId)).job.status,
          { timeout: 20_000 },
        )
        .toBe("failed");
      const summary = () => result.innerText();
      await expect
        .poll(summary, { timeout: 20_000 })
        .toMatch(/^已解析 1 篇 · 失败 1 篇/u);
      // The one that failed comes first now, and says why above what was
      // done; the paper that was looked at stayed the chosen one.
      const failed = page.locator(".paper-list li").first();
      await expect.poll(() => failed.innerText()).toContain("失败");
      await failed.getByRole("button").click();
      await page.getByRole("region", { name: "未成功的原因" }).waitFor();
      const firstResult = (await env.app.processingTasks!.read(jobId))
        .results[0];
      await page.reload();
      await expect.poll(summary, { timeout: 20_000 }).toContain("失败 1 篇");
      await control("重试 1 篇").click();
      // Background work started here can outlast the 1 s poll default under Full load.
      await expect
        .poll(
          async () => (await env.app.processingTasks!.read(jobId)).job.status,
          { timeout: 20_000 },
        )
        .toBe("completed");
      await expect.poll(summary, { timeout: 20_000 }).toMatch(/^已解析 2 篇/u);
      const done = await env.app.processingTasks!.read(jobId);
      expect(done.results).toHaveLength(2);
      expect(done.results[0]).toEqual(firstResult);
      expect(env.parseCalls).toBe(3);
      // The event log is copied with the diagnostics, never shown (design
      // core rule 8, Owner 2026-12-12).
      expect(await page.locator(".task-panel").innerText()).not.toContain(
        "processing-result",
      );
      await page
        .context()
        .grantPermissions(["clipboard-read", "clipboard-write"], {
          origin: server.origin,
        });
      await head.getByRole("button", { name: "更多", exact: true }).click();
      await page
        .getByRole("menuitem", { name: "复制诊断信息", exact: true })
        .click();
      await page.getByText("已复制诊断信息", { exact: true }).waitFor();
      expect(
        await page.evaluate(() => navigator.clipboard.readText()),
      ).toContain("processing-result");
      const resumedId = await submit("web-pause-resume", 1);
      // 未启动 has nothing to pause; once asked to start it is 排队中.
      expect(await control("暂停").count()).toBe(0);
      await env.app.jobs!.requestStart(resumedId);
      await control("暂停").click();
      await result.getByText("已暂停").waitFor();
      expect(env.parseCalls).toBe(3);
      await control("继续").click();
      // Background work started here can outlast the 1 s poll default under Full load.
      await expect
        .poll(
          async () =>
            (await env.app.processingTasks!.read(resumedId)).job.status,
          { timeout: 20_000 },
        )
        .toBe("completed");
      await expect.poll(summary).toContain("已解析 1 篇");
      expect(env.parseCalls).toBe(4);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole("button", { name: "打开导航", exact: true }).click();
      await page.keyboard.press("Escape");
      await page
        .getByRole("dialog", { name: "导航", exact: true })
        .waitFor({ state: "hidden" });
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
      await server.close();
      await session.close();
      await query.close();
      await env.close();
    }
  }, 90000);
});
