import { chromium } from "playwright";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import {
  drawFrames,
  serveTasks,
  uuid,
  type TaskScene,
} from "./task-page-fixture.js";
import {
  DISCOVERY,
  EXPIRED,
  FULL_TEXT,
  MANY,
  PARSING,
  PDF,
  RUNNING,
  taskScene,
} from "./task-page-scenes.js";

/** Page specs “任务详情”. */
it("opens the wide page at the panel's paper, walks its papers and the Agent's steps by keys, and goes back to the panel", async () => {
  const w = await nextWorkspace(),
    browser = await chromium.launch({ headless: true });
  try {
    const page = w.page;
    const { asked } = await serveTasks(
      page,
      taskScene(false, await drawFrames(browser)),
    );
    await page.addInitScript(() => {
      const kept = new Set<string>();
      Object.assign(window, { keptUrls: kept });
      const make = URL.createObjectURL.bind(URL),
        drop = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = (blob: Blob) => {
        const url = make(blob);
        kept.add(url);
        return url;
      };
      URL.revokeObjectURL = (url: string) => {
        kept.delete(url);
        drop(url);
      };
    });
    const at = (name: string) => new URL(page.url()).searchParams.get(name);
    await page.goto(`${w.origin}/?view=task`);
    const row = page.locator(`[data-outcome="${uuid(PDF)}"]`);
    // Beside the list the paper without success unfolds, and says why.
    await row.getByRole("button", { name: /^补 PDF/u }).click();
    await expect.poll(() => at("paper")).toBe("target-1");
    expect(at("papers")).toBe("unsuccessful");
    const cause = page.getByRole("region", { name: "未成功的原因" });
    await cause.waitFor();
    expect(await cause.textContent()).toContain("书目里的 DOI 打不开");
    expect(await cause.getByRole("button").allTextContents()).toEqual([
      "修改 DOI",
      "上传 PDF",
    ]);
    await page.locator(".step-picture img").waitFor();
    await page.getByText("只看未成功的 1 篇").click();
    await page.locator('[data-paper="target-1"]').click();
    await page.getByRole("button", { name: "放大" }).click();
    await page.locator(".task-page-detail").waitFor();
    const chosen = page.locator('.paper-list [aria-current="true"]');
    expect(await chosen.getAttribute("data-paper")).toBe("target-1");

    // Down to the paper the Agent got, its steps in plain words.
    await page.keyboard.press("ArrowDown");
    await expect.poll(() => at("paper")).toBe("target-2");
    const steps = page.locator(".paper-process button.process-row");
    await steps.first().waitFor();
    expect(await page.locator(".paper-process").textContent()).not.toMatch(
      /click-element|navigation|frame-/u,
    );
    const current = page.locator('.process-row[aria-current="step"]');
    await page.locator(".step-picture-ring").waitFor();
    expect(await current.textContent()).toContain("点击“Open PDF”");
    // A step after it kept no picture, and says so.
    await page.keyboard.press("ArrowRight");
    await page.getByText("这一步没有截图").waitFor();
    for (let n = 0; n < 6; n++) await page.keyboard.press("ArrowLeft");
    expect(await current.textContent()).toContain("打开 pubs.acs.org");
    await steps.nth(1).click();
    await page.locator(".step-picture img").waitFor();
    // One picture's address is kept, the one on the screen.
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { keptUrls: Set<string> }).keptUrls.size,
        ),
      )
      .toBe(1);
    expect(asked.some((path) => path.includes("browser-frames"))).toBe(true);

    // The picture gives the box back first, then the page the list, with the
    // task beside it at the paper and the step looked at last.
    const step = at("step");
    expect(step).not.toBeNull();
    await page.getByRole("button", { name: "只看画面" }).click();
    await page.getByRole("button", { name: "还原" }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "只看画面" }).waitFor();
    await page.keyboard.press("Escape");
    await row.waitFor();
    expect(at("wide")).toBeNull();
    expect([at("task"), at("paper"), at("step")]).toEqual([
      uuid(PDF),
      "target-2",
      step,
    ]);
    await page.locator(".task-panel .step-picture img").waitFor();
    // Back and forth are the browser's own.
    await page.goBack();
    await expect.poll(() => at("wide")).toBe("1");
    await page.goForward();
    await expect.poll(() => at("wide")).toBeNull();
    expect(w.errors).toEqual([]);
  } finally {
    await browser.close();
    await w.close();
  }
}, 90_000);

it("keeps the chosen paper and what is typed at while a running task moves on", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    const scene: TaskScene = taskScene(true, []);
    await serveTasks(page, scene);
    await page.goto(`${w.origin}/?view=task&task=${uuid(RUNNING)}`);
    const third = page.locator('[data-paper="target-3"]');
    await third.click();
    await third.focus();
    // Two papers end: the order changes, the choice does not.
    const running = scene.details![uuid(RUNNING)]!;
    scene.details = {
      ...scene.details,
      [uuid(RUNNING)]: {
        ...running,
        papers: [...running.papers!].reverse().map((one) => ({
          ...one,
          state: one.state === "queued" ? "queued" : "done",
        })),
      },
    };
    await expect
      .poll(
        () =>
          page
            .locator(".paper-list [data-paper]")
            .first()
            .getAttribute("data-paper"),
        { timeout: 20_000 },
      )
      .toBe("target-6");
    expect(await third.getAttribute("aria-current")).toBe("true");
    expect(await third.evaluate((node) => node.matches(":focus"))).toBe(true);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60_000);

it("tells a full text by its steps, a search by its sources, a cleaned record by what is left, and 300 papers a part at a time", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    await serveTasks(page, taskScene(true, []));
    const open = (n: number, more = "") =>
      page.goto(`${w.origin}/?view=task&task=${uuid(n)}${more}`);
    await open(FULL_TEXT);
    const table = page.locator(".step-table");
    await table.waitFor();
    // One paper: no list of one.
    expect(await page.locator(".paper-list").count()).toBe(0);
    const line = (name: string) =>
      table
        .locator("tbody tr")
        .filter({ has: page.getByRole("rowheader", { name, exact: true }) });
    expect(await line("校对").locator("td").first().textContent()).toBe(
      "7 页全部通过，改正 62 处",
    );
    expect(await line("译文对照").count()).toBe(1);
    await line("要点").getByRole("button", { name: "查看要点" }).click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("reader"))
      .not.toBeNull();

    // Under way: the step it is on, the page of it, and those to come.
    await open(PARSING);
    await line("校对").waitFor();
    expect(await line("校对").locator("td").first().textContent()).toBe(
      "正在校对 · 第 5 / 18 页",
    );
    expect(await page.locator(".task-head-line").textContent()).toContain(
      "正在校对 · 第 5 / 18 页",
    );
    expect(await line("标签").locator("td").first().textContent()).toBe("等待");

    await open(DISCOVERY);
    const sources = page.getByRole("region", { name: "按来源" });
    await sources.waitFor();
    const told = (await sources.locator("tbody tr").allTextContents()).map(
      (text) => text.trim(),
    );
    expect(told).toEqual([
      "OpenAlex312 条168",
      "返回 400 条 · 占全部结果的 74% · 已达扫描上限，未读完",
      "Semantic Scholar140 条52",
      "返回 152 条 · 占全部结果的 33%",
      "Crossref96 条21",
      "占全部结果的 23%",
      "Web of Science0 条01",
      "请求失败 · 密钥被拒绝",
    ]);
    expect(await sources.textContent()).toContain(
      "共返回 648 条 · 新增 241 篇 · 合并到已有 180 篇 · 未采用 3 条",
    );
    await page.getByRole("button", { name: "在文献池查看" }).waitFor();

    await open(EXPIRED);
    await page.getByText("Agent 的步骤已过期清理").waitFor();
    expect(await page.locator(".task-picture").count()).toBe(0);

    await open(MANY);
    const papers = page.locator(".paper-list li");
    await expect.poll(() => papers.count()).toBe(50);
    await page.getByRole("button", { name: "更多文献" }).click();
    await expect.poll(() => papers.count()).toBe(100);
    await page.getByText("只看未成功的 12 篇").click();
    await expect.poll(() => papers.count()).toBe(12);
    // A title's markup is set, not written.
    expect(await papers.nth(4).locator("i").textContent()).toBe("ortho");
    expect(await papers.nth(4).textContent()).not.toContain("<i>");
    // “补 PDF” of the list opens the same twelve.
    expect(new URL(page.url()).searchParams.get("papers")).toBe("unsuccessful");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90_000);

it("writes a code it does not know as something not known, never the code alone", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    const scene = taskScene(false, []);
    const detail = scene.details![uuid(PDF)]!;
    await serveTasks(page, {
      ...scene,
      details: {
        ...scene.details,
        [uuid(PDF)]: {
          ...detail,
          processes: {
            "target-1": {
              cause: {
                code: "failed",
                detail: "quux-exploded",
                step: null,
                source: "a-new-source",
                doi: null,
                actions: ["upload-pdf"],
              },
              sources: [
                {
                  source: "a-new-source",
                  stage: "general-api",
                  run: 1,
                  started_at: new Date().toISOString(),
                  finished_at: new Date().toISOString(),
                  elapsed_ms: 10,
                  result: "failed",
                  code: "quux-exploded",
                  http_status: null,
                },
              ],
            },
          },
        },
      },
    });
    await page.goto(`${w.origin}/?view=task&task=${uuid(PDF)}&paper=target-1`);
    const process = page.locator(".paper-process");
    await process.locator(".task-cause").waitFor();
    for (const text of await process.locator("h3, p, span").allTextContents())
      expect(text.trim()).not.toBe("quux-exploded");
    expect(await process.locator(".task-cause h3").textContent()).toMatch(
      /\p{Script=Han}/u,
    );
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60_000);
