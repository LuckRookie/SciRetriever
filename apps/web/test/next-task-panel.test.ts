import { chromium } from "playwright";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import {
  drawFrames,
  type pdfSources,
  serveTasks,
  uuid,
  type TaskScene,
} from "./task-page-fixture.js";
import {
  EXPIRED,
  FULL_TEXT,
  MANY,
  PDF,
  taskScene,
} from "./task-page-scenes.js";

/** The task over one paper, got by the Agent, its steps still kept. */
const oneByAgent = (): TaskScene => {
  const scene = taskScene(false, []),
    { [uuid(EXPIRED)]: one, [uuid(PDF)]: six } = scene.details!;
  return {
    ...scene,
    details: {
      ...scene.details,
      [uuid(EXPIRED)]: {
        ...one!,
        processes: { "target-43": six!.processes!["target-2"]! },
      },
    },
  };
};

/** Page specs “任务详情”: a task beside the list (Owner 2026-12-29). */
async function tasksPage(
  scene: TaskScene,
  address = "",
  { width, height } = { width: 1440, height: 900 },
) {
  const w = await nextWorkspace();
  const { page } = w;
  await page.setViewportSize({ width, height });
  const served = await serveTasks(page, scene);
  await page.goto(`${w.origin}/?view=task${address}`);
  const row = (n: number) => page.locator(`[data-outcome="${uuid(n)}"]`);
  return {
    ...w,
    ...served,
    row,
    panel: page.getByRole("region", { name: "任务详情" }),
    sources: page.getByRole("region", { name: "按来源" }),
    at: (name: string) => new URL(page.url()).searchParams.get(name),
    top: (n: number) =>
      row(n).evaluate((node) => node.getBoundingClientRect().top),
    focused: (n: number) =>
      row(n)
        .getByRole("link")
        .evaluate((a) => a.matches(":focus")),
  };
}

it("opens a task beside the list, which stays where it was and in use, and closes it by the row, ×, Esc and the browser's back", async () => {
  const w = await tasksPage(taskScene(true, []));
  try {
    const { page, panel, row, at } = w;
    await row(FULL_TEXT).waitFor();
    // Pressed anywhere on it, not on its name alone.
    const press = (n: number) =>
      row(n)
        .locator(".ui-outcome-result")
        .click({ position: { x: 4, y: 8 } });
    await row(FULL_TEXT).scrollIntoViewIfNeeded();
    const before = await w.top(FULL_TEXT);
    await press(FULL_TEXT);
    await panel.locator(".step-table").waitFor();
    expect(at("task")).toBe(uuid(FULL_TEXT));
    expect(await row(FULL_TEXT).getAttribute("data-current")).toBe("true");
    expect(Math.abs((await w.top(FULL_TEXT)) - before)).toBeLessThan(2);
    // Side by side: neither covers the other.
    const [list, beside] = await Promise.all([
      row(FULL_TEXT).boundingBox(),
      panel.boundingBox(),
    ]);
    expect(list!.x + list!.width).toBeLessThanOrEqual(beside!.x);
    expect(list!.width).toBeGreaterThan(400);

    // Another row changes it, its own row closes it.
    await press(MANY);
    await w.sources.waitFor();
    expect(await page.locator(".ui-outcome[data-current]").count()).toBe(1);
    await press(MANY);
    await panel.waitFor({ state: "detached" });
    expect(await w.focused(MANY)).toBe(true);

    // By keys: Enter opens, ↑ ↓ go to the next row and its task, Esc closes.
    await page.keyboard.press("Enter");
    await panel.waitFor();
    await page.keyboard.press("ArrowUp");
    await expect.poll(() => at("task")).not.toBe(uuid(MANY));
    const next = at("task");
    await page.keyboard.press("ArrowDown");
    await expect.poll(() => at("task")).toBe(uuid(MANY));
    expect(next).not.toBeNull();
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "detached" });
    expect(await w.focused(MANY)).toBe(true);

    // The address has it: back, forward and reload.
    await page.goBack();
    await panel.waitFor();
    expect(at("task")).toBe(uuid(MANY));
    await page.reload();
    await w.sources.waitFor();
    await page.getByRole("button", { name: "关闭任务详情" }).click();
    await panel.waitFor({ state: "detached" });
    expect(await page.getByRole("searchbox").isVisible()).toBe(true);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90_000);

it("says at once which way brought in how many PDFs, the same as the papers under it, and lists those of one way", async () => {
  const w = await tasksPage(taskScene(false, []));
  try {
    const { panel, sources, at } = w;
    await w.row(PDF).getByRole("link").click();
    await sources.waitFor();
    // In sight without a scroll.
    const box = (await sources.boundingBox())!;
    expect(box.y + box.height).toBeLessThan(900);
    expect(await sources.locator("tbody tr").allTextContents()).toEqual([
      "Sci-Hub 公开网站2 篇41",
      "直链1 篇6",
      "Agent 操作网页1 篇2",
      "Wiley API1 篇1",
      "Unpaywall 通用 API0 篇4",
    ]);
    const papers = panel.locator("[data-paper]");
    await expect.poll(() => papers.count()).toBe(6);
    // Nothing is unfolded until it is asked for.
    expect(await panel.locator(".paper-open").count()).toBe(0);
    await expect
      .poll(() => panel.locator(".task-lines").textContent())
      .toBe("每篇用时平均 20 秒，最长 1 分 18 秒模型用量2.8 万输入、920 输出");
    const way = sources.getByRole("button", { name: "Sci-Hub" });
    await way.click();
    await expect.poll(() => papers.count()).toBe(2);
    expect(at("papers")).toBe("via:sci-hub");
    for (const text of await papers.allTextContents())
      expect(text).toContain("已获取 · Sci-Hub");
    await way.click();
    await expect.poll(() => papers.count()).toBe(6);

    // 300 papers: the ways that gave nothing are folded, a reason to act on
    // has its name, and the unsuccessful are counted by why.
    await w.row(MANY).getByRole("link").click();
    await sources.getByText("无全文权限").waitFor();
    const rows = sources.locator("tbody tr:not([data-note])");
    const got = (await rows.allTextContents()).map((text) =>
      Number(/(\d+) 篇/u.exec(text)?.[1]),
    );
    expect(got).toEqual([...got].sort((a, b) => b - a));
    expect(got.reduce((sum, n) => sum + n, 0)).toBe(288);
    const shown = got.length;
    await sources.getByRole("button", { name: /个来源尝试后未获取$/u }).click();
    expect(await rows.count()).toBeGreaterThan(shown);
    await panel.getByText("各来源都没有这篇的 PDF 12 篇").waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90_000);

it("unfolds a paper in place, the picture of the step chosen over its steps, and folds it again", async () => {
  const browser = await chromium.launch({ headless: true });
  const w = await tasksPage(
    taskScene(false, await drawFrames(browser)),
    `&task=${uuid(PDF)}`,
  );
  try {
    const { page, panel, at } = w;
    const second = panel.locator('[data-paper="target-2"]'),
      third = panel.locator('[data-paper="target-3"]');
    const top = (one: typeof second) =>
      one.evaluate((node) => node.getBoundingClientRect().top);
    await second.click();
    const picture = panel.locator(".step-picture img");
    await picture.waitFor();
    const current = panel.locator('.process-row[aria-current="step"]');
    expect(await current.textContent()).toContain("点击“Open PDF”");
    // Another step: its own picture, or that it kept none.
    await panel.getByRole("button", { name: /开始下载/u }).click();
    await panel.getByText("这一步没有截图").waitFor();
    await page.keyboard.press("ArrowLeft");
    await picture.waitFor();
    expect(at("step")).not.toBeNull();
    // The steps go by under the picture.
    await panel
      .getByRole("button", { name: /PDF 已保存/u })
      .scrollIntoViewIfNeeded();
    const steady = await panel.locator(".task-picture").boundingBox();
    expect(steady!.y).toBeGreaterThanOrEqual(47);
    // The next paper stays under the pointer while the one before folds.
    await third.scrollIntoViewIfNeeded();
    const before = await top(third);
    await third.click();
    await expect.poll(() => third.getAttribute("aria-expanded")).toBe("true");
    expect(await second.getAttribute("aria-expanded")).toBe("false");
    expect(at("step")).toBeNull();
    const area = await panel.evaluate((node) => node.scrollTop);
    if (area > 0) expect(Math.abs((await top(third)) - before)).toBeLessThan(2);
    await third.click();
    await expect.poll(() => panel.locator(".paper-open").count()).toBe(0);
    expect(at("paper")).toBeNull();
    // Unfolded and folded, the panel is still the task's.
    expect(at("task")).toBe(uuid(PDF));
    expect(w.errors).toEqual([]);
  } finally {
    await browser.close();
    await w.close();
  }
}, 90_000);

it("lies over the list where there is no room for both, with a way back, and keeps the width it was dragged to", async () => {
  const w = await tasksPage(taskScene(false, []), "", {
    width: 390,
    height: 844,
  });
  try {
    const { page, panel, row, at } = w;
    await row(PDF).getByRole("link").click();
    await panel.waitFor();
    expect((await panel.boundingBox())!.width).toBe(390);
    expect(
      await page.locator(".task-page").getAttribute("inert"),
    ).not.toBeNull();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(390);
    // Nothing larger to go to on a phone: the wide address shows the same.
    await page.goto(
      `${w.origin}/?view=task&task=${uuid(PDF)}&paper=target-2&wide=1`,
    );
    await panel.locator(".step-picture").waitFor();
    expect(await page.getByRole("button", { name: "放大" }).count()).toBe(0);
    await panel.getByRole("button", { name: "任务", exact: true }).click();
    await panel.waitFor({ state: "detached" });
    expect(at("task")).toBeNull();
    expect(await w.focused(PDF)).toBe(true);

    await page.setViewportSize({ width: 1440, height: 900 });
    await row(PDF).getByRole("link").click();
    const edge = page.getByRole("separator", { name: "调整任务详情宽度" });
    const width = async () => Math.round((await panel.boundingBox())!.width);
    const first = await width();
    await edge.press("ArrowLeft");
    await expect.poll(width).toBe(first + 16);
    await page.reload();
    await expect.poll(width).toBe(first + 16);
    await edge.dblclick();
    await expect.poll(width).toBe(first);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90_000);

it("walks the steps of a one-paper task by ← → right after it was opened from its row", async () => {
  const w = await tasksPage(oneByAgent(), "");
  try {
    const { page, panel, row, at } = w;
    await row(EXPIRED).getByRole("link").click();
    await panel.getByText("点过程中的任一步，或用 ← → 逐步回看").waitFor();
    // The focus is still the row's.
    expect(await w.focused(EXPIRED)).toBe(true);
    const current = panel.locator('.process-row[aria-current="step"]');
    const shown = await current.textContent();
    await page.keyboard.press("ArrowLeft");
    await expect.poll(() => at("step")).not.toBeNull();
    expect(await current.textContent()).not.toBe(shown);
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => current.textContent()).toBe(shown);
    expect(at("task")).toBe(uuid(EXPIRED));
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60_000);

it("keeps what was unfolded in the list, and so its place, through 放大 and back", async () => {
  const w = await tasksPage(taskScene(true, []));
  try {
    const { page, panel, row } = w;
    const queue = page.getByRole("button", { name: /排队中的任务$/u }),
      searches = page.getByRole("button", { name: /^(展开|收起)：主题发现/u }),
      unread = page.getByRole("button", { name: /^(查看|收起)：2 篇未解析/u });
    const folds = [queue, searches, unread];
    for (const fold of folds) await fold.click();
    await row(PDF).getByRole("link").click();
    await panel.locator('[data-paper="target-2"]').click();
    const top = await w.top(PDF);
    await panel.getByRole("button", { name: "放大" }).click();
    await page.locator(".task-page-detail").waitFor();
    await page.keyboard.press("Escape");
    await row(PDF).waitFor();
    for (const fold of folds)
      expect(await fold.getAttribute("aria-expanded")).toBe("true");
    expect(Math.abs((await w.top(PDF)) - top)).toBeLessThan(2);
    // Folded again by hand it stays so.
    await queue.click();
    await panel.getByRole("button", { name: "放大" }).click();
    await page.locator(".task-page-detail").waitFor();
    await page.goBack();
    await row(PDF).waitFor();
    expect(await queue.getAttribute("aria-expanded")).toBe("false");
    expect(await searches.getAttribute("aria-expanded")).toBe("true");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60_000);

it("says of the papers without a recorded source only what is known: obtained, or nothing", async () => {
  const scene = taskScene(false, []),
    id = uuid(PDF),
    detail = scene.details![id]!,
    results = detail.detail!.source_results as ReturnType<typeof pdfSources>;
  // The service stopped in the middle of a seventh: tried, and no result.
  const pdf = { ...results.pdf, documents: 7, unknown: 1 };
  pdf.sources = pdf.sources.map((one) => ({
    ...one,
    attempt_rate: {
      numerator: one.attempted,
      denominator: 7,
      ratio: one.attempted / 7,
    },
  }));
  const with_ = (obtained: number): TaskScene => ({
    ...scene,
    past: scene.past!.map((task) =>
      task.job_id === id && task.result.type === "pdf"
        ? { ...task, result: { ...task.result, obtained, failed: 1 } }
        : task,
    ),
    details: {
      ...scene.details,
      [id]: {
        ...detail,
        // How long the second was worked on is not known.
        papers: detail.papers!.map((one, n) =>
          n === 1 ? { ...one, elapsed_ms: null } : one,
        ),
        detail: { source_results: { ...results, pdf } },
      },
    },
  });
  for (const [obtained, note] of [
    [5, null],
    [6, "另有 1 篇已获取，未记录来源"],
  ] as const) {
    const w = await tasksPage(with_(obtained), `&task=${id}`);
    try {
      await w.sources.waitFor();
      const notes = w.sources.locator(".process-note");
      expect(await notes.allTextContents()).toEqual(note ? [note] : []);
      const times = w.panel.locator("[data-paper]");
      await expect.poll(() => times.count()).toBe(6);
      expect(await times.nth(0).locator("small").count()).toBe(1);
      expect(await times.nth(1).locator("small").count()).toBe(0);
      expect(w.errors).toEqual([]);
    } finally {
      await w.close();
    }
  }
}, 60_000);
