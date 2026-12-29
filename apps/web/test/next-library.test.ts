import {
  libraryStatus,
  openMoreConditions,
  openSavedViews,
  searchLibrary,
  showAllLibraryStatuses,
  themeShots,
} from "./next-workspace-fixture.js";
import { expect, it } from "vitest";
import type { Page } from "playwright";
import {
  canonicalJsonBytes,
  parseFolderNode,
  parseLiterature,
} from "@sciretriever/contracts";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { nextWorkspace } from "./next-workspace-fixture.js";
import {
  FIXTURE_LITERATURE,
  workbenchPdf,
} from "../../server/src/workbench/synthetic-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";
import {
  finishIntake,
  startIntake,
} from "../../server/src/literature/intake.js";
import { syntheticReadingPdf } from "./reading-pdf-fixture.js";
import { readerToLibrary, readerView } from "./reader-controls.js";

/** List or table, from the toolbar's “显示” menu (page specs “工具条”). */
async function display(page: Page, name: "列表" | "表格") {
  await page.getByRole("button", { name: "显示", exact: true }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

it("paginates a 30,000-record library, bounds rendered rows, restores scroll and selection, and explains over-limit actions", async () => {
  const started = Date.now();
  const w = await nextWorkspace({
    setup: async (env) => {
      // This fixture measures reads/rendering, not 30,000 single-record commits.
      // Populate only its fresh synthetic catalog in one transaction, with the
      // same metadata hash and FTS columns used by the public writer.
      const db = new DatabaseSync(join(env.home, "catalog.sqlite"));
      try {
        db.exec(
          "PRAGMA foreign_keys=ON; BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON",
        );
        const meta = db.prepare(
          "INSERT INTO meta_literatures(meta_literature_id,representative_literature_id) VALUES(?,?)",
        );
        const literature = db.prepare(
          "INSERT INTO literatures(literature_id,meta_literature_id,version_role) VALUES(?,?,?)",
        );
        const metadata = db.prepare(
          "INSERT INTO literature_metadata(literature_id,metadata_revision,metadata_sha256,title,abstract,publication_date,publication_year,publication_form,article_kind,language,venue,publisher,volume,issue,pages) VALUES(?,1,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        );
        const fts = db.prepare(
          "INSERT INTO literature_search_fts(literature_id,title,abstract,authors,affiliations,identifiers,keywords,venue,publisher,volume,issue,pages,content_body) VALUES(?,?,?,'','','','',?,?,?,?,?,'')",
        );
        for (let i = 0; i < 30000; i++) {
          const id = `00000000-0000-0000-0030-${String(i).padStart(12, "0")}`,
            mid = `00000000-0000-0000-0031-${String(i).padStart(12, "0")}`,
            m = {
              ...FIXTURE_LITERATURE.metadata,
              title: `Paper ${String(i).padStart(5, "0")}: &lt;i&gt;S&lt;/i&gt; &amp; spectra`,
              identifiers: [],
            };
          meta.run(mid, id);
          literature.run(id, mid, FIXTURE_LITERATURE.version_role);
          metadata.run(
            id,
            createHash("sha256").update(canonicalJsonBytes(m)).digest("hex"),
            m.title,
            m.abstract,
            m.publication_date,
            m.publication_year,
            m.publication_form,
            m.article_kind,
            m.language,
            m.venue,
            m.publisher,
            m.volume,
            m.issue,
            m.pages,
          );
          fts.run(
            id,
            m.title,
            m.abstract,
            m.venue,
            m.publisher,
            m.volume,
            m.issue,
            m.pages,
          );
        }
        // All of them are in hand: the library lists the collected papers.
        db.exec(
          "INSERT INTO library_collected(literature_id,intake_at) SELECT literature_id,NULL FROM literatures WHERE literature_id LIKE '00000000-0000-0000-0030-%'",
        );
        expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        db.exec("COMMIT");
      } finally {
        db.close();
      }
    },
  });
  try {
    const p = w.page;
    await showAllLibraryStatuses(p);
    // The total is written once, beside the title (page specs “文献库”).
    const count = p.locator(
      ".ui-page-header .ui-page-count:not(:has(.library-count-pending))",
    );
    await expect.poll(() => count.textContent()).toBe("共 30,002 篇");
    expect(await p.locator(".library-quick").textContent()).not.toMatch(
      /已显示|共/u,
    );
    // Loaded rows, from the list's measurement attributes.
    const loaded = () =>
      p.locator(".library-scroll").getAttribute("data-loaded");
    // Over the 1,000-paper limit, running and exporting explain the limit instead of acting.
    await p.getByRole("button", { name: "批量操作", exact: true }).click();
    expect(await p.getByRole("menu").textContent()).toContain(
      "超过 1,000 篇上限",
    );
    expect(
      await p
        .getByRole("menuitem", { name: "运行算子…", exact: true })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    await p.keyboard.press("Escape");
    await p.mouse.move(0, 0);
    expect(await p.locator(".paper-row").count()).toBeLessThan(30);
    const requests: string[] = [];
    p.on("request", (request) => {
      if (request.url().includes("/query/search")) requests.push(request.url());
    });
    // Observe a full set of SSE heartbeats without any catalog mutation.
    await p.waitForTimeout(1700);
    expect(requests).toHaveLength(0);
    // The library scrolls with the page; the shared main container owns scrollTop.
    const list = p.locator(".workspace-content");
    for (let i = 0; i < 3; i++) {
      await list.evaluate(async (el) => {
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        el.scrollTop = el.scrollHeight;
      });
      await expect.poll(loaded, { timeout: 20_000 }).toBe(String(100 + 50 * i));
    }
    await list.evaluate((el) => {
      // Follow the rendered row height so the target stays inside the window.
      const row = el.querySelector(".paper-row")!.getBoundingClientRect();
      el.scrollTop = 40 * row.height;
    });
    // Await the requested scroll range, not an arbitrary row from the previous
    // range that is about to be recycled by the virtualizer.
    const title = "Paper 00040: S & spectra";
    const row = p.getByRole("article", { name: title, exact: true });
    const check = row.getByRole("checkbox");
    await check.focus();
    await check.press("Space");
    expect(await check.isChecked()).toBe(true);
    expect(
      await p
        .getByRole("checkbox", { name: "全选已加载", exact: true })
        .evaluate((el) => (el as HTMLInputElement).indeterminate),
    ).toBe(true);
    // The row stays where it was on screen. The band above the list may
    // gain an entry meanwhile (“最近读过 · 1”), so the offset is not compared.
    const at = () => row.evaluate((el) => el.getBoundingClientRect().top);
    const before = await at();
    await row.locator(".paper-open").dblclick();
    await p.locator(".reader-workspace").waitFor();
    await p.goBack();
    await list.waitFor();
    await expect.poll(at).toBeCloseTo(before, -1);
    expect(
      await p
        .getByRole("checkbox", { name: `选择 ${title}`, exact: true })
        .isChecked(),
    ).toBe(true);
    // The scrolling benchmark starts after the preceding reader-to-library
    // transition finishes; route cleanup and steady scrolling are separate work.
    await p.evaluate(async () => {
      await Promise.all(
        document
          .getAnimations()
          .filter((animation) =>
            Number.isFinite(animation.effect?.getComputedTiming().endTime),
          )
          .map((animation) => animation.finished.catch(() => {})),
      );
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    const output = process.env.SCIRETRIEVER_WEB_REVIEW_OUTPUT;
    const profiling =
      output && process.env.SCIRETRIEVER_WEB_PROFILE === "1"
        ? await p.context().newCDPSession(p)
        : null;
    const trace: unknown[] = [];
    if (profiling) {
      profiling.on("Tracing.dataCollected", ({ value }: { value: unknown[] }) =>
        trace.push(...value),
      );
      await profiling.send("Profiler.enable");
      await profiling.send("Profiler.start");
      await profiling.send("Tracing.start", {
        categories:
          "devtools.timeline,v8,disabled-by-default-devtools.timeline",
        transferMode: "ReportEvents",
      });
    }
    // Measure steady scrolling in already-loaded pages, excluding network/build startup.
    const timings = await list.evaluate(async (el) => {
      const entries: { start: number; duration: number; name: string }[] = [];
      const observer = new PerformanceObserver((list) =>
        entries.push(
          ...list.getEntries().map((entry) => ({
            start: entry.startTime,
            duration: entry.duration,
            name: entry.name,
          })),
        ),
      );
      observer.observe({ type: "longtask" });
      for (let i = 0; i < 90; i++) {
        el.scrollTop = 4000 + i * 24;
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
      }
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
      observer.disconnect();
      return {
        longTasks: entries,
        max: Math.max(0, ...entries.map((entry) => entry.duration)),
      };
    });
    if (profiling && output) {
      const { profile } = await profiling.send("Profiler.stop");
      const complete = new Promise<void>((resolve) =>
        profiling.once("Tracing.tracingComplete", () => resolve()),
      );
      await profiling.send("Tracing.end");
      await complete;
      await mkdir(output, { recursive: true });
      await writeFile(
        join(output, "library.cpuprofile"),
        JSON.stringify(profile),
      );
      await writeFile(
        join(output, "library-trace.json"),
        JSON.stringify({ traceEvents: trace }),
      );
      await profiling.detach();
    }
    if (output) {
      await mkdir(output, { recursive: true });
      await writeFile(
        join(output, "library-performance.json"),
        JSON.stringify(
          {
            records: 30002,
            fixtureAndBootMs: Date.now() - started,
            renderedRows: await p.locator(".paper-row").count(),
            ...timings,
          },
          null,
          2,
        ),
      );
    }
    // The 50 ms plan benchmark is measured in an isolated run, not a new
    // environment-dependent global CI gate. Full always checks bounded DOM.
    if (process.env.SCIRETRIEVER_WEB_PERFORMANCE === "1")
      expect(timings.max).toBeLessThanOrEqual(50);
    expect(await p.locator(".paper-row").count()).toBeLessThan(30);
    await (await openSavedViews(p))
      .getByRole("menuitem", { name: "保存当前筛选…", exact: true })
      .click();
    const dialog = p.getByRole("dialog", { name: "保存筛选" });
    await dialog.getByRole("textbox", { name: "筛选名称" }).fill("My library");
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    // Saved by the service (user organization 9.1): the dialog closes once it is.
    await dialog.waitFor({ state: "detached" });
    await p.reload();
    await (await openSavedViews(p))
      .getByRole("menuitem", { name: "My library", exact: true })
      .waitFor();
    await p.keyboard.press("Escape");
    await searchLibrary(p, "Paper 00001");
    await expect.poll(() => count.textContent()).toBe("1 篇符合");
    // The search words are no filter condition: no chip, no count on 筛选.
    expect(await p.locator(".library-applied").count()).toBe(0);
    expect(
      await p.getByRole("button", { name: /^筛选/ }).first().textContent(),
    ).toBe("筛选");
    await p.getByRole("searchbox", { name: "搜索文献" }).fill("");
    await expect.poll(() => count.textContent()).toBe("共 30,002 篇");

    // The table pages and bounds the DOM the same way (page specs “文献库”).
    await display(p, "表格");
    const tableRows = p.locator('.paper-row[data-display="table"]');
    await tableRows.first().waitFor();
    expect(await tableRows.count()).toBeLessThan(60);
    expect(
      await p.locator(".paper-row:not([data-display='table'])").count(),
    ).toBe(0);
    expect(
      await tableRows
        .first()
        .evaluate((el) => el.getBoundingClientRect().height),
    ).toBe(32);
    const before50 = Number(await loaded());
    for (let i = 1; i <= 2; i++) {
      await list.evaluate(async (el) => {
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        el.scrollTop = el.scrollHeight;
      });
      await expect
        .poll(loaded, { timeout: 20_000 })
        .toBe(String(before50 + 50 * i));
    }
    const tableTimings = await list.evaluate(async (el) => {
      const entries: number[] = [];
      const observer = new PerformanceObserver((list) =>
        entries.push(...list.getEntries().map((entry) => entry.duration)),
      );
      observer.observe({ type: "longtask" });
      for (let i = 0; i < 90; i++) {
        el.scrollTop = 2000 + i * 24;
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
      }
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
      observer.disconnect();
      return { max: Math.max(0, ...entries) };
    });
    if (process.env.SCIRETRIEVER_WEB_PERFORMANCE === "1")
      expect(tableTimings.max).toBeLessThanOrEqual(50);
    expect(await tableRows.count()).toBeLessThan(60);
    // The display is this browser's choice: it is still the table after a reload.
    await p.reload();
    await tableRows.first().waitFor();
    await p.getByRole("button", { name: "显示", exact: true }).click();
    expect(
      await p
        .getByRole("menuitem", { name: "表格", exact: true })
        .getAttribute("data-checked"),
    ).toBe("true");
    await p.keyboard.press("Escape");
    expect(await tableRows.count()).toBeLessThan(60);
    await display(p, "列表");
    await p.locator('.paper-row[data-display="list"]').first().waitFor();
    // Scrolled, only the title row stays; the search box and the material
    // classes go with the page, and “回到顶部” brings them back (page specs
    // “文献库”). Pinned, the whole top stays, and the choice is kept.
    const box = p.getByRole("searchbox", { name: "搜索文献", exact: true });
    // Seen inside the scrolling page, under the application's own top bar.
    const inView = (locator: typeof box) =>
      locator.evaluate((node) => {
        const r = node.getBoundingClientRect(),
          top = node.closest(".workspace-content")!.getBoundingClientRect().top;
        return r.bottom > top + 1 && r.top < innerHeight;
      });
    const pageTitle = p.getByRole("heading", { name: "文献库", exact: true });
    const toTop = p.getByRole("button", { name: "回到顶部", exact: true });
    expect(await toTop.isVisible()).toBe(false);
    await list.evaluate((el) => (el.scrollTop = 2000));
    await expect.poll(() => toTop.isVisible()).toBe(true);
    // At the middle of the list's foot, clear of the 找 ball at its corner.
    const [topBox, rowBox] = await Promise.all([
      toTop.boundingBox(),
      p.locator('.paper-row[data-display="list"]').first().boundingBox(),
    ]);
    expect(
      Math.abs(topBox!.x + topBox!.width / 2 - (rowBox!.x + rowBox!.width / 2)),
    ).toBeLessThan(24);
    expect(await inView(box)).toBe(false);
    expect(await inView(pageTitle)).toBe(true);
    await toTop.click();
    await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBe(0);
    await expect.poll(() => toTop.isVisible()).toBe(false);
    await p
      .getByRole("button", { name: "滚动时固定搜索与筛选", exact: true })
      .click();
    await list.evaluate((el) => (el.scrollTop = 2000));
    await expect.poll(() => inView(box)).toBe(true);
    await p.reload();
    await p.locator(".paper-row").first().waitFor();
    await p
      .getByRole("button", { name: "取消固定搜索与筛选", exact: true })
      .waitFor();
    expect(w.errors).toEqual([]);
    expect(w.env.modelCalls).toBe(0);
  } finally {
    await w.close();
  }
}, 180000);

/**
 * Every scope an endless list whose titles name the scope and the row,
 * “Seen 1000000” onwards; a read waits for `hold.until` when it is set.
 */
async function serveEndless(p: Page, hold: { until?: Promise<void> } = {}) {
  const scopes: string[] = [];
  let template: {
    literature: { literature_id: string; metadata: { title: string } };
  };
  await p.route(
    (url) => url.pathname === "/api/v1/query/search",
    async (route) => {
      const { request } = route.request().postDataJSON();
      template ??= (await (await route.fetch()).json()).page.items[0];
      const key = JSON.stringify([request.query, request.sort]);
      if (!scopes.includes(key)) scopes.push(key);
      const from = Number(request.cursor ?? 0);
      const items = Array.from({ length: request.limit }, (_, i) => {
        const n = (scopes.indexOf(key) + 1) * 1e6 + from + i;
        const item = structuredClone(template);
        item.literature.literature_id = `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
        item.literature.metadata.title = `Seen ${n}`;
        return item;
      });
      const page = { items, total_count: 9999, next_cursor: `${from + 50}` };
      await hold.until;
      await route.fulfill({ json: { protocol_version: 1, page } });
    },
  );
  return scopes;
}

it("lets go of a scope's rows once it is left and its cache expires, so a long session does not keep every row it listed", async () => {
  const w = await nextWorkspace();
  try {
    const p = w.page;
    const scopes = await serveEndless(p);
    await p.clock.install();
    await p.reload();
    // A row's place in the list is not animated: a row unmounted mid-slide
    // gets no transitioncancel, and React Aria's transition tracker then
    // keeps it, and the paper it shows, until its next use.
    await p.evaluate(() => {
      const counted = Object.assign(window, { slides: 0 });
      document.addEventListener("transitionrun", (event) => {
        if (
          event.propertyName === "transform" &&
          event.target instanceof Element &&
          event.target.matches(".paper-row")
        )
          counted.slides++;
      });
    });
    const loaded = () =>
      p.locator(".library-scroll").getAttribute("data-loaded");
    const scrolled = async () => {
      await p.locator(".workspace-content").evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      return Number(await loaded());
    };
    const wait = { timeout: 20_000 };
    await expect.poll(scrolled, wait).toBeGreaterThanOrEqual(150);
    for (const [n, name] of ["只有书目", "有全文"].entries()) {
      await libraryStatus(p, name);
      await expect.poll(() => scopes.length, wait).toBe(n + 2);
      await expect.poll(loaded, wait).toBe("50");
    }
    expect(
      await p.evaluate(() => (window as unknown as { slides: number }).slides),
    ).toBe(0);
    // Two scopes on, past the query cache's five minutes, the rows scrolled
    // into the first scope are gone (an old render may hold its first page).
    await p.clock.fastForward("06:00");
    const cdp = await p.context().newCDPSession(p);
    let snapshot = "";
    cdp.on("HeapProfiler.addHeapSnapshotChunk", ({ chunk }) => {
      snapshot += chunk;
    });
    await cdp.send("HeapProfiler.takeHeapSnapshot", { reportProgress: false });
    const seen = [...new Set(snapshot.match(/Seen \d{7}/gu))];
    expect(seen.filter((t) => t >= "Seen 1000050" && t < "Seen 2")).toEqual([]);
    expect(seen.filter((t) => t.startsWith("Seen 3"))).toHaveLength(50);
  } finally {
    await w.close();
  }
}, 120000);

it("holds at most 1,000 rows of a scope: past 20 pages the top page is let go without moving the list, read again going back by scrolling or ↑; chosen rows stay chosen and “全选已加载” takes the held rows (page specs “页面上留着的行”)", async () => {
  const w = await nextWorkspace();
  try {
    const p = w.page;
    const hold: { until?: Promise<void> } = {};
    await serveEndless(p, hold);
    let release = () => {};
    const gate = () => {
      hold.until = new Promise<void>((done) => (release = done));
    };
    await p.reload();
    const list = p.locator(".library-scroll"),
      box = p.locator(".workspace-content");
    const loaded = async () => Number(await list.getAttribute("data-loaded"));
    const held = async () => Number(await list.getAttribute("data-held"));
    const wait = { timeout: 20_000 };
    const check = (n: number) =>
      p.getByRole("checkbox", { name: `选择 Seen ${1e6 + n}`, exact: true });
    const bar = p.getByRole("region", { name: "文献选择" }).locator("b");
    await check(0).focus();
    await p.keyboard.press("Space");
    await expect.poll(() => bar.textContent()).toBe("已选 1 篇");
    const scrolled = async () => {
      await box.evaluate((el) => (el.scrollTop = el.scrollHeight));
      return loaded();
    };
    await expect.poll(scrolled, wait).toBeGreaterThanOrEqual(1000);
    // The next page waits while a row in view is measured; once it is read,
    // the top page is let go and the row has not moved.
    gate();
    await box.evaluate((el) => (el.scrollTop = el.scrollHeight));
    const where = (title?: string) =>
      box.evaluate((el, title) => {
        const row = [...el.querySelectorAll<HTMLElement>(".paper-row")].find(
          (row) =>
            title
              ? row.getAttribute("aria-label") === title
              : row.getBoundingClientRect().top >
                el.getBoundingClientRect().top + 100,
        )!;
        return {
          title: row.getAttribute("aria-label")!,
          top: row.getBoundingClientRect().top,
          loaded: Number(
            el.querySelector(".library-scroll")!.getAttribute("data-loaded"),
          ),
        };
      }, title);
    const was = await where();
    release();
    await expect.poll(loaded, wait).toBe(was.loaded + 50);
    expect((await where(was.title)).top).toBeCloseTo(was.top, 0);
    expect(await held()).toBe(1000);
    // The chosen row, let go, is still chosen.
    expect(await check(0).count()).toBe(0);
    expect(await bar.textContent()).toBe("已选 1 篇");
    // “全选已加载” takes the 1,000 held rows, beside the one chosen before.
    // Pressed where it is, without scrolling the list to it.
    await p
      .getByRole("checkbox", { name: "全选已加载", exact: true })
      .evaluate((box: HTMLElement) => box.click());
    await expect.poll(() => bar.textContent()).toBe("已选 1001 篇");
    // Down again; ↑ from the first held row onto a let-go place reads its
    // page again and focuses the row above.
    await expect.poll(scrolled, wait).toBeGreaterThanOrEqual(was.loaded + 100);
    gate();
    const first = await box.evaluate(async (el) => {
      const list = el.querySelector<HTMLElement>(".library-scroll")!;
      for (let i = 0; i < 100; i++) {
        const first = Number(list.dataset.loaded) - Number(list.dataset.held);
        const row = el.querySelector(`.paper-row[data-index="${first}"]`);
        // The page above it is being read, held until released.
        if (row && list.getAttribute("aria-busy") === "true") {
          row.scrollIntoView({ block: "center" });
          return first;
        }
        const shown = el.querySelector<HTMLElement>("[data-index]")!;
        el.scrollTop += (first - 3 - Number(shown.dataset.index)) * 40;
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
      }
      return -1;
    });
    expect(first).toBeGreaterThan(0);
    await p.locator(`.paper-row[data-index="${first}"]`).focus();
    await p.keyboard.press("ArrowUp");
    const focused = () =>
      p.evaluate(() => document.activeElement?.getAttribute("aria-label"));
    await expect
      .poll(() =>
        p.evaluate(() =>
          document.activeElement?.classList.contains("library-row-pending"),
        ),
      )
      .toBe(true);
    release();
    await expect.poll(focused, wait).toBe(`Seen ${1e6 + first - 1}`);
    // Back at the top, the first row is read again, still chosen.
    await box.evaluate((el) => (el.scrollTop = 0));
    await expect
      .poll(
        () =>
          check(0)
            .isChecked()
            .catch(() => false),
        wait,
      )
      .toBe(true);
    expect(await held()).toBeLessThanOrEqual(1000);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);

it("goes back to the top of a long scroll by reading the first page alone, not every page let go on the way (page specs “页面上留着的行”)", async () => {
  const w = await nextWorkspace();
  try {
    const p = w.page;
    await serveEndless(p);
    await p.reload();
    const list = p.locator(".library-scroll"),
      box = p.locator(".workspace-content");
    const loaded = async () => Number(await list.getAttribute("data-loaded"));
    const scrolled = async () => {
      await box.evaluate((el) => (el.scrollTop = el.scrollHeight));
      return loaded();
    };
    await expect
      .poll(scrolled, { timeout: 60_000 })
      .toBeGreaterThanOrEqual(3000);
    await expect.poll(() => list.getAttribute("aria-busy")).toBe("false");
    const reads: string[] = [];
    p.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/v1/query/search")
        reads.push(request.url());
    });
    await p.getByRole("button", { name: "回到顶部", exact: true }).click();
    await p
      .getByRole("article", { name: "Seen 1000000", exact: true })
      .waitFor({ timeout: 20_000 });
    await expect.poll(() => list.getAttribute("aria-busy")).toBe("false");
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.length).toBeLessThanOrEqual(3);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);

it("opens a paper from its row in the view it has: remembered, else full text, PDF alone, or the bibliography page (spec 6.4, 9.0)", async () => {
  const w = await nextWorkspace({ ready: "body" });
  const openRow = async (title: string) => {
    // The reader page has no site sidebar: the library is in its navigation drawer.
    if (
      await w.page
        .getByRole("navigation", { name: "阅读标签", exact: true })
        .count()
    )
      await readerToLibrary(w.page);
    else
      // No bar above the page: the sidebar leads back to the library.
      await w.page
        .getByRole("complementary", { name: "主导航" })
        .getByRole("button", { name: /^文献库/u })
        .click();
    await w.page
      .getByRole("article", { name: title, exact: true })
      .locator(".paper-open")
      .dblclick();
    // The right column shows the same bibliography; wait for the reader's.
    await w.page.locator(".reader-workspace").waitFor();
  };
  const view = () => new URL(w.page.url()).searchParams.get("reader");
  try {
    await w.page.goto(w.origin);
    await showAllLibraryStatuses(w.page);
    // Only a bibliography: the bibliography page and what is missing.
    await openRow("Unparsed source");
    await w.page
      .getByRole("article", { name: "书目", exact: true })
      .getByRole("group", { name: "全文", exact: true })
      .getByText("尚无 PDF。", { exact: true })
      .waitFor();
    expect(view()).toBe("doc");
    // The page says what is missing; the side panel stays as it was left
    // (plan 25 block 30), closed by default (spec 1.4).
    expect(await w.page.locator(".reader-information").isVisible()).toBe(false);
    expect(await w.page.locator(".reading-pdf-page").count()).toBe(0);
    // A paper with a PDF opens its PDF, though it has a text (ADR 0071).
    await openRow("Synthetic literature workbench");
    await w.page
      .locator(
        '.reader-view[data-view="pdf"]:not([hidden]) .reading-pdf-page[data-rendered="true"]',
      )
      .first()
      .waitFor();
    expect(view()).toBe("pdf");
    // Read in the reading copy, and the next open from the row comes back to it.
    await readerView(w.page, "doc");
    await w.page
      .locator(
        '.reader-view[data-view="doc"]:not([hidden]) section[data-byte-start]',
      )
      .first()
      .waitFor();
    await openRow("Synthetic literature workbench");
    await expect.poll(view).toBe("doc");
    await w.page
      .locator(
        '.reader-view[data-view="doc"]:not([hidden]) section[data-byte-start]',
      )
      .first()
      .waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

it("opens a PDF without text in the PDF view, and its full text says what is missing (spec 6.4, 3.9)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    setup: async (env) => {
      await env.app.maintenance!.ingestPdf({
        literature_id: missingId,
        bytes: syntheticReadingPdf(3),
      });
    },
  });
  try {
    await w.page.goto(w.origin);
    await showAllLibraryStatuses(w.page);
    await w.page
      .getByRole("article", { name: "Unparsed source", exact: true })
      .locator(".paper-open")
      .dblclick();
    await w.page
      .locator('.reading-pdf-page[data-rendered="true"]')
      .first()
      .waitFor();
    expect(new URL(w.page.url()).searchParams.get("reader")).toBe("pdf");
    // No text: no 读 ball (ADR 0071); the empty full text is still at its address.
    expect(
      await w.page.locator('.reader-ball-row[data-ball="read"]').count(),
    ).toBe(0);
    await w.page.goto(
      `${new URL(w.page.url()).origin}/?literature=${missingId}&reader=doc`,
    );
    const empty = w.page.locator(".reader-surface .ui-empty");
    await empty.getByText("本文献尚无可读的文本。", { exact: true }).waitFor();
    // A secondary button: one primary per screen at most.
    expect(
      await empty
        .getByRole("button", { name: "解析并翻译", exact: true })
        .getAttribute("data-variant"),
    ).not.toBe("primary");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

const fullTextId = (n: number) =>
  `00000000-0000-0000-0019-${String(n).padStart(12, "0")}`;
/**
 * Papers for the scope counts: one in two versions (the preprint without
 * a PDF, the published version with one), an excluded paper with its PDF and
 * an exhausted one, beside the fixture's ready paper and its paper without a
 * PDF; a folder and an intake batch over some of them.
 */
/** Opens the library limited to an intake batch, from its record on the intake page. */
async function openBatch(page: Page, label: string) {
  await page
    .getByRole("complementary", { name: "主导航" })
    .getByRole("button", { name: /^添加文献/u })
    .click();
  await page.getByRole("button", { name: "全部批次记录" }).click();
  await page
    .locator(".ui-outcome", { hasText: label })
    .getByRole("button", { name: /^在文献库查看/u })
    .click();
}
async function seedFullText(w: Awaited<ReturnType<typeof nextWorkspace>>) {
  const id = fullTextId;
  const app = w.env.app;
  const paper = async (
    n: number,
    meta: number,
    title: string,
    patch: Record<string, unknown> = {},
  ) =>
    app.database.putLiterature(
      parseLiterature({
        ...FIXTURE_LITERATURE,
        literature_id: id(n),
        meta_literature_id: id(meta),
        metadata: {
          ...FIXTURE_LITERATURE.metadata,
          title,
          identifiers: [],
        },
        ...patch,
      }),
    );
  // One paper in two versions: the preprint without a PDF, the published
  // version with one; an excluded paper with its PDF; an exhausted one.
  await paper(1, 101, "Full text two versions", { version_role: "preprint" });
  await paper(2, 101, "Full text two versions");
  await paper(3, 103, "Full text excluded", {
    metadata: {
      ...FIXTURE_LITERATURE.metadata,
      title: "Full text excluded",
      identifiers: [],
      article_kind: "correction-or-editorial",
    },
  });
  await paper(4, 104, "Full text exhausted");
  for (const n of [2, 3])
    await app.maintenance!.ingestPdf({
      literature_id: id(n),
      bytes: Buffer.from(workbenchPdf(`10.5555/full-text-${n}`)),
    });
  await app.database.setAutomaticPdfExhaustion(id(4));
  const folder = parseFolderNode(
    await app.folders.manage({
      operation: "create",
      request: { name: "全文范围" },
    }),
  ).folder_id;
  await app.folders.manage({
    operation: "add",
    request: { folder_id: folder, literature_ids: [id(2), id(4)] },
  });
  const batch = await startIntake(app.database, "topic", "全文批次", {}, "web");
  for (const n of [3, 4])
    await app.database.writeIntake({
      operation: "member",
      member: {
        batch_id: batch,
        literature_id: id(n),
        disposition: "matched",
      },
    });
  await finishIntake(app.database, batch, "completed");
  // Every one of them is in hand: the library lists the collected papers.
  await app.database.collectLiteratures([1, 2, 3, 4].map(id));
  return { folder, batch };
}

it("writes the scope's total once beside the title, “符合 n 篇 / 共 m 篇” when searched or filtered, with quick filters that add up and no full-text line (page specs “文献库”)", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    const id = fullTextId;
    const { folder, batch } = await seedFullText(w);
    // Anything that would fetch, parse or spend.
    const started: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (
        request.method() !== "GET" &&
        (path.startsWith("/api/tasks") ||
          path.startsWith("/api/discovery") ||
          path.includes("acquire"))
      )
        started.push(path);
    });
    await page.reload();
    const count = page.locator(
      ".ui-page-header .ui-page-count:not(:has(.library-count-pending))",
    );
    await expect.poll(() => count.textContent()).toBe("共 6 篇");
    // The “全文已取得 … / 总数 …” line is gone; the total is said once.
    expect(await page.getByLabel("全文取得情况").count()).toBe(0);
    expect(await page.getByText(/全文已取得/u).count()).toBe(0);
    expect(await page.getByText(/已显示/u).count()).toBe(0);
    // The quick filters are the material levels, each “at least this
    // level”: they overlap, each number is the service's `material_levels`,
    // and how organizing stands is kept in “更多状态” (page specs “快速筛选”).
    const chip = (name: string) =>
      page
        .locator(".library-status-filters")
        .getByRole("button", { name: new RegExp(`^${name}`) });
    const quick = await page
      .locator(".library-status-filters .ui-filter")
      .allTextContents();
    await page.getByRole("button", { name: "更多状态", exact: true }).click();
    const more = await page.getByRole("menuitem").allTextContents();
    await page.keyboard.press("Escape");
    const number = (text: string) =>
      Number(text.replace(/^\D+/u, "").replace(/,/gu, ""));
    const counted = await w.env.app.library.counts({});
    expect(counted.total).toBe(6);
    const levels = counted.material_levels!;
    expect(quick.map((text) => text.replace(/ [\d,]+$/u, ""))).toEqual([
      "全部",
      "有 PDF",
      "有全文",
      "已校对",
    ]);
    expect(quick.map(number)).toEqual([
      6,
      levels.original,
      levels.text,
      levels.proofread,
    ]);
    expect(levels.proofread).toBeGreaterThan(0);
    expect(more.map((text) => text.replace(/ [\d,]+$/u, ""))).toEqual(
      expect.arrayContaining(["只有书目", "没找到 PDF"]),
    );
    expect(more.some((text) => /^(有全文|有 PDF|已校对)/u.test(text))).toBe(
      false,
    );
    const query = () =>
      JSON.parse(new URL(page.url()).searchParams.get("query") ?? "{}");
    // A level narrows the results by `min_material_level`: so many of the whole.
    await chip("已校对").click();
    await expect
      .poll(() => page.locator(".paper-row").count())
      .toBe(levels.proofread);
    await expect
      .poll(() => count.textContent())
      .toBe(`符合 ${levels.proofread} 篇 / 共 6 篇`);
    expect(query().min_material_level).toBe("proofread");
    expect(query().statuses ?? []).toEqual([]);
    // The right column says the material level in its status colour.
    await page.locator(".paper-row .paper-citation").first().click();
    const material = page
      .getByRole("region", { name: "文献预览" })
      .locator(".bibliography-material .paper-status");
    await expect.poll(() => material.innerText()).toMatch(/^已校对/u);
    expect(await material.getAttribute("data-tone")).toBe("done");
    await themeShots(
      page,
      process.env.SCIRETRIEVER_FE_E_SHOTS,
      "fe-e-library",
      {
        "fe-e-right-column": page.getByRole("region", { name: "文献预览" }),
      },
    );
    // The other levels keep their numbers while one is selected.
    expect(
      (
        await page
          .locator(".library-status-filters .ui-filter")
          .allTextContents()
      ).map(number),
    ).toEqual(quick.map(number));
    await chip("有 PDF").click();
    await expect
      .poll(() => page.locator(".paper-row").count())
      .toBe(levels.original);
    expect(query().min_material_level).toBe("original");
    await chip("全部").click();
    await expect.poll(() => count.textContent()).toBe("共 6 篇");
    // An intake batch is a condition of the library.
    await openBatch(page, "全文批次");
    await expect.poll(() => count.textContent()).toBe("共 2 篇");
    expect(query().intake_batch_ids).toEqual([batch]);
    // A folder is the page's scope: its own total, narrowed by a search.
    await page
      .getByRole("group", { name: "文献文件夹", exact: true })
      .getByRole("button", { name: /^全文范围/u })
      .click();
    await page.getByRole("heading", { name: "全文范围" }).waitFor();
    await expect.poll(() => count.textContent()).toBe("共 2 篇");
    await page
      .getByRole("searchbox", { name: "在「全文范围」里搜索" })
      .fill("Full text two versions");
    await expect.poll(() => count.textContent()).toBe("1 篇符合");
    expect(query()).toMatchObject({ folder: { id: folder } });
    await expect
      .poll(() =>
        page
          .locator(".paper-row")
          .evaluateAll((rows) =>
            rows.map((row) => row.getAttribute("data-literature-id")),
          ),
      )
      .toEqual([id(2)]);
    // Nothing found: one sentence in the list, and the way back.
    await page
      .getByRole("searchbox", { name: "在「全文范围」里搜索" })
      .fill("nothing-at-all");
    const empty = page.locator(".library-empty");
    await empty.getByText("无符合条件的文献", { exact: true }).waitFor();
    expect(
      await page.getByRole("checkbox", { name: "全选已加载" }).count(),
    ).toBe(0);
    expect(
      await page.getByRole("button", { name: "批量操作", exact: true }).count(),
    ).toBe(0);
    await empty.getByRole("button", { name: "清除条件", exact: true }).click();
    await expect.poll(() => page.locator(".paper-row").count()).toBe(2);
    expect(query().text ?? null).toBeNull();
    expect(query()).toMatchObject({ folder: { id: folder } });
    expect(
      await page
        .getByRole("searchbox", { name: "在「全文范围」里搜索" })
        .inputValue(),
    ).toBe("");
    await expect.poll(() => count.textContent()).toBe("共 2 篇");
    expect(started).toEqual([]);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

it("shows the title's count for the whole library, an intake batch and a folder (plan 25 block 29 screenshots)", async (context) => {
  const output = process.env.SCIRETRIEVER_WEB_FULLTEXT_SHOTS;
  if (!output) return context.skip();
  await mkdir(output, { recursive: true });
  const w = await nextWorkspace();
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await seedFullText(w);
    await page.reload();
    const count = page.locator(
      ".ui-page-header .ui-page-count:not(:has(.library-count-pending))",
    );
    const shot = (name: string) =>
      page.screenshot({ path: join(output, `${name}.png`) });
    await expect.poll(() => count.textContent()).toBe("共 6 篇");
    await shot("count-library");
    await openBatch(page, "全文批次");
    await expect.poll(() => count.textContent()).toBe("共 2 篇");
    await page.locator(".paper-row").first().waitFor();
    await shot("count-batch");
    await page
      .getByRole("group", { name: "文献文件夹", exact: true })
      .getByRole("button", { name: /^全文范围/u })
      .click();
    await page.getByRole("heading", { name: "全文范围" }).waitFor();
    await expect.poll(() => count.textContent()).toBe("共 2 篇");
    await shot("count-folder");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

it("filters the papers whose bibliography is still to complete and marks their rows (literature materials 8.4)", async () => {
  const w = await nextWorkspace({
    setup: async (env) => {
      // The paper without a PDF was taken in without being recognized.
      const db = new DatabaseSync(join(env.home, "catalog.sqlite"));
      try {
        db.prepare(
          "INSERT INTO literature_needs_metadata VALUES(?,?,NULL)",
        ).run(missingId, "2026-11-17T00:00:00.000Z");
      } finally {
        db.close();
      }
    },
  });
  try {
    const page = w.page;
    const rows = page.locator(".paper-row");
    await expect.poll(() => rows.count()).toBe(2);
    // The mark ends the bibliography line, on that row only.
    const marked = page.locator(
      `.paper-row[data-literature-id="${missingId}"]`,
    );
    expect(await marked.locator(".paper-citation").textContent()).toMatch(
      / · 书目不全$/u,
    );
    expect(await page.locator(".paper-needs-metadata").count()).toBe(1);
    // The filter sends needs_metadata: true and keeps the other conditions.
    const searches: unknown[] = [];
    page.on("request", (request) => {
      if (
        ["/api/v1/query/search", "/api/library/search"].includes(
          new URL(request.url()).pathname,
        )
      )
        searches.push(request.postDataJSON());
    });
    // “书目不全” is one of “更多条件”.
    await openMoreConditions(page);
    await page
      .locator(".library-filters")
      .getByText("书目不全", { exact: true })
      .click();
    expect(
      await page
        .getByRole("checkbox", { name: "书目不全", exact: true })
        .isChecked(),
    ).toBe(true);
    await expect.poll(() => rows.count()).toBe(1);
    expect(await rows.first().getAttribute("data-literature-id")).toBe(
      missingId,
    );
    const query = () =>
      JSON.parse(new URL(page.url()).searchParams.get("query") ?? "{}");
    expect(query().needs_metadata).toBe(true);
    expect(JSON.stringify(searches)).toContain('"needs_metadata":true');
    // Its condition reads as such and clears to no field at all.
    const chip = page
      .locator(".library-applied")
      .getByRole("button", { name: "书目不全：是", exact: true });
    await chip.waitFor();
    await chip.click();
    await expect.poll(() => rows.count()).toBe(2);
    expect(Object.hasOwn(query(), "needs_metadata")).toBe(false);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);

it("marks a bibliography read only from the PDF's own text “· 书目来自原文”, in the row and the preview; “书目不全” wins when both hold (literature materials 8.4)", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    // The library answers, in its list and its detail, with both papers read
    // from their own text; the one without a PDF still lacks parts as well.
    const mark = (value: unknown): void => {
      if (Array.isArray(value)) return value.forEach(mark);
      if (!value || typeof value !== "object") return;
      const item = value as Record<string, unknown>;
      const literature = item.literature as
        | { literature_id?: unknown }
        | undefined;
      if (literature && typeof literature.literature_id === "string") {
        item.bibliography_from_original_text = true;
        if (literature.literature_id === missingId) item.needs_metadata = true;
      }
      Object.values(item).forEach(mark);
    };
    await page.route(
      (url) =>
        [
          "/api/v1/query/search",
          "/api/library/search",
          "/api/v1/query/read",
          "/api/library/detail",
        ].includes(url.pathname),
      async (route) => {
        const response = await route.fetch();
        const json: unknown = await response.json();
        mark(json);
        await route.fulfill({ response, json });
      },
    );
    await page.reload();
    const rows = page.locator(".paper-row");
    await expect.poll(() => rows.count(), { timeout: 30000 }).toBe(2);
    const both = rows.and(page.locator(`[data-literature-id="${missingId}"]`));
    const original = rows.and(
      page.locator(`:not([data-literature-id="${missingId}"])`),
    );
    expect(await original.locator(".paper-citation").textContent()).toMatch(
      / · 书目来自原文$/u,
    );
    expect(await both.locator(".paper-citation").textContent()).toMatch(
      / · 书目不全$/u,
    );
    expect(await page.getByText(/书目来自原文/u).count()).toBe(1);
    // The preview says the same, in the place of “书目不全”.
    const note = page.locator(".library-preview .bibliography-note");
    await original.click();
    await expect.poll(() => note.allTextContents()).toContain("书目来自原文");
    const output = process.env.SCIRETRIEVER_WEB_REVIEW_OUTPUT;
    if (output) {
      await mkdir(output, { recursive: true });
      await page.screenshot({
        path: join(output, "library-bibliography-from-original-text.png"),
      });
    }
    await both.click();
    await expect.poll(() => note.allTextContents()).toContain("书目不全");
    expect(await note.allTextContents()).not.toContain("书目来自原文");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90000);
