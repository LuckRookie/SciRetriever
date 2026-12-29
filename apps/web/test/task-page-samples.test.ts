import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { expect, it } from "vitest";
import {
  loginWorkbenchPage,
  workbenchTestAccess,
} from "../../server/test/workbench-auth-fixture.js";
import { startWorkbenchHttp } from "../../server/src/workbench/http.js";
import { createSyntheticScreencastSession } from "../../server/src/workbench/synthetic-screencast.js";
import { nextAssets, nextWorkspace } from "./next-workspace-fixture.js";
import {
  drawFrames,
  serveTasks,
  uuid,
  type TaskScene,
} from "./task-page-fixture.js";
import {
  DISCOVERY,
  EXPIRED,
  FULL_TEXT,
  MANY,
  PARSING,
  PDF,
  taskScene,
  watchedScene,
} from "./task-page-scenes.js";

/**
 * Pictures of the task list and the task page in every state people meet,
 * from stated answers and the synthetic screencast. Runs only when
 * TASK_PAGE_OUTPUT names a directory for them.
 */
const output = process.env.TASK_PAGE_OUTPUT;
const only = process.env.TASK_PAGE_ONLY?.split(",");
const SIZES = { 2000: 1000, 1440: 900, 1280: 900, 390: 844 } as const;
const ALL = [2000, 1440, 1280, 390];
const detail = (n: number, more = "") => `/?view=task&task=${uuid(n)}${more}`;

it.skipIf(!output)(
  "captures the task list and the task page",
  async () => {
    await mkdir(output!, { recursive: true });
    const w = await nextWorkspace();
    const browser = await chromium.launch({ headless: true });
    try {
      const frames = await drawFrames(browser);
      const calm = taskScene(false, frames),
        busy = taskScene(true, frames),
        nothing: TaskScene = {};
      const scene: TaskScene = {};
      await serveTasks(w.page, scene);
      const shots: [
        string,
        TaskScene,
        string,
        string,
        number[],
        ((page: Page) => Promise<void>)?,
      ][] = [
        ["list-calm", calm, "/?view=task", ".ui-outcome", [2000, 1280, 390]],
        ["list-busy", busy, "/?view=task", ".task-queue", [2000, 1280, 390]],
        ["list-nothing", nothing, "/?view=task", ".ui-empty", [2000, 390]],
        [
          "ended",
          calm,
          detail(PDF, "&paper=target-2"),
          ".step-picture img",
          [2000, 1440, 1280, 390],
        ],
        ["ended-folded", calm, detail(PDF), ".task-sources", ALL],
        [
          "not-found",
          calm,
          detail(PDF, "&paper=target-1"),
          ".step-picture img",
          [1440, 390],
        ],
        [
          "ended-wide",
          calm,
          detail(PDF, "&paper=target-2&wide=1"),
          ".step-picture img",
          [2000, 1280],
        ],
        ["full-text", calm, detail(FULL_TEXT), ".step-table", ALL],
        ["parsing", busy, detail(PARSING), ".step-table", [1440, 390]],
        ["discovery", calm, detail(DISCOVERY), ".task-sources", ALL],
        ["expired-one", calm, detail(EXPIRED), ".process-row", [1440]],
        ["papers-300", calm, detail(MANY), ".task-lines", ALL],
        [
          "papers-300-one-way",
          calm,
          detail(MANY, "&papers=via:sci-hub"),
          ".paper-list li",
          [1440],
        ],
      ];
      for (const [name, state, path, ready, widths] of shots)
        for (const width of widths) {
          if (only && !only.includes(name)) continue;
          for (const key of Object.keys(scene))
            delete scene[key as keyof TaskScene];
          Object.assign(scene, state);
          await w.page.setViewportSize({
            width,
            height: SIZES[width as keyof typeof SIZES],
          });
          await w.page.goto(`${w.origin}${path}`);
          await w.page
            .locator(ready)
            .first()
            .waitFor()
            .catch(async (error: unknown) => {
              await w.page.screenshot({ path: join(output!, "stuck.png") });
              throw new Error(`${name}: ${w.errors.join("\n")}`, {
                cause: error,
              });
            });
          await w.page.waitForTimeout(500);
          await w.page.screenshot({
            path: join(output!, `${name}-${width}.png`),
          });
          if (width === 390 || name.startsWith("list"))
            await tall(w.page, join(output!, `${name}-${width}-full.png`));
          if (width === 2000 && ["ended", "list-busy"].includes(name)) {
            await w.page.emulateMedia({ colorScheme: "dark" });
            await w.page.evaluate(() => {
              document.documentElement.dataset.theme = "dark";
            });
            await w.page.screenshot({
              path: join(output!, `${name}-${width}-dark.png`),
            });
            await w.page.emulateMedia({ colorScheme: "light" });
          }
        }
      expect(w.errors).toEqual([]);
      if (!only || only.includes("live")) await live(frames, browser);
    } finally {
      await browser.close();
      await w.close();
    }
  },
  600_000,
);
/** The whole of a page that scrolls inside its frame. */
async function tall(page: Page, path: string) {
  const { width } = page.viewportSize()!;
  const height = await page.evaluate(
    () =>
      (document.querySelector(".task-panel") ??
        document.querySelector(".workspace-content"))!.scrollHeight + 60,
  );
  await page.setViewportSize({ width, height: Math.min(6000, height) });
  await page.waitForTimeout(200);
  await page.screenshot({ path });
}

/** The live picture: the synthetic screencast, drawing a page people know. */
async function live(
  frames: readonly Buffer[],
  browser: Awaited<ReturnType<typeof chromium.launch>>,
) {
  const { session, source } = createSyntheticScreencastSession();
  const subscribe = source.subscribe.bind(source);
  source.subscribe = (observer) =>
    subscribe({
      frame: (frame) =>
        observer.frame({
          ...frame,
          width: 1280,
          height: 800,
          viewport_width: 1280,
          viewport_height: 800,
          jpeg: new Uint8Array(frames[1]!),
        }),
      status: (...state) => observer.status(...state),
    });
  await session.refresh();
  const server = await startWorkbenchHttp({
    access: workbenchTestAccess,
    session,
    assets: await nextAssets(),
  });
  const mine = watchedScene(session.view().article_id!, frames);
  try {
    for (const width of [2000, 1440, 1280, 390]) {
      const page = await browser.newPage({
        viewport: { width, height: SIZES[width as keyof typeof SIZES] },
        reducedMotion: "reduce",
      });
      page.on("pageerror", (error) => {
        throw error;
      });
      await loginWorkbenchPage(page, server.origin);
      await serveTasks(page, mine);
      // This server has a browser session and no library behind it.
      await page.route(/\/api\/v1\/query\/folders(\?|$)/u, (route) =>
        route.fulfill({
          json: { protocol_version: 1, result: { items: [] } },
        }),
      );
      await page.goto(`${server.origin}/?view=task`);
      await page.getByRole("button", { name: "观看 Agent" }).first().waitFor();
      await page.screenshot({
        path: join(output!, `list-watching-${width}.png`),
      });
      await page.getByRole("button", { name: "观看 Agent" }).first().click();
      await page.locator(".browser-frame-wrap[data-painted]").waitFor();
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(output!, `running-${width}.png`) });
      if (width === 390)
        await tall(page, join(output!, `running-${width}-full.png`));
      if (width === 2000) {
        await page.getByRole("button", { name: "放大" }).click();
        await page.locator(".task-page-detail").waitFor();
        await page.locator(".browser-frame-wrap[data-painted]").waitFor();
        await page.waitForTimeout(400);
        await page.screenshot({
          path: join(output!, `running-${width}-wide.png`),
        });
        await page.keyboard.press("Escape");
        await page
          .locator("canvas.browser-frame")
          .click({ position: { x: 200, y: 200 } });
        await page.getByText("人工操作中").waitFor();
        await page.screenshot({
          path: join(output!, `running-${width}-taken.png`),
        });
      }
      await page.close();
    }
  } finally {
    await server.close();
    await session.close();
  }
}
