import type { Page, Response } from "playwright";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";
import { readerBall } from "./reader-controls.js";

const param = (page: Page, key: string) =>
  new URL(page.url()).searchParams.get(key);
const sheet = (page: Page) => page.locator('.reader-leaf[data-kind="note"]');
const notesPath = (url: URL) => url.pathname === "/api/v1/maintenance/notes";
/** A notes write: `{ protocol_version, request: { operation, request } }`. */
const operation = (body: string | null) =>
  (JSON.parse(body ?? "{}") as { request?: { operation?: string } }).request
    ?.operation;
const isCreate = (response: Response) =>
  notesPath(new URL(response.url())) &&
  operation(response.request().postData()) === "create";

it("saves a title with spaces at its ends once, keeps writing that could not be saved on leaving, and never brings a left note back (page specs “笔记 · 离开时”)", async () => {
  let id = "",
    noteId = "";
  const w = await nextWorkspace({
    setup: async (env) => {
      id = env.parseRequest.literature_id;
      const made = (await env.app.notes.manage({
        operation: "create",
        request: { literature_id: id, title: "读书笔记", body: "第一条。" },
      })) as { note_id: string };
      noteId = made.note_id;
    },
  });
  try {
    const page = w.page;
    const updates: string[] = [];
    page.on("request", (request) => {
      if (!notesPath(new URL(request.url()))) return;
      if (operation(request.postData()) === "update")
        updates.push(request.postData()!);
    });
    await page.setViewportSize({ width: 1600, height: 900 });
    // Two papers in the tabs: the other one first.
    await page.goto(`${w.origin}/?literature=${missingId}`);
    await page.locator(`.paper-tab[data-paper-tab="${missingId}"]`).waitFor();
    await page.goto(
      `${w.origin}/?literature=${id}&reader=pdf&attachment=note:${noteId}`,
    );
    await sheet(page).getByText("第一条。").waitFor();

    // F05: a space after the title is saved once, and the header says so.
    await sheet(page).locator(".reader-note-title").fill("要点 ");
    await expect.poll(() => updates.length, { timeout: 20_000 }).toBe(1);
    await page.waitForTimeout(3500);
    expect(updates).toHaveLength(1);
    await sheet(page)
      .locator(".reader-note-meta", { hasText: "已保存" })
      .waitFor();

    // F02: changed elsewhere, then written in and left before the pause —
    // the last save fails on leaving; the writer is told and can go back.
    await w.env.app.notes.manage({
      operation: "update",
      request: {
        note_id: noteId,
        expected_revision: 2,
        body: "别处改过的正文",
      },
    });
    await sheet(page).getByText("第一条。").click();
    await sheet(page).locator("textarea.note-block-source").waitFor();
    await page.keyboard.press("End");
    await page.keyboard.type("（我在写）");
    await sheet(page).getByRole("button", { name: "回到正文" }).click();
    await sheet(page).waitFor({ state: "detached" });
    const told = page.locator(".ui-toast", { hasText: "笔记的修改未能保存" });
    await told.waitFor({ timeout: 20_000 });
    await told.getByRole("button", { name: "回到笔记" }).click();
    await expect.poll(() => param(page, "attachment")).toBe(`note:${noteId}`);
    const line = sheet(page).locator(".reader-page-header-line");
    await line.getByText(/^此笔记已在别处修改/u).waitFor();
    await sheet(page).getByText("（我在写）").first().waitFor();
    await line.getByRole("button", { name: "放弃我的修改" }).click();
    await sheet(page).getByText("别处改过的正文").waitFor();

    // F04: a blank sheet's first save answered after it was closed.
    let release = () => {};
    let held = new Promise<void>((resolve) => (release = resolve));
    await page.route(notesPath, async (route) => {
      if (operation(route.request().postData()) === "create") await held;
      await route.continue();
    });
    await sheet(page).getByRole("button", { name: "笔记" }).click();
    await page.getByRole("menuitem", { name: "新建整篇笔记" }).click();
    await expect.poll(() => param(page, "attachment")).toBe("note:new");
    await sheet(page).locator(".note-block-empty").click();
    await page.keyboard.type("甲");
    let answered = page.waitForResponse(isCreate);
    await sheet(page).getByRole("button", { name: "回到正文" }).click();
    await sheet(page).waitFor({ state: "detached" });
    release();
    expect((await answered).ok()).toBe(true);
    await page.waitForTimeout(1500);
    expect(param(page, "attachment")).toBeNull();
    expect(await sheet(page).count()).toBe(0);

    // …and answered after another paper was shown: it stays on its paper.
    held = new Promise<void>((resolve) => (release = resolve));
    await page.evaluate(() =>
      (document.activeElement as HTMLElement | null)?.blur(),
    );
    await page.keyboard.press("j");
    await sheet(page).getByRole("button", { name: "笔记" }).click();
    await page.getByRole("menuitem", { name: "新建整篇笔记" }).click();
    await expect.poll(() => param(page, "attachment")).toBe("note:new");
    await sheet(page).locator(".note-block-empty").click();
    await page.keyboard.type("乙");
    answered = page.waitForResponse(isCreate);
    await page
      .locator(`.paper-tab[data-paper-tab="${missingId}"]`)
      .getByRole("button")
      .first()
      .click();
    await expect.poll(() => param(page, "literature")).toBe(missingId);
    release();
    const made = (await (await answered).json()) as {
      result: { literature_id: string; body: string };
    };
    expect(made.result).toMatchObject({ literature_id: id, body: "乙" });
    await page.waitForTimeout(1500);
    expect(param(page, "literature")).toBe(missingId);
    expect(param(page, "attachment")).toBeNull();
    expect(await sheet(page).count()).toBe(0);

    // 读 pressed over writing not saved: leaving is asked once. 继续编辑
    // keeps the note; 放弃修改 goes back to the text, then swaps (1.9).
    await page.goto(
      `${w.origin}/?literature=${id}&reader=pdf&attachment=note:${noteId}`,
    );
    await sheet(page).getByText("别处改过的正文").click();
    await sheet(page).locator("textarea.note-block-source").waitFor();
    await page.route(notesPath, (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          protocol_version: 1,
          code: "operation-unavailable",
        }),
      }),
    );
    await page.keyboard.press("End");
    await page.keyboard.type("！");
    await sheet(page)
      .locator(".reader-note-meta", { hasText: "未能保存，正在重试" })
      .waitFor();
    const read = readerBall(page, "read");
    const ask = page.getByRole("dialog", { name: "此笔记有未保存的修改" });
    await read.click();
    await ask.getByRole("button", { name: "继续编辑" }).click();
    await ask.waitFor({ state: "detached" });
    expect(param(page, "attachment")).toBe(`note:${noteId}`);
    expect(param(page, "reader")).toBe("pdf");
    // Past the double click's 400 ms, so the next press is a press.
    await page.waitForTimeout(500);
    await read.click();
    await ask.getByRole("button", { name: "放弃修改" }).click();
    await expect.poll(() => param(page, "attachment")).toBeNull();
    await expect.poll(() => param(page, "reader")).toBe("doc");
    await sheet(page).waitFor({ state: "detached" });
    await page.unroute(notesPath);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 240_000);
