import { parseFolderNode } from "@sciretriever/contracts";
import type { Page, Request, Route } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addAbstracted,
  extractMethod,
  openPage,
  paper,
  query,
  row,
  searchPath,
  searchWorkspace,
  text,
  TITLES,
} from "./search-evidence-fixture.js";

// Page specs “搜索结果”: what stays on screen while something else is read,
// and that what is done with a search is done with the same search.
let w: Awaited<ReturnType<typeof searchWorkspace>>;
let folder = "";
beforeAll(async () => {
  w = await searchWorkspace();
  const ids = await addAbstracted(w.env, 60);
  const { folders } = w.env.app;
  folder = parseFolderNode(
    await folders.manage({
      operation: "create",
      request: { name: "规划研究" },
    }),
  ).folder_id;
  await folders.manage({
    operation: "add",
    request: { folder_id: folder, literature_ids: ids },
  });
}, 120_000);
afterAll(async () => {
  await w?.close();
});

const open = (path: string, use: (page: Page) => Promise<void>) =>
  openPage(w, path, use);
const EVIDENCE = "/api/v1/query/search-evidence";
const collected = (words: string, more = {}) =>
  searchPath(words, { collection_scope: "collected", ...more });
const place = (page: Page, name: string) =>
  page
    .getByRole("tablist", { name: "命中位置" })
    .getByRole("tab", { name: new RegExp(`^${name}`, "u") });
const why = (page: Page, name: keyof typeof TITLES) =>
  row(page, name).locator(".paper-evidence");
const column = (page: Page) => page.getByRole("region", { name: "文献预览" });
const request = (sent: Request) =>
  (sent.postDataJSON() as { request: Record<string, unknown> }).request;
/** Every request to one path from now on. */
function watch(page: Page, path: string) {
  const sent: Record<string, unknown>[] = [];
  page.on("request", (item) => {
    if (new URL(item.url()).pathname === path) sent.push(request(item));
  });
  return sent;
}
/** Holds the requests to one path from now on until `release`. */
async function hold(
  page: Page,
  path: string,
  then: (route: Route) => Promise<void> = (route) => route.continue(),
) {
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  await page.route(
    (url) => url.pathname === path,
    async (route) => {
      await held;
      await then(route);
    },
  );
  return () => release();
}
type Item = Record<
  "passages" | "results",
  { total: number; best: Record<string, unknown> | null } | null
> & { literature_id: string };
/** The service's own evidence, with something of it changed. */
const changed = (change: (item: Item) => void) => async (route: Route) => {
  const response = await route.fetch();
  const value = (await response.json()) as { result: { items: Item[] } };
  value.result.items.forEach(change);
  await route.fulfill({ response, json: value });
};

describe("evidence stays with its paper", () => {
  it("keeps every other line when a paper leaves the list, and asks only for the ones not asked about", async () => {
    await open("/", async (page) => {
      // Here only the list changes; what a change of the materials does is
      // the next case.
      await page.addInitScript(() => {
        const on = EventSource.prototype.addEventListener;
        EventSource.prototype.addEventListener = function (
          this: EventSource,
          ...all: Parameters<typeof on>
        ) {
          if (all[0] !== "materials") on.apply(this, all);
        } as typeof on;
      });
      const asked = watch(page, EVIDENCE);
      await page.goto(
        `${w.origin}${searchPath("retrosynthesis", { folder: { id: folder, include_descendants: true } })}`,
      );
      await page.locator(".paper-evidence").nth(3).waitFor();
      const before = asked.flatMap((item) => item.literature_ids as string[]);
      expect(before.length).toBeGreaterThanOrEqual(50);
      asked.length = 0;
      // Every frame from here on: how few lines there ever were.
      await page.evaluate(() => {
        const seen = window as unknown as { fewest: number };
        seen.fewest = Infinity;
        const look = () => {
          seen.fewest = Math.min(
            seen.fewest,
            document.querySelectorAll(".paper-evidence").length,
          );
          requestAnimationFrame(look);
        };
        look();
      });
      const first = page.locator(".paper-row").first();
      const title = await first.locator(".paper-title").innerText();
      await first.locator(".paper-citation").click({ button: "right" });
      await page.getByRole("menuitem", { name: "移出「规划研究」" }).click();
      await expect
        .poll(() =>
          page
            .locator(".paper-row .paper-title")
            .getByText(title, { exact: true })
            .count(),
        )
        .toBe(0);
      await page.waitForTimeout(500);
      const lines = await page.locator(".paper-evidence").count();
      const fewest = await page.evaluate(
        () => (window as unknown as { fewest: number }).fewest,
      );
      expect(fewest).toBeGreaterThanOrEqual(lines - 1);
      const after = asked.flatMap((item) => item.literature_ids as string[]);
      expect(after.filter((id) => before.includes(id))).toEqual([]);
      expect(after.length).toBeLessThanOrEqual(1);
    });
  });

  it(
    "is read again when a result is saved, and stands until the answer is there",
    () =>
      open(
        searchPath("retrosynthesis", { match_in: "passage" }),
        async (page) => {
          await row(page, "flow").locator(".paper-citation").click();
          await why(page, "flow").waitFor();
          const before = await page.locator(".paper-evidence").allInnerTexts();
          // The page knows of changes from the first state the server tells it,
          // up to 3 s after it opens.
          await page.waitForTimeout(4000);
          const asked = watch(page, EVIDENCE);
          const release = await hold(page, EVIDENCE);
          await extractMethod(w.env, paper.flow);
          await expect
            .poll(() => asked.length, { timeout: 20_000 })
            .toBeGreaterThan(0);
          await page.waitForTimeout(300);
          expect(await page.locator(".paper-evidence").allInnerTexts()).toEqual(
            before,
          );
          expect(await text(column(page))).not.toContain("加工结果");
          release();
          await expect
            .poll(() => text(column(page)))
            .toContain("加工结果 1 条");
        },
      ),
    40_000,
  );

  it("shows the current paper by the words it was found by until the next search is there", () =>
    open(collected("retrosynthesis"), async (page) => {
      await row(page, "benchmark").locator(".paper-citation").click();
      const hits = column(page).locator(".paper-hits").first();
      const marks = () =>
        column(page)
          .getByRole("region", { name: "摘要" })
          .locator("mark")
          .allInnerTexts();
      await expect.poll(() => text(hits)).toMatch(/^正文里 16 处/u);
      const passages = watch(page, "/api/v1/query/search-evidence-passages");
      const release = await hold(page, "/api/v1/query/search");
      const box = page.getByRole("searchbox").first();
      await box.fill("benchmarks");
      await box.press("Enter");
      await page.waitForTimeout(500);
      expect(await marks()).toEqual(["retrosynthesis"]);
      expect(await text(hits)).toMatch(/^正文里 16 处/u);
      expect(passages).toEqual([]);
      release();
      await expect.poll(marks).toEqual(["benchmarks"]);
      expect(passages.every((item) => item.query === "benchmarks")).toBe(true);
    }));

  it("draws the rows of the place before as they were until the new list is there", () =>
    open(searchPath("retrosynthesis"), async (page) => {
      await page.locator(".paper-evidence").first().waitFor();
      await page.waitForTimeout(300);
      const shown = async () => [
        await page.locator(".paper-row").allInnerTexts(),
        await page.locator(".paper-section-head").count(),
      ];
      const before = await shown();
      const release = await hold(page, "/api/v1/query/search");
      await place(page, "正文").click();
      await page.waitForTimeout(500);
      expect(await shown()).toEqual(before);
      release();
      await expect.poll(async () => (await shown())[1]).toBe(0);
      expect(await page.locator(".paper-row").count()).toBe(5);
    }));

  it("only leaves the line out when it cannot be read, or one of it is not sound", () =>
    open("/", async (page) => {
      const pages = (url: URL) => url.pathname === EVIDENCE;
      await page.route(pages, (route) =>
        route.fulfill({
          status: 500,
          json: { protocol_version: 1, code: "internal" },
        }),
      );
      const failed = page.waitForResponse((r) => r.url().includes(EVIDENCE));
      await page.goto(`${w.origin}${collected("retrosynthesis")}`);
      await failed;
      await row(page, "benchmark").locator(".paper-citation").click();
      await column(page).getByRole("region", { name: "摘要" }).waitFor();
      await page.waitForTimeout(1500);
      expect(await page.locator(".paper-evidence, .paper-hits").count()).toBe(
        0,
      );
      expect(await page.getByRole("alert").count()).toBe(0);
      await page.unroute(pages);
      await page.route(
        pages,
        changed(({ literature_id, passages }) => {
          if (literature_id === paper.flow) passages!.best!.matches = [[9, 3]];
        }),
      );
      await page.goto(
        `${w.origin}${searchPath("retrosynthesis", { match_in: "passage" })}`,
      );
      await why(page, "benchmark").waitFor();
      expect(await why(page, "flow").count()).toBe(0);
      expect(await page.locator(".paper-evidence").count()).toBe(4);
    }));

  it("is a cell of its row in the table, and a link in it", () =>
    open(
      searchPath("retrosynthesis", { match_in: "passage" }),
      async (page) => {
        await page.getByRole("button", { name: "显示", exact: true }).click();
        await page.getByText("表格", { exact: true }).click();
        await page.keyboard.press("Escape");
        const cell = row(page, "flow")
          .getByRole("cell")
          .filter({ has: page.locator(".paper-evidence") });
        await cell.waitFor();
        expect(await cell.getByRole("link").count()).toBe(1);
      },
    ));

  it("shows a formula as it is written when the typesetting cannot be loaded", () =>
    open("/", async (page) => {
      const refused: string[] = [];
      await page.route(
        (url) => /\/(?:markdown|katex)[^/]*\.js$/u.test(url.pathname),
        (route) => {
          refused.push(route.request().url());
          return route.abort();
        },
      );
      await page.goto(`${w.origin}${searchPath("space group")}`);
      await why(page, "generation").waitFor();
      await expect.poll(() => refused.length).toBeGreaterThan(0);
      await expect
        .poll(() => why(page, "generation").textContent())
        .toContain("P2_{1}2_{1}2_{1}");
      expect(await page.locator(".paper-row").count()).toBeGreaterThan(0);
    }));
});

describe("where the words are looked for is the search's own", () => {
  it("takes words that name no place as the contract does, says so, and is one press from the rest", () =>
    open(
      `/?view=lib&query=${encodeURIComponent(JSON.stringify({ text: "retrosynthesis" }))}`,
      async (page) => {
        await place(page, "正文 5").waitFor();
        expect(
          await place(page, "书目与摘要").getAttribute("aria-selected"),
        ).toBe("true");
        expect(query(page).match_in).toBe("bibliography");
        expect(await row(page, "flow").count()).toBe(0);
        await place(page, "正文").click();
        await row(page, "flow").waitFor();
      },
    ));

  it(
    "fixes, exports and fetches exactly what is listed",
    () =>
      open(
        searchPath("retrosynthesis", { match_in: "passage" }),
        async (page) => {
          await why(page, "flow").waitFor();
          const listed = async () =>
            (
              await page.locator(".paper-row .paper-title").allInnerTexts()
            ).sort();
          const titles = await listed();
          expect(titles).toHaveLength(5);
          const batch = async (name: string) => {
            await page
              .getByRole("button", { name: "批量操作", exact: true })
              .click();
            await page.getByRole("menuitem", { name, exact: true }).click();
          };
          const exported: string[] = [];
          page.on("request", (sent) => {
            if (new URL(sent.url()).pathname === "/api/library/bibliography")
              exported.push(
                (sent.postDataJSON() as { literature_id: string })
                  .literature_id,
              );
          });
          await batch("导出…");
          const dialog = page.getByRole("dialog");
          await dialog
            .getByRole("button", { name: "导出 5 篇", exact: true })
            .click();
          await expect.poll(() => exported.length).toBe(5);
          expect([...exported].sort()).toEqual(
            [
              paper.benchmark,
              paper.strategies,
              paper.generation,
              paper.flow,
              paper.cited,
            ].sort(),
          );
          await dialog
            .getByRole("button", { name: "关闭", exact: true })
            .click();
          await dialog.waitFor({ state: "detached" });
          const fixed = watch(page, "/api/v1/maintenance/snapshots");
          const searched = query(page);
          await batch("生成快照");
          const conditions = page.getByLabel("快照生成条件");
          await conditions.waitFor();
          expect(fixed).toHaveLength(1);
          expect(fixed[0]).toMatchObject({ kind: "query", query: searched });
          expect(searched.match_in).toBe("passage");
          expect(await text(conditions)).toBe(
            "生成条件 关键词 retrosynthesis 命中位置 正文",
          );
          for (const title of titles)
            expect(await page.getByText(title).count(), title).toBeGreaterThan(
              0,
            );

          // A paper with a text has its PDF: fetching is asked for of the
          // bibliographies.
          await page.goto(
            `${w.origin}${collected("chemistry", { match_in: "bibliography" })}`,
          );
          await row(page, "abstracted").waitFor();
          const found = await listed();
          const previews = watch(page, "/api/v1/query/acquire-pdf-preview");
          await batch("获取 PDF…");
          await dialog
            .getByRole("button", { name: "高级选项", exact: true })
            .click();
          await dialog
            .getByRole("checkbox", { name: "保存后立即执行", exact: true })
            .press("Space");
          expect(previews.at(-1)!.selector).toMatchObject({
            kind: "query",
            query: query(page),
          });
          await dialog.getByRole("button", { name: /^获取 \d+ 篇$/u }).click();
          await dialog
            .getByRole("button", { name: "查看任务", exact: true })
            .click();
          const scope = page.locator(".task-scope");
          await expect
            .poll(() => text(scope))
            .toContain("搜索：chemistry；命中位置：书目与摘要");
          // The three papers listed: one to fetch, two that have their PDF.
          expect(found.sort()).toEqual(
            [TITLES.benchmark, TITLES.cited, TITLES.abstracted].sort(),
          );
          expect(await text(scope)).toContain("处理 1 篇 跳过 2 篇已有 PDF");
          const saved = (await w.env.app.jobs!.listJobs(20))
            .map((job) => JSON.stringify(job))
            .filter((job) => job.includes('"chemistry"'));
          expect(saved).toHaveLength(1);
          expect(saved[0]).toContain('"match_in":"bibliography"');
        },
      ),
    60_000,
  );

  it("says where a paper's other results are, and opens them with the words", () =>
    open("/", async (page) => {
      await page.route(
        (url) => url.pathname === EVIDENCE,
        changed(({ results }) => {
          if (results?.best) results.total = 3;
        }),
      );
      await page.goto(
        `${w.origin}${searchPath("retrosynthesis", { match_in: "result" })}`,
      );
      await row(page, "strategies").locator(".paper-citation").click();
      await column(page)
        .getByRole("link", { name: "其余 2 条在加工的算子结果里" })
        .click();
      const box = page.getByRole("searchbox", {
        name: "检索已有结果",
        exact: true,
      });
      expect(await box.inputValue()).toBe("retrosynthesis");
      await page
        .locator(".result-list")
        .getByText("Retrosynthesis with a beam of 50 routes")
        .first()
        .waitFor();
      // Back from one of them, the same words.
      await page.getByRole("button", { name: "打开结果" }).first().click();
      await page.getByRole("button", { name: "全部结果" }).click();
      await expect.poll(() => box.inputValue()).toBe("retrosynthesis");
    }));
});
