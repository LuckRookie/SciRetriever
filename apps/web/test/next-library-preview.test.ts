import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Locator, Page } from "playwright";
import { parseFolderNode } from "@sciretriever/contracts";
import { FIXTURE_LITERATURE } from "../../server/src/workbench/synthetic-fixture.js";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { readerPanel } from "./reader-controls.js";

/**
 * The library's right column (page specs “文献库 · 右栏”, design core rule 8,
 * Owner 2026-12-12): what helps decide whether to open a paper, its folders
 * last, no technical details; the ids come from “复制诊断信息” in the row's
 * menu; “进行中” stands left of an open side panel.
 */
const SHOTS = process.env.SCIRETRIEVER_LIBRARY_PREVIEW_SHOTS;
const ready = FIXTURE_LITERATURE.metadata.title!;
const row = (page: Page, title: string) =>
  page.getByRole("article", { name: title, exact: true });

it("shows tag names, the paper's folders and no technical details, and copies the diagnostics from the row's menu", async () => {
  const w = await nextWorkspace({
    setup: async (env) => {
      const create = async (name: string, parent_id: string | null) =>
        parseFolderNode(
          await env.app.folders.manage({
            operation: "create",
            request: { name, parent_id, position: null },
          }),
        );
      const parent = await create("表面界面", null);
      const child = await create("碳链", parent.folder_id);
      await env.app.folders.manage({
        operation: "add",
        request: {
          folder_id: child.folder_id,
          literature_ids: [FIXTURE_LITERATURE.literature_id],
        },
      });
    },
  });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    const preview = page.getByRole("region", { name: "文献预览", exact: true });
    await row(page, ready).locator(".paper-citation").click();
    await preview.getByRole("heading", { name: ready, exact: true }).waitFor();
    // Tags: names only, the primary one weighted; nothing on who put them
    // there and no “依据”.
    const tags = preview.getByRole("group", { name: "标签", exact: true });
    await tags.waitFor();
    expect(await tags.locator(".paper-tag").count()).toBeGreaterThan(0);
    expect(await tags.locator(".paper-tag.primary").count()).toBe(1);
    const text = await preview.innerText();
    expect(text).not.toMatch(/AI 按|人工|依据|技术详情/u);
    expect(
      await preview.getByRole("button", { name: "依据", exact: true }).count(),
    ).toBe(0);
    expect(await preview.locator(".ui-disclosure, pre").count()).toBe(0);
    expect(text).not.toContain(FIXTURE_LITERATURE.literature_id);
    // Folders: the path, last, a press opening the folder.
    const folders = preview.getByRole("group", { name: "文件夹", exact: true });
    expect(await folders.innerText()).toMatch(/文件夹\s*表面界面 \/ 碳链/u);
    expect(
      await preview
        .locator(".bibliography > :last-child")
        .getAttribute("aria-label"),
    ).toBe("文件夹");
    if (SHOTS) {
      await mkdir(SHOTS, { recursive: true });
      await page.mouse.move(10, 880);
      await page.screenshot({ path: join(SHOTS, "library-preview.png") });
    }
    // A paper in no folder has no folder line.
    await row(page, "Unparsed source").locator(".paper-citation").click();
    await preview
      .getByRole("heading", { name: "Unparsed source", exact: true })
      .waitFor();
    expect(
      await preview.getByRole("group", { name: "文件夹", exact: true }).count(),
    ).toBe(0);
    // 复制诊断信息: its own group, last in the row's menu; the id, the
    // bibliography's revision and fingerprint, the current text's version.
    await page
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"], {
        origin: w.origin,
      });
    await row(page, ready)
      .locator(".paper-citation")
      .click({ button: "right" });
    const items = page.getByRole("menu").getByRole("menuitem");
    await expect.poll(() => items.last().textContent()).toBe("复制诊断信息");
    await items.last().click();
    await page.locator(".ui-toast", { hasText: "已复制诊断信息" }).waitFor();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toContain(
      `literature_id: ${FIXTURE_LITERATURE.literature_id}`,
    );
    expect(copied).toMatch(/^metadata_revision: \d+$/mu);
    expect(copied).toMatch(/^metadata_sha256: [0-9a-f]{64}$/mu);
    expect(copied).toMatch(/^document_version_id: \S+$/mu);
    // The selection's menu has no such item.
    await page.keyboard.press("Escape");
    await row(page, ready).focus();
    await page.keyboard.press("Space");
    await row(page, "Unparsed source").focus();
    await page.keyboard.press("Space");
    await row(page, ready)
      .locator(".paper-citation")
      .click({ button: "right" });
    await page.getByRole("menu").waitFor();
    expect(
      await page.getByRole("menuitem", { name: "复制诊断信息" }).count(),
    ).toBe(0);
    await page.keyboard.press("Escape");
    // The folder line opens the folder.
    await page.getByRole("button", { name: "取消选择", exact: true }).click();
    await row(page, ready).locator(".paper-citation").click();
    await folders
      .getByRole("button", { name: "表面界面 / 碳链", exact: true })
      .click();
    await expect
      .poll(
        () =>
          JSON.parse(new URL(page.url()).searchParams.get("query") ?? "{}")
            .folder?.id ?? null,
      )
      .not.toBeNull();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);

/**
 * At 1440 wide, with one Agent's “给你看” waiting in “进行中”. On the
 * library it is folded to its chip, 12 px above the 找 ball at the main
 * area's lower right (page specs “找”球, changelog 2026-12-15).
 */
async function withShow(w: Awaited<ReturnType<typeof nextWorkspace>>) {
  const page = w.page;
  await page.setViewportSize({ width: 1440, height: 900 });
  await w.sharedView.createShow(
    {
      target: {
        kind: "literature",
        literature_id: FIXTURE_LITERATURE.literature_id,
      },
      note: "看这一篇。",
    },
    "mcp:web-key",
  );
  await page.reload();
  const area = page.getByRole("region", { name: "进行中" });
  const chip = page.locator(".progress-chip");
  await chip.waitFor({ timeout: 20_000 });
  return { page, area, chip };
}
/** The right edge of what shows of “进行中”. */
const rightOf = async (shown: Locator) => {
  const box = (await shown.boundingBox())!;
  return box.x + box.width;
};

it("keeps “进行中” clear of the library's right column and the reader's right panel (page specs “进行中 → 位置与开合”)", async () => {
  const w = await nextWorkspace();
  try {
    const { page, area, chip } = await withShow(w);
    const preview = page.getByRole("region", { name: "文献预览", exact: true });
    await preview.waitFor();
    const viewport = page.viewportSize()!.width;
    const right = () => rightOf(chip);
    // Beside the right column: at the main area's bottom right.
    expect(await area.count()).toBe(0);
    const column = (await preview.boundingBox())!;
    await expect.poll(right).toBeLessThanOrEqual(column.x);
    expect(await right()).toBeGreaterThan(column.x - 40);
    // The column dragged wider: it moves with the edge.
    const edge = page.getByRole("separator", { name: "调整右栏宽度" });
    const grip = (await edge.boundingBox())!;
    await page.mouse.move(grip.x + grip.width / 2, 300);
    await page.mouse.down();
    await page.mouse.move(viewport - 560, 300, { steps: 6 });
    await page.mouse.up();
    await expect.poll(right).toBeLessThanOrEqual(viewport - 560);
    // The column folded: back to the window's corner.
    await page.getByRole("button", { name: "收起右栏", exact: true }).click();
    await preview.waitFor({ state: "detached" });
    await expect.poll(right).toBeGreaterThan(viewport - 40);
    // The reader: opened from its chip, it stands left of the right panel.
    await row(page, ready).locator(".paper-open").dblclick();
    await readerPanel(page);
    const panel = page.locator(".reader-information");
    await page.waitForTimeout(400);
    await page.locator(".reader-progress-slot .progress-chip").click();
    await area.waitFor();
    const side = (await panel.boundingBox())!;
    expect(side.x + side.width).toBeGreaterThan(viewport - 2);
    await expect.poll(() => rightOf(area)).toBeLessThanOrEqual(side.x);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);

/** Whether a press at the middle of each element reaches that element. */
const reachable = (scope: Locator) =>
  scope.evaluate((root) =>
    [...root.querySelectorAll("button")].every((button) => {
      const box = button.getBoundingClientRect();
      const hit = document.elementFromPoint(
        box.x + box.width / 2,
        box.y + box.height / 2,
      );
      return !!hit && button.contains(hit);
    }),
  );

it("gives way to the selection bar, open only while pressed open, and shows on the task page only what waits for a person (page specs “进行中 → 位置与开合”)", async () => {
  const w = await nextWorkspace();
  try {
    const { page, area, chip } = await withShow(w);
    // The right column open too, as at 1440 in the design review.
    await row(page, ready).locator(".paper-citation").click();
    for (const title of [ready, "Unparsed source"]) {
      await row(page, title).focus();
      await page.keyboard.press("Space");
    }
    const bar = page.getByRole("region", { name: "文献选择", exact: true });
    await bar.getByRole("button", { name: "取消选择", exact: true }).waitFor();
    // Every button of the bar can be pressed: the area folds to its chip,
    // and the chip stands clear of the bar.
    await expect.poll(() => reachable(bar)).toBe(true);
    expect(await area.count()).toBe(0);
    expect(await chip.textContent()).toContain("1 项待查看");
    // Pressed open, it stays open while the pointer is on it, and folds
    // again once the pointer has left.
    await chip.click();
    await area.waitFor();
    await area.hover();
    await page.waitForTimeout(300);
    expect(await area.isVisible()).toBe(true);
    await page.mouse.move(400, 120);
    await area.waitFor({ state: "detached" });
    // The bar gone, it stays the chip above the 找 ball.
    await bar.getByRole("button", { name: "取消选择", exact: true }).click();
    await bar.waitFor({ state: "detached" });
    expect(await area.count()).toBe(0);
    await chip.waitFor();
    // The task page lists the work itself, but not what an Agent shows.
    await page.goto(`${w.origin}/?view=task`);
    await chip.waitFor({ timeout: 20_000 });
    expect(await chip.textContent()).toBe("1 项待查看");
    await page.waitForTimeout(300);
    expect(await area.count()).toBe(0);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
