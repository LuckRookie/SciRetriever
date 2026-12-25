import { afterEach, expect, it, vi } from "vitest";
import type { Page, Route } from "playwright";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { parseFolderNode, parseLiterature } from "@sciretriever/contracts";
import {
  headOrder,
  moveColumn,
  nextSort,
  readColumnSettings,
  tableLayout,
  type ColumnSettings,
} from "../src/app/features/library/columns.js";
import { emptyQuery } from "../src/app/data/library.js";
import { FIXTURE_LITERATURE } from "../../server/src/workbench/synthetic-fixture.js";

// Page specs “表头、列与排序”: the heads sort, the columns are chosen,
// moved and widened and kept in this browser, and beyond 10,000 papers
// only 添加时间 still sorts.

const CANDIDATE = "Candidate Synthetic note";
const COLUMNS_KEY = "sciretriever:react:sciretriever:library:columns:v1";
const DISPLAY_KEY = "sciretriever:react:sciretriever:library:display:v1";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("orders a head's two presses and keeps the old “最近加入” under 添加时间", () => {
  expect(nextSort("author", "added-desc")).toBe("author-asc");
  expect(nextSort("author", "author-asc")).toBe("author-desc");
  expect(nextSort("author", "author-desc")).toBe("author-asc");
  // Times and years start with the newest.
  expect(nextSort("year", "title-asc")).toBe("publication-year-desc");
  expect(nextSort("added", "collected-desc")).toBe("added-asc");
  expect(headOrder("added", "intake-desc")).toBe("first");
  // A column that comes with a condition has one order only.
  expect(nextSort("scanned", "image-only-pages-desc")).toBe(
    "image-only-pages-desc",
  );
  expect(nextSort("material", "added-desc")).toBeNull();
});

it("reads the columns this browser kept, dropping what it does not know, and moves one before another", () => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  expect(readColumnSettings().columns).toEqual([
    "author",
    "year",
    "venue",
    "added",
    "material",
  ]);
  stored.set(
    COLUMNS_KEY,
    JSON.stringify({
      columns: ["doi", "invented", "author", "doi", "differences"],
      widths: { author: 2000, doi: 10, invented: 90, year: "wide" },
    }),
  );
  // Unknown and condition columns go; widths stay within 40 and 600 px.
  expect(readColumnSettings()).toEqual({
    columns: ["doi", "author"],
    widths: { author: 600, doi: 40 },
  });
  stored.set(COLUMNS_KEY, "{not json");
  expect(readColumnSettings().columns).toHaveLength(5);
  expect(moveColumn(["author", "year", "venue"], "venue", "author")).toEqual([
    "venue",
    "author",
    "year",
  ]);
  expect(moveColumn(["author", "year", "venue"], "author", null)).toEqual([
    "year",
    "venue",
    "author",
  ]);
});

it("keeps a fixed set at the default widths on a narrow screen: no condition columns, no desktop widths", () => {
  const settings: ColumnSettings = {
    columns: ["author", "venue", "material"],
    widths: { material: 360, venue: 500 },
  };
  const query = {
    ...emptyQuery(),
    has_draft_differences: true,
    has_image_only_pages: true,
  };
  expect(tableLayout(settings, "collected", query, "wide")).toEqual({
    columns: ["author", "venue", "material", "differences", "scanned"],
    widths: { material: 360, venue: 500 },
  });
  expect(tableLayout(settings, "collected", query, "narrow")).toEqual({
    columns: ["year", "material"],
    widths: {},
  });
  expect(tableLayout(settings, "collected", query, "phone")).toEqual({
    columns: ["material"],
    widths: {},
  });
});

/**
 * Records the sorts the page asks for; `over` reports the scope as beyond
 * 10,000, `refuse` answers a sort other than 添加时间 as the service would.
 */
async function headService(page: Page) {
  const state = { sorts: [] as string[], over: false, refuse: false };
  await page.route(
    (url) => url.pathname === "/api/v1/query/search",
    async (route: Route) => {
      const sort =
        (route.request().postDataJSON() as { request: { sort?: string } })
          .request.sort ?? "";
      state.sorts.push(sort);
      if (state.refuse && sort !== "added-desc")
        return route.fulfill({
          status: 400,
          json: { protocol_version: 1, code: "library-sort-scope-limit" },
        });
      if (!state.over) return route.fallback();
      const response = await route.fetch();
      const value = (await response.json()) as {
        page: Record<string, unknown>;
      };
      value.page.total_count = 10000;
      value.page.count_truncated = true;
      return route.fulfill({ response, json: value });
    },
  );
  return state;
}
const sortParam = (page: Page) => new URL(page.url()).searchParams.get("sort");
const heads = (page: Page) =>
  page
    .locator(".library-table-head [role='columnheader']")
    .evaluateAll((items) =>
      items
        .map((item) => (item.textContent ?? "").replace(/[↑↓]/gu, "").trim())
        .filter(Boolean),
    );

it("sorts by the heads, chooses, moves and widens the columns and keeps them in this browser; beyond 10,000 only 添加时间 sorts", async () => {
  const w = await nextWorkspace({ ready: ".library-page" });
  try {
    const page = w.page;
    const service = await headService(page);
    // Wide enough that the default columns need no sideways scrolling.
    await page.setViewportSize({ width: 1900, height: 1000 });
    await page.evaluate(
      (key) => localStorage.setItem(key, "table"),
      DISPLAY_KEY,
    );
    await page.reload();
    const head = page.locator(".library-table-head");
    await head.waitFor();
    // No sort menu; 添加时间, newest first, is the default order.
    expect(await page.getByRole("button", { name: /^排序/u }).count()).toBe(0);
    expect(service.sorts.at(-1)).toBe("added-desc");
    expect(sortParam(page)).toBeNull();
    expect(await heads(page)).toEqual([
      "标题",
      "作者",
      "年份",
      "期刊",
      "添加时间",
      "材料",
    ]);
    const added = head.getByRole("button", { name: /^添加时间/u });
    expect(await added.textContent()).toBe("添加时间↓");
    expect(await added.getAttribute("title")).toBe(
      "添加时间：加入文献库的时间",
    );
    // The tools share the material classes' line.
    const middle = async (selector: string) => {
      const { y, height } = (await page.locator(selector).boundingBox())!;
      return Math.round(y + height / 2);
    };
    expect(
      Math.abs(
        (await middle(".library-status-filters")) -
          (await middle(".library-toolbar-actions")),
      ),
    ).toBeLessThanOrEqual(1);
    // A press sorts A to Z, the next Z to A; the address keeps it.
    await head.getByRole("button", { name: "作者", exact: true }).click();
    await expect.poll(() => sortParam(page)).toBe("author-asc");
    await expect.poll(() => service.sorts.at(-1)).toBe("author-asc");
    expect(
      await head.getByRole("button", { name: /^作者/u }).textContent(),
    ).toBe("作者↑");
    await head.getByRole("button", { name: /^作者/u }).click();
    await expect.poll(() => sortParam(page)).toBe("author-desc");
    await head.getByRole("button", { name: "年份", exact: true }).click();
    await expect.poll(() => sortParam(page)).toBe("publication-year-desc");

    // Right-click the head: the chooser; a column comes and goes.
    await head.click({ button: "right" });
    const menu = page.getByRole("menu", { name: "列" });
    await menu.getByRole("menuitem", { name: "出版社" }).click();
    await expect.poll(() => heads(page)).toContain("出版社");
    await menu.getByRole("menuitem", { name: "恢复默认列" }).click();
    await expect.poll(() => heads(page)).not.toContain("出版社");
    expect(
      await page.evaluate((key) => localStorage.getItem(key), COLUMNS_KEY),
    ).toBeNull();

    // An edge dragged 60 px wider; kept across a reload.
    const edge = head.getByRole("separator", { name: "调整“期刊”列宽" });
    const box = (await edge.boundingBox())!;
    await page.mouse.move(box.x + 3, box.y + 5);
    await page.mouse.down();
    await page.mouse.move(box.x + 63, box.y + 5, { steps: 4 });
    await page.mouse.up();
    await expect
      .poll(async () =>
        JSON.parse(
          (await page.evaluate(
            (key) => localStorage.getItem(key),
            COLUMNS_KEY,
          )) ?? "{}",
        ),
      )
      .toEqual({
        columns: ["author", "year", "venue", "added", "material"],
        widths: { venue: 260 },
      });
    // A head dragged before another; the order is kept too.
    await head
      .locator("[data-column='added']")
      .dragTo(head.locator("[data-column='author']"), {
        // Beside the head's words, not on them; before the author.
        sourcePosition: { x: 80, y: 12 },
        targetPosition: { x: 4, y: 12 },
      });
    await expect
      .poll(() => heads(page))
      .toEqual(["标题", "添加时间", "作者", "年份", "期刊", "材料"]);
    await page.reload();
    await head.waitFor();
    expect(await heads(page)).toEqual([
      "标题",
      "添加时间",
      "作者",
      "年份",
      "期刊",
      "材料",
    ]);
    expect(
      await head
        .locator("[data-column='venue']")
        .evaluate((cell) => cell.getBoundingClientRect().width),
    ).toBe(260);
    // A double press on the edge returns the default width.
    await head.getByRole("separator", { name: "调整“期刊”列宽" }).dblclick();
    await expect
      .poll(
        async () =>
          JSON.parse(
            (await page.evaluate(
              (key) => localStorage.getItem(key),
              COLUMNS_KEY,
            )) ?? "{}",
          ).widths,
      )
      .toEqual({});

    // Beyond 10,000 papers: the other heads are grey and say why.
    service.over = true;
    await page.goto(new URL("/?view=lib", page.url()).href);
    await head.waitFor();
    const author = head.getByRole("button", { name: "作者", exact: true });
    await expect.poll(() => author.getAttribute("aria-disabled")).toBe("true");
    expect(await author.getAttribute("title")).toBe(
      "超过 1 万篇时只能按添加时间排序；请添加条件或缩小范围",
    );
    await author.click({ force: true });
    expect(sortParam(page)).toBeNull();
    // An address with another order: refused in words, with the way back.
    service.refuse = true;
    await page.goto(new URL("/?view=lib&sort=title-asc", page.url()).href);
    const notice = page.locator(".library-sort-limit");
    await notice.waitFor();
    expect(await notice.locator("p").textContent()).toBe(
      "超过 1 万篇时只能按添加时间排序；请添加条件或缩小范围",
    );
    await notice.getByRole("button", { name: "改按添加时间" }).click();
    await expect.poll(() => sortParam(page)).toBe("added-desc");
    await page.locator(".paper-row").first().waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);

it("keeps the title readable across 720 and 480 px, names a folder by its own name, and says which search section was refused its sort", async () => {
  const w = await nextWorkspace({
    setup: async (env) => {
      // One candidate: in the catalog, never collected.
      await env.app.database.putLiterature(
        parseLiterature({
          ...FIXTURE_LITERATURE,
          literature_id: "00000000-0000-0000-0000-000000007101",
          meta_literature_id: "00000000-0000-0000-0000-000000007102",
          metadata: {
            ...FIXTURE_LITERATURE.metadata,
            title: CANDIDATE,
            identifiers: [],
          },
        }),
      );
      const create = async (name: string, parent_id: string | null) =>
        parseFolderNode(
          await env.app.folders.manage({
            operation: "create",
            request: { name, parent_id, position: null },
          }),
        ).folder_id;
      const child = await create("AI / ML", await create("Research", null));
      await env.app.folders.manage({
        operation: "add",
        request: {
          folder_id: child,
          literature_ids: [FIXTURE_LITERATURE.literature_id],
        },
      });
    },
  });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1900, height: 1000 });
    await page.evaluate(
      ([display, columns]) => {
        localStorage.setItem(display, "table");
        localStorage.setItem(
          columns,
          JSON.stringify({
            columns: ["author", "folders", "material"],
            widths: { material: 360 },
          }),
        );
      },
      [DISPLAY_KEY, COLUMNS_KEY] as const,
    );
    await page.reload();
    const head = page.locator(".library-table-head");
    await head.waitFor();
    // A folder named “AI / ML” is that, not its last piece; the path on hover.
    const folders = page
      .getByRole("row", {
        name: FIXTURE_LITERATURE.metadata.title!,
        exact: true,
      })
      .locator("[data-column='folders'] > span");
    expect(await folders.textContent()).toBe("AI / ML");
    expect(await folders.getAttribute("title")).toBe("Research / AI / ML");
    const width = (selector: string) =>
      head
        .locator(selector)
        .evaluate((cell) => Math.round(cell.getBoundingClientRect().width));
    expect(await width("[data-column='material']")).toBe(360);
    // Narrow: the fixed set at its own widths; the title stays readable.
    for (const [size, columns] of [
      [700, ["标题", "年份", "材料"]],
      [470, ["标题", "材料"]],
    ] as const) {
      await page.setViewportSize({ width: size, height: 900 });
      await expect.poll(() => heads(page)).toEqual(columns);
      expect(await width("[data-column='material']")).toBe(112);
      expect(await width(".library-table-title")).toBeGreaterThanOrEqual(96);
    }
    // Wide again: the desktop choice comes back.
    await page.setViewportSize({ width: 1900, height: 1000 });
    await expect.poll(() => width("[data-column='material']")).toBe(360);

    // A whole-library search in two sections: one refused the sort.
    let refused: "candidates" | "collected" | null = "candidates";
    await page.route(
      (url) => url.pathname === "/api/v1/query/search",
      async (route: Route) => {
        const request = (
          route.request().postDataJSON() as {
            request: { sort: string; query: { collection_scope?: string } };
          }
        ).request;
        if (
          request.sort !== "relevance" &&
          request.query.collection_scope === refused
        )
          return route.fulfill({
            status: 400,
            json: { protocol_version: 1, code: "library-sort-scope-limit" },
          });
        return route.fallback();
      },
    );
    // “Synthetic” finds a paper in each section; “workbench” only the
    // library's, “Candidate” only the candidate.
    const search = (text: string) =>
      page.goto(
        new URL(
          `/?view=lib&sort=author-asc&query=${encodeURIComponent(JSON.stringify({ text }))}`,
          page.url(),
        ).href,
      );
    const notice = page.locator(".library-sort-limit");
    const reason = "超过 1 万篇时只能按相关度排序；请添加条件或缩小范围";
    const collected = page.getByRole("row", {
      name: FIXTURE_LITERATURE.metadata.title!,
      exact: true,
    });
    const candidate = page.getByRole("row", { name: CANDIDATE, exact: true });
    const count = page.locator(".ui-page-header .ui-page-count");
    await search("Synthetic");
    await notice.waitFor();
    // The library's own hits still show; the notice is above them.
    await collected.waitFor();
    expect(await notice.locator("p").textContent()).toBe(
      `文献池里的结果未列出：${reason}`,
    );
    refused = "collected";
    await search("workbench");
    await expect
      .poll(() => notice.locator("p").textContent())
      .toBe(`文献库里的结果未列出：${reason}`);
    // Refused is not empty: no count on its way, no “nothing matched”.
    expect(await page.getByText(/未能读取/u).count()).toBe(0);
    expect(await page.locator(".library-count-pending").count()).toBe(0);
    expect(await page.getByText("无符合条件的文献").count()).toBe(0);
    // With one candidate listed, the heads that cannot sort are grey.
    await search("Candidate");
    await candidate.waitFor();
    await notice.waitFor();
    expect(
      await head
        .getByRole("button", { name: "标题", exact: true })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    expect(await page.locator(".library-count-pending").count()).toBe(0);

    // Read once in full, then read again in the background and refused:
    // the earlier candidates, their total and the open heads go with it.
    refused = null;
    await search("Synthetic");
    await candidate.waitFor();
    await collected.waitFor();
    await expect.poll(() => count.textContent()).toMatch(/符合/u);
    refused = "candidates";
    // A new folder reads every library list again (Folders.tsx).
    const root = page
      .getByRole("group", { name: "文献文件夹", exact: true })
      .locator(".folder-root");
    await root.hover();
    await root.getByRole("button", { name: "新建文件夹" }).click();
    const dialog = page.getByRole("dialog", { name: "新建文件夹" });
    await dialog.getByRole("textbox", { name: "文件夹名称" }).fill("重读");
    await dialog.getByRole("button", { name: "创建", exact: true }).click();
    await notice.waitFor();
    expect(await notice.locator("p").textContent()).toBe(
      `文献池里的结果未列出：${reason}`,
    );
    await candidate.waitFor({ state: "detached" });
    await collected.waitFor();
    expect(await count.count()).toBe(0);
    const title = head.getByRole("button", { name: "标题", exact: true });
    expect(await title.getAttribute("aria-disabled")).toBe("true");
    await title.click({ force: true });
    expect(sortParam(page)).toBe("author-asc");
    // Back to relevance: both sections again.
    await notice.getByRole("button", { name: "改按相关度" }).click();
    await expect.poll(() => sortParam(page)).toBe("relevance");
    await notice.waitFor({ state: "detached" });
    await candidate.waitFor();
    await collected.waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);
