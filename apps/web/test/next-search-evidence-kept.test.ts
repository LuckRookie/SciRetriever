import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { parseFolderNode } from "@sciretriever/contracts";
import type { Page, Request, Route } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { insertPassageRow } from "../../server/test/unified-search-fixture.js";
import {
  addAbstracted,
  extractMethod,
  openPage,
  paper,
  put,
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

/** The page hears of changed materials from the test alone, by the answer. */
async function steer(page: Page) {
  await page.addInitScript(() => {
    const on = EventSource.prototype.addEventListener;
    let state = 0;
    EventSource.prototype.addEventListener = function (
      this: EventSource,
      ...all: Parameters<typeof on>
    ) {
      if (all[0] !== "materials") return on.apply(this, all);
      const hear = all[1] as (event: MessageEvent) => void;
      const tell = () =>
        hear(
          new MessageEvent("materials", {
            data: JSON.stringify({ revision: String(state) }),
          }),
        );
      // The first state it hears is what later ones differ from; a new
      // connection hears the one there is.
      tell();
      Object.assign(window, {
        change: () => {
          state++;
          tell();
        },
      });
    } as typeof on;
  });
  return () =>
    page.evaluate(() => (window as unknown as { change: () => void }).change());
}

/** How many tables of evidence the page still holds on to. */
async function tables(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const { result: map } = await cdp.send("Runtime.evaluate", {
    expression: "Map.prototype",
  });
  // Garbage is collected first.
  const { objects } = await cdp.send("Runtime.queryObjects", {
    prototypeObjectId: map.objectId!,
  });
  const { result } = await cdp.send("Runtime.callFunctionOn", {
    objectId: objects.objectId!,
    functionDeclaration: `function () {
      return this.filter(
        (map) => map.values().next().value?.passages !== undefined,
      ).length;
    }`,
    returnByValue: true,
  });
  return result.value as number;
}

describe("evidence stays with its paper", () => {
  it("keeps every other line when a paper leaves the list, and asks only for the ones not asked about", async () => {
    await open("/", async (page) => {
      // Here only the list changes; what a change of the materials does is
      // the next case.
      await steer(page);
      const asked = watch(page, EVIDENCE);
      await page.goto(
        `${w.origin}${searchPath("retrosynthesis", { folder: { id: folder, include_descendants: true } })}`,
      );
      await page.locator(".paper-evidence").nth(3).waitFor();
      const papers = () =>
        asked.flatMap((item) => item.literature_ids as string[]);
      // Those in sight are asked for first, a few at a time; the rest follows.
      expect(asked[0]!.literature_ids).toHaveLength(5);
      await expect.poll(() => papers().length).toBeGreaterThanOrEqual(50);
      const before = papers();
      expect(new Set(before).size).toBe(before.length);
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

  it("reads again only what is on screen, once for changes close to each other, and never cuts a read off", async () => {
    await open("/", async (page) => {
      const change = await steer(page);
      const asked = watch(page, EVIDENCE);
      let cancelled = 0,
        changes = 0,
        slow = 0;
      page.on("requestfailed", (sent) => {
        if (new URL(sent.url()).pathname === EVIDENCE) cancelled++;
      });
      await page.route(
        (url) => url.pathname === EVIDENCE,
        async (route) => {
          // The answer says which state of the materials it was read from.
          const state = changes;
          const response = await route.fetch();
          const value = (await response.json()) as {
            result: { items: { abstract: unknown }[] };
          };
          for (const item of value.result.items)
            item.abstract = { snippet: `state ${state}.`, matches: [] };
          // Once longer than changes are gathered for, then than they are apart.
          const wait = state === 0 ? 0 : slow++ ? 1500 : 7000;
          await new Promise((done) => setTimeout(done, wait));
          await route.fulfill({ response, json: value }).catch(() => {});
        },
      );
      await page.goto(
        `${w.origin}${collected("retrosynthesis", { match_in: "bibliography" })}`,
      );
      const lines = page.locator(".paper-evidence");
      await lines.nth(3).waitFor();
      await page.mouse.move(700, 700);
      await expect
        .poll(
          async () => {
            await page.mouse.wheel(0, 2000);
            return asked.flatMap((item) => item.literature_ids as string[])
              .length;
          },
          { timeout: 20_000 },
        )
        .toBe(parseInt(await page.locator(".ui-page-count").innerText()));
      const last = asked.at(-1)!.literature_ids as string[];
      await page.mouse.wheel(0, -20_000);
      await page.waitForTimeout(500);
      const before = await lines.count();
      expect(before).toBeGreaterThan(3);
      asked.length = 0;
      for (; changes < 24; ) {
        changes++;
        await change();
        await page.waitForTimeout(400);
        expect(await lines.count()).toBe(before);
      }
      // The last change came while the page waited or read; it is read too.
      await expect
        .poll(() => lines.first().innerText(), { timeout: 20_000 })
        .toContain("state 24.");
      expect(cancelled).toBe(0);
      const papers = asked.flatMap((item) => item.literature_ids as string[]);
      expect(papers.filter((id) => id === papers[0]).length).toBeLessThan(4);
      expect(papers).not.toContain(last.at(-1));
      expect(await tables(page)).toBeLessThanOrEqual(4);
      // The others keep what they had until they are scrolled to, after a
      // paper was read as well.
      asked.length = 0;
      await page.getByRole("button", { name: "打开阅读" }).click();
      await page.locator(".react-reader").waitFor();
      await page.goBack();
      await lines.nth(3).waitFor();
      await page.waitForTimeout(1000);
      // At most the rest around them goes on where it was left.
      const again = asked.flatMap((item) => item.literature_ids as string[]);
      for (const id of papers.slice(0, 5)) expect(again).not.toContain(id);
      await page.mouse.move(700, 700);
      await page.mouse.wheel(0, 20_000);
      await expect.poll(() => lines.last().innerText()).toContain("state 0.");
      await expect
        .poll(() => lines.last().innerText(), { timeout: 20_000 })
        .toContain("state 24.");
      const read = asked.flatMap((item) => item.literature_ids as string[]);
      expect(read).toContain(last.at(-1));
      expect(new Set(read).size).toBe(read.length);
    });
  }, 60_000);

  it(
    "asks for each paper once, however it came into the list",
    () =>
      open("/", async (page) => {
        const change = await steer(page);
        const asked = watch(page, EVIDENCE);
        await page.goto(
          `${w.origin}${searchPath("retrosynthesis", { folder: { id: folder, include_descendants: true } })}`,
        );
        const lines = page.locator(".paper-evidence");
        await lines.nth(3).waitFor();
        const count = page.locator(".ui-page-count");
        const total = parseInt(await count.innerText());
        const papers = () =>
          asked.flatMap((item) => item.literature_ids as string[]).length;
        for (let n = 1; n <= 3; n++) {
          await page
            .locator(".paper-row .paper-citation")
            .first()
            .click({ button: "right" });
          await page
            .getByRole("menuitem", { name: "移出「规划研究」" })
            .click();
          await expect
            .poll(async () => parseInt(await count.innerText()))
            .toBe(total - n);
        }
        await page.mouse.move(700, 700);
        await page.mouse.wheel(0, 20_000);
        await expect.poll(papers).toBe(total);
        await page.waitForTimeout(500);
        expect(papers()).toBe(total);
        asked.length = 0;
        await change();
        // Only the fifty that hold what is on screen: the last of the list.
        await expect
          .poll(papers, { timeout: 20_000 })
          .toBeGreaterThanOrEqual(total - 3 - 50);
        await page.waitForTimeout(500);
        expect(papers()).toBeLessThanOrEqual(total - 3);
        expect(
          asked.every((item) => (item.literature_ids as string[]).length <= 15),
        ).toBe(true);
      }),
    40_000,
  );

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

  it(
    "says why its own search found a row while the two sections come one after the other",
    () =>
      open(searchPath("template"), async (page) => {
        const marks = () =>
          why(page, "strategies").locator("mark").allInnerTexts();
        await expect.poll(marks, { timeout: 20_000 }).toContain("template");
        let release = () => {};
        const held = new Promise<void>((done) => (release = done));
        await page.route(
          (url) => url.pathname === "/api/v1/query/search",
          async (route) => {
            const { query } = request(route.request()) as {
              query: { collection_scope?: string };
            };
            if (query.collection_scope === "candidates") await held;
            await route.continue();
          },
        );
        const box = page.getByRole("searchbox").first();
        await box.fill("chemically");
        await box.press("Enter");
        await expect.poll(marks, { timeout: 20_000 }).toEqual(["chemically"]);
        // The candidates are still those of the search before.
        expect(
          await page
            .locator(".paper-row", { hasText: "Pathway-Aware" })
            .count(),
        ).toBeGreaterThan(0);
        release();
        await expect
          .poll(() =>
            page.locator(".paper-row", { hasText: "Pathway-Aware" }).count(),
          )
          .toBe(0);
      }),
    60_000,
  );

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
          await page
            .locator(".task-head")
            .getByRole("button", { name: "更多", exact: true })
            .click();
          await page
            .getByRole("menuitem", { name: "范围", exact: true })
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

  it("marks the abstract as the service does, with one read, and moves none of its text", async () => {
    const id = "00000000-0000-0000-0000-000000009001",
      title = "Thin films for water splitting";
    await put(w.env, id, {
      title,
      year: 2021,
      abstract:
        "Façade coatings were grown at $10^{-3}$ Pa. The photo-catalytic films hold Fe<sub>2</sub>O<sub>3</sub> beside Fe(OH)<sub>3</sub> at p &lt; 0.05, and the facade kept its colour through every one of the weathering tests that followed. The same Fe2O3 films were later taken apart, and what was left of the façade was weighed again.",
    });
    await w.env.app.database.collectLiteratures([id]);
    await open("/", async (page) => {
      const PASSAGES = "/api/v1/query/search-evidence-passages";
      const asked = watch(page, PASSAGES);
      const abstract = column(page).getByRole("region", { name: "摘要" });
      const marks = async () =>
        (await abstract.locator("mark").allInnerTexts()).map((mark) =>
          mark.replace(/\s+/gu, ""),
        );
      /** Every character of the abstract with where it stands. */
      const set = () =>
        abstract.locator("p").evaluate((p) => {
          const walk = document.createTreeWalker(p, NodeFilter.SHOW_TEXT),
            range = document.createRange(),
            all: { char: string; x: number; y: number }[] = [];
          while (walk.nextNode()) {
            const { data } = walk.currentNode as Text;
            for (let i = 0; i < data.length; i++) {
              if (/\s/u.test(data[i]!)) continue;
              range.setStart(walk.currentNode, i);
              range.setEnd(walk.currentNode, i + 1);
              const { x, y } = range.getBoundingClientRect();
              all.push({ char: data[i]!, x, y });
            }
          }
          return all;
        });
      const release = await hold(page, PASSAGES);
      await page.goto(`${w.origin}${collected("facade Fe2O3")}`);
      await abstract.waitFor();
      await expect.poll(() => asked.length).toBe(1);
      // Its words are only in the abstract: not a section of no passages.
      await abstract.locator(".katex").nth(3).waitFor();
      const before = await set();
      expect(await marks()).toEqual([]);
      release();
      // Fe, 2, O and 3 are marked one by one: two of them are formulas.
      await expect.poll(async () => (await marks()).length).toBe(8);
      const all = await marks();
      expect([all[0], all[1], ...all.slice(5)]).toEqual([
        "Façade",
        "Fe",
        "facade",
        "Fe2O3",
        "façade",
      ]);
      // A mark splits the run it is in, which places what follows a fraction
      // of a pixel off; nothing moves by a whole one.
      const after = await set();
      expect(after.map((c) => c.char)).toEqual(before.map((c) => c.char));
      expect(
        after.filter(
          (c, i) =>
            Math.abs(c.x - before[i]!.x) >= 1 ||
            Math.abs(c.y - before[i]!.y) >= 1,
        ),
      ).toEqual([]);
      expect(await column(page).locator(".paper-hits").count()).toBe(0);
      expect(asked).toHaveLength(1);

      // Found in the text as well: the read of its passages has the abstract.
      asked.length = 0;
      await page.goto(`${w.origin}${collected("retrosynthesis")}`);
      await row(page, "benchmark").locator(".paper-citation").click();
      await expect.poll(marks).toEqual(["retrosynthesis"]);
      expect(
        asked.filter((item) => item.literature_id === paper.benchmark),
      ).toHaveLength(1);

      // It cannot be read: the abstract as it is, and no error.
      await page.route(
        (url) => url.pathname === PASSAGES,
        (route) =>
          route.fulfill({
            status: 500,
            json: { protocol_version: 1, code: "internal" },
          }),
      );
      const failed = page.waitForResponse((r) => r.url().includes(PASSAGES));
      await page.goto(`${w.origin}${collected("facade Fe2O3")}`);
      await failed;
      await expect.poll(() => text(abstract)).toContain("weighed again.");
      expect(await marks()).toEqual([]);
      expect(await page.getByRole("alert").count()).toBe(0);
    });
  }, 60_000);

  it("goes on to the earlier passages and results, and says no number it was not given", async () => {
    // More of both than one window reads (one more than its limit), each with
    // an earlier entry of the same paper; the earliest passage is another's.
    const db = new DatabaseSync(join(w.env.home, "catalog.sqlite"));
    try {
      const entry = (id: string) =>
        db
          .prepare(
            "SELECT * FROM retrieval_entries WHERE literature_id=? AND kind='document' LIMIT 1",
          )
          .get(id) as Record<string, SQLInputValue>;
      const { result_id } = db
        .prepare("SELECT result_id FROM processor_result_literatures LIMIT 1")
        .get() as { result_id: string };
      const record = db.prepare(
        "INSERT INTO processor_result_fts(result_id,record_id,body) VALUES(?,?,'quenching')",
      );
      const flow = entry(paper.flow),
        passage = { title: "", body: "quenching" };
      db.exec("BEGIN");
      insertPassageRow(db, entry(paper.cited), { ordinal: 100, ...passage });
      for (let i = 0; i <= 20_001; i++)
        insertPassageRow(db, flow, { ordinal: 100 + i, ...passage });
      for (let i = 0; i <= 4_001; i++) record.run(result_id, `later-${i}`);
      db.exec(
        "UPDATE retrieval_generations SET source_revision=(SELECT revision FROM retrieval_source_revision)",
      );
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    for (const [match_in, first, second] of [
      ["passage", ["flow"], ["cited", "flow"]],
      ["result", ["strategies"], ["strategies"]],
      // The library is small and read whole; of the candidates none is found.
      ["all", ["cited", "flow", "strategies"], ["cited", "flow", "strategies"]],
    ] as const)
      await open(searchPath("quenching", { match_in }), async (page) => {
        const line = page.locator(".library-relevance-limit"),
          count = page.locator(".ui-page-count"),
          listed = async () =>
            (await page.locator(".paper-row .paper-title").allInnerTexts())
              .map((title) => title.trim())
              .sort();
        const titles = (names: readonly (keyof typeof TITLES)[]) =>
          names.map((name) => TITLES[name]).sort();
        await row(page, first[0]).waitFor();
        await expect.poll(listed).toEqual(titles(first));
        await expect
          .poll(() => text(count))
          .toBe(`至少 ${first.length} 篇符合`);
        expect(await text(line)).toBe(
          "只查了最近加入的一部分结果 · 继续查更早的",
        );
        await line.getByRole("button", { name: "继续查更早的" }).click();
        await expect.poll(listed).toEqual(titles(second));
        // This window's own number: a paper comes again, none is added up.
        await expect
          .poll(() => text(count))
          .toBe(`此批 ${second.length} 篇符合`);
        expect(await text(line)).toBe("只查了更早的第 2 批结果 · 回到最近的");
        await line.getByRole("button", { name: "回到最近的" }).click();
        await expect.poll(listed).toEqual(titles(first));
        // Nothing found in what was read is not nothing in the library.
        await page.route(
          (url) => url.pathname === "/api/v1/query/search",
          async (route) => {
            const response = await route.fetch();
            const value = (await response.json()) as { page: object };
            Object.assign(value.page, { items: [], total_count: 0 });
            await route.fulfill({ response, json: value });
          },
        );
        await page.reload();
        const empty = page.locator(".library-empty");
        await empty
          .getByText("最近加入的一部分结果里没有符合的，更早的尚未查询")
          .waitFor();
        await empty.getByRole("button", { name: "继续查更早的" }).click();
        await empty
          .getByText("更早的第 2 批结果里没有符合的", { exact: true })
          .waitFor();
        expect(await text(line)).toBe("只查了更早的第 2 批结果 · 回到最近的");
      });
  }, 90_000);
});
