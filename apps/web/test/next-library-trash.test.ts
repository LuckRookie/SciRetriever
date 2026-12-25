import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Page } from "playwright";
import { parseFolderNode } from "@sciretriever/contracts";
import {
  libraryStatus,
  nextWorkspace,
  searchLibrary,
} from "./next-workspace-fixture.js";

const trashEntry = (page: Page) =>
  page
    .getByRole("group", { name: "文献文件夹", exact: true })
    .getByRole("button", { name: /^最近删除/ });
/** Screenshots of the view, when a directory is named (page specs “最近删除”). */
const shots = process.env.SCIRETRIEVER_WEB_TRASH_SHOTS;

/** Selects rows by their positions with the keyboard. */
async function choose(page: Page, indexes: readonly number[]) {
  const rows = page.locator(".paper-row");
  for (const index of indexes) {
    await rows.nth(index).focus();
    await page.keyboard.press("Space");
  }
}

it("deletes a paper to 最近删除 with an undo, confirms several, and opens 最近删除 as a view of the library, not a dialog (page specs “文献库”, “最近删除”)", async () => {
  const w = await nextWorkspace();
  try {
    const p = w.page;
    await libraryStatus(p, "全部");
    const rows = p.locator(".paper-row");
    await expect.poll(() => rows.count()).toBeGreaterThan(1);
    const total = await rows.count();
    // An untouched library shows no bin.
    expect(await trashEntry(p).count()).toBe(0);

    // One paper goes at once from its menu; the notice carries the undo.
    const first = (await rows.first().getAttribute("aria-label"))!;
    await rows.first().locator(".paper-citation").click({ button: "right" });
    await p.getByRole("menuitem", { name: "删除", exact: true }).click();
    const toast = p.locator(".ui-toast");
    await expect
      .poll(() => toast.textContent())
      .toContain(`已删除《${first}》`);
    await expect.poll(() => rows.count()).toBe(total - 1);
    await expect.poll(() => trashEntry(p).textContent()).toContain("1");
    await toast.getByRole("button", { name: "撤销", exact: true }).click();
    await expect.poll(() => rows.count()).toBe(total);
    await expect.poll(() => trashEntry(p).count()).toBe(0);

    // Several are confirmed first, and the dialog says nothing is erased.
    await choose(p, [0, 1]);
    const bar = p.getByRole("region", { name: "文献选择" });
    await bar.getByRole("button", { name: "更多", exact: true }).click();
    await p.getByRole("menuitem", { name: "删除 2 篇…", exact: true }).click();
    const confirm = p.getByRole("dialog", { name: "删除文献", exact: true });
    expect(await confirm.textContent()).toContain("已选的 2 篇文献");
    expect(await confirm.textContent()).toContain("均保留");
    await confirm.getByRole("button", { name: "删除", exact: true }).click();
    await confirm.waitFor({ state: "detached" });
    await expect.poll(() => rows.count()).toBe(total - 2);
    await bar.waitFor({ state: "detached" });

    // 最近删除 opens in the page as a folder does: its own title and search,
    // its row in the sidebar marked, and no dialog.
    await expect.poll(() => trashEntry(p).textContent()).toContain("2");
    await trashEntry(p).click();
    await p.getByRole("heading", { name: "最近删除", exact: true }).waitFor();
    expect(await p.getByRole("dialog").count()).toBe(0);
    expect(await trashEntry(p).getAttribute("aria-current")).toBe("page");
    expect(JSON.parse(new URL(p.url()).searchParams.get("query")!)).toEqual(
      expect.objectContaining({ deleted: true }),
    );
    expect(
      await p
        .getByRole("searchbox", { name: "在「最近删除」里搜索", exact: true })
        .count(),
    ).toBe(1);
    await expect.poll(() => rows.count()).toBe(2);
    await expect
      .poll(() => p.locator(".ui-page-header").textContent())
      .toContain("共 2 篇");
    // One kind only: no chip for the attachments and notes.
    const kinds = p.getByLabel("按种类筛选");
    expect(await kinds.getByRole("button").allTextContents()).toEqual([
      "文献 2",
    ]);
    // Each row ends with when it was deleted; no material tools, no filters.
    expect(await rows.locator(".paper-deleted-at").allTextContents()).toEqual([
      expect.stringMatching(/删除$/u),
      expect.stringMatching(/删除$/u),
    ]);
    expect(await p.getByRole("button", { name: /^筛选/ }).count()).toBe(0);
    expect(await p.getByRole("button", { name: "批量操作" }).count()).toBe(0);
    expect(await rows.first().getAttribute("draggable")).not.toBe("true");

    // A row's menu has the two things a deleted paper takes.
    await rows.first().locator(".paper-citation").click({ button: "right" });
    expect(await p.getByRole("menuitem").allTextContents()).toEqual([
      "打开阅读",
      "恢复",
    ]);
    await p.keyboard.press("Escape");

    // Chosen, the bar and the selection's menu restore only.
    await choose(p, [0, 1]);
    await bar.getByText("已选 2 篇").waitFor();
    expect(await bar.getByRole("button").allTextContents()).toEqual([
      "恢复 2",
      "取消选择",
    ]);
    await rows.nth(1).locator(".paper-citation").click({ button: "right" });
    expect(await p.getByRole("menuitem").allTextContents()).toEqual([
      "打开阅读 2 篇",
      "恢复 2 篇",
    ]);
    await p.keyboard.press("Escape");
    // The Delete key deletes nothing here.
    await rows.first().focus();
    await p.keyboard.press("Delete");
    expect(await p.getByRole("dialog").count()).toBe(0);

    // Both come back at once: the rows leave and the counts follow.
    await bar.getByRole("button", { name: "恢复 2" }).click();
    // Off the notices, which wait while the pointer rests on them.
    await p.mouse.move(5, 5);
    await p.locator(".ui-toast", { hasText: "已恢复 2 篇" }).waitFor();
    await expect.poll(() => rows.count()).toBe(0);
    await bar.waitFor({ state: "detached" });
    await p.getByText("最近删除中没有文献").waitFor();
    await expect
      .poll(async () => (await trashEntry(p).textContent())?.trim())
      .toBe("最近删除");
    // Leaving it, the bin goes from the sidebar and the papers are back.
    await p
      .getByRole("group", { name: "文献文件夹", exact: true })
      .getByRole("button", { name: /^文献库/ })
      .click();
    await expect.poll(() => trashEntry(p).count()).toBe(0);
    await libraryStatus(p, "全部");
    await expect.poll(() => rows.count()).toBe(total);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);

it("says in the right column when a deleted paper was deleted and where it was, restores it from there, searches only the deleted, and reads it (page specs “最近删除”)", async () => {
  let paper = "";
  const w = await nextWorkspace({
    setup: async (env) => {
      paper = env.parseRequest.literature_id;
      const make = async (name: string, parent: string | null) =>
        parseFolderNode(
          await env.app.folders.manage({
            operation: "create",
            request: { name, parent_id: parent, position: null },
          }),
        ).folder_id;
      const top = await make("含能材料", null);
      const leaf = await make("四唑", top);
      await env.app.folders.manage({
        operation: "add",
        request: { folder_id: leaf, literature_ids: [paper] },
      });
    },
  });
  try {
    const p = w.page;
    await p.setViewportSize({ width: 2000, height: 1100 });
    await libraryStatus(p, "全部");
    const rows = p.locator(".paper-row");
    await expect.poll(() => rows.count()).toBeGreaterThan(1);
    // The paper in the folder and one in none go to 最近删除.
    const inFolder = rows.and(p.locator(`[data-literature-id="${paper}"]`));
    const other = p.locator(`.paper-row:not([data-literature-id="${paper}"])`);
    const otherId = (await other.first().getAttribute("data-literature-id"))!;
    const otherTitle = (await other.first().getAttribute("aria-label"))!;
    await inFolder.focus();
    await p.keyboard.press("Space");
    await other.first().focus();
    await p.keyboard.press("Space");
    const bar = p.getByRole("region", { name: "文献选择" });
    await bar.getByRole("button", { name: "更多", exact: true }).click();
    await p.getByRole("menuitem", { name: "删除 2 篇…", exact: true }).click();
    const confirm = p.getByRole("dialog", { name: "删除文献", exact: true });
    await confirm.getByRole("button", { name: "删除", exact: true }).click();
    await confirm.waitFor({ state: "detached" });

    await trashEntry(p).click();
    await p.getByRole("heading", { name: "最近删除", exact: true }).waitFor();
    await expect.poll(() => rows.count()).toBe(2);
    const column = p.getByRole("region", { name: "文献预览" });
    // Its folders, as their paths.
    await p
      .locator(`.paper-row[data-literature-id="${paper}"] .paper-citation`)
      .click();
    await expect
      .poll(() => column.locator(".trash-place").textContent())
      .toMatch(/^删除于 .+，原在「含能材料 \/ 四唑」$/u);
    // In no folder, the library.
    await p
      .locator(`.paper-row[data-literature-id="${otherId}"] .paper-citation`)
      .click();
    await expect
      .poll(() => column.locator(".trash-place").textContent())
      .toMatch(/^删除于 .+，原在文献库$/u);
    expect(await column.getByRole("button", { name: "获取 PDF" }).count()).toBe(
      0,
    );
    await expect
      .poll(() => p.locator(".ui-page-header").textContent())
      .toContain("共 2 篇");
    if (shots) {
      await mkdir(shots, { recursive: true });
      await p.screenshot({ path: join(shots, "trash-view.png") });
    }

    // The search box looks only among the deleted papers.
    const box = p.getByRole("searchbox", {
      name: "在「最近删除」里搜索",
      exact: true,
    });
    await box.fill(otherTitle.split(/\s+/).slice(0, 3).join(" "));
    await expect
      .poll(() => new URL(p.url()).searchParams.get("query"))
      .toContain('"text"');
    await p.getByRole("heading", { name: "最近删除", exact: true }).waitFor();
    await expect
      .poll(() =>
        rows.evaluateAll((all) => all.map((r) => r.dataset.literatureId)),
      )
      .toContain(otherId);
    expect(
      await rows.evaluateAll((all) =>
        all.every((r) => r.querySelector(".paper-deleted-at")),
      ),
    ).toBe(true);
    await box.fill("");
    await expect.poll(() => rows.count()).toBe(2);

    // A deleted paper still reads.
    await p
      .locator(`.paper-row[data-literature-id="${paper}"] .paper-citation`)
      .dblclick();
    await expect
      .poll(() => new URL(p.url()).searchParams.get("literature"))
      .toBe(paper);
    // Its PDF or full text is drawn, not an error.
    await p
      .locator(
        '.reader-view:not([hidden]) :is(.reading-pdf-page[data-rendered="true"], .reading-article section)',
      )
      .first()
      .waitFor();
    await p.mouse.move(5, 300);
    if (shots) await p.screenshot({ path: join(shots, "trash-reader.png") });
    await p.locator(".workspace-tab").getByRole("button").click();
    await p.getByRole("heading", { name: "最近删除", exact: true }).waitFor();

    // “恢复” in the right column brings the paper back to its folder.
    await p
      .locator(`.paper-row[data-literature-id="${paper}"] .paper-citation`)
      .click();
    await column.getByRole("button", { name: "恢复", exact: true }).click();
    await p.locator(".ui-toast", { hasText: "已恢复 1 篇" }).waitFor();
    await expect.poll(() => rows.count()).toBe(1);
    await expect
      .poll(() => trashEntry(p).textContent())
      .toMatch(/^\s*最近删除\s*1\s*$/u);
    await p
      .getByRole("group", { name: "文献文件夹", exact: true })
      .getByRole("button", { name: /^含能材料/ })
      .click();
    await p.locator(`.paper-row[data-literature-id="${paper}"]`).waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);

it("opens every selected paper from the selection's menu and lets the selection go on a click in empty space (page specs “连续选择与选择栏”)", async () => {
  const w = await nextWorkspace();
  try {
    const p = w.page;
    await libraryStatus(p, "全部");
    const rows = p.locator(".paper-row");
    await expect.poll(() => rows.count()).toBeGreaterThan(1);
    const bar = p.getByRole("region", { name: "文献选择" });
    const select = async () => {
      await choose(p, [0, 1]);
      await bar.getByText("已选 2 篇").waitFor();
    };
    // A click on the page's empty space is “取消选择”; a click on a row is not.
    await select();
    await rows.nth(1).locator(".paper-citation").click();
    expect(await bar.count()).toBe(1);
    // The empty end of the classes' line: with the right column open at
    // 1440 the classes have that line to themselves (page specs 2-B14).
    const classes = p.locator(".library-status-filters");
    const line = (await classes.boundingBox())!;
    const chips = await classes
      .locator(":scope > *")
      .evaluateAll((items) =>
        Math.max(...items.map((item) => item.getBoundingClientRect().right)),
      );
    expect(line.x + line.width - chips).toBeGreaterThan(8);
    await classes.click({ position: { x: line.width - 4, y: 4 } });
    await bar.waitFor({ state: "detached" });

    // On a selected row the menu is the selection's: it opens them all.
    await select();
    const second = (await rows.nth(1).getAttribute("data-literature-id"))!;
    await rows.nth(1).locator(".paper-citation").click({ button: "right" });
    const labels = await p.getByRole("menuitem").allTextContents();
    expect(labels.slice(0, 5)).toEqual([
      "打开阅读 2 篇",
      "放入文件夹…",
      "导出…",
      "移出文献库 2…",
      "删除 2 篇…",
    ]);
    await p
      .getByRole("menuitem", { name: "打开阅读 2 篇", exact: true })
      .click();
    await expect.poll(() => p.locator(".paper-tab").count()).toBe(2);
    // The paper that was right-clicked is the one shown.
    expect(new URL(p.url()).searchParams.get("literature")).toBe(second);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

it("takes a paper out of the library to the candidates and adds it back from a search (ADR 0067 sections 4, 5 and 7)", async () => {
  const w = await nextWorkspace();
  try {
    const p = w.page;
    await libraryStatus(p, "全部");
    const rows = p.locator(".paper-row");
    await expect.poll(() => rows.count()).toBeGreaterThan(1);
    const total = await rows.count();
    const candidates = p.locator(".library-candidates");
    const before = (await candidates.count())
      ? Number((await candidates.textContent())!.replace(/\D/g, ""))
      : 0;

    // It is confirmed, and the dialog says what stays and what does not.
    const title = (await rows.first().getAttribute("aria-label"))!;
    const id = (await rows.first().getAttribute("data-literature-id"))!;
    await rows.first().locator(".paper-citation").click({ button: "right" });
    await p.getByRole("menuitem", { name: "移出文献库…", exact: true }).click();
    const confirm = p.getByRole("dialog", { name: "移出文献库", exact: true });
    expect(await confirm.textContent()).toContain(`《${title}》`);
    expect(await confirm.textContent()).toContain("移出后回到文献池");
    expect(await confirm.textContent()).toContain("不会恢复原所在的文件夹");
    await confirm.getByRole("button", { name: "移出", exact: true }).click();
    await confirm.waitFor({ state: "detached" });
    await expect
      .poll(() => p.locator(".ui-toast").textContent())
      .toContain("移出文献库");
    await expect.poll(() => rows.count()).toBe(total - 1);
    // The library says how many candidates stand behind it.
    await expect
      .poll(async () =>
        (await candidates.count())
          ? Number((await candidates.textContent())!.replace(/\D/g, ""))
          : 0,
      )
      .toBe(before + 1);

    // A press on the count lists every candidate, the one just removed
    // among them; the search box there searches the candidates.
    await candidates.click();
    await p.getByRole("heading", { name: "文献池", exact: true }).waitFor();
    await p.locator(`.paper-row[data-literature-id="${id}"]`).waitFor();
    expect(
      await p
        .getByRole("searchbox", { name: "在「文献池」里搜索", exact: true })
        .count(),
    ).toBe(1);
    await p.goBack();
    await p.getByRole("heading", { name: "文献库", exact: true }).waitFor();

    // A search still finds it, as a candidate one press from the library.
    await searchLibrary(p, title.split(/\s+/).slice(0, 3).join(" "));
    const found = p.locator(`.paper-row[data-literature-id="${id}"]`);
    await found.waitFor();
    // A candidate is not moved into a folder: its menu adds it, and has no 移动.
    await found.locator(".paper-citation").click({ button: "right" });
    const labels = await p.getByRole("menuitem").allTextContents();
    expect(labels.slice(0, 2)).toEqual(["打开阅读", "加入文献库"]);
    expect(labels).not.toContain("放入文件夹…");
    await p.keyboard.press("Escape");
    // Chosen, the bar's one primary button adds it, and 移动 says why not.
    await found.focus();
    await p.keyboard.press("Space");
    const bar = p.getByRole("region", { name: "文献选择" });
    const add = bar.getByRole("button", { name: /^加入文献库/ });
    expect(await add.getAttribute("data-variant")).toBe("primary");
    expect(
      await bar.locator('.ui-button[data-variant="primary"]').count(),
    ).toBe(1);
    const move = bar.getByRole("button", { name: /^放入文件夹/ });
    expect(
      await move.evaluate((node) =>
        node.matches(":disabled,[aria-disabled=true],[data-disabled=true]"),
      ),
    ).toBe(true);
    await add.click();
    await expect.poll(() => found.textContent()).toContain("已加入");
    await expect.poll(() => add.count()).toBe(0);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);
