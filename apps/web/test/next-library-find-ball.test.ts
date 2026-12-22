import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { parseFolderNode } from "@sciretriever/contracts";
import { FIXTURE_DOI } from "../../server/src/workbench/synthetic-fixture.js";
import { lookupSources, work } from "./lookup-sources-fixture.js";
import { nextWorkspace } from "./next-workspace-fixture.js";

const UNIQUE = work(
  "A uniquely titled synthetic survey",
  "10.5555/lookup-unique",
);
const OTHER = work("Another synthetic paper", "10.5555/lookup-other");
const TOPIC = "Machine learning in chemical synthesis";
const EMPTY = "PDF、BibTeX、RIS、EndNote 等导出文件：拖到窗口任意处";

/** The ball, the panel and its parts (page specs “文献库 → ‘找’球”). */
function finder(page: Page) {
  const panel = page.locator(".find-panel");
  return {
    ball: page.locator(".find-corner .find-ball"),
    // Where the ball stands, whatever the pointer does to the ball itself.
    place: () => page.locator(".find-corner").boundingBox(),
    panel,
    dialog: page.getByRole("dialog", { name: "找文献", exact: true }),
    box: panel.locator("input"),
    hint: panel.locator(".find-hint"),
    lines: panel.locator('.find-lines li:not([data-state="leave"])'),
    add: panel.getByRole("button", { name: /^加入/u }),
    open: async () =>
      (await page.locator(".find-corner").getAttribute("data-open")) !== null,
  };
}
/** Several lines pasted into the box, over what is selected in it. */
const paste = (box: Locator, text: string) =>
  box.evaluate((el, value) => {
    const data = new DataTransfer();
    data.setData("text/plain", value);
    el.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, text);
const focused = (locator: Locator) =>
  locator.evaluate((el) => el === document.activeElement);
const texts = (lines: Locator) =>
  lines.locator(".find-line-text").allTextContents();

it("edits the lines in the 找 ball as the lookup reads them: labels, repeats kept once, × and Backspace, a paste over the selection, nothing taken while an input method composes, 200 lines at most; the ball stays to close it, and closed it leaves the page's keys alone (page specs “文献库 → ‘找’球”)", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    const f = finder(page);
    expect(await f.ball.getAttribute("aria-label")).toBe("快捷找文献");
    // Never opened: no dialog on the page for the rows' keys to mind.
    expect(await page.getByRole("dialog").count()).toBe(0);
    const before = (await f.place())!;
    await f.ball.click();
    await f.dialog.waitFor();
    await expect.poll(() => focused(f.box)).toBe(true);
    // The panel grows above the ball, which stays, inked, to close it.
    expect(await f.ball.getAttribute("aria-label")).toBe("收起找文献");
    expect(await f.ball.getAttribute("data-inked")).toBe("");
    await page.waitForTimeout(700);
    const box = (await f.panel.boundingBox())!;
    expect(Math.abs(before.y - (box.y + box.height) - 12)).toBeLessThanOrEqual(
      1,
    );
    expect(
      Math.abs(box.x + box.width - (before.x + before.width)),
    ).toBeLessThanOrEqual(1);
    expect(await f.hint.textContent()).toBe(EMPTY);
    expect(await f.add.isDisabled()).toBe(true);

    await paste(
      f.box,
      [
        "https://doi.org/10.5555/x-1",
        "arXiv:2401.01234",
        "https://example.org/a",
      ].join("\n"),
    );
    for (const line of ["Short one", "doi:10.5555/X-1"]) {
      await f.box.fill(line);
      await f.box.press("Enter");
    }
    await expect
      .poll(() => f.lines.locator("em").allTextContents())
      .toEqual(["DOI", "arXiv", "认不出这个网址", "太短，不当作标题"]);
    expect(await f.hint.textContent()).toBe("2 行认不出，加入时跳过");
    expect(await f.add.textContent()).toBe("加入 2 篇");
    // Written in the box, not yet entered: counted the same way.
    await f.box.fill("PMID: 31234567");
    await expect.poll(() => f.add.textContent()).toBe("加入 3 篇");
    await f.box.fill("doi:10.5555/X-1");
    await expect.poll(() => f.add.textContent()).toBe("加入 2 篇");
    await f.box.fill("");

    // A paste replaces what is selected and keeps the rest.
    await f.box.fill("PMID: 1234");
    await f.box.selectText();
    await paste(f.box, "PMID: 5678\nPMID: 9012");
    await expect
      .poll(() => texts(f.lines))
      .toEqual([
        "https://doi.org/10.5555/x-1",
        "arXiv:2401.01234",
        "https://example.org/a",
        "Short one",
        "PMID: 5678",
        "PMID: 9012",
      ]);
    // × and Backspace: gone from what counts at once.
    await f.panel.getByRole("button", { name: "去掉「Short one」" }).click();
    await f.box.press("Backspace");
    await f.box.press("Backspace");
    expect(await f.add.textContent()).toBe("加入 2 篇");
    await expect
      .poll(() => texts(f.lines))
      .toEqual([
        "https://doi.org/10.5555/x-1",
        "arXiv:2401.01234",
        "https://example.org/a",
      ]);

    // An input method choosing a word: Enter, Backspace and Esc are its own.
    await f.box.fill("钙钛矿");
    for (const key of ["Enter", "Escape"])
      await f.box.evaluate(
        (el, name) =>
          el.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: name,
              isComposing: true,
              bubbles: true,
              cancelable: true,
            }),
          ),
        key,
      );
    await f.box.fill("");
    await f.box.evaluate((el) =>
      el.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Backspace",
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(await f.lines.count()).toBe(3);
    expect(await f.open()).toBe(true);

    // Over 200 lines nothing is cut: 加入 stops and says why.
    await paste(
      f.box,
      Array.from({ length: 198 }, (_, i) => `PMID: ${7000 + i}`).join("\n"),
    );
    await expect.poll(() => f.lines.count()).toBe(201);
    expect(await f.hint.textContent()).toBe("最多 200 行，请分批加入");
    expect(await f.add.isDisabled()).toBe(true);
    await f.box.press("Backspace");
    await expect.poll(() => f.add.isDisabled()).toBe(false);
    expect(await f.add.textContent()).toBe("加入 199 篇");

    // The ball where it was closes the panel; the lines stay.
    await f.ball.click();
    await expect.poll(f.open).toBe(false);
    expect(await f.ball.getAttribute("aria-label")).toBe("快捷找文献");
    expect(await page.getByRole("dialog").count()).toBe(0);
    await f.ball.click();
    await f.dialog.waitFor();
    expect(await f.lines.count()).toBe(200);
    await page.keyboard.press("Escape");
    await expect.poll(f.open).toBe(false);
    await expect.poll(() => focused(f.ball)).toBe(true);

    // Closed, ↓ outside the rows moves the current row as before.
    await page.evaluate(() =>
      (document.activeElement as HTMLElement | null)?.blur(),
    );
    const second = await page
      .locator(".paper-row")
      .nth(1)
      .getAttribute("aria-label");
    await page.keyboard.press("ArrowDown");
    await expect
      .poll(() =>
        page.locator(".paper-row[data-previewed]").getAttribute("aria-label"),
      )
      .toBe(second);

    // Files dragged in for the library: the ball swells; the words are
    // the pointer's own label, not repeated beside the ball.
    await page.evaluate(() => {
      const data = new DataTransfer();
      data.items.add(new File(["%PDF"], "a.pdf", { type: "application/pdf" }));
      // Coming into the window from outside, as a drag from the desktop does.
      for (const type of ["dragenter", "dragover"])
        document.body.dispatchEvent(
          new DragEvent(type, {
            dataTransfer: data,
            bubbles: true,
            cancelable: true,
            clientX: 600,
            clientY: 400,
          }),
        );
    });
    const corner = page.locator(".find-corner");
    await expect.poll(() => corner.getAttribute("data-catching")).toBe("true");
    expect(await corner.locator(".find-say").count()).toBe(0);
    await page.locator(".file-drop-label").waitFor();
    await page.keyboard.press("Escape");
    await expect.poll(() => corner.getAttribute("data-catching")).toBe(null);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120_000);

it("hands the lines on: what was taken away is not sent, the panel is locked meanwhile and an earlier handing never closes a later opening, the draft goes once sent, a result not confirmed says so as 指定文献 does; then the ring, the chip above the panel and the ball, the number added, and 按主题发现 asked first (page specs “文献库 → ‘找’球”)", async () => {
  // Recognition waits until let go, so the ball's ring can be seen turning.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const sources = lookupSources([UNIQUE], () => held);
  const w = await nextWorkspace({ core: sources.core });
  try {
    const page = w.page;
    const f = finder(page);
    const data = /\/api\/v1\/intake\/batches\/[^/?]+\/data(?:\?|$)/u;
    // The data step answers only when let go.
    let answer = () => {};
    const answered = new Promise<void>((resolve) => (answer = resolve));
    await page.route(data, async (route) => {
      await answered;
      await route.continue();
    });
    await f.ball.click();
    await f.dialog.waitFor();
    await paste(
      f.box,
      [
        "https://doi.org/10.5555/lookup-unique",
        "arXiv:2401.01234",
        "PMID: 12346",
      ].join("\n"),
    );
    await expect.poll(() => f.lines.count()).toBe(3);
    // Backspace, then 加入 at once, before the line has finished leaving.
    const sent = page.waitForRequest(
      (request) => request.method() === "POST" && data.test(request.url()),
    );
    await f.box.press("Backspace");
    await f.add.dispatchEvent("click");
    expect((await sent).postDataJSON().request).toEqual({
      sequence: 0,
      data: "https://doi.org/10.5555/lookup-unique\narXiv:2401.01234",
    });
    // Meanwhile nothing changes; closed and opened again, it is still so.
    expect(await f.box.getAttribute("readonly")).toBe("");
    expect(
      await f.panel
        .getByRole("button", { name: /^去掉/u })
        .first()
        .isDisabled(),
    ).toBe(true);
    await page.keyboard.press("Escape");
    await expect.poll(f.open).toBe(false);
    await f.ball.click();
    await f.dialog.waitFor();
    await f.box.press("x");
    expect(await f.box.inputValue()).toBe("");
    answer();
    // Sent: the draft is gone, and this later opening stays open.
    await expect.poll(() => f.lines.count()).toBe(0);
    await page.waitForTimeout(300);
    expect(await f.open()).toBe(true);
    await page.unroute(data);
    // While it is recognized the ring turns; “进行中” stands above the
    // open panel, then above the ball, right edges aligned.
    const wrap = page.locator(".find-corner .ball-wrap");
    await expect.poll(() => wrap.getAttribute("data-busy")).toBe("true");
    const chip = page.locator(".progress-chip");
    await chip.waitFor();
    await page.waitForTimeout(400);
    const [c0, p0] = await Promise.all([
      chip.boundingBox(),
      f.panel.boundingBox(),
    ]);
    expect(c0!.y + c0!.height).toBeLessThanOrEqual(p0!.y);
    await page.keyboard.press("Escape");
    await expect.poll(f.open).toBe(false);
    // Settled above the ball: 12 px between, right edges aligned.
    const gaps = async () => {
      const [c, b] = await Promise.all([chip.boundingBox(), f.place()]);
      return [
        Math.abs(b!.y - (c!.y + c!.height) - 12) <= 1,
        Math.abs(c!.x + c!.width - (b!.x + b!.width)) <= 1,
      ];
    };
    await expect.poll(gaps).toEqual([true, true]);
    release();
    await expect
      .poll(() => wrap.getAttribute("data-busy"), { timeout: 30_000 })
      .toBe(null);
    await expect
      .poll(() =>
        page.locator(".find-corner .ball-count[data-on]").textContent(),
      )
      .toBe("1");

    // A result that cannot be confirmed: said as 指定文献 says it, kept.
    await page.route(
      /\/intake\/batches\/[^/?]+\/(?:preview|cancel|status)(?:\?|$)/u,
      (route) => route.abort("failed"),
    );
    await f.ball.click();
    await f.dialog.waitFor();
    await f.box.fill("PMID: 777777");
    await f.add.click();
    await expect
      .poll(() => f.panel.locator(".ui-error-notice").innerText())
      .toContain("本次查找的结果未能确认，请在批次记录中查看后再重新查找");
    expect(await f.box.inputValue()).toBe("PMID: 777777");
    expect(await f.open()).toBe(true);
    await page.unroute(
      /\/intake\/batches\/[^/?]+\/(?:preview|cancel|status)(?:\?|$)/u,
    );

    // 按主题发现: one title, its topic asked about before anything starts.
    await f.box.fill(TOPIC);
    await expect
      .poll(() => f.hint.textContent())
      .toBe("可以当作一篇的标题加入，也可以按这个主题去发现");
    const topic = f.panel.getByRole("button", { name: "按主题发现" });
    await topic.click();
    const confirm = page.getByRole("dialog", { name: "确认发现文献" });
    await confirm.waitFor();
    expect(await confirm.innerText()).toContain(
      `处理范围：“${TOPIC}” · 每个来源最多 200 条`,
    );
    // Cancelled, the focus is back in the box, the panel as it was.
    await confirm.getByRole("button", { name: "取消", exact: true }).click();
    await confirm.waitFor({ state: "detached" });
    await expect.poll(() => focused(f.box)).toBe(true);
    expect(await f.box.inputValue()).toBe(TOPIC);
    await topic.click();
    await confirm.waitFor();
    const run = page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname === "/api/discovery",
    );
    await confirm
      .getByRole("button", { name: "开始发现", exact: true })
      .click();
    expect((await run).postDataJSON()).toMatchObject({
      query: TOPIC,
      scan_limit: 200,
    });
    expect(w.errors).toEqual([]);
  } finally {
    release();
    await w.close();
  }
}, 120_000);

it("adds into the folder it is opened in: the panel says “放进「new」”, the batch carries the folder, the paper already in the library and the new one both go in; chosen “只放进文献库”, the next paper stays out (page specs “文献库 → ‘找’球”)", async () => {
  const sources = lookupSources([UNIQUE, OTHER]);
  let folder = "";
  const w = await nextWorkspace({
    core: sources.core,
    setup: async (env) => {
      folder = parseFolderNode(
        await env.app.folders.manage({
          operation: "create",
          request: { name: "new", parent_id: null, position: null },
        }),
      ).folder_id;
    },
  });
  try {
    const page = w.page;
    const f = finder(page);
    // The DOIs of the papers in the folder, by the service.
    const inFolder = async () =>
      (
        await w.env.app.library.search({
          query: { folder: { id: folder, include_descendants: false } },
          limit: 50,
        })
      ).items
        .map((item) => item.literature.metadata.identifiers[0]?.value)
        .sort();
    // Each batch the ball makes, as asked and as the service named it.
    const created = () =>
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === "/api/v1/intake/batches",
      );
    const finished = async (response: Awaited<ReturnType<typeof created>>) => {
      const id = (
        (await response.json()) as { result: { batch: { batch_id: string } } }
      ).result.batch.batch_id;
      await expect
        .poll(async () => (await w.env.app.importSessions.status(id)).state, {
          timeout: 30_000,
        })
        .toBe("finished");
      return response.request().postDataJSON().request as {
        folder_ids?: string[];
      };
    };

    // Outside a folder the results go into the library only.
    await f.ball.click();
    await f.dialog.waitFor();
    expect(await f.panel.locator("header .find-place").textContent()).toBe(
      "放进文献库",
    );
    await page.keyboard.press("Escape");
    await expect.poll(f.open).toBe(false);

    await page
      .locator(`.folder-row[data-folder-id="${folder}"] .folder-name`)
      .click();
    await expect.poll(() => decodeURIComponent(page.url())).toContain(folder);
    await f.ball.click();
    await f.dialog.waitFor();
    const place = f.panel.getByRole("button", { name: "放进「new」" });
    await place.waitFor();
    await paste(
      f.box,
      [`doi:${FIXTURE_DOI}`, "https://doi.org/10.5555/lookup-unique"].join(
        "\n",
      ),
    );
    await expect.poll(() => f.add.textContent()).toBe("加入 2 篇");
    await expect
      .poll(() => f.hint.textContent())
      .toBe("其中 1 篇库里已有，加入时只放进文件夹");
    let made = created();
    await f.add.click();
    expect((await finished(await made)).folder_ids).toEqual([folder]);
    // The new paper and the one already in the library are both in “new”.
    await expect
      .poll(inFolder)
      .toEqual([FIXTURE_DOI, "10.5555/lookup-unique"].sort());
    await expect
      .poll(() => page.locator(".paper-row").count(), { timeout: 20_000 })
      .toBe(2);

    // Another place for this opening: only the library.
    await f.ball.click();
    await f.dialog.waitFor();
    await place.click();
    const choose = page.getByRole("dialog", {
      name: "放入文件夹",
      exact: true,
    });
    await choose
      .getByRole("button", { name: /文件夹/u })
      .and(page.locator('[aria-haspopup="listbox"]'))
      .click();
    await page
      .getByRole("option", { name: "只放进文献库", exact: true })
      .click();
    await choose
      .getByRole("button", { name: "只放进文献库", exact: true })
      .click();
    await choose.waitFor({ state: "detached" });
    expect(await f.open()).toBe(true);
    expect(await f.panel.locator("header .find-place").textContent()).toBe(
      "放进文献库",
    );
    await f.box.fill("https://doi.org/10.5555/lookup-other");
    made = created();
    await f.add.click();
    expect((await finished(await made)).folder_ids).toBeUndefined();
    expect(
      (await w.env.app.library.search({ query: {} })).items.some(
        (item) =>
          item.literature.metadata.identifiers[0]?.value ===
          "10.5555/lookup-other",
      ),
    ).toBe(true);
    expect(await inFolder()).toEqual(
      [FIXTURE_DOI, "10.5555/lookup-unique"].sort(),
    );
    // Opened again, the place follows the folder in view once more.
    await f.ball.click();
    await f.dialog.waitFor();
    await place.waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120_000);
