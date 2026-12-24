import { afterAll, beforeAll, expect, it } from "vitest";
import type { Page } from "playwright";
import type { WritingMember } from "@sciretriever/contracts";
import { nextWorkspace } from "./next-workspace-fixture.js";
import {
  editor,
  endOf,
  manuscriptPath,
  saved,
  withWriting,
} from "./writing-page-fixture.js";
import type { WritingService } from "./writing-service-fixture.js";

// Page specs “一起写”: several people over one service in memory.
let w: Awaited<ReturnType<typeof nextWorkspace>>;
beforeAll(async () => {
  w = await nextWorkspace();
}, 120_000);
afterAll(async () => {
  await w?.close();
});
const LINES = { "main.tex": "First line.\nSecond line.\nThird line.\n" };
const PEOPLE = [
  { account_id: "a", display_name: "段嘉" },
  { account_id: "b", display_name: "周琳" },
  { account_id: "c", display_name: "陈伟" },
];
/** A manuscript of 段嘉's that 周琳 may do this with. */
function shared(
  service: WritingService,
  role: WritingMember["role"] = "editor",
  files: Record<string, string> = LINES,
) {
  service.people = PEOPLE;
  return service.add("Ribbons", files, {
    members: [
      { ...PEOPLE[0]!, role: "owner" },
      { ...PEOPLE[1]!, role },
    ],
  });
}
const open = async (page: Page, id: string) => {
  await page.goto(manuscriptPath(w, id));
  await editor(page).waitFor();
};
const isSaved = (page: Page) =>
  expect.poll(() => saved(page).textContent()).toBe("已保存");
const here = (page: Page) =>
  page.getByRole("group", { name: "正在这份稿件里的人" });

it("shows two people each other's words and cursors, and none once one leaves", () =>
  withWriting(w, async ({ page, service, as }) => {
    const item = shared(service, "editor", {
      ...LINES,
      "methods.tex": "How it was done.\n",
    });
    await open(page, item.id);
    const other = await as("b");
    await open(other, item.id);
    await endOf(page, "Second line.");
    await endOf(other, "Second line.");
    await Promise.all([
      page.keyboard.type(" Mine"),
      other.keyboard.type(" Theirs"),
    ]);
    await expect
      .poll(() => service.text(item, "main.tex").toString().length)
      .toBe(LINES["main.tex"].length + " Mine Theirs".length);
    const both = service.text(item, "main.tex").toString();
    for (const one of [page, other]) {
      await expect
        .poll(async () => (await editor(one).innerText()).trim())
        .toBe(both.trim());
      await isSaved(one);
    }
    // One cursor, with the name the service gives and the colour of the second to join.
    const caret = page.locator(".cm-other");
    await expect.poll(() => caret.count()).toBe(1);
    expect(await caret.textContent()).toBe("周琳");
    expect(await caret.getAttribute("class")).toContain("cm-person-2");
    // It stands where 周琳 writes, and goes on with her.
    await endOf(other, "Third line.");
    await other.keyboard.type("!");
    const end = (await page
      .locator(".cm-line", { hasText: "Third line.!" })
      .boundingBox())!;
    await expect
      .poll(async () => {
        const at = (await caret.boundingBox())!;
        return at.y > end.y && at.y < end.y + end.height && at.x > end.x + 60;
      })
      .toBe(true);
    // The name goes after two seconds and comes back under the pointer.
    const name = caret.locator("span"),
      shown = () => name.evaluate((el) => getComputedStyle(el).opacity);
    await expect.poll(shown).toBe("0");
    const at = (await caret.boundingBox())!;
    await page.mouse.move(at.x + 1, at.y + 8);
    await expect.poll(shown).toBe("1");
    // What she chooses is tinted; nothing of it is this page's own selection.
    await other.keyboard.press("Shift+Home");
    await page.locator(".cm-other-chosen").first().waitFor();

    // In another file: a dot there, and a press on the person goes to it.
    await other
      .getByRole("button", { name: "methods.tex", exact: true })
      .click();
    await endOf(other, "How it was done.");
    await expect.poll(() => caret.count()).toBe(0);
    await page.getByRole("img", { name: "周琳正在看" }).waitFor();
    await here(page)
      .getByRole("button", { name: "周琳，正在看 methods.tex" })
      .click();
    await page.locator(".cm-line", { hasText: "How it was done." }).waitFor();
    await expect.poll(() => caret.count()).toBe(1);

    await other.goto("about:blank");
    await expect.poll(() => caret.count()).toBe(0);
    await expect.poll(() => here(page).count()).toBe(0);
  }));

it("shares, and changes what somebody may do", () =>
  withWriting(w, async ({ page, service, as }) => {
    service.people = PEOPLE;
    const item = service.add("Ribbons", LINES, {
      members: [{ ...PEOPLE[0]!, role: "owner" }],
    });
    await open(page, item.id);
    await page.getByRole("button", { name: "分享" }).click();
    const dialog = page.getByRole("dialog", { name: "分享这份稿件" });
    await dialog.getByRole("combobox").fill("周");
    await page.getByRole("option", { name: "周琳" }).click();
    const row = dialog.getByRole("listitem").filter({ hasText: "周琳" });
    await row.getByRole("button", { name: "可编辑" }).waitFor();

    const other = await as("b");
    await open(other, item.id);
    expect(await other.getByRole("button", { name: "分享" }).count()).toBe(0);
    await row.getByRole("button", { name: "可编辑" }).click();
    await page.getByRole("menuitem", { name: "只读" }).click();
    await other.getByText("你现在只能看这份稿件").waitFor();
    await expect.poll(() => saved(other).textContent()).toBe("只读");
    await endOf(other, "First line.");
    await other.keyboard.type("x");
    expect(
      await other.getByRole("button", { name: "新建或上传文件" }).count(),
    ).toBe(0);
    await row.getByRole("button", { name: "只读" }).click();
    await page.getByRole("menuitem", { name: "可编辑" }).click();
    await other.getByText("你现在可以编辑这份稿件").waitFor();
    await endOf(other, "First line.");
    await other.keyboard.type(" Hers");
    await isSaved(other);
    expect(service.text(item, "main.tex").toString()).toBe(
      LINES["main.tex"].replace("First line.", "First line. Hers"),
    );
  }));

it("hands a manuscript over, after which the first owner may leave", () =>
  withWriting(w, async ({ page, service, as }) => {
    const item = shared(service);
    await open(page, item.id);
    const other = await as("b");
    await open(other, item.id);
    expect(await other.getByRole("button", { name: "分享" }).count()).toBe(0);
    await page.getByRole("button", { name: "分享" }).click();
    const dialog = page.getByRole("dialog", { name: "分享这份稿件" }),
      row = dialog.getByRole("listitem").filter({ hasText: "周琳" });
    await row.getByRole("button", { name: "可编辑" }).click();
    await page.getByRole("menuitem", { name: "转交给他…" }).click();
    await page
      .getByRole("dialog", { name: "转交给周琳" })
      .getByRole("button", { name: "转交" })
      .click();
    await expect.poll(() => dialog.count()).toBe(0);
    expect(item.members.map(({ role }) => role)).toEqual(["editor", "owner"]);
    await other.getByRole("button", { name: "分享" }).waitFor();
    // No longer the owner, the first may leave.
    await page.getByRole("button", { name: "稿件的操作" }).click();
    await page.getByRole("menuitem", { name: "退出这份稿件…" }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "退出" })
      .click();
    await page.getByText("还没有稿件。").waitFor();
    expect(item.members.map(({ account_id }) => account_id)).toEqual(["b"]);
  }));

it("keeps what could not be sent in sight when somebody may no longer write", () =>
  withWriting(w, async ({ service, as }) => {
    const item = shared(service);
    const page = await as("b");
    await open(page, item.id);
    await isSaved(page);
    // Made a reader while the line was down.
    await service.setDown(true);
    await endOf(page, "First line.");
    await page.keyboard.type(" Unsent.");
    await service.give(item, "b", "viewer");
    await service.setDown(false);
    await page
      .getByText("你现在只能看这份稿件，刚写的改动没有保存。")
      .waitFor();
    expect(await editor(page).innerText()).toContain("First line. Unsent.");
    await page.getByRole("button", { name: "重新载入" }).click();
    await expect.poll(() => saved(page).textContent()).toBe("只读");
    expect(await editor(page).innerText()).not.toContain("Unsent.");
    expect(service.text(item, "main.tex").toString()).toBe(LINES["main.tex"]);

    // Put out with something sent that nobody took.
    await service.give(item, "b", "editor");
    await isSaved(page);
    service.silent = true;
    await endOf(page, "Second line.");
    await page.keyboard.type(" Lost?");
    await service.give(item, "b", null);
    await page
      .getByText("你不再是这份稿件的成员，或它已被拥有者删除。")
      .waitFor();
    await page.getByText("刚写的改动没有送出。").waitFor();
    expect(await editor(page).innerText()).toContain("Second line. Lost?");
    await page.keyboard.type("more");
    expect(await editor(page).innerText()).not.toContain("more");
    // Taken in again, the words are sent.
    service.silent = false;
    await service.give(item, "b", "editor");
    await page.reload();
    await expect
      .poll(() => service.text(item, "main.tex").toString())
      .toContain("Second line. Lost?");
  }));

it("stops when another account signs in, and keeps the changes for the one who made them", () =>
  withWriting(w, async ({ page, service }) => {
    const item = shared(service);
    await open(page, item.id);
    await isSaved(page);
    await service.setDown(true);
    await endOf(page, "First line.");
    await page.keyboard.type(" Mine.");
    service.signedInAs.set("a", "b");
    await service.setDown(false);
    await page
      .getByText("这个浏览器已换成别的账号登录，这份稿件停止保存。")
      .waitFor();
    expect(await editor(page).innerText()).toContain("First line. Mine.");
    await page.getByRole("button", { name: "重新载入" }).click();
    await isSaved(page);
    // Not written down as the other's.
    expect(service.text(item, "main.tex").toString()).toBe(LINES["main.tex"]);
    service.signedInAs.clear();
    await page.reload();
    await expect
      .poll(() => service.text(item, "main.tex").toString())
      .toContain("First line. Mine.");
  }));

it("deletes a file with a way back, and says so to who wrote in it offline", () =>
  withWriting(w, async ({ page, service, as }) => {
    const item = shared(service, "editor", {
      ...LINES,
      "methods.tex": "How it was done.\n",
    });
    await open(page, item.id);
    const names = page.getByRole("list", { name: "文件", exact: true });
    const remove = async () => {
      await names.getByText("methods.tex").click({ button: "right" });
      await page.getByRole("menuitem", { name: "删除" }).click();
      await expect.poll(() => names.getByText("methods.tex").count()).toBe(0);
    };
    await remove();
    await page.getByRole("button", { name: "撤销" }).click();
    await names.getByText("methods.tex").waitFor();

    const other = await as("b");
    await open(other, item.id);
    await other
      .getByRole("button", { name: "methods.tex", exact: true })
      .click();
    await endOf(other, "How it was done.");
    await isSaved(other);
    await service.setDown(true);
    await other.keyboard.type(" Offline.");
    service.remove(item, "methods.tex", "a");
    await service.setDown(false);
    await other
      .getByText("段嘉 删除了 methods.tex，你离线时写的内容还在里面。")
      .waitFor();

    // Its place was taken meanwhile: a new name is asked for.
    await names.getByText("main.tex").waitFor();
    await page.getByRole("button", { name: "新建或上传文件" }).click();
    await page.getByRole("menuitem", { name: "新建文本文件…" }).click();
    await page.getByRole("textbox", { name: "文件名" }).fill("methods.tex");
    await page.keyboard.press("Enter");
    await names.getByText("methods.tex").waitFor();
    await other.getByRole("button", { name: "恢复这个文件" }).click();
    const ask = other.getByRole("dialog", { name: "换个名字恢复" });
    await ask.getByText("methods.tex 这个位置已有同名文件。").waitFor();
    await ask.getByRole("button", { name: "恢复" }).click();
    await expect
      .poll(() =>
        service.current(item).map(([, file]) => String(file.get("path"))),
      )
      .toContain("methods-恢复.tex");
    expect(service.text(item, "methods-恢复.tex").toString()).toBe(
      "How it was done. Offline.\n",
    );
  }));
