import { afterAll, beforeAll, expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import {
  editor,
  endOf,
  manuscriptPath,
  saved,
  withWriting,
} from "./writing-page-fixture.js";

// Technical 11, 3.2: what 已保存 stands for, and what happens without a line.
let w: Awaited<ReturnType<typeof nextWorkspace>>;
beforeAll(async () => {
  w = await nextWorkspace();
}, 120_000);
afterAll(async () => {
  await w?.close();
});
const OFFLINE = "离线，改动保存在本机";
const LINES = { "main.tex": "First line.\nSecond line.\nThird line.\n" };

it("says 已保存 only once the count on disk is the count sent, a deletion included", () =>
  withWriting(w, async ({ page, service }) => {
    const item = service.add("Saving", LINES);
    await page.goto(manuscriptPath(w, item.id));
    await endOf(page, "First line.");
    await page.keyboard.type(" More.");
    await expect
      .poll(() => service.text(item, "main.tex").toString())
      .toContain("First line. More.");
    await expect.poll(() => saved(page).textContent()).toBe("已保存");

    service.hold(item);
    for (let i = 0; i < " More.".length; i++)
      await page.keyboard.press("Backspace");
    // The server has it, and has not said that it is on disk.
    await expect
      .poll(() => service.text(item, "main.tex").toString())
      .toBe(LINES["main.tex"]);
    await page.waitForTimeout(700);
    expect(await saved(page).textContent()).toBe("正在保存");

    // Lost with the server: this browser still has it, and sends it again.
    await service.crash(item);
    expect(service.text(item, "main.tex").toString()).toContain("More.");
    await expect.poll(() => saved(page).textContent()).toBe("已保存");
    expect(service.text(item, "main.tex").toString()).toBe(LINES["main.tex"]);
  }));

it("keeps what is written offline in the browser, through a reload, and merges it", () =>
  withWriting(w, async ({ page, service }) => {
    const item = service.add("Offline", LINES);
    await page.goto(manuscriptPath(w, item.id));
    await expect.poll(() => saved(page).textContent()).toBe("已保存");
    await service.setDown(true);
    await expect.poll(() => saved(page).textContent()).toBe(OFFLINE);
    await endOf(page, "First line.");
    await page.keyboard.type(" Mine.");
    await endOf(page, "Second line.");
    for (let i = 0; i < "line.".length; i++)
      await page.keyboard.press("Backspace");
    // Meanwhile somebody else, or this person elsewhere, wrote too.
    service.text(item, "main.tex").insert(0, "Theirs.\n");
    await page.reload();
    await page.getByText("连不上写作服务，正在重试…").waitFor();
    await service.setDown(false);
    const both = "Theirs.\nFirst line. Mine.\nSecond \nThird line.\n";
    await expect
      .poll(() => service.text(item, "main.tex").toString())
      .toBe(both);
    await expect.poll(() => saved(page).textContent()).toBe("已保存");
    expect((await editor(page).innerText()).trim()).toContain("Mine.");
    // Saved, so nothing is left behind here to be sent again.
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            new Promise((resolve) => {
              const open = indexedDB.open("sciretriever-writing");
              open.onsuccess = () => {
                const count = open.result
                  .transaction("updates")
                  .objectStore("updates")
                  .count();
                count.onsuccess = () => {
                  open.result.close();
                  resolve(count.result);
                };
              };
            }),
        ),
      )
      .toBe(0);
  }));

it("stops at a manuscript that is gone and keeps what could not be sent", () =>
  withWriting(w, async ({ page, service }) => {
    const item = service.add("Gone", LINES);
    await page.goto(manuscriptPath(w, item.id));
    await expect.poll(() => saved(page).textContent()).toBe("已保存");
    await service.setDown(true);
    await endOf(page, "First line.");
    await page.keyboard.type(" Unsent.");
    item.deleted = new Date().toISOString();
    await service.setDown(false);
    await page.getByText("这份稿件已删除，或你不能再打开它。").waitFor();
    // Restored on the list, opened again: the words are still there.
    await page.getByRole("button", { name: "返回写作" }).click();
    await page.getByRole("button", { name: /最近删除/u }).click();
    await page.getByRole("button", { name: "恢复：Gone" }).click();
    await page
      .getByRole("button", { name: "Gone", exact: true })
      .last()
      .click();
    await expect
      .poll(() => service.text(item, "main.tex").toString())
      .toContain("First line. Unsent.");
    await expect.poll(() => saved(page).textContent()).toBe("已保存");
  }));

it("opens, writes and saves while the library is away", () =>
  withWriting(w, async ({ page, service }) => {
    let away = true;
    await page.route(
      (url) => url.pathname === "/api/clients",
      (route) =>
        away
          ? route.fulfill({
              status: 503,
              json: { code: "library-unavailable" },
            })
          : route.fallback(),
    );
    const item = await service.sample();
    await page.goto(manuscriptPath(w, item.id));
    await endOf(page, "These two effects");
    await page.keyboard.type(" Written \\cite{edge");
    await expect.poll(() => saved(page).textContent()).toBe("已保存");
    // The manuscript's own references can still be cited.
    await page
      .getByText("文献库暂时打不开；稿子里已有的照样能引用。")
      .waitFor();
    await page.keyboard.press("Enter");
    await expect
      .poll(() => service.text(item, "main.tex").toString())
      .toContain("Written \\cite{Feldner2011}");
    away = false;
  }));
