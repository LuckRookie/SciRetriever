import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { readerPanel } from "./reader-controls.js";

type Env = Parameters<
  NonNullable<Parameters<typeof nextWorkspace>[0]>["setup"] & {}
>[0];

/** Screenshots of the deleted paper's page, when a directory is named. */
const shots = process.env.SCIRETRIEVER_WEB_DELETED_SHOTS;

/** A note and a link on the fixture paper, set before it is built. */
async function fill(env: Env) {
  const id = env.parseRequest.literature_id;
  const note = (await env.app.notes.manage({
    operation: "create",
    request: { literature_id: id, title: "读书笔记", body: "第一条。" },
  })) as { note_id: string };
  await env.app.attachments.manage({
    operation: "add-link",
    request: {
      literature_id: id,
      url: "https://example.org/dataset",
      label: "数据集",
    },
  });
  return { id, note: note.note_id };
}
const param = (page: Page, key: string) =>
  new URL(page.url()).searchParams.get(key);
/** J and Shift+J go to the reading area: nothing focused takes them. */
async function press(page: Page, keys: string) {
  await page.evaluate(() =>
    (document.activeElement as HTMLElement | null)?.blur(),
  );
  await page.keyboard.press(keys);
}
/** A mark on its PDF, then the built paper goes to 最近删除. */
async function markAndDelete(env: Env) {
  const id = env.parseRequest.literature_id;
  await env.app.marks.manage({
    operation: "create",
    request: {
      literature_id: id,
      kind: "highlight",
      color: "green",
      quote: "Synthetic",
      pdf: {
        sha256: env.parseRequest.asset_sha256,
        page: 1,
        rects: [[72, 72, 200, 14]],
      },
    },
  });
  await env.app.trash.manage({
    operation: "delete",
    selector: { kind: "literatures", literature_ids: [id] },
  });
}

it("reads a paper in 最近删除 with a restore line and no control that changes it, and restoring brings them back in place (page specs “删除的文献”)", async () => {
  let id = "",
    noteId = "";
  const w = await nextWorkspace({
    ready: "body",
    setup: async (env) => {
      ({ id, note: noteId } = await fill(env));
    },
  });
  try {
    const page = w.page;
    await markAndDelete(w.env);
    await page.setViewportSize({ width: 2000, height: 1100 });
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    await page
      .locator('.reading-pdf-page[data-rendered="true"] .textLayer span')
      .first()
      .waitFor();

    // Below the page header: where it is, since when, and 恢复 at the end.
    const line = page.locator(
      ".reader-view:not([hidden]) .reader-page-header-line",
    );
    await expect
      .poll(() => line.locator(".reader-page-header-line-text").textContent())
      .toMatch(/^这篇在最近删除里 · 删除于 .+$/u);
    const restore = line.getByRole("button", { name: "恢复", exact: true });
    expect(await restore.count()).toBe(1);
    if (shots) {
      await mkdir(shots, { recursive: true });
      await page.mouse.move(5, 300);
      await page.screenshot({ path: join(shots, "deleted-reader.png") });
    }

    // Its mark shows; nothing makes, changes or removes one.
    await page.locator(".mark-highlight").first().waitFor();
    expect(await page.getByRole("button", { name: "高亮" }).count()).toBe(0);
    // J opens the note it has, for reading (page specs “删除的文献”), once
    // the attachments are read (after the first page is drawn).
    await expect
      .poll(
        async () => {
          if (!param(page, "attachment")) await press(page, "j");
          return param(page, "attachment");
        },
        { timeout: 20_000 },
      )
      .toBe(`note:${noteId}`);
    const read = page.locator('.reader-leaf[data-kind="note"]');
    await read.getByText("第一条。").waitFor();
    expect(await read.locator("input, textarea").count()).toBe(0);
    await read.getByRole("button", { name: "回到正文" }).click();
    await read.waitFor({ state: "detached" });
    const box = (await page.locator(".mark-highlight").first().boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.up();
    const markBar = page.getByRole("toolbar", { name: "批注" });
    await markBar.waitFor();
    expect(await markBar.locator(".mark-swatch").count()).toBe(0);
    expect(
      await markBar
        .getByRole("button")
        .evaluateAll((all) => all.map((b) => b.getAttribute("aria-label"))),
    ).toEqual(["复制为引用"]);
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Escape");
    expect(await page.locator(".mark-highlight").count()).toBe(1);
    // A selection copies and quotes; it is not marked, by bar or by key.
    await page.evaluate(() => {
      const span = [
        ...document.querySelectorAll<HTMLElement>(
          '.reading-pdf-page[data-pdf-page="1"] .textLayer span',
        ),
      ].find((s) => (s.textContent ?? "").trim().length >= 12)!;
      const text = span.firstChild as Text;
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, Math.min(text.data.length, 24));
      const selection = getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      span.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      span.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    });
    const selectionBar = page.getByRole("toolbar", { name: "选中文字" });
    await selectionBar.waitFor();
    expect(await selectionBar.locator(".mark-swatch").count()).toBe(0);
    expect(
      await selectionBar.getByRole("button", { name: "写注" }).count(),
    ).toBe(0);
    await page.keyboard.press("3");
    await page.waitForTimeout(300);
    expect(await page.locator(".mark-highlight").count()).toBe(1);
    await page.keyboard.press("Escape");

    // “更多” has nothing that changes the paper.
    await page.getByRole("button", { name: "更多", exact: true }).click();
    const more = await page.getByRole("menuitem").allTextContents();
    for (const write of [
      "获取 PDF",
      "上传 PDF",
      "编辑全文",
      "核对 PDF 是否为本文献…",
      "移出文献库…",
      "加入文献库",
      "运行算子…",
    ])
      expect(more).not.toContain(write);
    expect(more).toContain("导出书目");
    await page.keyboard.press("Escape");

    // The right panel: the bibliography, tags and attachments read only.
    const panel = await readerPanel(page, "信息");
    await panel.getByRole("button", { name: "复制引用" }).waitFor();
    for (const write of ["编辑书目", "编辑标签", "解析全文", "核对身份"])
      expect(await panel.getByRole("button", { name: write }).count()).toBe(0);
    await panel.getByRole("tab", { name: /^附件/ }).click();
    const tab = panel.locator(".attachments-tab");
    await tab.locator(".attachments-row", { hasText: "读书笔记" }).waitFor();
    await tab.locator(".attachments-row", { hasText: "数据集" }).waitFor();
    expect(await tab.getByRole("button", { name: /^添加/ }).count()).toBe(0);
    await tab
      .getByRole("button", { name: "操作：数据集", exact: true })
      .click({ force: true });
    expect(await page.getByRole("menuitem").allTextContents()).toEqual([
      "打开",
    ]);
    await page.keyboard.press("Escape");
    await panel.getByRole("tab", { name: /^批注/ }).click();
    await panel.locator(".mark-card-quote").first().waitFor();
    expect(await panel.getByRole("button", { name: "删除批注" }).count()).toBe(
      0,
    );
    expect(await panel.getByRole("button", { name: "改注" }).count()).toBe(0);
    // The note opens for reading: no title box, nothing to write in.
    await panel.getByRole("tab", { name: /^附件/ }).click();
    await tab
      .locator(".attachments-row", { hasText: "读书笔记" })
      .locator(".attachments-open")
      .click();
    const sheet = page.locator('.reader-leaf[data-kind="note"]');
    await sheet.getByText("第一条。").waitFor();
    expect(await sheet.locator("input, textarea").count()).toBe(0);
    await sheet.getByText("第一条。").click();
    expect(await sheet.locator("textarea").count()).toBe(0);
    const back = sheet.getByRole("button", { name: "回到正文" });
    if (await back.count()) await back.click();
    else await sheet.getByRole("button", { name: "关闭笔记" }).click();
    await sheet.waitFor({ state: "detached" });

    // 恢复: the notice, the line goes, the controls come back in place.
    await line.getByRole("button", { name: "恢复", exact: true }).click();
    // Off the notices, which wait while the pointer rests on them.
    await page.mouse.move(5, 300);
    const toast = page.locator(".ui-toast", { hasText: "已恢复" });
    await toast.waitFor();
    expect(await toast.textContent()).not.toContain("篇");
    await expect
      .poll(() =>
        page
          .locator(".reader-page-header-line-text", {
            hasText: "这篇在最近删除里",
          })
          .count(),
      )
      .toBe(0);
    await page.getByRole("button", { name: "高亮" }).waitFor();
    await press(page, "j");
    await expect.poll(() => param(page, "attachment")).toBe(`note:${noteId}`);
    await tab.getByRole("button", { name: /^添加/ }).waitFor();
    await panel.getByRole("tab", { name: /^信息/ }).click();
    await panel.getByRole("button", { name: "编辑书目" }).waitFor();
    // The service has it back in the library.
    const listed = (await w.env.app.trash.query({
      operation: "count",
      request: {},
    })) as { total_count: number };
    expect(listed.total_count).toBe(0);

    // Read only with no note: J opens nothing, not a blank sheet.
    await w.env.app.notes.manage({
      operation: "remove",
      request: { note_id: noteId },
    });
    await markAndDelete(w.env);
    // The attachments tab reads the same list the keys use.
    await page.goto(
      `${w.origin}/?literature=${id}&reader=pdf&side=attachments`,
    );
    await tab.locator(".attachments-row", { hasText: "数据集" }).waitFor();
    await expect
      .poll(() => line.locator(".reader-page-header-line-text").textContent())
      .toMatch(/^这篇在最近删除里/u);
    await press(page, "j");
    await press(page, "Shift+J");
    await page.waitForTimeout(500);
    expect(param(page, "attachment")).toBeNull();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);
