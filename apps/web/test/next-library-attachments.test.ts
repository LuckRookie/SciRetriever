import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";
import type { ApiClient } from "../src/app/data/api.js";
import { supplementPdf } from "../src/app/data/supplement.js";

type Env = Parameters<
  NonNullable<Parameters<typeof nextWorkspace>[0]>["setup"] & {}
>[0];
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * The fixture paper as a container (ADR 0080): its primary PDF, two notes
 * (and one removed), two files and a link, written through the service's own
 * writes in the order they are listed back newest first.
 */
async function fill(env: Env) {
  const id = env.parseRequest.literature_id;
  const note = async (title: string | null, body: string) => {
    const made = (await env.app.notes.manage({
      operation: "create",
      request: { literature_id: id, title, body },
    })) as { note_id: string };
    await pause(20);
    return made.note_id;
  };
  const removed = await note("已移除的笔记", "不再需要。");
  await note("读书笔记", "第一条。");
  await note(null, "第二条笔记的第一行\n第二行");
  await env.app.notes.manage({
    operation: "remove",
    request: { note_id: removed },
  });
  for (const [name, text] of [
    ["数据表.csv", "a,b\n1,2\n"],
    ["说明.txt", "补充说明。"],
  ] as const) {
    const bytes = Buffer.from(text);
    const begin = (await env.app.attachments.manage({
      operation: "upload-begin",
      request: {
        literature_id: id,
        file_name: name,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        byte_size: bytes.length,
      },
    })) as { upload_id: string };
    await env.app.attachments.manage({
      operation: "upload-append",
      request: {
        upload_id: begin.upload_id,
        offset: 0,
        bytes_base64: bytes.toString("base64"),
      },
    });
    await env.app.attachments.manage({
      operation: "add-file",
      request: { upload_id: begin.upload_id },
    });
    await pause(20);
  }
  await env.app.attachments.manage({
    operation: "add-link",
    request: {
      literature_id: id,
      url: "https://example.org/dataset",
      label: "数据集",
    },
  });
}

it("opens a paper up as a container: its primary PDF, notes, files and links under it, children not selectable, kept on the page; “附件 n” in the right column (page specs “展开”, “右栏”)", async () => {
  let id = "";
  const w = await nextWorkspace({
    setup: async (env) => {
      id = env.parseRequest.literature_id;
      await fill(env);
    },
  });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.reload();
    const row = page.locator(`.paper-row[data-literature-id="${id}"]`);
    await row.waitFor();
    // An arrow only on a paper that holds something.
    const arrow = row.locator(".paper-expand");
    await arrow.waitFor();
    expect(
      await page
        .locator(`.paper-row[data-literature-id="${missingId}"] .paper-expand`)
        .count(),
    ).toBe(0);
    expect(await arrow.getAttribute("aria-expanded")).toBe("false");
    // The right column: “附件 5（笔记 2 · 文件 2 · 链接 1）”.
    await row.locator(".paper-open").click();
    const preview = page.getByRole("region", { name: "文献预览" });
    await preview
      .getByRole("button", { name: "附件 5（笔记 2 · 文件 2 · 链接 1）" })
      .waitFor();
    // Opened: the primary PDF, notes newest first, files, the link.
    await arrow.click();
    const children = row.locator(".paper-child");
    await expect
      .poll(() => children.evaluateAll((all) => all.map((b) => b.dataset.kind)))
      .toEqual(["primary", "note", "note", "file", "file", "link"]);
    const names = await row.locator(".paper-child-name").allTextContents();
    // The fixture's primary PDF has no file name: its tag alone names it.
    expect(names).toEqual([
      "第二条笔记的第一行",
      "读书笔记",
      "说明.txt",
      "数据表.csv",
      "数据集",
    ]);
    expect(await row.locator(".paper-child-tag").textContent()).toBe("主 PDF");
    expect(
      await row
        .locator(".paper-child")
        .nth(3)
        .locator(".paper-child-detail")
        .textContent(),
    ).toMatch(/^TXT · \d+ B$/u);
    expect(
      await row
        .locator(".paper-child")
        .nth(5)
        .locator(".paper-child-detail")
        .textContent(),
    ).toBe("example.org");
    // Children are not papers: no box, no selection.
    expect(await row.locator(".paper-children input").count()).toBe(0);
    // ← and →: closed and opened from the row; ← from a child goes back.
    await row.focus();
    await page.keyboard.press("ArrowLeft");
    expect(await arrow.getAttribute("aria-expanded")).toBe("false");
    await page.keyboard.press("ArrowRight");
    await children.first().waitFor();
    await children.nth(2).focus();
    await page.keyboard.press("ArrowUp");
    expect(
      await children.nth(1).evaluate((b) => b === document.activeElement),
    ).toBe(true);
    await page.keyboard.press("ArrowLeft");
    expect(await row.evaluate((r) => r === document.activeElement)).toBe(true);
    // A link opens in a new browser tab.
    await page.evaluate(() => {
      (window as unknown as { opened: string[] }).opened = [];
      window.open = ((url: string) => {
        (window as unknown as { opened: string[] }).opened.push(url);
        return null;
      }) as typeof window.open;
    });
    await children.nth(5).click();
    expect(
      await page.evaluate(
        () => (window as unknown as { opened: string[] }).opened,
      ),
    ).toEqual(["https://example.org/dataset"]);
    expect(await page.locator(".paper-row[data-selected]").count()).toBe(0);
    // A note opens on the desk beside the text, in its sheet.
    await children.nth(1).click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("literature"))
      .toBe(id);
    await expect
      .poll(() => new URL(page.url()).searchParams.get("attachment"))
      .toMatch(/^note:/u);
    expect(new URL(page.url()).searchParams.get("leaf")).toBe("beside");
    await page
      .locator('.reader-leaf[data-kind="note"]')
      .getByText("第二条笔记的第一行")
      .waitFor();
    // Back in the library the row is still open; a reload closes it.
    await page.goBack();
    await row.locator(".paper-child").first().waitFor();
    expect(await arrow.getAttribute("aria-expanded")).toBe("true");
    // The table opens the same, its children across the row.
    await page.getByRole("button", { name: "显示", exact: true }).click();
    await page.getByRole("menuitem", { name: "表格", exact: true }).click();
    const tableRow = page.locator(
      `.paper-row[data-display="table"][data-literature-id="${id}"]`,
    );
    await tableRow.locator(".paper-child").nth(5).waitFor();
    const [rowBox, childBox] = await Promise.all([
      tableRow.boundingBox(),
      tableRow.locator(".paper-children").boundingBox(),
    ]);
    expect(childBox!.width).toBeGreaterThan(rowBox!.width * 0.8);
    await page.reload();
    await tableRow.waitFor();
    expect(await tableRow.locator(".paper-child").count()).toBe(0);
    // “附件 n” opens the paper with its side panel shown.
    await tableRow.locator(".paper-open").click();
    await preview
      .getByRole("button", { name: "附件 5（笔记 2 · 文件 2 · 链接 1）" })
      .click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("literature"))
      .toBe(id);
    await page.getByRole("complementary", { name: "右侧面板" }).waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120_000);

it("lists a removed note in 最近删除 under “附件与笔记”, with no number beside the entry, and brings it back (page specs “最近删除”)", async () => {
  const w = await nextWorkspace({ setup: fill });
  try {
    const page = w.page;
    const entry = page.getByRole("button", { name: /^最近删除/u });
    await entry.waitFor();
    // Only attachments removed: no number.
    expect((await entry.textContent())?.trim()).toBe("最近删除");
    await entry.click();
    await page
      .getByRole("heading", { name: "最近删除", exact: true })
      .waitFor();
    expect(await page.getByRole("dialog").count()).toBe(0);
    // No deleted paper: only the other kind has a chip, and it is shown.
    const kinds = page.getByLabel("按种类筛选");
    const chip = kinds.getByRole("button", { name: "附件与笔记 1" });
    await chip.waitFor();
    expect(await chip.getAttribute("aria-pressed")).toBe("true");
    expect(await kinds.getByRole("button").count()).toBe(1);
    const list = page.getByRole("list", { name: "附件与笔记" });
    await list.getByText("已移除的笔记").waitFor();
    expect(await list.locator(".trash-detail").textContent()).toMatch(
      /^笔记 · 《.+》$/u,
    );
    await list.getByRole("button", { name: "恢复：已移除的笔记" }).click();
    await page.getByText("已恢复「已移除的笔记」").waitFor();
    await list.getByText("已移除的笔记").waitFor({ state: "detached" });
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120_000);

it("says what became of a PDF uploaded to a paper that has one: the same not kept twice, a different one kept as an attachment (page specs “按材料打开”)", async () => {
  const answer = (status: string) =>
    ({
      send: async () => ({ batch_id: "b", file: { status } }),
    }) as unknown as ApiClient;
  const file = new File([new Uint8Array([37, 80, 68, 70])], "a.pdf");
  expect(await supplementPdf(answer("existing"), "p", file)).toEqual({
    text: "与主 PDF 相同，未重复保存",
    attached: false,
  });
  expect(await supplementPdf(answer("attached"), "p", file)).toEqual({
    text: "与主 PDF 不同，已作为附件保存",
    attached: true,
  });
});
