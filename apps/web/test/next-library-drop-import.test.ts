import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { workbenchPdf } from "../../server/src/workbench/synthetic-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";
import { libraryStatus, nextWorkspace } from "./next-workspace-fixture.js";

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

it("imports files dropped anywhere, into a hovered folder, supplements a resting row without a PDF, and follows each in 进行中 across pages", async () => {
  // No metadata sources: the files are recognized from themselves at once.
  const w = await nextWorkspace({
    core: { metadata: { lookup_ports: [], topic_search_ports: [] } },
  });
  try {
    const page = w.page;
    await page.setViewportSize({ width: 2000, height: 1000 });
    await libraryStatus(page, "全部");
    await expect
      .poll(() => page.locator(".paper-row").count())
      .toBeGreaterThan(1);
    const label = page.locator(".file-drop-label");
    const area = page.getByRole("region", { name: "进行中" });
    const item = (title: string | RegExp) =>
      area.getByRole("listitem", { name: title });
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
    // Also over the page header and the sidebar's own items.
    await hold(page.locator(".ui-page-header").first());
    await expect
      .poll(() => label.textContent())
      .toBe("松开导入文献库 · 2 个文件");
    await hold(list);
    await shot(page, "drop-over-list");
    await page.keyboard.press("Escape");
    await label.waitFor({ state: "detached" });
    // Released: one item follows it to 认出, then 确认入库 takes it in.
    await hold(list, two);
    await release(list);
    const imported = item(/^导入 2 个 PDF$|^导入 · drop-a 等 2 个文件$/u);
    await expect
      .poll(
        () =>
          imported.locator(".progress-item-stage > span").first().textContent(),
        {
          timeout: 30_000,
        },
      )
      .toMatch(/^认出 2 篇/u);
    await imported
      .getByRole("button", { name: "打开批次", exact: true })
      .waitFor();
    // Waiting for its decision: no close button; folded, the chip says so.
    expect(await imported.locator(".progress-item-close").count()).toBe(0);
    await area.getByRole("button", { name: "收起进行中" }).click();
    const chip = page.locator(".progress-chip");
    await expect
      .poll(() => chip.textContent())
      .toMatch(/^进行中 \d+ · 1 个批次待确认$/u);
    await shot(page, "progress-chip");
    // A reload keeps it: the batch is read back from the server.
    await page.reload();
    await list.waitFor();
    const restored = item("导入 · drop-a 等 2 个文件");
    await restored
      .getByRole("button", { name: "确认入库", exact: true })
      .waitFor({ timeout: 20_000 });
    expect(
      await restored
        .locator(".progress-item-stage > span")
        .first()
        .textContent(),
    ).toMatch(/^认出 2 篇/u);
    expect(await restored.locator(".progress-item-close").count()).toBe(0);
    await imported
      .getByRole("button", { name: "确认入库", exact: true })
      .click();
    await expect
      .poll(
        () =>
          imported.locator(".progress-item-stage > span").first().textContent(),
        {
          timeout: 30_000,
        },
      )
      .toMatch(/^已入库 2 篇/u);
    await imported.getByRole("button", { name: "查看", exact: true }).waitFor();
    // Named by the server after its files (technical 03), not by the page.
    expect(await imported.locator(".progress-item-title").textContent()).toBe(
      "导入 · drop-a 等 2 个文件",
    );
    await expect
      .poll(() => page.locator(".library-scroll").getAttribute("data-total"))
      .toBe(String(Number(before) + 2));
    // Still in the library.
    expect(new URL(page.url()).searchParams.get("session")).toBeNull();

    // Nothing usable (no PDF, no export): no batch; the item names the files.
    let created = 0;
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        new URL(request.url()).pathname === "/api/v1/intake/batches"
      )
        created++;
    });
    await hold(list, [{ name: "notes.txt", bytes: [104, 105] }]);
    await release(list);
    const nothing = item("导入 1 个文件");
    await expect
      .poll(() =>
        nothing.locator(".progress-item-stage > span").first().textContent(),
      )
      .toBe("没有可以导入的文件：只接受 PDF 和书目导出文件。");
    expect(
      await nothing.locator(".progress-item-notes").textContent(),
    ).toContain("notes.txt");
    expect(created).toBe(0);
    // A failure says why, without a time beside it.
    expect(await nothing.locator(".progress-item-time").count()).toBe(0);

    // 2. A sidebar folder: only it is outlined; the papers go into it.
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
    await expect
      .poll(() => folderRow.getAttribute("data-file-landed"), {
        intervals: [250],
      })
      .toBeNull();
    const intoFolder = item(
      /^导入 1 个 PDF到「拖入」$|^导入到「拖入」 · drop-c$/u,
    );
    await intoFolder
      .getByRole("button", { name: "确认入库", exact: true })
      .click({ timeout: 30_000 });
    await expect
      .poll(
        () =>
          intoFolder
            .locator(".progress-item-stage > span")
            .first()
            .textContent(),
        {
          timeout: 30_000,
        },
      )
      .toBe("已入库 1 篇，放进了「拖入」");
    expect(await page.locator("[data-file-target]").count()).toBe(0);

    // 3. A row without a PDF takes one PDF only after the pointer rests on it.
    const row = page.locator(`.paper-row[data-literature-id="${missingId}"]`);
    await row.scrollIntoViewIfNeeded();
    const pdf: Held = [
      { name: "fixture.pdf", bytes: [...workbenchPdf("10.1234/row")] },
    ];
    await hold(row, pdf);
    // Passing over: import, the row not outlined.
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
    // Two files never supplement, however long they rest.
    await hold(row, [...pdf, ...one]);
    await page.waitForTimeout(600);
    await hold(row);
    await expect
      .poll(() => label.textContent())
      .toBe("松开导入文献库 · 2 个文件");
    expect(await row.getAttribute("data-file-target")).toBeNull();
    // One PDF again, resting, released: the paper's supplement.
    await hold(row, pdf);
    await page.waitForTimeout(600);
    await hold(row);
    expect(await release(row)).toBe(true);
    const supplement = item("补充 PDF · 《Unparsed source》");
    await expect
      .poll(
        () =>
          supplement
            .locator(".progress-item-stage > span")
            .first()
            .textContent(),
        {
          timeout: 30_000,
        },
      )
      .toBe("已补上 PDF");
    await supplement
      .getByRole("button", { name: "打开", exact: true })
      .waitFor();
    // A result keeps how long it took.
    expect(
      await supplement.locator(".progress-item-time").textContent(),
    ).toMatch(/^用时 /u);
    await expect
      .poll(
        async () =>
          (await w.env.app.library.detail(missingId)).primary_pdf !== null,
        { timeout: 20_000 },
      )
      .toBe(true);

    // 4. 进行中 outlives a page change.
    await page
      .locator(".navigation")
      .getByRole("button", { name: /^任务/u })
      .first()
      .click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("view"))
      .toBe("task");
    await supplement.waitFor();
    await imported.waitFor();

    // 5. The area with a counted item, a stage-only one and ended ones;
    // then folded to its chip. Recognition is held mid-way and an Agent's
    // task runs on the server (both stood in for, the library untouched).
    await page.route(
      (url) =>
        /^\/api\/v1\/intake\/batches\/[^/]+\/preview$/u.test(url.pathname),
      async (route) => {
        const response = await route.fetch();
        const body = (await response.json()) as Record<string, unknown>;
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
    // An Agent's task getting one paper's PDF: named by its kind and the
    // paper, its stage read from the task's own target.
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
    await page.route(
      (url) =>
        url.pathname === "/api/tasks" &&
        url.searchParams.get("status_group") === "active",
      (route) =>
        route.fulfill({ json: { tasks: [agentJob], next_cursor: null } }),
    );
    await page.route(
      (url) => url.pathname === `/api/tasks/${agentJob.job_id}`,
      (route) =>
        route.fulfill({
          json: {
            task: {
              job: agentJob,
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
    // Back to the library within the page: the ended items are still there.
    await page
      .locator(".navigation")
      .getByRole("button", { name: /^文献库/u })
      .first()
      .click();
    await list.waitFor();
    const three: Held = ["d", "e", "f"].map((n) => ({
      name: `drop-${n}.pdf`,
      bytes: paperPdf(`Pyrazole salts ${n}`, `10.5555/drop-${n}`),
    }));
    await hold(list, three);
    await release(list);
    const counted = item(/^导入 3 个 PDF$|^导入 · drop-d 等 3 个文件$/u);
    await expect
      .poll(
        () =>
          counted.locator(".progress-item-stage > span").first().textContent(),
        {
          timeout: 30_000,
        },
      )
      .toMatch(/^认篇 1 \/ 3 · 用标识取书目/u);
    expect(
      await counted.getByRole("progressbar").getAttribute("aria-valuenow"),
    ).toBe("1");
    const agent = item("获取 PDF · 《Unparsed source》");
    await agent.waitFor({ timeout: 15_000 });
    await expect
      .poll(
        () =>
          agent.locator(".progress-item-stage > span").first().textContent(),
        { timeout: 15_000 },
      )
      .toBe("获取中");
    // Stage only: no bar at all, not even an empty track.
    expect(await agent.locator(".progress-bar").count()).toBe(0);
    const ended = page.locator('.progress-item[data-state="done"]');
    await expect
      .poll(() => ended.count(), { timeout: 30_000 })
      .toBeGreaterThan(0);
    await page.waitForTimeout(1200);
    await shot(page, "progress-expanded");
    // The sidebar's 任务 has its turning ring and opens the area.
    await page.locator(".navigation-task-count .progress-ring").waitFor();
    await area.getByRole("button", { name: "收起进行中" }).click();
    await expect.poll(() => chip.textContent()).toMatch(/^进行中 \d+$/u);
    await page.locator(".navigation-task-count").click();
    await area.waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 300_000);
