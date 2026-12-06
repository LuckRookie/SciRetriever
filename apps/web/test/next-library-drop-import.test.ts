import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { workbenchPdf } from "../../server/src/workbench/synthetic-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";
import { libraryStatus, nextWorkspace } from "./next-workspace-fixture.js";
import { paperPdf } from "./paper-pdf-fixture.js";

/**
 * Page specs “把文件拖进网页” and “进行中”: files from the computer may be
 * dropped anywhere in the window; a label beside the pointer says what a
 * release does; three targets (the library or the open folder, a sidebar
 * folder, one row without a PDF a single PDF rested on); the work is an item
 * in “进行中”, which outlives page changes.
 */
const SHOTS = process.env.SCIRETRIEVER_LIBRARY_DROP_SHOTS;
const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};
type Held = { name: string; bytes: number[] }[];
/** Picks `files` up (a DataTransfer kept in the page) and holds them over `target`. */
async function hold(target: Locator, files?: Held) {
  await target.evaluate((element, files) => {
    const w = window as unknown as { __held?: DataTransfer };
    if (files) {
      const transfer = new DataTransfer();
      for (const f of files)
        transfer.items.add(
          new File([new Uint8Array(f.bytes)], f.name, {
            type: f.name.endsWith(".pdf") ? "application/pdf" : "text/plain",
          }),
        );
      w.__held = transfer;
    }
    const box = element.getBoundingClientRect();
    const at = {
      bubbles: true,
      cancelable: true,
      dataTransfer: w.__held!,
      clientX: box.left + Math.min(80, box.width / 2),
      clientY: box.top + box.height / 2,
    };
    element.dispatchEvent(new DragEvent("dragenter", at));
    element.dispatchEvent(new DragEvent("dragover", at));
  }, files ?? null);
}
/** Drops what is held on `target`; says whether the target flashed. */
async function release(target: Locator): Promise<boolean> {
  return await target.evaluate((element) => {
    const w = window as unknown as { __held?: DataTransfer };
    const box = element.getBoundingClientRect();
    element.dispatchEvent(
      new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        dataTransfer: w.__held!,
        clientX: box.left + Math.min(80, box.width / 2),
        clientY: box.top + box.height / 2,
      }),
    );
    // The flash is set at once and gone within 200 ms (design core “拖放”).
    return element.closest("[data-file-landed]") !== null;
  });
}
it("takes dropped PDFs and exports in once recognized, into a hovered folder, supplements a resting row, and has a way back at every step", async () => {
  // No metadata sources: the files are recognized from themselves at once.
  const w = await nextWorkspace({
    core: { metadata: { lookup_ports: [], topic_search_ports: [] } },
  });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 2000, height: 1000 });
    // What the page asks of the intake service, as sent.
    const intake = {
      created: [] as Record<string, unknown>[],
    };
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path === "/api/v1/intake/batches" && request.method() === "POST")
        intake.created.push(
          (request.postDataJSON() as { request: Record<string, unknown> })
            .request,
        );
    });
    // An Agent's task getting one paper's PDF runs throughout: named by its
    // kind and the paper, its stage read from the task's own target.
    const agentJob = {
      job_id: "00000000-0000-4000-8000-0000000000a9",
      status: "running",
      start_requested: true,
      created_at: new Date(Date.now() - 95_000).toISOString(),
      started_at: new Date(Date.now() - 95_000).toISOString(),
      selector: {
        schema_version: 2,
        goal: "pdf",
        selector: { kind: "literatures", literature_ids: [missingId] },
      },
    };
    let agentRuns = true;
    await page.route(
      (url) =>
        url.pathname === "/api/tasks" &&
        url.searchParams.get("status_group") === "active",
      (route) =>
        route.fulfill({
          json: { tasks: agentRuns ? [agentJob] : [], next_cursor: null },
        }),
    );
    await page.route(
      (url) => url.pathname === `/api/tasks/${agentJob.job_id}`,
      (route) =>
        route.fulfill({
          json: {
            task: {
              job: { ...agentJob, status: agentRuns ? "running" : "completed" },
              start_requested: true,
              targets: [
                { target_id: "t1", status: "running", stage: "acquisition" },
              ],
              results: [],
              skipped: [],
              failures: [],
              events: [],
            },
          },
        }),
    );
    await libraryStatus(page, "全部");
    await expect
      .poll(() => page.locator(".paper-row").count())
      .toBeGreaterThan(1);
    const label = page.locator(".file-drop-label");
    const area = page.getByRole("region", { name: "进行中" });
    const item = (title: string) =>
      area.getByRole("listitem", { name: title, exact: true });
    const status = (of: Locator) =>
      of.locator(".progress-item-status > span").first().textContent();
    const list = page.locator(".library-results-region");
    const before = await page
      .locator(".library-scroll")
      .getAttribute("data-total");

    // 1. Held over the list: the label says it; Esc cancels.
    const two: Held = [
      {
        name: "drop-a.pdf",
        bytes: paperPdf("Triazole salts dropped first", "10.5555/drop-a"),
      },
      {
        name: "drop-b.pdf",
        bytes: paperPdf("Tetrazole salts dropped second", "10.5555/drop-b"),
      },
    ];
    await hold(list, two);
    await expect
      .poll(() => label.textContent())
      .toBe("松开导入文献库 · 2 个文件");
    await hold(page.locator(".ui-page-header").first());
    await expect
      .poll(() => label.textContent())
      .toBe("松开导入文献库 · 2 个文件");
    await hold(list);
    await shot(page, "drop-over-list");
    await page.keyboard.press("Escape");
    await label.waitFor({ state: "detached" });
    // Released: sent, recognized, and in — no 确认入库 on the way.
    await hold(list, two);
    await release(list);
    // Named by the batch once it has its name.
    const imported = item("导入 · drop-a 等 2 个文件");
    await expect
      .poll(() => status(imported), { timeout: 30_000 })
      .toBe("已入库 2 篇");
    expect(
      await imported
        .locator(".progress-item-actions .ui-button")
        .allTextContents(),
    ).toEqual(["查看", "撤销"]);
    // A result keeps no time; only what runs counts it.
    expect(await imported.locator(".progress-item-time").count()).toBe(0);
    expect(intake.created.at(-1)).toMatchObject({ format: "file" });
    expect(intake.created.at(-1)).not.toHaveProperty("confirmation");
    expect(intake.created.at(-1)!.folder_ids).toBeUndefined();
    await expect
      .poll(() => page.locator(".library-scroll").getAttribute("data-total"))
      .toBe(String(Number(before) + 2));
    expect(new URL(page.url()).searchParams.get("session")).toBeNull();

    // Nothing usable (no PDF, no export): no batch; the item names the files.
    const madeBefore = intake.created.length;
    await hold(list, [{ name: "notes.txt", bytes: [104, 105] }]);
    await release(list);
    const nothing = item("导入 1 个文件");
    await expect
      .poll(() => status(nothing))
      .toBe("没有可以导入的文件：只接受 PDF 和书目导出文件。");
    expect(
      await nothing.locator(".progress-item-notes").textContent(),
    ).toContain("notes.txt");
    expect(intake.created.length).toBe(madeBefore);
    expect(await nothing.locator(".progress-item-time").count()).toBe(0);
    await nothing.getByRole("button", { name: /^关闭/u }).click();

    // 2. A sidebar folder: only it is outlined; the batch carries the folder.
    const folders = page.getByRole("group", {
      name: "文献文件夹",
      exact: true,
    });
    await folders.getByRole("button", { name: "新建文件夹" }).click();
    const create = page.getByRole("dialog", {
      name: "新建文件夹",
      exact: true,
    });
    await create
      .getByRole("textbox", { name: "文件夹名称", exact: true })
      .fill("拖入");
    await create.getByRole("button", { name: "创建", exact: true }).click();
    await create.waitFor({ state: "detached" });
    const folderRow = page.locator(".folder-row", { hasText: "拖入" });
    const folderId = await folderRow.getAttribute("data-folder-id");
    const one: Held = [
      {
        name: "drop-c.pdf",
        bytes: paperPdf("Furazan salts dropped in a folder", "10.5555/drop-c"),
      },
    ];
    await hold(folderRow, one);
    await expect.poll(() => label.textContent()).toBe("松开导入到「拖入」");
    expect(await folderRow.getAttribute("data-file-target")).toBe("");
    expect(await page.locator("[data-file-target]").count()).toBe(1);
    await shot(page, "drop-over-folder");
    expect(await release(folderRow)).toBe(true);
    const intoFolder = item("导入 · drop-c 到「拖入」");
    await expect
      .poll(() => status(intoFolder), { timeout: 30_000 })
      .toBe("已入库 1 篇，放进了「拖入」");
    // The folder is the batch's: the service fills it, not the page.
    expect(intake.created.at(-1)).toMatchObject({ folder_ids: [folderId] });
    await expect
      .poll(() => folderRow.locator(".navigation-count").textContent(), {
        timeout: 15_000,
      })
      .toBe("1");
    await page.mouse.move(10, 500);
    await shot(page, "drop-into-folder");
    // The library row, the tree's root, takes files into the library and no
    // folder, even with a folder open (page specs “侧栏”).
    await folderRow.locator(".folder-open").click();
    await page.getByRole("heading", { name: "拖入", exact: true }).waitFor();
    await hold(list, one);
    await expect.poll(() => label.textContent()).toBe("松开导入到「拖入」");
    const root = folders.locator(".folder-root");
    await hold(root);
    await expect
      .poll(() => label.textContent())
      .toBe("松开导入文献库 · 1 个文件");
    expect(await root.getAttribute("data-file-target")).toBe("");
    expect(await page.locator("[data-file-target]").count()).toBe(1);
    await page.keyboard.press("Escape");
    await label.waitFor({ state: "detached" });
    await root.locator(".folder-open").click();
    await page.getByRole("heading", { name: "文献库", exact: true }).waitFor();
    await libraryStatus(page, "全部");

    // 3. A row without a PDF takes one PDF only after the pointer rests on it.
    const row = page.locator(`.paper-row[data-literature-id="${missingId}"]`);
    await row.scrollIntoViewIfNeeded();
    const pdf: Held = [
      { name: "fixture.pdf", bytes: [...workbenchPdf("10.1234/row")] },
    ];
    await hold(row, pdf);
    await expect
      .poll(() => label.textContent())
      .toBe("松开导入文献库 · 1 个文件");
    expect(await row.getAttribute("data-file-target")).toBeNull();
    await page.waitForTimeout(600);
    await hold(row);
    await expect
      .poll(() => label.textContent())
      .toBe("松开把这个 PDF 补给这一篇");
    expect(await row.getAttribute("data-file-target")).toBe("");
    await shot(page, "drop-over-row");
    await hold(row, [...pdf, ...one]);
    await page.waitForTimeout(600);
    await hold(row);
    await expect
      .poll(() => label.textContent())
      .toBe("松开导入文献库 · 2 个文件");
    await hold(row, pdf);
    await page.waitForTimeout(600);
    await hold(row);
    expect(await release(row)).toBe(true);
    const supplement = item("补充 PDF · 《Unparsed source》");
    await expect
      .poll(() => status(supplement), { timeout: 30_000 })
      .toBe("已补上 PDF");

    // 4. A bibliography export goes in the same way (ADR 0079): nothing
    // waits for you.
    const bib: Held = [
      {
        name: "library.bib",
        bytes: [
          ...Buffer.from(
            "@article{drop2026,\n  title = {Oxadiazole salts from a bibliography},\n  author = {Li, Wei},\n  journal = {Journal of Energetic Materials},\n  year = {2026},\n  doi = {10.5555/drop-bib}\n}\n",
          ),
        ],
      },
    ];
    await hold(list, bib);
    await release(list);
    const restored = item("导入 · library.bib");
    await expect
      .poll(() => status(restored), { timeout: 30_000 })
      .toBe("已入库 1 篇");
    expect(intake.created.at(-1)).toMatchObject({ format: "bibtex" });
    expect(intake.created.at(-1)).not.toHaveProperty("confirmation");
    expect(await restored.getAttribute("data-kind")).not.toBe("waiting");
    // 撤销: the withdrawal's estimate, then done; it can be restored.
    await restored.getByRole("button", { name: "撤销", exact: true }).click();
    const withdraw = page.getByRole("dialog", { name: "撤回这一批" });
    await withdraw.getByText("将移除").waitFor();
    await withdraw.getByRole("button", { name: "撤回", exact: true }).click();
    await expect.poll(() => status(restored)).toBe("已撤回 1 篇");
    await restored.getByRole("button", { name: "恢复", exact: true }).waitFor();
    // Folded, the chip counts what runs; nothing is waiting for you.
    await area.getByRole("button", { name: "收起进行中" }).click();
    const chip = page.locator(".progress-chip");
    await expect.poll(() => chip.textContent()).toMatch(/^进行中 \d+$/u);
    await shot(page, "progress-chip");
    await chip.click();

    // 5. Both kinds at once: the Agent's runs by its stage, the rest are
    // done.
    const TITLES: Record<string, string> = {
      d: "Furoxan cocrystals with high density",
      e: "Nitramine polymers for binders",
      f: "Perchlorate-free oxidizers in propellants",
    };
    const three: Held = ["d", "e", "f"].map((n) => ({
      name: `drop-${n}.pdf`,
      // Titles far apart: none is taken for another (possible duplicates).
      bytes: paperPdf(TITLES[n]!, `10.5555/drop-${n}`),
    }));
    await hold(list, three);
    await release(list);
    const counted = item("导入 · drop-d 等 3 个文件");
    await expect
      .poll(() => status(counted), { timeout: 30_000 })
      .toBe("已入库 3 篇");
    const agent = item("获取 PDF · 《Unparsed source》");
    await expect.poll(() => status(agent), { timeout: 15_000 }).toBe("获取中");
    expect(await agent.locator(".progress-bar").count()).toBe(0);
    expect(
      await agent
        .locator(".progress-item-actions .ui-button")
        .allTextContents(),
    ).toEqual(["停止"]);
    await page.mouse.move(10, 500);
    await page.waitForTimeout(1200);
    await shot(page, "progress-panel");
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(300);
    await shot(page, "progress-panel-1280");
    await page.setViewportSize({ width: 2000, height: 1000 });

    // 6. The batch records say the same words, only what applies.
    await page
      .locator(".navigation")
      .getByRole("button", { name: /^找文献/u })
      .first()
      .click();
    const records = page.locator(".intake-record-list");
    await records.waitFor();
    const record = (name: string) =>
      records.locator(".intake-record", {
        has: page.getByRole("button", { name: `打开批次：${name}` }),
      });
    await expect
      .poll(() =>
        record("drop-d 等 3 个文件").locator(".ui-badge").textContent(),
      )
      .toBe("完成");
    expect(
      await record("drop-d 等 3 个文件")
        .locator(".intake-record-actions .ui-button")
        .allTextContents(),
    ).toEqual(["查看"]);
    expect(
      await record("drop-c").locator(".intake-record-counts").textContent(),
    ).toBe("新增 1");
    expect(
      await record("drop-a 等 2 个文件").locator(".ui-badge").textContent(),
    ).toBe("完成");
    expect(
      await record("drop-a 等 2 个文件")
        .locator(".intake-record-actions .ui-button")
        .allTextContents(),
    ).toEqual(["查看"]);
    expect(await record("library.bib").locator(".ui-badge").textContent()).toBe(
      "已撤回",
    );
    // The state badges stand in one column; the buttons on line 2, right.
    const lefts = await records
      .locator(".intake-record .ui-badge")
      .evaluateAll((badges) =>
        badges.map((b) => Math.round(b.getBoundingClientRect().left)),
      );
    expect(lefts.length).toBeGreaterThan(3);
    expect(new Set(lefts).size).toBe(1);
    const lines = await record("drop-d 等 3 个文件").evaluate((row) => {
      const box = (s: string) => row.querySelector(s)!.getBoundingClientRect();
      return {
        badge: box(".ui-badge").bottom,
        next: box(".intake-record-next").top,
        right: Math.round(row.getBoundingClientRect().right),
        end: Math.round(box(".intake-record-next").right),
      };
    });
    expect(lines.next).toBeGreaterThanOrEqual(lines.badge);
    expect(lines.end).toBe(lines.right);
    await shot(page, "batch-records");
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(300);
    expect(
      new Set(
        await records
          .locator(".intake-record .ui-badge")
          .evaluateAll((badges) =>
            badges.map((b) => Math.round(b.getBoundingClientRect().left)),
          ),
      ).size,
    ).toBe(1);
    await shot(page, "batch-records-1280");
    await page.setViewportSize({ width: 2000, height: 1000 });

    // 7. The Agent's task ends; only results left, the area folds itself
    // and, all seen, goes.
    agentRuns = false;
    await expect.poll(() => status(agent), { timeout: 20_000 }).toBe("已完成");
    await page.mouse.move(10, 500);
    await expect.poll(() => area.count(), { timeout: 10_000 }).toBe(0);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 300_000);
