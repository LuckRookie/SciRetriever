import { expect, it } from "vitest";
import type { Page, Route } from "playwright";
import { parseFolderNode, parseLiterature } from "@sciretriever/contracts";
import {
  libraryStatus,
  nextWorkspace,
  openSavedViews,
} from "./next-workspace-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";
import { FIXTURE_LITERATURE } from "../../server/src/workbench/synthetic-fixture.js";

// Page specs “文献库”: the collected papers, the band over them, search
// results with only-discovered papers, counts beyond 10,000 and the sorts
// left there; “任务详情”: a citation expansion's rate-limited sources.

const encode = (value: object) => encodeURIComponent(JSON.stringify(value));
const query = (page: Page) =>
  JSON.parse(new URL(page.url()).searchParams.get("query") ?? "{}");
const sort = (page: Page) => new URL(page.url()).searchParams.get("sort");
/** The list's heads that still sort, and the one in use (page specs “表头、列与排序”). */
const sortHeads = async (page: Page) => {
  const list = page.locator(".library-list-head .library-head-sort");
  await list.first().waitFor();
  const all = await list.evaluateAll((items) =>
    items.map((item) => ({
      name: (item.textContent ?? "").replace(/[↑↓]/gu, ""),
      // The order in use stays in ink even where it cannot turn round.
      open:
        item.getAttribute("aria-disabled") !== "true" ||
        item.hasAttribute("data-on"),
      on: item.hasAttribute("data-on"),
      title: item.getAttribute("title"),
    })),
  );
  return {
    open: all.filter((head) => head.open).map((head) => head.name),
    on: all.find((head) => head.on)?.name ?? null,
    reasons: new Set(all.filter((head) => !head.open).map((h) => h.title)),
  };
};
const DISCOVERED = [
  ["00000000-0000-0000-0000-000000006201", "Discovered sulfide interphase"],
  ["00000000-0000-0000-0000-000000006202", "Discovered sulfide cathodes"],
] as const;
const BATCH = "00000000-0000-0000-0000-000000006401";

/** Two papers only discovered: in the catalog, never chosen by anyone. */
type Env = Parameters<
  NonNullable<NonNullable<Parameters<typeof nextWorkspace>[0]>["setup"]>
>[0];
async function withDiscovered(env: Env) {
  for (const [n, [id, title]] of DISCOVERED.entries())
    await env.app.database.putLiterature(
      parseLiterature({
        ...FIXTURE_LITERATURE,
        literature_id: id,
        meta_literature_id: `00000000-0000-0000-0000-00000000630${n + 1}`,
        metadata: { ...FIXTURE_LITERATURE.metadata, title, identifiers: [] },
      }),
    );
  const folder = parseFolderNode(
    await env.app.folders.manage({
      operation: "create",
      request: { name: "样例文件夹", parent_id: null, position: null },
    }),
  );
  await env.app.folders.manage({
    operation: "add",
    request: {
      folder_id: folder.folder_id,
      literature_ids: [FIXTURE_LITERATURE.literature_id],
    },
  });
}
/** The sidebar's “文献库” and its number. */
const sidebarCount = (page: Page) =>
  page
    .getByRole("complementary", { name: "主导航" })
    .getByRole("button", { name: /^文献库/u })
    .first()
    .locator(".navigation-count");
/** Rewrites one query route's answer. */
async function rewrite(
  page: Page,
  name: string,
  change: (result: Record<string, unknown>, request: unknown) => unknown,
) {
  await page.route(
    (url) => url.pathname === `/api/v1/query/${name}`,
    async (route: Route) => {
      const response = await route.fetch();
      const value = (await response.json()) as Record<string, unknown>;
      const request = (
        route.request().postDataJSON() as { request: unknown } | null
      )?.request;
      const changed = change(value, request);
      await route.fulfill({ response, json: changed ?? value });
    },
  );
}

it("tops the library with one search box and no band, counts the collected in the sidebar and searches the whole library from it", async () => {
  const w = await nextWorkspace({ setup: withDiscovered });
  try {
    const page = w.page;
    await page.getByRole("heading", { level: 1, name: "文献库" }).waitFor();
    // No band and no whole-library totals over the list (page specs “搜索框”).
    expect(await page.getByRole("region", { name: "全部文献" }).count()).toBe(
      0,
    );
    expect(await page.getByText(/^全库 \d+ 篇/u).count()).toBe(0);
    // The sidebar counts the collected papers, and the page's own total is
    // the same, once.
    const collected = await sidebarCount(page).textContent();
    await expect
      .poll(() =>
        page
          .locator(
            ".ui-page-header .ui-page-count:not(:has(.library-count-pending))",
          )
          .textContent(),
      )
      // The candidates' own count follows it, as a way to list them.
      .toMatch(new RegExp(`^共 ${collected} 篇文献池 \\d+ 篇$`, "u"));
    // At 1440 with the right column open the main area is under 900 px: the
    // tools stand at the title row's right end and the classes have their
    // own line (page specs “文献库” 2-B14). Nothing moves when the count
    // arrives; until it does, its place says so.
    expect(
      (await page.locator(".library-controls").boundingBox())!.width,
    ).toBeLessThan(900);
    const titleBox = (await page
      .getByRole("heading", { level: 1 })
      .boundingBox())!;
    const toolsBox = (await page
      .locator(".library-toolbar-actions")
      .boundingBox())!;
    expect(toolsBox.y).toBeLessThan(titleBox.y + titleBox.height);
    expect(toolsBox.x).toBeGreaterThan(titleBox.x + titleBox.width);
    expect(
      (await page.locator(".library-status-filters").boundingBox())!.y,
    ).toBeGreaterThanOrEqual(titleBox.y + titleBox.height);
    let releaseCounts: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      releaseCounts = resolve;
    });
    const countsUrl = (url: URL) =>
      url.pathname === "/api/v1/query/library-counts";
    await page.route(countsUrl, async (route) => {
      await held;
      await route.continue().catch(() => {});
    });
    await page.reload();
    await expect
      .poll(() => page.locator(".ui-page-header .ui-page-count").textContent())
      .toBe("正在统计…");
    const toolsWhileCounting = (await page
      .locator(".library-toolbar-actions")
      .boundingBox())!.y;
    releaseCounts();
    await expect
      .poll(() =>
        page
          .locator(
            ".ui-page-header .ui-page-count:not(:has(.library-count-pending))",
          )
          .textContent(),
      )
      .toMatch(new RegExp(`^共 ${collected} 篇文献池 \\d+ 篇$`, "u"));
    expect(
      (await page.locator(".library-toolbar-actions").boundingBox())!.y,
    ).toBe(toolsWhileCounting);
    await page.unroute(countsUrl);
    // One search box, at the top of the page, above the title.
    const box = page.getByRole("searchbox", { name: "搜索文献" });
    expect(
      await page.locator(".library-controls").getByRole("searchbox").count(),
    ).toBe(1);
    expect((await box.boundingBox())!.y).toBeLessThan(
      (await page.getByRole("heading", { level: 1 }).boundingBox())!.y,
    );

    // Enter searches the whole library: the scope and relevance.
    await box.fill("Discovered sulfide");
    await box.press("Enter");
    await page
      .getByRole("heading", { level: 1, name: "搜索“Discovered sulfide”" })
      .waitFor();
    expect(sort(page)).toBeNull();
    // Relevance has no head: none is in use.
    expect((await sortHeads(page)).on).toBeNull();
    // No switch over the whole library: the results name what the library
    // holds, then the candidates (page specs “搜索结果”). Neither of the two
    // is in the library, so the candidates open the list.
    expect(await page.getByRole("radiogroup", { name: "范围" }).count()).toBe(
      0,
    );
    await expect
      .poll(() =>
        page
          .locator(
            ".ui-page-header .ui-page-count:not(:has(.library-count-pending))",
          )
          .textContent(),
      )
      .toBe("2 篇符合");
    const heads = page.locator(".paper-section-head");
    await expect.poll(() => heads.count()).toBe(1);
    expect(await heads.first().textContent()).toMatch(/^文献池2 篇/u);
    expect(
      await page
        .locator(".paper-row")
        .first()
        .locator(".paper-section-head")
        .count(),
    ).toBe(1);
    // Narrowed to the library, a chip says so; nothing of the two is there.
    await page.goto(
      new URL(
        `/?view=lib&query=${encode({ text: "Discovered sulfide", collection_scope: "collected" })}`,
        page.url(),
      ).href,
    );
    const only = page.getByRole("button", { name: /仅限文献库/u });
    await only.first().waitFor();
    await page.getByText("无符合条件的文献", { exact: true }).waitFor();
    expect(await heads.count()).toBe(0);
    // Taking it off lists the candidates again, with the same words.
    await page
      .getByRole("button", { name: "移除仅限文献库", exact: true })
      .click();
    await expect.poll(() => query(page).collection_scope ?? null).toBeNull();
    expect(query(page).text).toBe("Discovered sulfide");
    await expect.poll(() => heads.count()).toBe(1);

    // A working set searches in itself, and can widen to the whole library.
    await page
      .locator(".application-shell")
      .getByRole("button", { name: /^样例文件夹/u })
      .first()
      .click();
    await page.getByRole("heading", { level: 1, name: "样例文件夹" }).waitFor();
    const inFolder = page.getByRole("searchbox", {
      name: "在「样例文件夹」里搜索",
    });
    await inFolder.fill("Discovered");
    const folderScope = page.getByRole("radiogroup", { name: "范围" });
    await folderScope.waitFor();
    expect(
      await folderScope
        .getByRole("radio", { name: "「样例文件夹」里" })
        .isChecked(),
    ).toBe(true);
    await folderScope
      .getByRole("radio", { name: "全部文献" })
      .click({ force: true });
    await expect.poll(() => query(page).folder ?? null).toBeNull();
    expect(query(page).text).toBe("Discovered");
    // The way back stays offered while the search lasts.
    await folderScope
      .getByRole("radio", { name: "「样例文件夹」里" })
      .click({ force: true });
    await expect.poll(() => query(page).folder?.id ?? null).not.toBeNull();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

it("asks the service for the candidates of a whole-library search, so hits already in the library cost no pages", async () => {
  const w = await nextWorkspace({ setup: withDiscovered });
  try {
    const page = w.page;
    // Mixed hits nearly all in the library, page after page: a list that
    // kept only the candidates in the browser would read them all.
    const scopes: string[] = [];
    await page.route(
      (url) => url.pathname === "/api/v1/query/search",
      async (route) => {
        const body = route.request().postDataJSON() as {
          request: { query: Record<string, unknown>; cursor: string | null };
        };
        const { query: asked, cursor } = body.request;
        if (!asked.text || asked.collection_scope === "collected")
          return route.continue();
        scopes.push(String(asked.collection_scope ?? "mixed"));
        if (asked.collection_scope) return route.continue();
        const response = await route.fetch({
          postData: JSON.stringify({
            ...body,
            request: { ...body.request, cursor: null },
          }),
        });
        const value = (await response.json()) as {
          page: { items: Record<string, unknown>[]; next_cursor: unknown };
        };
        const real = value.page.items;
        const { discovery_origin: _origin, ...sample } = real[0]!;
        void _origin;
        const collected = Array.from({ length: 50 }, (_, n) => ({
          ...sample,
          collected: true,
          literature: {
            ...(sample.literature as object),
            literature_id: `00000000-0000-0000-0000-${String(100000 + scopes.length * 50 + n).padStart(12, "0")}`,
          },
        }));
        value.page.items = [...(cursor ? [] : real), ...collected].slice(0, 50);
        value.page.next_cursor =
          scopes.length < 30 ? `more-${scopes.length}` : null;
        return route.fulfill({ response, json: value });
      },
    );
    await page.goto(
      new URL(`/?view=lib&query=${encode({ text: "Discovered" })}`, page.url())
        .href,
    );
    const rows = page.locator(".paper-row[data-literature-id]");
    await rows.nth(1).waitFor();
    await page.waitForTimeout(1000);
    expect(await rows.count()).toBe(2);
    // Every page read is shown: the candidates, and only they.
    expect(scopes).toEqual(["candidates"]);
    expect(
      (
        await rows.evaluateAll((all) =>
          all.map((row) => row.getAttribute("data-literature-id")),
        )
      ).sort(),
    ).toEqual(DISCOVERED.map(([id]) => id).sort());
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

it("marks only-discovered rows with where they came from and collects one in place and several from the selection", async () => {
  const w = await nextWorkspace({ setup: withDiscovered });
  try {
    const page = w.page;
    // The first discovered paper came from a citation expansion; the other
    // has no discovery batch (technical 06 2.1.1).
    await rewrite(page, "search", (value) => {
      const pageValue = value.page as {
        items: Record<string, unknown>[];
      };
      for (const item of pageValue.items) {
        const id = (item.literature as { literature_id: string }).literature_id;
        if (id === DISCOVERED[0][0] && item.collected === false)
          item.discovery_origin = { kind: "citation", intake_batch_id: BATCH };
      }
      return value;
    });
    const collected = Number(await sidebarCount(page).textContent());
    await page.goto(
      new URL(`/?view=lib&query=${encode({ text: "Discovered" })}`, page.url())
        .href,
    );
    const row = (id: string) =>
      page.locator(`.paper-row[data-literature-id="${id}"]`);
    await row(DISCOVERED[0][0]).waitFor();
    expect(
      await row(DISCOVERED[0][0]).locator(".paper-citation").textContent(),
    ).toMatch(/ · 来自引用扩展$/u);
    // Under the “文献池” line a row says only where it came from; one with no
    // known origin says nothing more.
    expect(
      await row(DISCOVERED[1][0]).locator(".paper-citation").textContent(),
    ).not.toContain("文献池");
    expect(
      await row(DISCOVERED[1][0])
        .getByRole("button", { name: /^来自/u })
        .count(),
    ).toBe(0);

    // One paper: the row changes where it is, and so does the sidebar.
    const requests: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path === "/api/v1/query/search") requests.push(path);
    });
    // “加入文献库” is a row action: out of sight until the row is touched or
    // focused, then in the pen's colour right after the citation, near the
    // title at any width.
    const collectOf = (id: string) =>
      row(id).getByRole("button", { name: "加入文献库", exact: true });
    const shown = (id: string) =>
      collectOf(id).evaluate((el) => getComputedStyle(el).opacity);
    await page.mouse.move(0, 0);
    await expect.poll(() => shown(DISCOVERED[0][0])).toBe("0");
    await row(DISCOVERED[0][0]).hover();
    await expect.poll(() => shown(DISCOVERED[0][0])).toBe("1");
    expect(
      await row(DISCOVERED[0][0])
        .locator(".paper-meta > .paper-collect")
        .count(),
    ).toBe(1);
    const citationEnd = await row(DISCOVERED[0][0])
      .locator(".paper-citation")
      .evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const rects = [...range.getClientRects()];
        return Math.max(...rects.map((rect) => rect.right));
      });
    const collectStart = (await collectOf(DISCOVERED[0][0]).boundingBox())!.x;
    expect(collectStart - citationEnd).toBeGreaterThanOrEqual(0);
    expect(collectStart - citationEnd).toBeLessThanOrEqual(16);
    // The status and the other actions stay on the right.
    expect(
      await row(DISCOVERED[0][0]).locator(".paper-side > .paper-tools").count(),
    ).toBe(1);
    // By keyboard: focused, it shows; Enter collects.
    await page.mouse.move(0, 0);
    await collectOf(DISCOVERED[1][0]).focus();
    await expect.poll(() => shown(DISCOVERED[1][0])).toBe("1");
    await page.keyboard.press("Enter");
    await row(DISCOVERED[1][0])
      .locator(".paper-meta")
      .getByText("已加入", { exact: true })
      .waitFor();
    expect(await collectOf(DISCOVERED[1][0]).count()).toBe(0);
    expect(
      await row(DISCOVERED[1][0]).locator(".paper-citation").textContent(),
    ).not.toContain("文献池");
    await expect
      .poll(() => sidebarCount(page).textContent())
      .toBe(String(collected + 1));
    // The list is not read again.
    expect(requests).toEqual([]);

    // Once a selection is on, every row shows its “加入文献库”.
    await row(DISCOVERED[1][0]).focus();
    await page.keyboard.press("Space");
    await page.mouse.move(0, 0);
    await page
      .locator("body")
      .evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await expect.poll(() => shown(DISCOVERED[0][0])).toBe("1");
    // Several: “加入文献库 n” counts only the discovered among the selected.
    await row(DISCOVERED[0][0]).focus();
    await page.keyboard.press("Space");
    const bar = page.getByRole("region", { name: "文献选择" });
    // With candidates chosen it is the bar's one primary button.
    const add = bar.getByRole("button", { name: /^加入文献库/u });
    expect(await add.textContent()).toBe("加入文献库 1");
    await add.click();
    await row(DISCOVERED[0][0]).getByText("已加入", { exact: true }).waitFor();
    await expect
      .poll(() => sidebarCount(page).textContent())
      .toBe(String(collected + 2));
    await expect.poll(() => add.count()).toBe(0);

    // The origin opens that task's discovery batch in the library.
    await page.goto(
      new URL(`/?view=lib&query=${encode({ text: "Discovered" })}`, page.url())
        .href,
    );
    await page.unroute((url) => url.pathname === "/api/v1/query/search");
    await rewrite(page, "search", (value) => {
      const items = (value.page as { items: Record<string, unknown>[] }).items;
      for (const item of items)
        if (
          (item.literature as { literature_id: string }).literature_id ===
          DISCOVERED[0][0]
        ) {
          item.collected = false;
          item.discovery_origin = { kind: "topic", intake_batch_id: BATCH };
        }
      return value;
    });
    await page.reload();
    await row(DISCOVERED[0][0])
      .getByRole("button", { name: /来自主题发现$/u })
      .click();
    await expect.poll(() => query(page).intake_batch_ids).toEqual([BATCH]);
    expect(query(page).text ?? null).toBeNull();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

it("says “1 万篇以上” beyond 10,000, works the exact number out on request and writes “1 万+” for counts from a sample", async () => {
  const w = await nextWorkspace({ setup: withDiscovered });
  try {
    const page = w.page;
    // The service's own flags, for a scope this fixture cannot reach.
    await rewrite(page, "search", (value) => {
      const p = value.page as Record<string, unknown>;
      p.total_count = 10000;
      p.count_truncated = true;
      p.status_updating = true;
      return value;
    });
    await rewrite(page, "library-counts", (value, request) => {
      const r = value.result as Record<string, unknown>;
      const q = (request as { query: Record<string, unknown> }).query;
      // Filtered counts stop at 10,000; the unfiltered ones are counters.
      if (q.author) {
        const statuses = r.statuses as Record<string, number>;
        for (const key of Object.keys(statuses)) statuses[key] = 0;
        statuses.UNREVIEWED = 10000;
        r.total = 10000;
        r.unavailable_pdf = 0;
        r.with_primary_pdf = 0;
        r.recently_opened = 0;
        r.full_text = { total: 0, obtained: 0, missing: 0, exhausted: 0 };
        r.count_truncated = true;
      }
      return value;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const exact: unknown[] = [];
    await page.route(
      (url) => url.pathname === "/api/v1/query/library-exact-count",
      async (route) => {
        exact.push(
          (route.request().postDataJSON() as { request: unknown }).request,
        );
        await held;
        await route.fulfill({
          status: 200,
          json: {
            protocol_version: 1,
            result: {
              kind: "search-total",
              snapshot_at: "2026-11-22T06:32:00.000Z",
              total_count: 12345,
            },
          },
        });
      },
    );
    await page.goto(
      new URL(`/?view=lib&query=${encode({ author: "Imaginary" })}`, page.url())
        .href,
    );
    const count = page.locator(
      ".ui-page-header .ui-page-count:not(:has(.library-count-pending))",
    );
    await expect
      .poll(() => count.textContent())
      .toMatch(/^符合 1 万篇以上 \/ 共 \d+ 篇算出准确数(文献池 \d+ 篇)?$/u);
    // The quick filters were counted from the first 10,000 matches.
    const quick = page.locator(".library-status-filters");
    await expect
      .poll(() =>
        quick
          .getByRole("button", { name: /^全部/u })
          .locator(".filter-count")
          .textContent(),
      )
      .toBe("1 万+");
    expect(await quick.textContent()).toContain("状态正在更新，数字可能不准确");
    await count
      .getByRole("button", { name: "算出准确数", exact: true })
      .click();
    await count.getByText("正在计算…", { exact: true }).waitFor();
    expect(
      await count.getByRole("button", { name: "算出准确数" }).count(),
    ).toBe(0);
    release();
    await expect
      .poll(() => count.textContent())
      .toMatch(
        /^符合 12,345 篇 \/ 共 \d+ 篇 · \d\d:\d\d 算出(文献池 \d+ 篇)?$/u,
      );
    // Asked for exactly this query, the collected papers by an author.
    expect(exact).toEqual([
      expect.objectContaining({
        kind: "search-total",
        query: expect.objectContaining({
          author: "Imaginary",
          collection_scope: "collected",
        }),
      }),
    ]);
    // Another condition and the worked-out number is gone.
    await libraryStatus(page, "只有书目");
    await expect
      .poll(() => count.textContent())
      .toMatch(/^符合 1 万篇以上 \/ 共 \d+ 篇算出准确数(文献池 \d+ 篇)?$/u);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

it("beyond 10,000 keeps only the view's own sort, and offers it in words when the address asks for another", async () => {
  const w = await nextWorkspace({ setup: withDiscovered });
  try {
    const page = w.page;
    await page.route(
      (url) => url.pathname === "/api/v1/query/search",
      async (route) => {
        const request = (
          route.request().postDataJSON() as {
            request: { sort: string; query: { text: string | null } };
          }
        ).request;
        if (request.sort !== "added-desc" && !request.query.text)
          return route.fulfill({
            status: 400,
            json: { protocol_version: 1, code: "library-sort-scope-limit" },
          });
        const response = await route.fetch();
        const value = (await response.json()) as {
          page: Record<string, unknown>;
        };
        value.page.total_count = 10000;
        value.page.count_truncated = true;
        return route.fulfill({ response, json: value });
      },
    );
    // An old address with another order: not changed silently.
    await page.goto(new URL("/?view=lib&sort=title-asc", page.url()).href);
    const notice = page.locator(".library-sort-limit");
    await notice.waitFor();
    expect(await notice.locator("p").textContent()).toBe(
      "超过 1 万篇时只能按添加时间排序；请添加条件或缩小范围",
    );
    expect(sort(page)).toBe("title-asc");
    await notice
      .getByRole("button", { name: "改按添加时间", exact: true })
      .click();
    await expect.poll(() => sort(page)).toBe("added-desc");
    await page.locator(".paper-row").first().waitFor();
    // The other heads are grey, saying why, in the list and the table.
    await expect
      .poll(async () => (await sortHeads(page)).open)
      .toEqual(["添加时间"]);
    expect([...(await sortHeads(page)).reasons]).toEqual([
      "超过 1 万篇时只能按添加时间排序；请添加条件或缩小范围",
    ]);
    await page.getByRole("button", { name: "显示", exact: true }).click();
    await page.getByRole("menuitem", { name: "表格", exact: true }).click();
    const tableHeads = page.locator(".library-table-head .library-head-sort");
    await tableHeads.first().waitFor();
    expect(
      await tableHeads.evaluateAll((items) =>
        items
          .filter(
            (item) =>
              item.getAttribute("aria-disabled") !== "true" ||
              item.hasAttribute("data-on"),
          )
          .map((item) => (item.textContent ?? "").replace(/[↑↓]/gu, "")),
      ),
    ).toEqual(["添加时间"]);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

it("lists a citation expansion's rate-limited sources under the summary, with their state and the queries they owe", async () => {
  let task = "";
  const w = await nextWorkspace({
    setup: async (env) => {
      await withDiscovered(env);
      task = (
        await env.app.jobService!.create({
          target_kind: "selector",
          goal: "pdf",
          selector: {
            kind: "literatures",
            literature_ids: [env.parseRequest.literature_id],
          },
          policy_version: "cooldown-fixture",
          policy: { max_retries: 0 },
          idempotency_key: "cooldown-fixture-task",
        })
      ).job_id;
    },
  });
  try {
    const page = w.page;
    const soon = new Date(Date.now() + 60 * 60_000).toISOString(),
      past = new Date(Date.now() - 60_000).toISOString();
    const reason = (code: string) => ({
      code,
      reason: "Synthetic provider failure.",
      action: "Retry later.",
      retryable: true,
    });
    await page.route(
      (url) => /^\/api\/tasks\/[^/]+$/u.test(url.pathname),
      async (route) => {
        const response = await route.fetch();
        const value = (await response.json()) as {
          task: Record<string, unknown>;
        };
        value.task.citation_source_cooldowns = [
          {
            target_id: "cooldown-target",
            run_id: "cooldown-run",
            source: "openalex",
            status: "cooling",
            retries: 1,
            next_retry_at: soon,
            reason: reason("metadata-provider-rate-limited"),
            pending_count: 37,
            // The service keeps a sample of 20 (technical 02 “来源冷却”).
            pending_sample: Array.from({ length: 20 }, (_, n) =>
              n % 2
                ? {
                    literature_id: n === 1 ? DISCOVERED[0][0] : missingId,
                    purpose: "lookup",
                    relation_id: `relation-${n}`,
                  }
                : { literature_id: missingId, purpose: "reference-query" },
            ),
            pending_truncated: true,
          },
          {
            target_id: "cooldown-target",
            run_id: "cooldown-run",
            source: "semantic-scholar",
            status: "cooling",
            retries: 0,
            next_retry_at: past,
            reason: reason("metadata-provider-rate-limited"),
            pending_count: 0,
            pending_sample: [],
            pending_truncated: false,
          },
          {
            target_id: "cooldown-target",
            run_id: "cooldown-run",
            source: "core",
            status: "disabled",
            retries: 6,
            next_retry_at: null,
            reason: reason("metadata-provider-rate-limited"),
            pending_count: 0,
            pending_sample: [],
            pending_truncated: false,
          },
          {
            target_id: "cooldown-target",
            run_id: "cooldown-run",
            source: "crossref",
            status: "recovered",
            retries: 0,
            next_retry_at: null,
            reason: null,
            pending_count: 0,
            pending_sample: [],
            pending_truncated: false,
          },
          {
            target_id: "cooldown-target",
            run_id: "cooldown-run",
            source: "opencitations",
            status: "retry-ended",
            retries: 1,
            next_retry_at: null,
            reason: reason("metadata-provider-unavailable"),
            pending_count: 0,
            pending_sample: [],
            pending_truncated: false,
          },
        ];
        await route.fulfill({ response, json: value });
      },
    );
    await page.goto(new URL(`/?view=task&task=${task}`, page.url()).href);
    const sources = page.getByRole("region", {
      name: "来源状态",
      exact: true,
    });
    await sources.waitFor();
    const lines = await sources
      .locator(".citation-source-state")
      .allTextContents();
    const retryAt = new Date(soon).toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
    });
    expect(lines).toEqual([
      `OpenAlex · 冷却中，${retryAt} 重试（第 2 次） · 待补查 37 项`,
      "Semantic Scholar · 冷却中，等待重试",
      "CORE · 本任务内已停用：连续限流 6 次",
      "Crossref · 已恢复",
      "OpenCitations · 冷却结束，重试出错：错误",
    ]);
    expect(
      await sources.locator('.citation-source[data-status="disabled"]').count(),
    ).toBe(1);
    // The rows are the record by source: no sentence saying there is none.
    expect(await page.getByText("该任务无逐来源记录。").count()).toBe(0);
    await sources
      .getByRole("button", { name: "待补查 37 项", exact: true })
      .click();
    const sample = sources.locator(".citation-source-sample");
    await expect
      .poll(() => sample.locator(".citation-source-title").allTextContents())
      .toEqual(
        Array.from({ length: 20 }, (_, n) =>
          n === 1 ? DISCOVERED[0][1] : "Unparsed source",
        ),
      );
    expect(
      (
        await sample.locator(".citation-source-purpose").allTextContents()
      ).slice(0, 2),
    ).toEqual(["查参考文献", "查书目"]);
    expect(await sample.locator(".citation-source-more").textContent()).toBe(
      "只列出前 20 项",
    );
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

it("saves a filter in the order “最近加入” and reads it back unchanged", async () => {
  const w = await nextWorkspace({ setup: withDiscovered });
  try {
    const page = w.page;
    const list = async () =>
      (
        (await w.env.app.filters.query({ operation: "list", request: {} })) as {
          items: { name: string; query: unknown; sort: string }[];
        }
      ).items;
    // The collected papers' own order, with a condition.
    await page.goto(
      new URL(
        `/?view=lib&sort=collected-desc&query=${encode({ publication_year_from: 2000 })}`,
        page.url(),
      ).href,
    );
    await page.locator(".paper-row").first().waitFor();
    await (await openSavedViews(page))
      .getByRole("menuitem", { name: "保存当前筛选…", exact: true })
      .click();
    const dialog = page.getByRole("dialog", { name: "保存筛选" });
    await dialog.getByRole("textbox", { name: "筛选名称" }).fill("最近加入的");
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    // Stored as it was asked, not as another order.
    expect(
      (await list()).find((filter) => filter.name === "最近加入的")?.sort,
    ).toBe("collected-desc");
    // Applied from another order, it brings its own back.
    await page.goto(new URL("/?view=lib&sort=title-asc", page.url()).href);
    await page.locator(".paper-row").first().waitFor();
    await (await openSavedViews(page))
      .getByRole("menuitem", { name: "最近加入的", exact: true })
      .click();
    await expect.poll(() => sort(page)).toBe("collected-desc");
    expect(query(page).publication_year_from).toBe(2000);
    // “最近加入” is 添加时间 now.
    expect((await sortHeads(page)).on).toBe("添加时间");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

/**
 * Whole-library text search reads windows of raw hits (technical 06 2.4).
 * The fixture is far below the hits of a window, so the service's
 * window receipts are given here, in their contract shape, over its answers.
 */
async function scanWindows(
  page: Page,
  options: {
    empty?: string;
    truncated?: boolean;
    /** How many papers the first window finds. */
    total?: number;
    lost?: boolean;
    /** A large working set read by its newest members (ADR 0065 §6.4). */
    members?: boolean;
    scored?: number;
  } = {},
) {
  const asked: {
    name: string;
    window: string | null;
    query: Record<string, unknown>;
  }[] = [];
  for (const name of ["search", "library-counts", "library-facets"])
    await page.route(
      (url) => url.pathname === `/api/v1/query/${name}`,
      async (route) => {
        const body = route.request().postDataJSON() as {
          protocol_version: number;
          request: Record<string, unknown> & {
            query?: { text?: string | null };
            cursor?: string | null;
          };
        };
        const request = body.request;
        const text = request.query?.text ?? null;
        const window =
          typeof request.window_cursor === "string"
            ? request.window_cursor
            : null;
        if (
          !text ||
          // Only a search of the bibliographies is read in windows.
          (request.query as Record<string, unknown>).match_in !==
            "bibliography" ||
          (request.query as Record<string, unknown>).collection_scope ===
            "collected"
        )
          return route.continue();
        asked.push({
          name,
          window,
          query: request.query as Record<string, unknown>,
        });
        // An old cursor or other words: the service no longer knows it.
        if (options.lost && window !== null)
          return route.fulfill({
            status: 409,
            json: { protocol_version: 1, code: "query-reference-invalid" },
          });
        const { window_cursor: _drop, ...rest } = request;
        void _drop;
        const response = await route.fetch({
          postData: JSON.stringify({ ...body, request: rest }),
        });
        const value = (await response.json()) as Record<
          string,
          Record<string, unknown>
        >;
        // The first window has older hits left; the second is the last.
        const first = window === null;
        if (name === "search") {
          const p = value.page!;
          if (text === options.empty) {
            p.items = [];
            p.total_count = 0;
            p.next_cursor = null;
          }
          if (first && request.cursor == null) {
            Object.assign(p, {
              scan_incomplete: true,
              scan_side: options.members ? "members" : "hits",
              scan_limit: options.members ? 8000 : 75000,
              next_window_cursor: "window-2",
              ...(options.members ? {} : { relevance_limit: 1000 }),
              ...(options.scored === undefined
                ? {}
                : { relevance_scored_count: options.scored }),
              ...(options.total ? { total_count: options.total } : {}),
              ...(options.truncated
                ? { total_count: 10000, count_truncated: true }
                : {}),
            });
          }
        } else if (first) value.result!.scan_incomplete = true;
        return route.fulfill({ response, json: value });
      },
    );
  return asked;
}

it("says a search with older hits unread finds at least so many, goes on to the earlier hits and back, and keeps relevance alone", async () => {
  const w = await nextWorkspace({ setup: withDiscovered });
  try {
    const page = w.page;
    const asked = await scanWindows(page);
    await page.goto(
      new URL(
        `/?view=lib&query=${encode({ text: "Discovered", match_in: "bibliography" })}`,
        page.url(),
      ).href,
    );
    const count = page.locator(
      ".ui-page-header .ui-page-count:not(:has(.library-count-pending))",
    );
    // A lower bound, never an exact number.
    await expect.poll(() => count.textContent()).toBe("至少 2 篇符合");
    const scope = page.locator(".library-search-scope");
    await expect
      .poll(() => scope.locator(".library-relevance-limit").textContent())
      .toBe("只查了最近加入的 75,000 条结果 · 继续查更早的");
    // One line directly under the title, above the tools.
    expect(
      await page.locator(".ui-page-header .library-search-scope").count(),
    ).toBe(1);
    const y = async (selector: string) =>
      (await page.locator(selector).boundingBox())!.y;
    await page.setViewportSize({ width: 2000, height: 1000 });
    expect(await y(".library-search-scope")).toBeLessThan(
      await y(".library-toolbar-actions"),
    );
    // With less than 900 px the tools end the title's row, however long the
    // line under it is (2-B14); the places to search end that line.
    await page.setViewportSize({ width: 1440, height: 1000 });
    expect(await y(".library-toolbar-actions")).toBeLessThan(
      await y(".library-search-scope"),
    );
    expect(await y(".match-location")).toBeLessThan(
      await y(".library-status-filters"),
    );
    expect(await y(".library-search-scope")).toBeLessThan(
      await y(".library-status-filters"),
    );
    const quick = page.locator(".library-status-filters");
    await expect
      .poll(() =>
        quick
          .getByRole("button", { name: /^全部/u })
          .locator(".filter-count")
          .textContent(),
      )
      .toMatch(/^\d+\+$/u);
    // At the end of the window, the way on, beside the rows.
    const end = page.locator(".library-window-end");
    await end.getByRole("button", { name: "继续查更早的" }).waitFor();

    // Only relevance can be paged: every head is grey, saying why.
    await expect.poll(async () => (await sortHeads(page)).open).toEqual([]);
    expect([...(await sortHeads(page)).reasons]).toEqual([
      "超过 1 万篇时只能按相关度排序；请添加条件或缩小范围",
    ]);

    // On to the earlier hits: the list and the counts move together.
    asked.length = 0;
    await end
      .getByRole("button", { name: "继续查更早的", exact: true })
      .click();
    await expect.poll(() => count.textContent()).toBe("此批 2 篇符合");
    await expect
      .poll(() =>
        asked.filter((a) => a.window === "window-2").map((a) => a.name),
      )
      .toEqual(expect.arrayContaining(["search", "library-counts"]));
    await expect
      .poll(() => scope.locator(".library-relevance-limit").textContent())
      .toBe("只查了更早的第 2 批 75,000 条结果 · 回到最近的");
    // The last window: nothing older to go on to.
    expect(
      await page.getByRole("button", { name: "继续查更早的" }).count(),
    ).toBe(0);
    await expect
      .poll(() =>
        quick
          .getByRole("button", { name: /^全部/u })
          .locator(".filter-count")
          .textContent(),
      )
      .toMatch(/^\d+$/u);
    // And back to the newest hits.
    await scope
      .getByRole("button", { name: "回到最近的", exact: true })
      .click();
    await expect.poll(() => count.textContent()).toBe("至少 2 篇符合");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

it("says nothing was found in the newest hits, not in the library, and merges the 10,000 limit into one phrase", async () => {
  const w = await nextWorkspace({ setup: withDiscovered });
  try {
    const page = w.page;
    await scanWindows(page, { empty: "Nothing" });
    await page.goto(
      new URL(
        `/?view=lib&query=${encode({ text: "Nothing", match_in: "bibliography" })}`,
        page.url(),
      ).href,
    );
    const empty = page.locator(".library-empty");
    await empty
      .getByText("最近加入的 75,000 条结果里没有符合的，更早的尚未查询", {
        exact: true,
      })
      .waitFor();
    expect(await empty.getByText("无符合条件的文献").count()).toBe(0);
    // No “至少 0 篇”, and the line beside the sort keeps quiet: the list says it.
    expect(
      await page
        .locator(
          ".ui-page-header .ui-page-count:not(:has(.library-count-pending))",
        )
        .count(),
    ).toBe(0);
    expect(
      await page
        .locator(".library-search-scope .library-relevance-limit")
        .count(),
    ).toBe(0);
    // None found yet is no number: “0” would say there are none.
    const all = page
      .locator(".library-status-filters")
      .getByRole("button", { name: /^全部/u });
    await all.waitFor();
    expect(await all.textContent()).toBe("全部");
    expect(await all.locator(".filter-count").count()).toBe(0);
    await empty
      .getByRole("button", { name: "继续查更早的", exact: true })
      .waitFor();
    await page.unrouteAll({ behavior: "wait" });
    // Both limits: the 10,000 one says it, once.
    await scanWindows(page, { truncated: true });
    await page.goto(
      new URL(
        `/?view=lib&query=${encode({ text: "Discovered", match_in: "bibliography" })}`,
        page.url(),
      ).href,
    );
    await expect
      .poll(() =>
        page
          .locator(
            ".ui-page-header .ui-page-count:not(:has(.library-count-pending))",
          )
          .textContent(),
      )
      .toBe("至少 1 万篇符合算出准确数");
    // The candidates' head says it the same way, never “至少 … 以上”.
    const candidatesHead = page
      .locator(".paper-section-head")
      .filter({ hasText: /^文献池/u });
    await expect
      .poll(() => candidatesHead.locator(".paper-section-count").textContent())
      .toBe("至少 1 万篇");
    // Only the first 1,000 are listed: said where there are more than those.
    const line = page.locator(".library-relevance-limit");
    const cut =
      "只查了最近加入的 75,000 条结果，按相关度显示前 1,000 篇 · 继续查更早的";
    await expect.poll(() => line.textContent()).toBe(cut);
    for (const [total, said] of [
      [1000, "只查了最近加入的 75,000 条结果 · 继续查更早的"],
      [1001, cut],
    ] as const) {
      await page.unrouteAll({ behavior: "wait" });
      await scanWindows(page, { total });
      await page.reload();
      await expect.poll(() => line.textContent()).toBe(said);
    }
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

it("counts the quick filters in an earlier window too, and goes back to the newest hits when the service no longer knows the window", async () => {
  const w = await nextWorkspace({ setup: withDiscovered });
  try {
    const page = w.page;
    // One set of routes for the whole test; `lost` turns on below.
    const windows: { lost?: boolean } = {};
    const asked = await scanWindows(page, windows);
    await page.goto(
      new URL(
        `/?view=lib&query=${encode({ text: "Discovered", match_in: "bibliography" })}`,
        page.url(),
      ).href,
    );
    const count = page.locator(
      ".ui-page-header .ui-page-count:not(:has(.library-count-pending))",
    );
    await expect.poll(() => count.textContent()).toBe("至少 2 篇符合");
    const quick = page.locator(".library-status-filters");
    const chip = (name: RegExp) => quick.getByRole("button", { name });
    await libraryStatus(page, "只有书目");
    await expect.poll(() => query(page).statuses).toEqual(["UNREVIEWED"]);
    // A quick filter chosen, on to the earlier hits: its counts follow.
    asked.length = 0;
    await page
      .locator(".library-search-scope")
      .getByRole("button", { name: "继续查更早的", exact: true })
      .click();
    await expect
      .poll(
        () =>
          asked.find(
            (a) => a.name === "library-counts" && a.window === "window-2",
          )?.query.statuses,
      )
      .toEqual([]);
    // The earlier window counts its own hits: plain numbers.
    await expect
      .poll(() =>
        chip(/^只有书目/u)
          .locator(".filter-count")
          .textContent(),
      )
      .toMatch(/^\d+$/u);
    await expect
      .poll(() => chip(/^全部/u).locator(".filter-count").textContent())
      .toMatch(/^\d+$/u);
    expect(w.errors).toEqual([]);

    // A window the service no longer knows: back to the newest hits.
    windows.lost = true;
    await page.goto(
      new URL(
        `/?view=lib&query=${encode({ text: "Discovered", match_in: "bibliography" })}`,
        page.url(),
      ).href,
      { waitUntil: "domcontentloaded" },
    );
    await expect.poll(() => count.textContent()).toBe("至少 2 篇符合");
    await page
      .locator(".library-search-scope")
      .getByRole("button", { name: "继续查更早的", exact: true })
      .click();
    await expect
      .poll(() =>
        page
          .locator(".library-search-scope .library-relevance-limit")
          .textContent(),
      )
      .toBe("只查了最近加入的 75,000 条结果 · 继续查更早的");
    expect(await count.textContent()).toBe("至少 2 篇符合");
    expect(await page.getByRole("alert").count()).toBe(0);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

it("says when relevance ranked only part of a working set, with the set's own order for the rest and a line where the ranking stops", async () => {
  let folderId = "";
  const w = await nextWorkspace({
    setup: async (env) => {
      await withDiscovered(env);
      const folder = parseFolderNode(
        await env.app.folders.manage({
          operation: "create",
          request: { name: "排序文件夹", parent_id: null, position: null },
        }),
      );
      folderId = folder.folder_id;
      await env.app.folders.manage({
        operation: "add",
        request: {
          folder_id: folderId,
          literature_ids: DISCOVERED.map(([id]) => id),
        },
      });
    },
  });
  try {
    const page = w.page;
    // The fixture's sets are far below the scoring budget: the service's
    // receipt for a partly ranked set is given here, in its contract shape.
    let scored = 1;
    await page.route(
      (url) => url.pathname === "/api/v1/query/search",
      async (route) => {
        const request = (
          route.request().postDataJSON() as {
            request: {
              sort: string;
              cursor: string | null;
              query: Record<string, unknown>;
            };
          }
        ).request;
        const response = await route.fetch();
        const value = (await response.json()) as {
          page: Record<string, unknown>;
        };
        if (
          request.sort === "relevance" &&
          request.cursor === null &&
          (request.query.folder || request.query.collection_scope)
        )
          value.page.relevance_scored_count = scored;
        return route.fulfill({ response, json: value });
      },
    );
    const open = (query: object) =>
      page.goto(new URL(`/?view=lib&query=${encode(query)}`, page.url()).href);
    await open({
      text: "Discovered",
      folder: { id: folderId, include_descendants: true },
    });
    const note = page.locator(".library-search-scope .library-relevance-limit");
    await expect
      .poll(() => note.textContent())
      .toBe("前 1 篇按相关度排序，其余 1 篇按新增时间排列");
    // A quiet line where the ranked rows end.
    const rows = page.locator(".paper-row");
    await rows.nth(1).waitFor();
    expect(await rows.nth(1).locator(".paper-unranked").textContent()).toBe(
      "以下未按相关度排序",
    );
    expect(await page.locator(".paper-unranked").count()).toBe(1);
    // Every head still sorts.
    expect((await sortHeads(page)).open).toEqual([
      "标题",
      "作者",
      "期刊",
      "年份",
      "添加时间",
      "最近阅读",
    ]);

    // None ranked, said too; no line at the top.
    scored = 0;
    await open({
      text: "Discovered",
      collection_scope: "collected",
    });
    await expect
      .poll(() => note.textContent())
      .toBe("未按相关度排序，按加入时间从近到远排列");
    await rows.first().waitFor();
    expect(await page.locator(".paper-unranked").count()).toBe(0);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

it("says what a large working set's window reads: its newest members in its own order, with that order to sort by and one sentence with a partial ranking", async () => {
  let folderId = "";
  const w = await nextWorkspace({
    setup: async (env) => {
      await withDiscovered(env);
      folderId = parseFolderNode(
        await env.app.folders.manage({
          operation: "create",
          request: { name: "大文件夹", parent_id: null, position: null },
        }),
      ).folder_id;
      await env.app.folders.manage({
        operation: "add",
        request: {
          folder_id: folderId,
          literature_ids: DISCOVERED.map(([id]) => id),
        },
      });
    },
  });
  try {
    const page = w.page;
    const inFolder = (text: string) =>
      page.goto(
        new URL(
          `/?view=lib&query=${encode({ text, match_in: "bibliography", folder: { id: folderId, include_descendants: true } })}`,
          page.url(),
        ).href,
      );
    const line = page.locator(".library-search-scope .library-relevance-limit");
    await scanWindows(page, { members: true, empty: "Nothing" });
    await inFolder("Discovered");
    await expect
      .poll(() => line.textContent())
      .toBe("只查了最近新增的 8,000 篇 · 继续查更早的");
    // Relevance and the set's own order can be paged; the others cannot.
    await expect
      .poll(async () => (await sortHeads(page)).open)
      .toEqual(["添加时间"]);
    // The earlier members, and back.
    await line
      .getByRole("button", { name: "继续查更早的", exact: true })
      .click();
    await expect
      .poll(() => line.textContent())
      .toBe("只查了更早新增的第 2 批 8,000 篇 · 回到最近新增的");
    await line
      .getByRole("button", { name: "回到最近新增的", exact: true })
      .click();
    await expect
      .poll(() => line.textContent())
      .toBe("只查了最近新增的 8,000 篇 · 继续查更早的");

    // Nothing among them: said of the members, with the way on.
    await inFolder("Nothing");
    const empty = page.locator(".library-empty");
    await empty
      .getByText("最近新增的 8,000 篇里没有符合的，更早的尚未查询", {
        exact: true,
      })
      .waitFor();
    await empty
      .getByRole("button", { name: "继续查更早的", exact: true })
      .waitFor();

    // With a partial ranking: one sentence, no remainder for a lower bound.
    await page.unrouteAll({ behavior: "wait" });
    await scanWindows(page, { members: true, scored: 1 });
    await inFolder("Discovered");
    await expect
      .poll(() => line.textContent())
      .toBe("只查了最近新增的 8,000 篇，前 1 篇按相关度排序 · 继续查更早的");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);
