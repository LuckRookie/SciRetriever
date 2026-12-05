import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { workbenchPdf } from "../../server/src/workbench/synthetic-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";
import { libraryStatus, nextWorkspace } from "./next-workspace-fixture.js";
import { standInIntakeContract } from "./intake-contract-stand-in.js";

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
/** A one-page PDF of its own title and DOI. */
function paperPdf(title: string, doi: string): number[] {
  const esc = (v: string) =>
    v.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
  const content = `BT /F1 14 Tf 40 740 Td (${esc(title)}) Tj 0 -24 Td (DOI: ${esc(doi)}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [i, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(body));
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
    .map((o) => `${String(o).padStart(10, "0")} 00000 n `)
    .join(
      "\n",
    )}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return [...Buffer.from(body)];
}

it("takes dropped PDFs in once recognized, into a hovered folder, supplements a resting row, keeps what waits for you across a reload, and has a way back at every step", async () => {
  // No metadata sources: the files are recognized from themselves at once.
  const w = await nextWorkspace({
    core: { metadata: { lookup_ports: [], topic_search_ports: [] } },
  });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 2000, height: 1000 });
    const intake = await standInIntakeContract(page);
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
              interventions: [],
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
    expect(intake.created.at(-1)).toMatchObject({
      format: "file",
      confirmation: "after-recognition",
    });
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
    expect(intake.created.at(-1)).toMatchObject({
      confirmation: "after-recognition",
      folder_ids: [folderId],
    });
    await shot(page, "drop-into-folder");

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

    // 4. A bibliography export keeps the confirmation: it waits for you,
    // and a reload keeps it without recognizing anything again.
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
    const waiting = item("导入 · library.bib");
    await waiting
      .getByRole("button", { name: "确认", exact: true })
      .waitFor({ timeout: 30_000 });
    expect(await waiting.getAttribute("data-kind")).toBe("waiting");
    expect(await waiting.locator(".progress-item-close").count()).toBe(0);
    expect(await waiting.locator(".progress-item-time").count()).toBe(0);
    expect(await waiting.locator(".progress-item-since").textContent()).toMatch(
      /^从 \d\d:\d\d 起等你$/u,
    );
    await page.reload();
    await list.waitFor();
    const previewsBefore = intake.previews.length;
    const restored = item("导入 · library.bib");
    await restored
      .getByRole("button", { name: "确认", exact: true })
      .waitFor({ timeout: 20_000 });
    expect(await status(restored)).toBe("等你确认");
    expect(await restored.locator(".progress-item-time").count()).toBe(0);
    expect(intake.previews.length).toBe(previewsBefore);
    await shot(page, "progress-restored");
    // The waiting one first, before what runs.
    expect(
      await area.locator(".progress-item").first().getAttribute("aria-label"),
    ).toBe("导入 · library.bib");
    await area.getByRole("button", { name: "收起进行中" }).click();
    const chip = page.locator(".progress-chip");
    await expect
      .poll(() => chip.textContent())
      .toMatch(/^进行中 2 · 1 项等你$/u);
    await shot(page, "progress-chip");
    await chip.click();
    await restored.getByRole("button", { name: "确认", exact: true }).click();
    await expect
      .poll(() => status(restored), { timeout: 30_000 })
      .toBe("已入库 1 篇");
    // 撤销: the withdrawal's estimate, then done; it can be restored.
    await restored.getByRole("button", { name: "撤销", exact: true }).click();
    const withdraw = page.getByRole("dialog", { name: "撤回这一批" });
    await withdraw.getByText("将移除").waitFor();
    await withdraw.getByRole("button", { name: "撤回", exact: true }).click();
    await expect.poll(() => status(restored)).toBe("已撤回 1 篇");
    await restored.getByRole("button", { name: "恢复", exact: true }).waitFor();

    // 5. All three kinds at once: one waits for you, one runs with a count,
    // the Agent's runs by its stage, the rest are done. Recognition of the
    // next drop is held mid-way (stood in for).
    await hold(list, [
      {
        name: "second.bib",
        bytes: [
          ...Buffer.from(
            "@article{wait2026,\n  title = {Tetrazine salts waiting for you},\n  author = {Wang, Fang},\n  journal = {Propellants},\n  year = {2026}\n}\n",
          ),
        ],
      },
    ]);
    await release(list);
    const second = item("导入 · second.bib");
    await second
      .getByRole("button", { name: "确认", exact: true })
      .waitFor({ timeout: 30_000 });
    await page.route(
      (url) =>
        /^\/api\/v1\/intake\/batches\/[^/]+\/preview$/u.test(url.pathname),
      async (route) => {
        const response = await route.fetch();
        const body = (await response.json()) as Record<string, unknown>;
        const id = new URL(route.request().url()).pathname.split("/")[5]!;
        intake.recognition.set(id, {
          state: "running",
          recognized: 1,
          total: 3,
        });
        await route.fulfill({
          response,
          json: {
            ...body,
            result: {
              ...(body.result as Record<string, unknown>),
              recognition: {
                state: "running",
                recognized: 1,
                total: 3,
                current: { file_name: "drop-e.pdf", step: 2 },
              },
            },
          },
        });
      },
    );
    const three: Held = ["d", "e", "f"].map((n) => ({
      name: `drop-${n}.pdf`,
      bytes: paperPdf(`Pyrazole salts ${n}`, `10.5555/drop-${n}`),
    }));
    await hold(list, three);
    await release(list);
    const counted = item("导入 · drop-d 等 3 个文件");
    await expect
      .poll(() => status(counted), { timeout: 30_000 })
      .toBe("正在认篇 1 / 3 · 用标识取书目");
    expect(
      await counted.getByRole("progressbar").getAttribute("aria-valuenow"),
    ).toBe("1");
    expect(
      await counted
        .locator(".progress-item-actions .ui-button")
        .allTextContents(),
    ).toEqual(["取消"]);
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
      .toBe("正在认篇");
    expect(
      await record("drop-d 等 3 个文件")
        .locator(".intake-record-counts")
        .textContent(),
    ).toBe("3 个文件");
    expect(
      await record("drop-d 等 3 个文件")
        .locator(".intake-record-actions .ui-button")
        .allTextContents(),
    ).toEqual(["取消"]);
    expect(
      await record("drop-d 等 3 个文件").locator(".intake-record-pdf").count(),
    ).toBe(0);
    expect(await record("second.bib").locator(".ui-badge").textContent()).toBe(
      "等你确认",
    );
    expect(
      await record("second.bib")
        .locator(".intake-record-actions .ui-button")
        .allTextContents(),
    ).toEqual(["确认", "取消"]);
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
    const lines = await record("second.bib").evaluate((row) => {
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

    // 7. The way back for what is left: 取消 the waiting one and the one
    // recognizing, the Agent's task ends; only results left, the area
    // folds itself and, all seen, goes.
    await second.getByRole("button", { name: "取消", exact: true }).click();
    await page
      .getByRole("dialog", { name: "取消这次导入？" })
      .getByRole("button", { name: "取消导入", exact: true })
      .click();
    await expect.poll(() => status(second)).toBe("已取消");
    await counted.getByRole("button", { name: "取消", exact: true }).click();
    await page
      .getByRole("dialog", { name: "取消这次导入？" })
      .getByRole("button", { name: "取消导入", exact: true })
      .click();
    await expect.poll(() => status(counted)).toBe("已取消");
    agentRuns = false;
    await expect.poll(() => status(agent), { timeout: 20_000 }).toBe("已完成");
    await page.mouse.move(10, 500);
    await expect.poll(() => area.count(), { timeout: 10_000 }).toBe(0);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 300_000);
