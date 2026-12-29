import {
  workbenchTestAccess,
  loginWorkbenchPage,
} from "../../server/test/workbench-auth-fixture.js";
import { nextAssets } from "./next-workspace-fixture.js";
import { chromium, type Page, type WebSocketRoute } from "playwright";
import { expect, it, vi } from "vitest";
import { startWorkbenchHttp } from "../../server/src/workbench/http.js";
import { serveTasks, uuid } from "./task-page-fixture.js";
import { RUNNING, watchedScene } from "./task-page-scenes.js";
import { createSyntheticScreencastSession } from "../../server/src/workbench/synthetic-screencast.js";

/** Pixels actually drawn on the live canvas (0 before the first frame). */
const painted = (page: Page) =>
  page.locator("canvas.browser-frame").evaluate((node) => {
    const canvas = node as HTMLCanvasElement;
    if (canvas.width < 2) return 0;
    const data = canvas
      .getContext("2d")!
      .getImageData(0, 0, canvas.width, canvas.height).data;
    let n = 0;
    for (let i = 3; i < data.length; i += 4 * 97) if (data[i]) n++;
    return n;
  });

it.each(["no-preference", "reduce"] as const)(
  "observes without taking control, binds the first press, rejects a replaced document and confirms release before closing (%s)",
  async (reducedMotion) => {
    const browser = await chromium.launch({
      ...(process.env.SCIRETRIEVER_BROWSER_EXECUTABLE
        ? { executablePath: process.env.SCIRETRIEVER_BROWSER_EXECUTABLE }
        : {}),
      headless: true,
    });
    const { session, source } = createSyntheticScreencastSession();
    await session.refresh();
    const assets = await nextAssets();
    const server = await startWorkbenchHttp({
      access: workbenchTestAccess,
      session,
      assets,
    });
    try {
      const page = await browser.newPage({
        viewport: { width: 1400, height: 1000 },
        reducedMotion,
      });
      page.setDefaultTimeout(20_000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      // A seam over the real socket: frames can be held back and a release refused,
      // while every other message reaches the production relay unchanged.
      let failRelease = false,
        holdFrames = false;
      await page.routeWebSocket(/\/api\/screencast$/u, (ws: WebSocketRoute) => {
        const relay = ws.connectToServer();
        ws.onMessage((message) => {
          const value =
            typeof message === "string" ? JSON.parse(message) : null;
          if (failRelease && value?.type === "release") {
            ws.send(
              JSON.stringify({
                type: "input-result",
                seq: value.seq,
                status: "rejected",
                control_epoch: value.control_epoch,
                problem: {
                  display: "error",
                  technical_details: {
                    diagnostics: [
                      { code: "synthetic-release-failure", scope: "runtime" },
                    ],
                  },
                },
              }),
            );
            return;
          }
          relay.send(message);
        });
        relay.onMessage((message) => {
          if (holdFrames && typeof message !== "string") return;
          ws.send(message);
        });
      });
      await loginWorkbenchPage(page, server.origin);
      await serveTasks(page, watchedScene(session.view().article_id!));
      await page.goto(`${server.origin}/?view=task`);
      const watch = page
        .locator(`[data-outcome="${uuid(RUNNING)}"]`)
        .getByRole("button", { name: /^观看 Agent/u });
      await watch.click();
      const picture = page.getByRole("img", { name: "浏览器页面实时画面" });
      await expect.poll(() => painted(page)).toBeGreaterThan(0);
      // Watching, even with the pointer over the picture, never takes control.
      await picture.hover({ position: { x: 60, y: 60 } });
      // Nor does a wheel over it: that scrolls our own page.
      await page.mouse.wheel(0, 40);
      await page.waitForTimeout(200);
      expect(session.view().control.controller_id).toBeNull();
      expect(source.inputs).toBe(0);

      await picture.click({ position: { x: 30, y: 30 } });
      await expect.poll(() => source.inputs).toBeGreaterThanOrEqual(2);
      await expect
        .poll(() => page.locator(".browser-control-note").textContent())
        .toContain("人工操作中 · Agent 已暂停");
      const controller = session.view().control.controller_id;
      expect(controller).not.toBeNull();

      // A refused hand-back keeps the page, the control and the URL.
      failRelease = true;
      const back = page.locator(".task-panel-close"),
        task = () => new URL(page.url()).searchParams.get("task");
      await back.click();
      await expect
        .poll(() => page.locator(".browser-feedback").textContent())
        .toContain("交还未完成");
      expect(session.view().control.controller_id).toBe(controller);
      await page.goBack();
      await expect.poll(task).toBe(uuid(RUNNING));
      expect(await picture.isVisible()).toBe(true);
      expect(session.view().control.controller_id).toBe(controller);

      failRelease = false;
      await back.click();
      await expect.poll(task).toBeNull();
      expect(session.view().control.controller_id).toBeNull();

      // The first press is checked against the document it was aimed at.
      await watch.click();
      await expect.poll(() => painted(page)).toBeGreaterThan(0);
      holdFrames = true;
      source.navigate();
      const before = source.inputs;
      await picture.click({ position: { x: 40, y: 40 } });
      await expect
        .poll(() => page.locator(".browser-feedback").textContent())
        .toContain("页面未接受此操作");
      // The Agent is paused by the attempt, but the press never reached the new page.
      expect(source.inputs).toBe(before);
      holdFrames = false;
      source.emit();
      await picture.click({ position: { x: 40, y: 40 } });
      await expect.poll(() => source.inputs).toBeGreaterThan(before);

      // Leaving the page detaches this window; it is never a successful release.
      const disconnected = session.view().control.controller_id!;
      const released = vi.spyOn(session, "release");
      const detached = vi.spyOn(session, "detach");
      await page.evaluate(() =>
        window.dispatchEvent(new PageTransitionEvent("pagehide")),
      );
      await expect.poll(() => session.view().control.controller_id).toBeNull();
      expect(detached).toHaveBeenCalledWith(disconnected);
      await page.close();
      expect(released).not.toHaveBeenCalled();
      expect(errors).toEqual([]);
    } finally {
      await server.close();
      await session.close();
      await browser.close();
    }
  },
  60000,
);

it("hands the page back before an earlier step is shown, and says when the Agent stands still", async () => {
  const browser = await chromium.launch({
    ...(process.env.SCIRETRIEVER_BROWSER_EXECUTABLE
      ? { executablePath: process.env.SCIRETRIEVER_BROWSER_EXECUTABLE }
      : {}),
    headless: true,
  });
  const { session } = createSyntheticScreencastSession();
  await session.refresh();
  const server = await startWorkbenchHttp({
    access: workbenchTestAccess,
    session,
    assets: await nextAssets(),
  });
  try {
    const page = await browser.newPage({
      viewport: { width: 1400, height: 1000 },
    });
    page.setDefaultTimeout(20_000);
    await loginWorkbenchPage(page, server.origin);
    await serveTasks(page, watchedScene(session.view().article_id!));
    await page.goto(
      `${server.origin}/?view=task&task=${uuid(RUNNING)}&paper=target-2`,
    );
    const picture = page.getByRole("img", { name: "浏览器页面实时画面" }),
      note = page.locator(".browser-control-note"),
      control = () => session.view().control.controller_id;
    const take = async () => {
      await expect.poll(() => painted(page)).toBeGreaterThan(0);
      await picture.click({ position: { x: 30, y: 30 } });
      await expect.poll(() => note.textContent()).toContain("人工操作中");
    };
    const step = page.locator("button.process-row").first(),
      live = page.getByRole("button", { name: "回到实时画面" });

    // An earlier step, by a press and by key: the Agent goes on at once.
    for (const leave of [
      () => step.click(),
      async () => {
        await page.locator('.paper-list [aria-current="true"]').focus();
        await page.keyboard.press("ArrowLeft");
      },
    ]) {
      await take();
      await leave();
      await live.waitFor();
      expect(control()).toBeNull();
      expect(session.view().state).toBe("watching");
      await live.click();
      await expect.poll(() => note.textContent()).toContain("实时画面");
    }

    // Paused on purpose it stays so, says so, and can go on from here.
    await take();
    await page.getByRole("button", { name: "更多操作" }).click();
    await page.getByRole("button", { name: "暂停会话" }).click();
    await expect.poll(() => note.textContent()).toContain("会话已暂停");
    expect(await note.textContent()).not.toContain("秒后继续");
    await step.click();
    await live.click();
    await expect.poll(() => control()).toBeNull();
    expect(session.view().state).toBe("paused");
    await expect.poll(() => note.textContent()).toContain("Agent 已暂停");
    await note.getByRole("button", { name: "继续" }).click();
    await expect.poll(() => session.view().state).toBe("watching");
    await expect.poll(() => note.textContent()).toContain("实时画面");
    expect(control()).toBeNull();
  } finally {
    await server.close();
    await session.close();
    await browser.close();
  }
}, 60_000);

it("hands the page back by whichever way the live picture is left: folded, another paper, another task, its own row, Esc, 放大", async () => {
  const browser = await chromium.launch({
    ...(process.env.SCIRETRIEVER_BROWSER_EXECUTABLE
      ? { executablePath: process.env.SCIRETRIEVER_BROWSER_EXECUTABLE }
      : {}),
    headless: true,
  });
  const { session } = createSyntheticScreencastSession();
  await session.refresh();
  const server = await startWorkbenchHttp({
    access: workbenchTestAccess,
    session,
    assets: await nextAssets(),
  });
  try {
    const page = await browser.newPage({
      viewport: { width: 1400, height: 1000 },
    });
    page.setDefaultTimeout(20_000);
    await loginWorkbenchPage(page, server.origin);
    await serveTasks(page, watchedScene(session.view().article_id!));
    const picture = page.getByRole("img", { name: "浏览器页面实时画面" }),
      row = page.locator(`[data-outcome="${uuid(RUNNING)}"]`),
      at = (name: string) => new URL(page.url()).searchParams.get(name);
    const ways: [string, () => Promise<void>, () => boolean][] = [
      [
        "folded",
        () => page.locator('[data-paper="target-2"]').click(),
        () => at("task") !== null && at("paper") === null,
      ],
      [
        "another paper",
        () => page.locator('[data-paper="target-1"]').click(),
        () => at("paper") === "target-1",
      ],
      [
        "another task",
        () =>
          page
            .locator(".ui-outcome:not([data-current])")
            .getByRole("link")
            .first()
            .click(),
        () => ![null, uuid(RUNNING)].includes(at("task")),
      ],
      [
        "its own row",
        () => row.locator(".ui-outcome-name").click(),
        () => at("task") === null,
      ],
      [
        "Esc",
        async () => {
          // On the picture itself the key is the web page's.
          await page.locator('[data-paper="target-2"]').focus();
          await page.keyboard.press("Escape");
        },
        () => at("task") === null,
      ],
      [
        "放大",
        () => page.getByRole("button", { name: "放大" }).click(),
        () => at("wide") === "1",
      ],
    ];
    for (const [name, leave, left] of ways) {
      await page.goto(
        `${server.origin}/?view=task&task=${uuid(RUNNING)}&paper=target-2`,
      );
      await expect.poll(() => painted(page)).toBeGreaterThan(0);
      await picture.click({ position: { x: 30, y: 30 } });
      await expect
        .poll(() => page.locator(".browser-control-note").textContent())
        .toContain("人工操作中");
      expect(session.view().control.controller_id, name).not.toBeNull();
      await leave();
      await expect.poll(left, { message: name }).toBe(true);
      // Given back before it left, not by the ten seconds of standing still.
      expect(session.view().control.controller_id, name).toBeNull();
      expect(session.view().state, name).toBe("watching");
    }
  } finally {
    await server.close();
    await session.close();
    await browser.close();
  }
}, 90_000);
