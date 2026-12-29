import type { Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { retrievalStrings } from "../src/app/strings.js";
import { syntheticTextPagesPdf } from "../../server/test/archive-fixture.js";
import { selectAllLoaded } from "./next-workspace-fixture.js";
import {
  addAbstracted,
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

// Page specs “搜索结果”: one real library, its real index and services; only
// how long a reply takes is changed.
let w: Awaited<ReturnType<typeof searchWorkspace>>;
beforeAll(async () => {
  w = await searchWorkspace();
}, 120_000);
afterAll(async () => {
  await w?.close();
});

const places = (page: Page) => page.getByRole("tablist", { name: "命中位置" });
const place = (page: Page, name: string) =>
  places(page).getByRole("tab", { name: new RegExp(`^${name}`, "u") });
const heading = (page: Page) => page.locator(".ui-page-count");
/** A page of its own, so one case leaves nothing to the next. */
const open = (
  path: string,
  use: (page: Page) => Promise<void>,
  viewport?: { width: number; height: number },
) => openPage(w, path, use, viewport);

describe("why a paper is found (page specs “行下的证据”)", () => {
  it("lists a paper matched in its text alone and says where; a title match says nothing", () =>
    open("/", async (page) => {
      const box = page
        .getByRole("searchbox", { name: "搜索文献", exact: true })
        .first();
      await box.fill("retrosynthesis");
      await box.press("Enter");
      const why = row(page, "flow").locator(".paper-evidence");
      await why.waitFor();
      expect(await text(why)).toMatch(/^第 1 页 ….*retrosynthesis and trans/u);
      expect(await why.locator("mark").allInnerTexts()).toEqual([
        "retrosynthesis",
      ]);
      // Counted without the reference list, with its section and page.
      const benchmark = row(page, "benchmark").locator(".paper-evidence");
      expect(await text(benchmark)).toMatch(
        /^2\. Prior Work on Benchmarking 第 2 页 .* 共 16 处$/u,
      );
      expect(await row(page, "titled").locator(".paper-evidence").count()).toBe(
        0,
      );
      expect(await row(page, "titled").locator("mark.search-hit").count()).toBe(
        0,
      );
      // A candidate's title match is as silent.
      expect(await page.locator(".paper-section-head").count()).toBe(2);
    }));

  it("shows a formula as the reader does and two prices as they are written", () =>
    open(searchPath("space group"), async (page) => {
      const why = row(page, "generation").locator(".paper-evidence");
      // P2$_{1}$2$_{1}$2$_{1}$: three subscripts between plain figures.
      // The reader's typesetting is loaded with the first formula.
      await why.locator(".katex").nth(2).waitFor();
      expect(await why.locator(".katex").count()).toBe(3);
      expect(await why.textContent()).not.toContain("$");
      expect(await why.locator("mark").allInnerTexts()).toEqual([
        "space",
        "group",
      ]);
      await page.goto(`${w.origin}${searchPath("screening gram")}`);
      await expect
        .poll(() => why.textContent())
        .toContain(
          "Loading costs $5 per gram for retrosynthesis screening, while the same catalyst later costs $9 per gram.",
        );
      expect(await why.locator(".katex").count()).toBe(0);
      // A match inside a formula marks the whole of it.
      await page.goto(`${w.origin}${searchPath("P2 1 2 1 2 1")}`);
      await why.locator("mark .katex").nth(2).waitFor();
      expect(await why.locator("mark .katex").count()).toBe(3);
    }));

  it("says when the words are in the translation, and sets them as one", () =>
    open(searchPath("过渡态"), async (page) => {
      const why = row(page, "flow").locator(".paper-evidence");
      await why.waitFor();
      expect(await text(why)).toMatch(/^第 1 页 译文 ….*与过渡态预测。$/u);
      expect(await why.locator("mark").allInnerTexts()).toEqual(["过渡态"]);
      const set = await why.locator(".paper-evidence-text").evaluate((el) => ({
        lang: el.getAttribute("lang"),
        serif: getComputedStyle(el).fontFamily,
        author: getComputedStyle(document.querySelector(".paper-title")!)
          .fontFamily,
      }));
      expect(set.lang).toBe("zh-Hans");
      expect(set.serif).not.toBe(set.author);
    }));
});

describe("命中位置 (page specs “搜索结果”)", () => {
  it("narrows the list, its counts and its sections together, and goes back", () =>
    open(searchPath("retrosynthesis"), async (page) => {
      await place(page, "正文 5").waitFor();
      const labels = async () =>
        (await places(page).getByRole("tab").allInnerTexts()).map((label) =>
          label.replace(/\s+/gu, " ").trim(),
        );
      const all = await labels();
      expect(all[0]).toBe("不限");
      expect(all.slice(2)).toEqual(["正文 5", "加工结果 1"]);
      expect(await page.locator(".paper-section-head").count()).toBe(2);
      await place(page, "正文").click();
      await expect.poll(() => text(heading(page))).toBe("5 篇符合");
      expect(query(page).match_in).toBe("passage");
      // The same words entered again stay in the place chosen.
      const box = page.getByRole("searchbox").first();
      await box.press("Enter");
      await page.waitForTimeout(500);
      expect(query(page).match_in).toBe("passage");
      // The candidates have no full text; the numbers stay as they were.
      expect(await page.locator(".paper-section-head").count()).toBe(0);
      expect(await page.locator(".paper-row").count()).toBe(5);
      expect(await labels()).toEqual(all);
      expect(
        await text(page.locator(".library-status-filters button").first()),
      ).toBe("全部 5");
      expect(await text(row(page, "cited").locator(".paper-evidence"))).toMatch(
        /^仅在参考文献中 \[1\] Planning of retrosynthesis routes/u,
      );
      await place(page, "书目与摘要").click();
      await expect
        .poll(() => row(page, "abstracted").locator(".paper-evidence").count())
        .toBe(1);
      expect(
        await text(row(page, "abstracted").locator(".paper-evidence")),
      ).toMatch(/^摘要 ….*use in retrosynthesis\.$/u);
      expect(await row(page, "flow").count()).toBe(0);
      await place(page, "加工结果").click();
      await expect.poll(() => text(heading(page))).toBe("1 篇符合");
      expect(
        await text(row(page, "strategies").locator(".paper-evidence")),
      ).toMatch(/^记录提取 .*Retrosynthesis with a beam of 50 routes/u);
      await page.goBack();
      await page.goBack();
      await expect.poll(() => text(heading(page))).toBe("5 篇符合");
      expect(await place(page, "正文").getAttribute("aria-selected")).toBe(
        "true",
      );
      // New words look everywhere again. Nothing in a text or a result: the
      // one cannot be chosen, the other is not there.
      await box.fill("Schwaller");
      await box.press("Enter");
      await expect.poll(() => text(heading(page))).toBe("1 篇符合");
      expect(query(page).match_in).toBe("all");
      await expect.poll(labels).toEqual(["不限", "书目与摘要 1", "正文 0"]);
      expect(await place(page, "正文").getAttribute("aria-disabled")).toBe(
        "true",
      );
      await box.fill("");
      await box.press("Enter");
      await expect.poll(() => places(page).count()).toBe(0);
      expect(query(page).match_in ?? null).toBeNull();
    }));

  it("chooses every paper found in a text, and works on the same ones", () =>
    open(
      searchPath("retrosynthesis", { match_in: "passage" }),
      async (page) => {
        await row(page, "flow").locator(".paper-evidence").waitFor();
        await selectAllLoaded(page);
        const bar = page.getByRole("region", { name: "文献选择" });
        await expect.poll(() => text(bar)).toContain("已选 5 篇");
        await page.keyboard.press("Escape");
        // The whole scope, from the menu: put in a folder, it is these five.
        const titles = async () =>
          (
            await page.locator(".paper-row .paper-title").allInnerTexts()
          ).sort();
        const found = await titles();
        expect(found).toHaveLength(5);
        await page
          .getByRole("button", { name: "批量操作", exact: true })
          .click();
        await page.getByRole("menuitem", { name: "放入文件夹…" }).click();
        const dialog = page.getByRole("dialog", { name: "放入文件夹" });
        await dialog.getByLabel("或新建文件夹").fill("正文命中");
        await dialog.getByRole("button", { name: "放入", exact: true }).click();
        await dialog.waitFor({ state: "detached" });
        await page
          .getByRole("complementary", { name: "主导航" })
          .getByRole("button", { name: /^正文命中/u })
          .first()
          .click();
        await page
          .getByRole("heading", { level: 1, name: "正文命中" })
          .waitFor();
        await expect.poll(titles).toEqual(found);
        // A folder is searched in the same places.
        const box = page.getByRole("searchbox").first();
        await box.fill("transition state");
        await box.press("Enter");
        await place(page, "正文 1").click();
        await expect.poll(titles).toEqual([TITLES.flow]);
      },
    ));
});

describe("to the place itself", () => {
  it("opens the passage in the reader, by a press or by the keyboard, and comes back to these results", () =>
    open(
      searchPath("retrosynthesis", { match_in: "passage" }),
      async (page) => {
        const link = row(page, "benchmark").getByRole("link", {
          name: /^2\. Prior Work on Benchmarking 第 2 页 .*共 16 处$/u,
        });
        await link.waitFor();
        // Pressing it neither ticks the row nor leaves without an address.
        expect(await link.getAttribute("href")).toContain("reader=doc");
        await link.focus();
        await page.keyboard.press("Enter");
        const marked = page
          .locator(".reader-engine-body .reading-evidence")
          .first();
        await marked.waitFor();
        expect(await marked.textContent()).toContain(
          "highlighted the deficiencies",
        );
        expect(new URL(page.url()).searchParams.get("literature")).toBe(
          paper.benchmark,
        );
        // Clear of the page header and of the line that hangs below it.
        const clear = await marked.evaluate((block) => {
          const line = document.querySelector(".reader-page-header-line")!;
          return (
            block.getBoundingClientRect().top -
            line.getBoundingClientRect().bottom
          );
        });
        expect(clear).toBeGreaterThanOrEqual(-1);
        expect(await text(page.locator(".reader-page-header-line"))).toBe(
          "高亮的是搜索命中的那一段。 返回搜索结果",
        );
        await page.getByRole("button", { name: "返回搜索结果" }).click();
        await link.waitFor();
        expect(query(page).match_in).toBe("passage");
        expect(new URL(page.url()).searchParams.has("start")).toBe(false);
      },
    ));

  it("lists every passage of the current paper in the right column, and its reference list apart", () =>
    open(
      searchPath("retrosynthesis", { match_in: "passage" }),
      async (page) => {
        const column = page.getByRole("region", { name: "文献预览" });
        // Its citation: the line under it is a link of its own.
        await row(page, "benchmark").locator(".paper-citation").click();
        const hits = column.locator(".paper-hits").first();
        await expect.poll(() => text(hits)).toMatch(/^正文里 16 处/u);
        const links = hits.getByRole("link");
        expect(await links.count()).toBe(3);
        expect(await text(links.nth(1))).toMatch(
          /^3\. Pitfalls and Best Practice · 第 2 页 Evaluation in retrosynthesis/u,
        );
        // Before the abstract, in which the words are marked as well.
        expect(
          await column.locator(".bibliography-part h3").allInnerTexts(),
        ).toEqual(["正文里 16 处", "摘要"]);
        expect(
          await column
            .getByRole("region", { name: "摘要" })
            .locator("mark")
            .allInnerTexts(),
        ).toEqual(["retrosynthesis"]);
        await hits.getByRole("button", { name: "再看 10 处" }).click();
        await expect.poll(() => links.count()).toBe(13);
        await hits.getByRole("button", { name: "再看 3 处" }).click();
        await expect.poll(() => links.count()).toBe(16);
        expect(await hits.getByRole("button", { name: /^再看/u }).count()).toBe(
          0,
        );
        expect(await text(hits)).toContain("另有 2 处在参考文献里");
        await hits.getByRole("button", { name: "列出" }).click();
        await expect.poll(() => links.count()).toBe(18);
        expect(await text(links.last())).toContain("Machine learning in");
        // Another paper: its bibliography, from the top, then its own hits.
        await row(page, "strategies").locator(".paper-citation").click();
        await expect.poll(() => text(hits)).toMatch(/^正文里 2 处/u);
        expect(await column.evaluate((panel) => panel.scrollTop)).toBe(0);
        expect(await text(column)).toContain("加工结果 1 条");
        await hits.getByRole("link").first().click();
        await expect
          .poll(() => new URL(page.url()).searchParams.get("literature"))
          .toBe(paper.strategies);
      },
    ));
});

describe("where 全文检索 was", () => {
  it("opens its old addresses in the results, the library or 加工", async () => {
    const old = (more: string) => `/?view=ask${more}`;
    await open(
      old(
        `&query=${encodeURIComponent(JSON.stringify({ text: "retrosynthesis" }))}`,
      ),
      async (page) => {
        await expect.poll(() => text(heading(page))).toBe("5 篇符合");
        expect(await place(page, "正文").getAttribute("aria-selected")).toBe(
          "true",
        );
        expect(new URL(page.url()).searchParams.get("view")).toBe("lib");
      },
    );
    await open(old(""), async (page) => {
      await page.getByRole("heading", { level: 1, name: "文献库" }).waitFor();
      expect(new URL(page.url()).searchParams.get("view")).toBe("lib");
      expect(await page.getByRole("button", { name: "全文检索" }).count()).toBe(
        0,
      );
    });
    const words = encodeURIComponent(JSON.stringify({ text: "beam" }));
    await open(old(`&results=all&query=${words}`), async (page) => {
      // The words were not looked for in the library: no place is named.
      expect(query(page)).toEqual({ text: "beam" });
      await page
        .getByRole("searchbox", { name: "检索已有结果", exact: true })
        .waitFor();
      await page.getByRole("button", { name: /^打开/u }).first().click();
      await page.getByRole("button", { name: "全部结果" }).click();
      await page
        .getByRole("searchbox", { name: "检索已有结果", exact: true })
        .waitFor();
    });
  });

  it("finds the same papers from the command palette", () =>
    open("/", async (page) => {
      await page.locator(".paper-row").first().waitFor();
      await page.keyboard.press("ControlOrMeta+k");
      const palette = page.getByRole("dialog");
      await page.keyboard.type("transition state");
      await expect.poll(() => palette.innerText()).toContain(TITLES.flow);
      await palette
        .getByRole("button", { name: "在文献库中查看全部 1 篇" })
        .click();
      await row(page, "flow").locator(".paper-evidence").waitFor();
      expect(query(page).match_in).toBe("all");
    }));
});

it(
  "says under the results when the index's rule or translation language is older and when the library search rule is, and rebuilds or rewrites only when asked (technical 04 §9.7)",
  () =>
    open("/", async (page) => {
      const fake: Record<string, unknown> = {
        rule_current: false,
        rule_reason: "text-rule",
        library_search_rule_current: true,
      };
      let status: Record<string, unknown> | null = null;
      await page.route(
        (url) => url.pathname === "/api/v1/query/index-status",
        async (route) => {
          const response = await route.fetch();
          const value = (await response.json()) as {
            result: Record<string, unknown>;
          };
          status = {
            ...value.result,
            status: "idle",
            index_state: "ready",
            operation: null,
            progress: null,
            ...fake,
          };
          await route.fulfill({ response, json: { ...value, result: status } });
        },
      );
      const asked: { path: string; body: unknown }[] = [];
      for (const operation of ["rebuild-index", "rebuild-library-search"])
        await page.route(
          (url) => url.pathname === `/api/v1/maintenance/${operation}`,
          async (route) => {
            asked.push({
              path: operation,
              body: route.request().postDataJSON(),
            });
            await route.fulfill({
              json: {
                protocol_version: 1,
                result:
                  operation === "rebuild-index"
                    ? { ...status, status: "scheduled", operation: "rebuild" }
                    : { literatures: 2 },
              },
            });
          },
        );
      const line = page.getByTestId("retrieval-index"),
        library = page.getByTestId("retrieval-library-index");
      // An older text rule: not current, with the rebuild to ask for.
      await page.goto(`${w.origin}${searchPath("retrosynthesis")}`);
      await expect
        .poll(() => line.textContent())
        .toContain(retrievalStrings.ruleOld);
      expect(await library.count()).toBe(0);
      // The translation language changed.
      fake.rule_reason = "translation-language";
      await page.reload();
      await expect
        .poll(() => line.textContent())
        .toContain(retrievalStrings.languageChanged);
      // The library search rule is older too: a line of its own.
      fake.library_search_rule_current = false;
      await page.reload();
      await expect
        .poll(() => library.textContent())
        .toContain(retrievalStrings.libraryOld);
      // Nothing runs until asked.
      await page.waitForTimeout(500);
      expect(asked).toEqual([]);
      await line.getByRole("button", { name: "重建索引" }).click();
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "重建索引", exact: true })
        .click();
      await expect.poll(() => asked.length).toBe(1);
      expect(asked[0]).toEqual({
        path: "rebuild-index",
        body: {
          protocol_version: 1,
          request: { kind: "rebuild", background: true },
        },
      });
      await library.getByRole("button", { name: "重写书目检索" }).click();
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "重写书目检索", exact: true })
        .click();
      await expect.poll(() => asked.length).toBe(2);
      expect(asked[1]).toEqual({
        path: "rebuild-library-search",
        body: { protocol_version: 1, request: { kind: "rebuild" } },
      });
      await expect
        .poll(() => library.textContent())
        .toContain(retrievalStrings.libraryRewritten(2));
      // Everything current: no line at all, and none outside a search.
      Object.assign(fake, {
        rule_current: true,
        rule_reason: null,
        library_search_rule_current: true,
      });
      await page.reload();
      await page.locator(".paper-evidence").first().waitFor();
      await page.waitForTimeout(500);
      expect(await line.count()).toBe(0);
      expect(await library.count()).toBe(0);
    }),
  40_000,
);

it(
  "releases grants on repeated reloads and permits WebAssembly without JavaScript eval",
  () =>
    open("/", async (page) => {
      const refused: number[] = [];
      page.on("response", (response) => {
        if (
          new URL(response.url()).pathname === "/api/clients" &&
          response.status() !== 201
        )
          refused.push(response.status());
      });
      for (let index = 0; index < 20; index++) {
        await page.reload();
        await page.locator(".paper-row").first().waitFor();
      }
      expect(refused).toEqual([]);
      expect(
        await page.evaluate(async () => {
          await WebAssembly.compile(
            new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
          );
          try {
            Reflect.construct(Function, ["return 1"]);
            return false;
          } catch {
            return true;
          }
        }),
      ).toBe(true);
    }),
  60_000,
);

// Last: it adds sixty papers to the library.
it("leaves the first row on screen where it is when evidence arrives, in the list and in the table", async () => {
  await addAbstracted(w.env, 60);
  for (const table of [false, true])
    await open("/", async (page) => {
      let release = () => {};
      const held = new Promise<void>((done) => (release = done));
      await page.route(
        (url) => url.pathname === "/api/v1/query/search-evidence",
        async (route) => {
          await held;
          await route.continue();
        },
      );
      if (table) {
        await page.getByRole("button", { name: "显示", exact: true }).click();
        await page.getByText("表格", { exact: true }).click();
      }
      await page.goto(
        `${w.origin}${searchPath("retrosynthesis", { collection_scope: "collected" })}`,
      );
      await page.locator(".paper-row").first().waitFor();
      const first = () =>
        page.evaluate(() => {
          const under = document
            .querySelector(".library-list-head, .library-table-head")!
            .getBoundingClientRect().bottom;
          const seen = [...document.querySelectorAll(".paper-row")].find(
            (item) => item.getBoundingClientRect().bottom > under + 1,
          )!;
          return {
            title: seen.textContent!.match(/Planning study number \d+/u)?.[0],
            top: Math.round(seen.getBoundingClientRect().top),
          };
        });
      await page.mouse.move(700, 700);
      await page.mouse.wheel(0, 1600);
      await expect.poll(async () => (await first()).title).toBeTruthy();
      // The way back up is where a list would let its rows push down.
      await page.mouse.wheel(0, -150);
      await page.waitForTimeout(400);
      const before = await first();
      expect(await page.locator(".paper-evidence").count()).toBe(0);
      release();
      await page.locator(".paper-evidence").first().waitFor();
      await page.waitForTimeout(300);
      expect(await first(), table ? "table" : "list").toEqual(before);
    });
}, 60_000);

// Last: its paper would be in the lists of the others.
describe("a PDF that is not parsed (page specs “行下的证据”)", () => {
  it("is found by its own text, says so, and opens on that page", async () => {
    const id = "00000000-0000-0000-0000-000000007015",
      title = "A paper nobody has parsed";
    await put(w.env, id, { title, year: 2001 });
    await w.env.app.maintenance!.ingestPdf({
      literature_id: id,
      bytes: syntheticTextPagesPdf([
        "An opening page.",
        "Sintered gallium wafers were cut by hand.",
        "A closing page.",
      ]),
    });
    await w.env.app.pdfTextFill.run();
    await open(searchPath("gallium wafers"), async (page) => {
      const why = page
        .locator(".paper-row", { hasText: title })
        .locator(".paper-evidence");
      await why.waitFor();
      expect(await text(why)).toMatch(
        /^第 2 页 PDF 自带文字 Sintered gallium wafers were cut by hand\.$/u,
      );
      expect(await why.locator("mark").allInnerTexts()).toEqual([
        "gallium",
        "wafers",
      ]);
      await why.click();
      await page.waitForURL(/reader=pdf/u);
      expect(new URL(page.url()).searchParams.get("page")).toBe("2");
      await page.getByText("Sintered gallium wafers").first().waitFor();
      await page.goBack();
      await page.locator(".paper-row", { hasText: title }).click();
      const hits = page.locator(".paper-hits").first();
      await expect
        .poll(() => text(hits))
        .toMatch(
          /正文里 1 处 第 2 页 · PDF 自带文字，未校对 Sintered gallium/u,
        );
    });
  });
});
