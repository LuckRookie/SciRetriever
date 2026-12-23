import type { Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import * as Y from "yjs";
import { WRITING_DOC } from "@sciretriever/contracts";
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
const ONLY_HERE = "离线，改动只在这一页，请勿关闭";
/** The browser's store refuses this many of the next writes, as when it is full. */
const storeFails = (page: Page) =>
  page.addInitScript(() => {
    const store = IDBObjectStore.prototype,
      { add } = store;
    store.add = function (...values) {
      const request = add.apply(this, values),
        left = Number(sessionStorage.getItem("test:fail") ?? 0);
      if (left > 0) {
        sessionStorage.setItem("test:fail", String(left - 1));
        this.transaction.abort();
      }
      return request;
    };
  });
const failNext = (page: Page, writes: number) =>
  page.evaluate(
    (count) => sessionStorage.setItem("test:fail", String(count)),
    writes,
  );
/** Whether leaving the page now would be asked about first. */
const asksToStay = (page: Page) =>
  page.evaluate(
    () => !dispatchEvent(new Event("beforeunload", { cancelable: true })),
  );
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

it("says so when this browser cannot keep the changes either, and does not leave for the login page", () =>
  withWriting(w, async ({ page, service }) => {
    await storeFails(page);
    const item = service.add("Full", LINES);
    await page.goto(manuscriptPath(w, item.id));
    await expect.poll(() => saved(page).textContent()).toBe("已保存");
    expect(await asksToStay(page)).toBe(false);
    await failNext(page, 1e9);
    await service.setDown(true);
    await endOf(page, "First line.");
    await page.keyboard.type(" Mine.");
    await expect.poll(() => saved(page).textContent()).toBe(ONLY_HERE);
    expect(await asksToStay(page)).toBe(true);

    service.signedOut = true;
    await service.setDown(false);
    await page.getByRole("link", { name: "在新标签页登录" }).waitFor();
    expect(page.url()).toBe(manuscriptPath(w, item.id));
    service.signedOut = false;
    await expect
      .poll(() => service.text(item, "main.tex").toString())
      .toContain("First line. Mine.");
    await expect.poll(() => saved(page).textContent()).toBe("已保存");
    expect(await asksToStay(page)).toBe(false);

    // Kept in this browser, the changes wait there while the person signs in.
    await page.route(
      (url) => url.pathname === "/auth",
      (route) => route.fulfill({ contentType: "text/html", body: "login" }),
    );
    await failNext(page, 0);
    await service.setDown(true);
    await page.keyboard.type(" Kept.");
    service.signedOut = true;
    await service.setDown(false);
    await page.waitForURL((url) => url.pathname === "/auth");
    service.signedOut = false;
    await page.goto(manuscriptPath(w, item.id));
    await expect
      .poll(() => service.text(item, "main.tex").toString())
      .toContain("First line. Mine. Kept.");
  }));

it("keeps the whole text once a write failed or the store was cleared", () =>
  withWriting(w, async ({ page, service }) => {
    await storeFails(page);
    const item = service.add("Gap", LINES);
    await page.goto(manuscriptPath(w, item.id));
    await expect.poll(() => saved(page).textContent()).toBe("已保存");
    await service.setDown(true);
    await endOf(page, "First line.");
    await page.keyboard.type(" a");
    await failNext(page, 1);
    await page.keyboard.type("b");
    await page.keyboard.type("c");
    await expect.poll(() => saved(page).textContent()).toBe(OFFLINE);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          const gone = indexedDB.deleteDatabase("sciretriever-writing");
          gone.onsuccess = gone.onblocked = () => resolve();
        }),
    );
    await page.keyboard.type("d");
    await page.waitForTimeout(300);
    await page.reload();
    await page.getByText("连不上写作服务，正在重试…").waitFor();
    await service.setDown(false);
    await expect
      .poll(() => service.text(item, "main.tex").toString())
      .toContain("First line. abcd\n");
    await expect.poll(() => saved(page).textContent()).toBe("已保存");
  }));

it("sends what another tab of this browser left behind", () =>
  withWriting(w, async ({ page, service }) => {
    const item = service.add("Two tabs", LINES),
      other = await page.context().newPage();
    await service.serve(other);
    for (const one of [page, other]) {
      await one.goto(manuscriptPath(w, item.id));
      await expect.poll(() => saved(one).textContent()).toBe("已保存");
    }
    await service.setDown(true);
    await endOf(other, "First line.");
    await other.keyboard.type(" Theirs.");
    await other.goto("about:blank");
    await other.close();
    await service.setDown(false);
    await expect
      .poll(() => service.text(item, "main.tex").toString())
      .toContain("First line. Theirs.");
  }));

it("gives up a line that went silent, and waits longer each time one breaks", () =>
  withWriting(w, async ({ page, service }) => {
    const item = service.add("Silent", LINES);
    await page.clock.install();
    await page.goto(manuscriptPath(w, item.id));
    await expect.poll(() => saved(page).textContent()).toBe("已保存");
    service.silent = true;
    await endOf(page, "First line.");
    await page.keyboard.type("x");
    service.say(item, { latest: null, pdf: null });
    await page.waitForTimeout(300);
    const before = service.opened.length;
    service.silent = false;
    await page.clock.fastForward(21_000);
    await expect.poll(() => service.opened.length).toBeGreaterThan(before);
    await expect
      .poll(() => service.text(item, "main.tex").toString())
      .toContain("First line.x");
    await expect.poll(() => saved(page).textContent()).toBe("已保存");

    service.breaks = true;
    await service.setDown(true);
    service.opened.length = 0;
    await service.setDown(false);
    await expect.poll(() => service.opened.length).toBeGreaterThanOrEqual(4);
    const [, , third, fourth] = service.opened;
    expect(fourth! - third!).toBeGreaterThan(1500);
  }));

it("stops saving when the process refuses a change, and starts again from its text", () =>
  withWriting(w, async ({ page, service }) => {
    const item = service.add("Refused", LINES);
    await page.goto(manuscriptPath(w, item.id));
    await expect.poll(() => saved(page).textContent()).toBe("已保存");
    service.silent = true;
    await endOf(page, "First line.");
    await page.keyboard.type(" Refused.");
    await service.refuse(item);
    await expect.poll(() => saved(page).textContent()).toBe("已停止保存");
    // Still there to be copied, no longer to be changed.
    await page.keyboard.type("more");
    expect(await editor(page).innerText()).toContain("Refused.\n");
    service.silent = false;
    await page.getByRole("button", { name: "重新载入" }).click();
    await expect.poll(() => saved(page).textContent()).toBe("已保存");
    expect(await editor(page).innerText()).not.toContain("Refused.");
    expect(service.text(item, "main.tex").toString()).toBe(LINES["main.tex"]);
  }));

it("writes in the text a file has now, after it was something else meanwhile", () =>
  withWriting(w, async ({ page, service }) => {
    const item = service.add("Replaced", LINES);
    await page.goto(manuscriptPath(w, item.id));
    await endOf(page, "First line.");
    await page.keyboard.type("!");
    await expect.poll(() => saved(page).textContent()).toBe("已保存");
    await service.setDown(true);
    const file = service.files(item).get(service.fileId(item, "main.tex"))!;
    item.doc.transact(() => {
      file.set(WRITING_DOC.kind, "asset");
      file.delete(WRITING_DOC.text);
    });
    item.doc.transact(() => {
      file.set(WRITING_DOC.kind, "text");
      file.set(WRITING_DOC.text, new Y.Text("Another text.\n"));
    });
    await service.setDown(false);
    await endOf(page, "Another text.");
    await page.keyboard.type(" Mine");
    await expect
      .poll(() => service.text(item, "main.tex").toString())
      .toBe("Another text. Mine\n");
    // Its undo steps are its own too.
    await page.keyboard.press("Control+z");
    await expect
      .poll(() => service.text(item, "main.tex").toString())
      .toBe("Another text.\n");
  }));

it("ends the line when a tab is closed in a shell made anew", () =>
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
    const item = service.add("Left open", LINES);
    await page.goto(manuscriptPath(w, item.id));
    await expect.poll(() => saved(page).textContent()).toBe("已保存");
    // Away from the writing page there is no shell without the library.
    await page
      .getByRole("button", { name: "写作", exact: true })
      .first()
      .click();
    await page
      .getByRole("complementary", { name: "主导航" })
      .getByRole("button", { name: /^文献库/u })
      .first()
      .click();
    const retry = page.getByRole("button", { name: "重试" });
    await retry.waitFor();
    away = false;
    await retry.click();
    expect(item.lines.size).toBe(1);
    await page.getByRole("button", { name: "关闭稿件 Left open" }).click();
    await expect.poll(() => item.lines.size).toBe(0);
  }));
