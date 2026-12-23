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
/**
 * On the library “进行中” stands folded to its chip above the 找 ball and
 * opens when pressed (page specs “找”球 → 与“进行中”); a press elsewhere
 * lets it fold again. Opens it when it is folded.
 */
async function unfold(page: Page) {
  const chip = page.locator(".progress-chip");
  if (await chip.isVisible()) await chip.click();
}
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
    const status = async (of: Locator) => {
      await unfold(page);
      return of.locator(".progress-item-status > span").first().textContent();
    };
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
    // The person stays on the library: the work counts on the chip.
    await page.locator(".progress-chip").waitFor();
    expect(await area.count()).toBe(0);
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

    // Nothing usable (no PDF, no export): no batch; the item's one line
    // opens the files skipped.
    const madeBefore = intake.created.length;
    await hold(list, [{ name: "notes.txt", bytes: [104, 105] }]);
    await release(list);
    const nothing = item("导入 1 个文件");
    await expect
      .poll(() => status(nothing))
      .toBe("无可导入的文件：仅接受 PDF 和书目导出文件。");
    const line = nothing.getByRole("button", {
      name: "已跳过 1 个非 PDF 文件 · txt 1",
    });
    expect(await line.getAttribute("aria-expanded")).toBe("false");
    await line.click();
    await nothing
      .getByRole("group", { name: "已跳过 1 个非 PDF 文件 · txt 1" })
      .getByText("notes.txt", { exact: true })
      .waitFor();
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
      .toBe("已入库 1 篇，已放入「拖入」");
    // The folder is the batch's: the service fills it, not the page.
    expect(intake.created.at(-1)).toMatchObject({ folder_ids: [folderId] });
    await expect
      .poll(() => folderRow.locator(".navigation-count").textContent(), {
        timeout: 20_000,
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
      .toBe("松开后将此 PDF 补充到该文献");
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
      .toBe("已补充 PDF");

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
    const withdraw = page.getByRole("dialog", { name: "撤回此批次" });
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
    await expect
      .poll(() => status(agent), { timeout: 20_000 })
      .toBe("正在获取");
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
      .getByRole("button", { name: /^添加文献/u })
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
      .toBe("已完成");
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
    ).toBe("已完成");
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
    await expect.poll(() => area.count(), { timeout: 20_000 }).toBe(0);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 300_000);

it("builds a dropped folder's layout under the sidebar folder it lands on, papers in their own level (technical 03 6.4.18)", async () => {
  const w = await nextWorkspace({
    core: { metadata: { lookup_ports: [], topic_search_ports: [] } },
  });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 2000, height: 1000 });
    const made: { request: Record<string, unknown>; id: string }[] = [];
    page.on("response", async (response) => {
      const request = response.request();
      if (
        new URL(request.url()).pathname === "/api/v1/intake/batches" &&
        request.method() === "POST"
      ) {
        const body = (await response.json()) as {
          batch?: { batch_id: string };
          result?: { batch: { batch_id: string } };
        };
        made.push({
          request: (
            request.postDataJSON() as { request: Record<string, unknown> }
          ).request,
          id: (body.batch ?? body.result?.batch)!.batch_id,
        });
      }
    });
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
    const row = (name: string) =>
      folders.locator(".folder-row[data-folder-id]").filter({
        has: page.locator(".folder-name", {
          hasText: new RegExp(`^${name}$`, "u"),
        }),
      });
    const target = row("拖入");

    // A folder held over a sidebar folder: the browser shows it as a file
    // item with no type and gives its entries only on the drop, so the
    // entries are stood in for: 论文集/含能/{四唑,呋咱}, one PDF in each
    // leaf, and a hidden folder whose file is never sent.
    const leaves = [
      {
        path: "论文集/含能/四唑/tetrazole.pdf",
        bytes: paperPdf("Tetrazole salts in a leaf folder", "10.5555/leaf-a"),
      },
      {
        path: "论文集/含能/呋咱/furazan.pdf",
        bytes: paperPdf("Furazan salts in a leaf folder", "10.5555/leaf-b"),
      },
      {
        path: "论文集/.cache/hidden.pdf",
        bytes: paperPdf("A hidden copy", "10.5555/leaf-hidden"),
      },
      // A stray export naming none of these files, and a file of another
      // kind: skipped, and the PDFs still go in by their layout (6.4.19).
      {
        path: "论文集/references.bib",
        bytes: [
          ...Buffer.from("@article{x,\n  title = {Not in this folder}\n}\n"),
        ],
      },
      {
        path: "论文集/含能/thesis.caj",
        bytes: [0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3, 4],
      },
    ];
    const holdFolder = (at: Locator, drop: boolean) =>
      at.evaluate(
        (element, { leaves, drop }) => {
          interface Entry {
            isFile: boolean;
            isDirectory: boolean;
            name: string;
            fullPath: string;
            children: Entry[];
            file?: (ok: (f: File) => void) => void;
            createReader?: () => {
              readEntries: (ok: (e: Entry[]) => void) => void;
            };
          }
          const w = window as unknown as {
            __held?: DataTransfer;
            __root?: Entry;
          };
          if (!w.__held) {
            const directory = (fullPath: string): Entry => {
              const children: Entry[] = [];
              let read = false;
              return {
                isFile: false,
                isDirectory: true,
                name: fullPath.split("/").pop()!,
                fullPath,
                children,
                createReader: () => ({
                  readEntries: (ok) => {
                    ok(read ? [] : children);
                    read = true;
                  },
                }),
              };
            };
            const root = directory("/论文集");
            const dirs = new Map<string, Entry>([["/论文集", root]]);
            for (const leaf of leaves) {
              const parts = leaf.path.split("/");
              let parent = root;
              for (let i = 2; i < parts.length; i++) {
                const fullPath = `/${parts.slice(0, i).join("/")}`;
                if (!dirs.has(fullPath)) {
                  const made = directory(fullPath);
                  dirs.set(fullPath, made);
                  parent.children.push(made);
                }
                parent = dirs.get(fullPath)!;
              }
              const file = new File(
                [new Uint8Array(leaf.bytes)],
                parts.at(-1)!,
                { type: "application/pdf" },
              );
              parent.children.push({
                isFile: true,
                isDirectory: false,
                name: file.name,
                fullPath: `/${leaf.path}`,
                children: [],
                file: (ok) => ok(file),
              });
            }
            w.__root = root;
            const original = DataTransferItem.prototype.webkitGetAsEntry;
            DataTransferItem.prototype.webkitGetAsEntry = function (
              this: DataTransferItem,
            ) {
              return this.getAsFile()?.name === "论文集"
                ? (w.__root as unknown as FileSystemEntry)
                : original.call(this);
            };
            const transfer = new DataTransfer();
            transfer.items.add(new File([], "论文集", { type: "" }));
            w.__held = transfer;
          }
          const box = element.getBoundingClientRect();
          const at = {
            bubbles: true,
            cancelable: true,
            dataTransfer: w.__held,
            clientX: box.left + Math.min(80, box.width / 2),
            clientY: box.top + box.height / 2,
          };
          if (drop) element.dispatchEvent(new DragEvent("drop", at));
          else {
            element.dispatchEvent(new DragEvent("dragenter", at));
            element.dispatchEvent(new DragEvent("dragover", at));
          }
        },
        { leaves, drop },
      );
    await holdFolder(target, false);
    const label = page.locator(".file-drop-label");
    await expect
      .poll(() => label.textContent())
      .toBe("松开导入到「拖入」· 按文件夹层级建立文件夹");
    expect(await target.getAttribute("data-file-target")).toBe("");
    await shot(page, "folder-drop-label");
    await holdFolder(target, true);

    // One batch with the layout asked, under that one folder.
    await expect.poll(() => made.length).toBe(1);
    expect(made[0]!.request).toMatchObject({
      format: "file",
      path_folders: true,
      folder_ids: [await target.getAttribute("data-folder-id")],
    });
    const area = page.getByRole("region", { name: "进行中" });
    const result = area.getByText(
      "已入库 2 篇，已按文件夹层级归入，新建 4 个文件夹",
      { exact: true },
    );
    await expect
      .poll(
        async () => {
          await unfold(page);
          return result.count();
        },
        { timeout: 30_000 },
      )
      .toBe(1);
    // The files skipped: one line in the item, the list under it.
    const skipped = area.getByRole("button", {
      name: "已跳过 2 个非 PDF 文件 · bib 1 · caj 1",
    });
    await skipped.click();
    const list = area.getByRole("group", {
      name: "已跳过 2 个非 PDF 文件 · bib 1 · caj 1",
    });
    await list.getByText("论文集/含能/thesis.caj", { exact: true }).waitFor();
    await list.getByText("书目导出文件，未使用", { exact: true }).waitFor();
    await list.getByText("论文集/references.bib", { exact: true }).waitFor();
    await shot(page, "folder-drop-skipped");

    // The tree is read again: 拖入 › 论文集 › 含能 › 四唑, 呋咱; each paper
    // in its own leaf, none in the levels above.
    for (const name of ["拖入", "论文集", "含能"]) {
      const opening = row(name).getByRole("button", { name: `展开 ${name}` }),
        open = row(name).getByRole("button", { name: `收起 ${name}` });
      await opening.or(open).waitFor({ timeout: 20_000 });
      if (await opening.count()) await opening.click();
    }
    const parent = (name: string) =>
      row(name).evaluate(
        (element) =>
          element.parentElement?.parentElement
            ?.closest("li")
            ?.querySelector(".folder-name")?.textContent ?? null,
      );
    expect(await parent("论文集")).toBe("拖入");
    expect(await parent("含能")).toBe("论文集");
    expect(await parent("四唑")).toBe("含能");
    expect(await parent("呋咱")).toBe("含能");
    expect(await folders.getByText(".cache").count()).toBe(0);
    const count = (name: string) =>
      row(name).locator(".navigation-count").first().textContent();
    expect(await count("四唑")).toBe("1");
    expect(await count("呋咱")).toBe("1");
    expect(await count("拖入")).toBe("2");
    await page.mouse.move(1900, 900);
    await shot(page, "folder-drop-tree");
    await row("四唑").locator(".folder-open").click();
    await page.getByRole("heading", { name: /四唑$/u }).waitFor();
    const rows = page.locator(".paper-row");
    await expect.poll(() => rows.count()).toBe(1);
    expect(await rows.first().getAttribute("aria-label")).toBe(
      "Tetrazole salts in a leaf folder",
    );
    await row("含能").locator(".folder-open").click();
    await page.getByRole("heading", { name: /含能$/u }).waitFor();
    await expect.poll(() => rows.count()).toBe(2);
    await page.getByRole("button", { name: "显示", exact: true }).click();
    await page
      .getByRole("menuitem", { name: "仅显示本层", exact: true })
      .click();
    await expect.poll(() => rows.count()).toBe(0);

    // The batch page says where they went.
    await page.goto(`${w.origin}/?view=disc&session=${made[0]!.id}`);
    const line = page.getByText("已按文件夹层级归入 2 篇，新建 4 个文件夹", {
      exact: true,
    });
    await line.waitFor({ timeout: 20_000 });
    await line.scrollIntoViewIfNeeded();
    await shot(page, "folder-drop-batch");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120_000);
