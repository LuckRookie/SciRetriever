import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { serveTasks, task, uuid, type TaskScene } from "./task-page-fixture.js";
import { manuscriptPath, withWriting } from "./writing-page-fixture.js";

it("counts only running tasks beside “任务” and in the title, with no “活动” panel; those not running are listed all the same (page specs “任务”)", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    const waiting = (n: number) =>
      task(n, { status: "queued", title: `Waiting paper ${n}` });
    // Three saved and never started: queued, nothing running.
    const scene: TaskScene = {
      current: [1, 2, 3].map(waiting),
      jobs: Object.fromEntries(
        [1, 2, 3].map((n) => [uuid(n), { start_requested: false }]),
      ),
    };
    await serveTasks(page, scene);
    await page.goto(`${w.origin}/?view=task`);
    const navigation = page.getByRole("complementary", { name: "主导航" });
    const tasks = navigation.getByRole("button", { name: /^任务/u });
    const listed = page.locator("[data-outcome]");
    await expect.poll(() => listed.count()).toBe(3);
    // Wait a refresh past the first answer, so the numbers had their chance.
    await page.waitForResponse(
      (r) => new URL(r.url()).searchParams.get("status_group") === "active",
    );
    expect(await tasks.textContent()).toBe("任务");
    const count = page.locator(".ui-page-header .ui-page-count");
    expect(await count.count()).toBe(0);
    expect(await page.getByRole("button", { name: /^活动/u }).count()).toBe(0);
    // Nobody asked them to start: 未启动, each with its row.
    expect(await listed.getByText("未启动", { exact: true }).count()).toBe(3);
    // One starts, one is asked to start and waits its turn, one stays.
    scene.current = [
      task(1, { status: "running", title: "Waiting paper 1" }),
      waiting(2),
      waiting(3),
    ];
    scene.jobs = { [uuid(3)]: { start_requested: false } };
    // While a task runs, the number sits after the turning ring beside 任务,
    // and pressing it opens “进行中” (page specs “侧栏”).
    await expect
      .poll(
        () => navigation.locator(".navigation-task-count").allTextContents(),
        { timeout: 20_000 },
      )
      .toEqual(["1 进行中"]);
    expect(
      await navigation
        .getByRole("button", { name: "1 进行中，展开进行中", exact: true })
        .count(),
    ).toBe(1);
    expect(
      await navigation.locator(".navigation-task-count .progress-ring").count(),
    ).toBe(1);
    expect(await tasks.textContent()).toBe("任务");
    await expect
      .poll(() => count.textContent(), { timeout: 20_000 })
      .toBe("1 个进行中");
    // One alone in the queue is a row like the others.
    await listed
      .getByText("排队中", { exact: true })
      .waitFor({ timeout: 20_000 });
    expect(await listed.getByText("未启动", { exact: true }).count()).toBe(1);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);

it("keeps “进行中” folded to its chip above the reader's balls while a task runs: the balls stay pressable, nothing overlaps, and the chip opens and Esc folds it (Owner 2026-12-07)", async () => {
  const w = await nextWorkspace({ ready: "body" });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    await serveTasks(page, {
      current: [task(1, { status: "running", title: "At work" })],
    });
    await page.goto(
      `${w.origin}/?literature=${w.env.parseRequest.literature_id}&reader=pdf`,
    );
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    // The running task shows only as the chip, right above the balls.
    const chip = page.locator(".reader-progress-slot .progress-chip");
    await expect
      .poll(() => chip.textContent(), { timeout: 20_000 })
      .toBe("进行中 1");
    expect(await page.getByRole("region", { name: "进行中" }).count()).toBe(0);
    const read = page.locator(
      '.reader-ball-row[data-ball="read"] .reader-ball',
    );
    // The balls have popped in (design core “浮动物件 · 进场”).
    await read.evaluate((ball) =>
      Promise.all(
        ball
          .closest(".ball-wrap")!
          .getAnimations()
          .map((a) => a.finished),
      ),
    );
    const [c, b, r] = await Promise.all([
      chip.boundingBox(),
      read.boundingBox(),
      page.locator(".reader-ball-rows").boundingBox(),
    ]);
    // Right edges aligned, 12 px apart, the chip clear of the balls and of
    // their 并排 tags.
    expect(Math.abs(c!.x + c!.width - (b!.x + b!.width))).toBeLessThanOrEqual(
      1,
    );
    expect(Math.abs(r!.y - (c!.y + c!.height) - 12)).toBeLessThanOrEqual(1);
    expect(c!.y + c!.height).toBeLessThanOrEqual(r!.y);
    // The ball takes the press: nothing lies over it.
    await read.click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("reader"))
      .toBe("doc");
    // Pressed, the chip opens “进行中”; Esc folds it back to the chip.
    await chip.click();
    const area = page.getByRole("region", { name: "进行中" });
    await area.waitFor();
    await page.keyboard.press("Escape");
    await area.waitFor({ state: "detached" });
    await chip.waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

it("keeps “进行中” folded to its chip on a manuscript page too (plan 33, block 05)", async () => {
  const w = await nextWorkspace();
  try {
    await withWriting(w, async ({ page, service }) => {
      const item = service.add("At work", { "main.tex": "First line.\n" });
      await serveTasks(page, {
        current: [task(1, { status: "running", title: "At work" })],
      });
      await page.goto(manuscriptPath(w, item.id));
      const chip = page.locator(".progress-chip");
      await expect
        .poll(() => chip.textContent(), { timeout: 20_000 })
        .toBe("进行中 1");
      const area = page.getByRole("region", { name: "进行中" });
      expect(await area.count()).toBe(0);
      await chip.click();
      await area.waitFor();
    });
  } finally {
    await w.close();
  }
}, 60000);
