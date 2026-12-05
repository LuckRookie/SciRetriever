import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page, Route } from "playwright";
import { expect, it } from "vitest";
import { FIXTURE_LITERATURE } from "../../server/src/workbench/synthetic-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";
import { nextWorkspace } from "./next-workspace-fixture.js";

/**
 * 共同视野 (page specs “整体信息架构”, “进行中” last bullet, “设置 → Agent
 * 与扩展”; product interface 4.6): the page hands the service what it
 * shows, an Agent's “给你看” waits in “进行中” until opened or dismissed,
 * and the setting turns the view off.
 */
const SHOTS = process.env.SCIRETRIEVER_SHARED_VIEW_SHOTS;
const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};
type View = Record<string, unknown> & {
  page: string;
  address: string;
  library: Record<string, unknown> | null;
  reading: Record<string, unknown> | null;
  settings: string | null;
};
/**
 * The service's shared-view routes as 4.6 gives them, stood in for until the
 * backend (task 22) lands. Remove once the service has them.
 */
async function standInSharedView(page: Page) {
  const state = {
    enabled: true,
    lastReadAt: null as string | null,
    views: [] as { view_id: string; view: View }[],
    closed: [] as string[],
    shows: [] as Record<string, unknown>[],
    resolved: [] as { show_id: string; action: string }[],
  };
  const body = (route: Route) =>
    route.request().postDataJSON() as Record<string, unknown>;
  await page.route(
    (url) => url.pathname.startsWith("/api/shared-view"),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      const post = route.request().method() === "POST";
      if (path === "/api/shared-view" && post) {
        if (state.enabled)
          state.views.push(body(route) as (typeof state.views)[number]);
        return route.fulfill({ json: { enabled: state.enabled } });
      }
      if (path === "/api/shared-view/close") {
        state.closed.push(String(body(route).view_id));
        return route.fulfill({ json: { closed: true } });
      }
      if (path === "/api/shared-view/settings") {
        if (post) state.enabled = body(route).enabled === true;
        return route.fulfill({
          json: {
            enabled: state.enabled,
            last_read_at: state.lastReadAt,
            last_read_by: state.lastReadAt ? "mcp:web-key" : null,
          },
        });
      }
      if (path === "/api/shared-view/shows")
        return route.fulfill({ json: { shows: state.shows } });
      if (path === "/api/shared-view/shows/resolve") {
        const { show_id, action } = body(route) as {
          show_id: string;
          action: string;
        };
        state.resolved.push({ show_id, action });
        const show = state.shows.find((s) => s.show_id === show_id);
        if (show) show.state = action;
        return route.fulfill({ json: { show_id, state: action } });
      }
      return route.fulfill({
        status: 404,
        json: { code: "endpoint-not-found" },
      });
    },
  );
  return state;
}
const last = (views: { view: View }[]) => views.at(-1)?.view ?? null;

it("hands the service the page's view: the library's chosen papers, the paper read and its place, the settings section; nothing once turned off", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    const service = await standInSharedView(page);
    await page.setViewportSize({ width: 1568, height: 900 });
    await page.reload();
    await page.locator(".paper-row").first().waitFor();
    // The library: the page, its address, nothing chosen yet.
    await expect.poll(() => last(service.views)?.page).toBe("lib");
    const first = service.views[0]!;
    expect(first.view_id).toMatch(/^[0-9a-f-]{36}$/u);
    expect(first.view.address).toMatch(/^\/(?:\?|$)/u);
    expect(first.view.address).not.toContain("client_id=");
    // Choosing a paper is sent within the half second.
    await page
      .locator(`.paper-row[data-literature-id="${missingId}"]`)
      .getByRole("checkbox")
      .check({ force: true });
    await expect
      .poll(
        () =>
          (last(service.views)?.library?.selection as { count: number })?.count,
      )
      .toBe(1);
    expect(
      (last(service.views)!.library!.selection as { literature_ids: string[] })
        .literature_ids,
    ).toEqual([missingId]);
    expect(last(service.views)!.reading).toBeNull();
    await page.keyboard.press("Escape");

    // The reader: the paper, its material and view, the reading line's place.
    await page
      .locator(
        `.paper-row[data-literature-id="${FIXTURE_LITERATURE.literature_id}"]`,
      )
      .locator(".paper-open")
      .dblclick();
    await page.locator(".reader-workspace").waitFor();
    await expect
      .poll(() => last(service.views)?.reading?.literature_id, {
        timeout: 15_000,
      })
      .toBe(FIXTURE_LITERATURE.literature_id);
    await expect
      .poll(() => last(service.views)?.reading?.anchor, { timeout: 15_000 })
      .toBeTruthy();
    const reading = last(service.views)!.reading!;
    expect(reading.material === "pdf" || reading.material === "document").toBe(
      true,
    );
    expect(last(service.views)!.library).toBeNull();
    // The same tab keeps its number through a reload.
    const id = first.view_id;
    await page.reload();
    await page.locator(".reader-workspace").waitFor();
    await expect.poll(() => service.views.at(-1)?.view_id).toBe(id);

    // Settings: the section's name only.
    await page.goto(`${w.origin}/?view=set`);
    await page.locator(".settings-content").waitFor();
    await page
      .getByRole("navigation", { name: "设置分区导航" })
      .getByRole("tab", { name: "Agent 与扩展", exact: true })
      .click();
    await expect.poll(() => last(service.views)?.settings).toBe("Agent 与扩展");
    expect(last(service.views)!.reading).toBeNull();
    // The switch: on by default, with its two lines.
    const block = page.locator(".settings-shared-view");
    const toggle = block.getByRole("switch", {
      name: "让 Agent 看到我正在看的内容",
    });
    expect(await toggle.isChecked()).toBe(true);
    expect(await block.locator("p").allTextContents()).toEqual([
      "Agent 能读到你此刻打开的页面、选中的文献、阅读的位置与选中的文字；只有这一刻，不留记录。",
      "还没有被 Agent 读取过",
    ]);
    // Above 下载 skill.
    expect(
      await page.evaluate(() => {
        const shared = document.querySelector(".settings-shared-view")!;
        const skill = [...document.querySelectorAll("h2")].find(
          (h) => h.textContent === "skill",
        )!;
        return !!(
          shared.compareDocumentPosition(skill) &
          Node.DOCUMENT_POSITION_FOLLOWING
        );
      }),
    ).toBe(true);
    await block.scrollIntoViewIfNeeded();
    await shot(page, "settings-shared-view-on");
    // Off: the second line says so; the page sends nothing more.
    await toggle.click({ force: true });
    await expect.poll(() => service.enabled).toBe(false);
    await expect
      .poll(() => block.locator("p").first().textContent())
      .toBe("Agent 现在看不到你在看什么；发给你看的内容照常出现在“进行中”。");
    await shot(page, "settings-shared-view-off");
    const sent = service.views.length;
    await page
      .getByRole("navigation", { name: "设置分区导航" })
      .getByRole("tab", { name: "外观", exact: true })
      .click();
    await page.waitForTimeout(1500);
    expect(service.views.length).toBe(sent);
    // On again: sent at once.
    await page
      .getByRole("navigation", { name: "设置分区导航" })
      .getByRole("tab", { name: "Agent 与扩展", exact: true })
      .click();
    await toggle.click({ force: true });
    await expect.poll(() => service.views.length).toBeGreaterThan(sent);
    // Read by an Agent: when, by rule 6.
    service.lastReadAt = new Date().toISOString();
    await page.reload();
    await page
      .getByRole("navigation", { name: "设置分区导航" })
      .getByRole("tab", { name: "Agent 与扩展", exact: true })
      .click();
    await expect
      .poll(() => block.locator("p").nth(1).textContent())
      .toMatch(/^最近一次被 Agent 读取：\d\d:\d\d$/u);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120_000);

it("shows an Agent's “给你看” as an item that waits for you, opens it only when asked, and folds it when answered anywhere", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    const service = await standInSharedView(page);
    const sent = new Date(Date.now() - 60_000).toISOString();
    service.shows.push(
      {
        show_id: "show-paper",
        target: {
          kind: "literature",
          literature_id: FIXTURE_LITERATURE.literature_id,
        },
        note: "这一篇的第 3 节就是你问的那个表。",
        state: "waiting",
        created_at: sent,
      },
      {
        show_id: "show-scope",
        target: {
          kind: "scope",
          query: {
            statuses: ["READY"],
            publication_year_from: 2020,
            publication_year_to: 2024,
          },
        },
        note: "有全文的这几篇。",
        state: "waiting",
        created_at: sent,
      },
      {
        show_id: "show-address",
        target: { kind: "address", address: "/?view=task" },
        note: "任务在这里。",
        state: "waiting",
        created_at: sent,
      },
    );
    await page.setViewportSize({ width: 1568, height: 900 });
    await page.reload();
    await page.locator(".paper-row").first().waitFor();
    const area = page.getByRole("region", { name: "进行中" });
    const item = (title: string) =>
      area.getByRole("listitem", { name: title, exact: true });
    const paper = item(
      `Agent 给你看 · 《${FIXTURE_LITERATURE.metadata.title}》`,
    );
    await paper.waitFor({ timeout: 15_000 });
    // Two lines, the time it was sent, and 打开 · 不用了.
    expect(await paper.getAttribute("data-kind")).toBe("waiting");
    expect(await paper.textContent()).toContain(
      "这一篇的第 3 节就是你问的那个表。",
    );
    expect(await paper.locator(".progress-item-since").textContent()).toMatch(
      /^\d\d:\d\d 发来$/u,
    );
    expect(
      await paper
        .locator(".progress-item-actions .ui-button")
        .allTextContents(),
    ).toEqual(["打开", "不用了"]);
    await item(
      "Agent 给你看 · 文献库 · 有全文 · 起始年份：2020 · 结束年份：2024",
    ).waitFor();
    await item("Agent 给你看 · 任务").waitFor();
    // The page went nowhere by itself.
    expect(new URL(page.url()).searchParams.get("literature")).toBeNull();
    await page.mouse.move(10, 500);
    await shot(page, "progress-shared-show");

    // 打开: the paper opens as a reading tab; the show is answered.
    await paper.getByRole("button", { name: "打开", exact: true }).click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("literature"))
      .toBe(FIXTURE_LITERATURE.literature_id);
    expect(service.resolved).toContainEqual({
      show_id: "show-paper",
      action: "opened",
    });
    await paper.waitFor({ state: "detached" });
    // 不用了: answered, and it folds.
    await item(
      "Agent 给你看 · 文献库 · 有全文 · 起始年份：2020 · 结束年份：2024",
    )
      .getByRole("button", { name: "不用了", exact: true })
      .click();
    expect(service.resolved).toContainEqual({
      show_id: "show-scope",
      action: "dismissed",
    });
    await item(
      "Agent 给你看 · 文献库 · 有全文 · 起始年份：2020 · 结束年份：2024",
    ).waitFor({ state: "detached" });
    // Answered in another tab: it folds here at the next read.
    service.shows.find((s) => s.show_id === "show-address")!.state = "opened";
    await item("Agent 给你看 · 任务").waitFor({
      state: "detached",
      timeout: 15_000,
    });
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120_000);
