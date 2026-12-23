import { expect, it } from "vitest";
import type { Locator, Page } from "playwright";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";

/** Plan 25 block 27: the sidebar, the task page's tabs and the menus' order. */

/** A sidebar entry's own name, without the count after it. */
const entryNames = (scope: Locator, selector: string) =>
  scope
    .locator(selector)
    .evaluateAll((items) =>
      items.map((item) =>
        (
          item.querySelector(".ui-button-label")?.firstChild?.textContent ?? ""
        ).trim(),
      ),
    );
/** 最近读过, the library (the folder tree's root) and the pages below. */
const topLevel =
  ".folder-recent, .folder-root > .folder-open, .navigation-footer > .ui-button";

/** The open menu's items, with each group title in brackets. */
async function menuContent(page: Page) {
  const menu = page.getByRole("menu");
  await menu.waitFor();
  return menu
    .locator(".ui-menu-heading, .ui-menu-item")
    .evaluateAll((items) =>
      items.map((item) =>
        item.classList.contains("ui-menu-heading")
          ? `[${(item.textContent ?? "").trim()}]`
          : (item.querySelector('[slot="label"]')?.textContent ?? "").trim(),
      ),
    );
}
async function closeMenu(page: Page) {
  await page.keyboard.press("Escape");
  await page.locator(".ui-menu").waitFor({ state: "detached" });
}

it("keeps the library and its folders above and the other pages fixed below, with “加工” one entrance whose pages are its tabs, the same in the drawer (page specs “整体信息架构”)", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    const nav = page.getByRole("complementary", { name: "主导航" });
    expect(await entryNames(nav, topLevel)).toEqual([
      "最近读过",
      "文献库",
      "添加文献",
      "任务",
      "加工",
      "设置",
    ]);
    // No group titles: the library is the folders' root, with no “文件夹”
    // row of its own (page specs “侧栏”); the entries that moved are gone.
    expect(
      await nav.locator(".navigation-group-name").allTextContents(),
    ).toEqual([]);
    // Neither the open papers nor the intake batches hang in the sidebar.
    expect(await nav.getByRole("group", { name: "正在读" }).count()).toBe(0);
    expect(await nav.getByRole("group", { name: "最近入库" }).count()).toBe(0);
    // The library scrolls; the other pages are outside the scrolling part.
    expect(
      await nav.locator(".navigation-content .navigation-footer").count(),
    ).toBe(0);
    for (const name of ["最近入库", "需处理", "浏览器", "资料", "运行"])
      expect(
        await nav.getByRole("button", { name, exact: true }).count(),
        name,
      ).toBe(0);
    // 添加文献 is in the sidebar, not in the library's header.
    expect(
      await page
        .locator(".ui-page-header")
        .getByRole("button", { name: "添加文献" })
        .count(),
    ).toBe(0);
    // “加工” is one entrance: 算子 opens, and the two pages are its tabs.
    const entrance = nav.getByRole("button", { name: "加工", exact: true });
    expect(await nav.getByRole("button", { name: "算子" }).count()).toBe(0);
    await entrance.click();
    await page.getByRole("heading", { level: 1, name: "加工" }).waitFor();
    const tabs = page.getByRole("tablist", { name: "加工视图" });
    expect(await tabs.getByRole("tab").allTextContents()).toEqual([
      "算子",
      "快照",
    ]);
    expect(new URL(page.url()).searchParams.get("view")).toBe("ext");
    expect(await entrance.getAttribute("aria-current")).toBe("page");
    // Each tab is its own address; the entrance stays current on both.
    const view = () => new URL(page.url()).searchParams.get("view");
    const snapshots = tabs.getByRole("tab", { name: "快照", exact: true });
    await snapshots.click();
    await expect.poll(view).toBe("snapshots");
    expect(await snapshots.getAttribute("aria-selected")).toBe("true");
    expect(await entrance.getAttribute("aria-current")).toBe("page");
    await page.goBack();
    await expect.poll(view).toBe("ext");
    // The reader's drawer and the narrow drawer hold the same sidebar.
    await page.goto(`${w.origin}/?literature=${missingId}&reader=pdf`);
    await page.getByRole("button", { name: "打开导航", exact: true }).click();
    const readerDrawer = page.getByRole("dialog", { name: "导航" });
    await readerDrawer.waitFor();
    expect(await entryNames(readerDrawer, topLevel)).toEqual([
      "最近读过",
      "文献库",
      "添加文献",
      "任务",
      "加工",
      "设置",
    ]);
    await page.keyboard.press("Escape");
    await readerDrawer.waitFor({ state: "detached" });
    await page.goto(`${w.origin}/?view=task`);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "打开导航", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "导航" });
    await drawer.waitFor();
    expect(await entryNames(drawer, topLevel)).toEqual([
      "最近读过",
      "文献库",
      "添加文献",
      "任务",
      "加工",
      "设置",
    ]);
    expect(
      await drawer
        .getByRole("button", { name: /^任务/u })
        .getAttribute("aria-current"),
    ).toBe("page");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

it("keeps 标签词表 with the library: in its menu, at the foot of the filters and of a paper's tags; the old address opens it and the sidebar stays on 文献库 (page specs “词表”)", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    const nav = page.getByRole("complementary", { name: "主导航" });
    const library = nav.locator(".folder-root > .folder-open");
    const title = page.getByRole("heading", { level: 1, name: "标签词表" });
    const onVocabulary = async () => {
      await title.waitFor();
      expect(new URL(page.url()).searchParams.get("view")).toBe("tags");
      expect(await library.getAttribute("aria-current")).toBe("page");
      expect(await page.locator(".workspace-tab").innerText()).toBe("文献库");
      await page.getByRole("button", { name: "返回文献库" }).click();
      await page.locator(".paper-row").first().waitFor();
    };
    // Reached and used by keyboard, as every menu is.
    await nav
      .getByRole("button", { name: "文件夹操作：文献库", exact: true })
      .focus();
    await page.keyboard.press("Enter");
    expect(await menuContent(page)).toEqual(["标签词表", "导出分组"]);
    await page.keyboard.press("Enter");
    await onVocabulary();
    await page.getByRole("button", { name: /^筛选/u }).first().click();
    await page
      .getByRole("form", { name: "筛选条件" })
      .getByRole("button", { name: "标签词表", exact: true })
      .click();
    await onVocabulary();
    await page.goto(`${w.origin}/?view=tags`);
    await onVocabulary();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);

it("keeps 全部任务, 解析待补 and 疑似重复 as the task page's tabs, and 浏览器, Agent 会话 and 来源统计 as pages in its “⋯” with a way back; old addresses open them all", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    const nav = page.getByRole("complementary", { name: "主导航" });
    const tasks = nav.getByRole("button", { name: /^任务/u });
    await tasks.click();
    const tablist = page.getByRole("tablist", { name: "任务视图" });
    // The task page loads on first visit.
    await tablist.waitFor();
    expect(await tablist.getByRole("tab").allTextContents()).toEqual([
      "全部任务",
      "解析待补",
      "疑似重复",
    ]);
    // Underlined tabs, not a segmented control (design core “组件外观”).
    expect(
      await page.locator(".ui-tabs").filter({ has: tablist }).count(),
    ).toBe(1);
    expect(
      await page
        .getByRole("group", { name: "任务状态" })
        .getByRole("button")
        .allTextContents(),
    ).toEqual(["全部", "进行中", "有问题", "已结束"]);
    const selected = () =>
      tablist.getByRole("tab", { selected: true }).textContent();
    const view = () => new URL(page.url()).searchParams.get("view");
    const heading = () =>
      page.getByRole("heading", { level: 1 }).allTextContents();
    await page.goto(`${w.origin}/?view=archive`);
    await expect.poll(selected).toBe("解析待补");
    expect(await heading()).toEqual(["任务"]);
    expect(await tasks.getAttribute("aria-current")).toBe("page");
    const more = page.getByRole("button", { name: "更多页面", exact: true });
    for (const [item, id, name] of [
      ["浏览器", "web", "浏览器"],
      ["全部 Agent 会话", "agent", "Agent 会话"],
      ["来源统计", "stats", "来源统计"],
    ] as const) {
      await page.goto(`${w.origin}/?view=${id}`);
      await expect.poll(heading).toEqual([name]);
      expect(await tasks.getAttribute("aria-current")).toBe("page");
      expect(await tablist.count()).toBe(0);
      await page.getByRole("button", { name: "返回任务", exact: true }).click();
      await expect.poll(selected).toBe("全部任务");
      await more.click();
      expect(await menuContent(page)).toEqual([
        "浏览器",
        "全部 Agent 会话",
        "来源统计",
      ]);
      await page.getByRole("menuitem", { name: item, exact: true }).click();
      await expect.poll(view).toBe(id);
      await expect.poll(heading).toEqual([name]);
    }
    await page.goBack();
    await expect.poll(view).toBe("task");
    await tablist.getByRole("tab", { name: "解析待补" }).click();
    await expect.poll(view).toBe("archive");
    await page.goBack();
    await expect.poll(selected).toBe("全部任务");
    // “全部 Agent 会话” lists the ended ones too.
    await more.click();
    await page.getByRole("menuitem", { name: "全部 Agent 会话" }).click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("agentStatus"))
      .toBe("all");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);

/** The shell's list of active tasks answers with this many running ones. */
const runningTasks = (page: Page, running: () => number) =>
  page.route("**/api/tasks?*", (route) =>
    new URL(route.request().url()).searchParams.get("status_group") === "active"
      ? route.fulfill({
          json: {
            tasks: Array.from({ length: running() }, (_, n) => ({
              job_id: `00000000-0000-4000-8000-00000000001${n}`,
              status: "running",
              selector: {
                goal: "pdf",
                selector: { kind: "literatures", literature_ids: [missingId] },
              },
              created_at: "2026-11-19T00:00:00.000Z",
            })),
            next_cursor: null,
          },
        })
      : route.continue(),
  );

it("writes “n 进行中 · m 解析待补” beside 任务, leaving out a zero", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    let running = 1,
      issues = 12;
    await runningTasks(page, () => running);
    // Only the sidebar's count is answered here; the tab's list is left alone.
    await page.route("**/api/v1/query/archive*", async (route) => {
      const body = route.request().postDataJSON() as {
        request?: { operation?: string };
      };
      if (body.request?.operation !== "issue-count") return route.continue();
      await route.fulfill({
        json: { protocol_version: 1, result: { total_count: issues } },
      });
    });
    await page.reload();
    const navigation = page.getByRole("complementary", { name: "主导航" });
    // While a task runs, the count sits after the turning ring, in the
    // button that opens “进行中” (page specs “侧栏”).
    const tasks = {
      textContent: async () =>
        `${await navigation
          .getByRole("button", { name: /^任务/u })
          .textContent()}${(await navigation.locator(".navigation-task-count").count()) ? await navigation.locator(".navigation-task-count").textContent() : ""}`,
    };
    await expect
      .poll(() => tasks.textContent(), { timeout: 20_000 })
      .toBe("任务1 进行中 · 12 解析待补");
    // The ring turns only for running work, and the count is the tasks'.
    expect(
      await navigation.locator(".navigation-task .progress-ring").count(),
    ).toBe(1);
    running = 0;
    await expect
      .poll(() => tasks.textContent(), { timeout: 20_000 })
      .toBe("任务12 解析待补");
    issues = 0;
    await page.reload();
    await page
      .waitForResponse((r) => r.url().includes("/api/v1/query/archive"))
      .catch(() => undefined);
    await expect
      .poll(() => tasks.textContent(), { timeout: 20_000 })
      .toBe("任务");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);

it("opens “进行中” from the ring beside 任务 on the task page, where it is folded, until the pointer has left it (page specs “进行中 → 位置与开合”)", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    await runningTasks(page, () => 1);
    await page.goto(`${w.origin}/?view=task`);
    const ring = page.locator(".navigation-task-count");
    await ring.waitFor({ timeout: 20_000 });
    const area = page.getByRole("region", { name: "进行中" });
    // The task page lists the same work: folded to its chip.
    await page.locator(".progress-chip").waitFor();
    expect(await area.count()).toBe(0);
    // Pressed, the ring opens it, as pressing the chip does; it stays.
    await ring.click();
    await area.waitFor();
    await page.waitForTimeout(500);
    expect(await area.isVisible()).toBe(true);
    // The pointer in and out again: folded once more.
    await area.hover();
    await page.mouse.move(700, 120);
    await area.waitFor({ state: "detached" });
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);

it("makes the first usable of 获取 PDF and 解析全文 the selection bar's primary, none when both are 0, and ends every menu with “加工”", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    const bar = page.getByRole("region", { name: "文献选择" });
    const rows = page.locator(".paper-row");
    await expect.poll(() => rows.count()).toBe(2);
    const missing = page.locator(".paper-row", { hasText: "Unparsed source" });
    const parsed = page
      .locator(".paper-row")
      .filter({ hasNotText: "Unparsed source" });
    // A paper without a PDF: 获取 PDF acts on it and leads.
    await missing.getByRole("checkbox").focus();
    await page.keyboard.press("Space");
    const actions = () =>
      bar
        .locator(".ui-button:not(.selection-group)")
        .evaluateAll((items) =>
          items.map((item) => (item.textContent ?? "").trim()),
        );
    const primary = () =>
      bar
        .locator('.ui-button[data-variant="primary"]')
        .evaluateAll((items) =>
          items.map((item) => (item.textContent ?? "").trim()),
        );
    await bar.waitFor();
    expect((await actions()).filter((text) => text !== "取消选择")).toEqual([
      "获取 PDF 1",
      "解析全文 0",
      "放入文件夹…",
      "更多",
    ]);
    expect(await primary()).toEqual(["获取 PDF 1"]);
    // “更多”: 导出…, 移出文献库 (ADR 0067), 删除, then 扩展引用…, 核验文章身份
    // and the “加工” group.
    await bar.getByRole("button", { name: "更多", exact: true }).click();
    expect(await menuContent(page)).toEqual([
      "导出…",
      "移出文献库 1…",
      "删除 1 篇…",
      "扩展引用…",
      "核验文章身份",
      "[加工]",
      "运行算子 0",
      "生成快照",
    ]);
    await closeMenu(page);
    // A paper with its full text: nothing to fetch or archive, so no primary.
    await page.getByRole("button", { name: "取消选择", exact: true }).click();
    await bar.waitFor({ state: "detached" });
    await parsed.getByRole("checkbox").focus();
    await page.keyboard.press("Space");
    await bar.waitFor();
    expect(await bar.textContent()).toContain("获取 PDF 0");
    expect(await bar.textContent()).toContain("解析全文 0");
    expect(await primary()).toEqual([]);
    await page.getByRole("button", { name: "取消选择", exact: true }).click();
    await bar.waitFor({ state: "detached" });
    // The row's menu: what one does with any paper, then what makes or
    // uses its material.
    await missing.hover();
    await missing
      .getByRole("button", { name: "文献操作", exact: true })
      .click();
    expect(await menuContent(page)).toEqual([
      "打开阅读",
      "放入文件夹…",
      "导出…",
      "移出文献库…",
      "删除",
      "获取 PDF",
      // A paper without a PDF can take one by hand too (page specs “文献库”
      // 行菜单, 2-B8).
      "上传 PDF…",
      "解析全文",
      "扩展引用…",
      "运行算子…",
      "复制诊断信息",
    ]);
    await closeMenu(page);
    // “批量操作” ends the same way.
    await page.getByRole("button", { name: "批量操作", exact: true }).click();
    expect((await menuContent(page)).slice(-3)).toEqual([
      "[加工]",
      "运行算子…",
      "生成快照",
    ]);
    await closeMenu(page);
    // The reader's “⋯”: “加工” is the last group, before diagnostics and
    // the shortcuts.
    await page.goto(`${w.origin}/?literature=${missingId}&reader=pdf`);
    await page.getByRole("button", { name: "更多", exact: true }).click();
    expect((await menuContent(page)).slice(-5)).toEqual([
      "[加工]",
      "运行算子…",
      "加工结果",
      "复制诊断信息",
      "键盘快捷键",
    ]);
    await closeMenu(page);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
