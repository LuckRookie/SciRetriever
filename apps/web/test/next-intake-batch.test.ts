import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Page, Route } from "playwright";
import { nextWorkspace } from "./next-workspace-fixture.js";

/** A batch from an export of two records, opened on its page. */
async function exportBatch(page: Page) {
  await page.getByRole("tab", { name: "文件", exact: true }).click();
  await page.getByLabel("选择文件", { exact: true }).setInputFiles({
    name: "library.bib",
    mimeType: "text/plain",
    buffer: Buffer.from(
      [
        "@article{a,title={Argyrodite electrolyte one},year={2021},doi={10.5555/state-a}}",
        "@article{b,title={Argyrodite electrolyte two},year={2022},doi={10.5555/state-b}}",
      ].join("\n"),
    ),
  });
  await page.getByRole("button", { name: "继续", exact: true }).click();
  const view = page.getByRole("region", { name: "批次", exact: true });
  await view.getByRole("heading", { name: "library.bib" }).waitFor();
  return {
    view,
    id: new URL(page.url()).searchParams.get("session")!,
  };
}
const bodyOf = (route: Route) =>
  route.request().postDataJSON() as {
    request: { operation?: string; request?: unknown } & Record<
      string,
      unknown
    >;
  };
const batchRead = (url: URL) => url.pathname === "/api/v1/query/intake-batches";
/** The service as it is, with the batch's own read patched by `patch`. */
async function patchBatch(
  page: Page,
  patch: (batch: Record<string, unknown>) => Record<string, unknown>,
) {
  await page.unroute(batchRead);
  await page.route(batchRead, async (route) => {
    if (bodyOf(route).request.operation !== "get") return route.continue();
    try {
      const response = await route.fetch();
      const value = (await response.json()) as {
        protocol_version: 1;
        result: Record<string, unknown>;
      };
      await route.fulfill({
        response,
        json: { ...value, result: patch(value.result) },
      });
    } catch {
      // A reload drops the poll still under way; the page asks again.
      await route.abort().catch(() => undefined);
    }
  });
}
const ok = (result: unknown) => ({
  status: 200,
  contentType: "application/json",
  body: JSON.stringify({ protocol_version: 1, result }),
});
const summary = {
  full_text: { total: 0, obtained: 0, missing: 0, exhausted: 0 },
  records: {
    created: 118,
    enriched: 0,
    matched: 30,
    conflicts: 2,
    rejected: 1,
    restored: 4,
    possible_duplicates: 3,
    pending_decision: 0,
    needs_metadata: 5,
  },
  files: {
    upload: 118,
    hash: 30,
    uploaded: 0,
    existing: 0,
    conflicts: 0,
    missing: 0,
    unpaired: 1,
  },
  annotations: {
    supported: 7,
    unsupported: 2,
    imported: 0,
    deferred: 0,
    importable: 7,
    by_reason: {
      "unsupported-kind": 2,
      "annotation-other-file": 0,
      "pdf-differs": 0,
      "file-missing": 0,
      "position-invalid": 0,
      "comment-too-long": 0,
      "quote-invalid": 0,
      "already-imported": 0,
    },
  },
  excluded: [{ kind: "note", count: 6 }],
};
const literatureA = "00000000-0000-4000-8000-0000000000d1",
  literatureB = "00000000-0000-4000-8000-0000000000d2",
  candidate = "c".repeat(64);
const items = [
  {
    item_id: "item-1",
    origin: "data",
    sequence: 0,
    record_index: 0,
    external_id: "a",
    title: "Solid electrolytes: a review",
    file_name: null,
    recognition: null,
    possible_duplicates: [
      {
        literature_id: literatureA,
        title: "Solid electrolytes, reviewed",
        first_author: "Doe",
        publication_year: 2020,
        similarity: 0.93,
      },
      {
        literature_id: literatureB,
        title: "Solid-state electrolytes",
        first_author: "Roe",
        publication_year: 2019,
        similarity: 0.88,
      },
    ],
    unpaired: false,
    disposition: "created",
  },
  {
    item_id: "item-2",
    origin: "file",
    sequence: null,
    record_index: null,
    external_id: null,
    title: null,
    file_name: "scan_0041.pdf",
    recognition: {
      state: "candidates",
      step: 3,
      literature_id: null,
      candidates: [
        {
          candidate_id: candidate,
          title: "Argyrodite electrolyte one",
          authors: [
            {
              kind: "person",
              display_name: "Ada Li",
              given_name: "Ada",
              family_name: "Li",
              orcid: null,
              affiliations: [],
            },
          ],
          publication_year: 2021,
          identifiers: [],
          source_name: "crossref",
          similarity: 0.9,
        },
      ],
    },
    possible_duplicates: [],
    unpaired: false,
    disposition: "created",
  },
  {
    item_id: "item-3",
    origin: "file",
    sequence: null,
    record_index: null,
    external_id: null,
    title: null,
    file_name: "supplement.pdf",
    recognition: null,
    possible_duplicates: [],
    unpaired: true,
    disposition: "created",
  },
];

/** The batch read as still collecting, its recognition as given. */
const collecting =
  (recognition: Record<string, unknown>) =>
  (batch: Record<string, unknown>) => ({
    ...batch,
    state: "collecting",
    result: null,
    finished_at: null,
    confirmed_at: null,
    progress: null,
    file_items: 10,
    recognition,
  });
/** The report of a finished batch, with the summary of these tests. */
const reportOf = (more: Record<string, unknown> = {}) =>
  ok({
    batch: null,
    estimated: false,
    summary,
    items: [],
    next_cursor: null,
    ...more,
  });

it("shows a batch while it is recognized, then its report: estimates, progress, and the items taken by a fixed rule with nothing to decide (page specs “批次页”, ADR 0079)", async () => {
  const w = await nextWorkspace({ path: "/?view=disc", ready: ".intake-form" });
  try {
    const page = w.page;
    const { view, id } = await exportBatch(page);
    const route = (action: string) => (url: URL) =>
      url.pathname === `/api/v1/intake/batches/${id}/${action}`;
    const asked: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (/\/(confirm|decide)$/u.test(path)) asked.push(path);
    });
    // Being recognized: the service goes on by itself; the page reads.
    await patchBatch(
      page,
      collecting({ state: "running", recognized: 3, total: 10 }),
    );
    await page.route(route("preview"), (r) =>
      r.fulfill(
        ok({
          batch: null,
          estimated: true,
          summary,
          recognition: { state: "running", recognized: 3, total: 10 },
        }),
      ),
    );
    await page.reload();
    await view.getByText("估计（入库时按当时的文献库重新判定）").waitFor();
    await expect
      .poll(() => view.getByLabel("书目计数").textContent())
      .toBe("新增 118已在库 30恢复 4冲突 2疑似重复 3书目不全 5未入库 1");
    expect(await view.getByLabel("文件计数").textContent()).toBe(
      "要上传 118只核对 30",
    );
    expect(await view.getByLabel("批注计数").textContent()).toBe("可导入 7 条");
    expect(await view.getByLabel("不导入的内容计数").textContent()).toBe(
      "笔记 6",
    );
    await view.getByText("正在识别 3 / 10，识别完成后即入库").waitFor();
    const shots = process.env.SCIRETRIEVER_WEB_0079_SHOTS;
    if (shots) {
      await mkdir(shots, { recursive: true });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.screenshot({
        path: join(shots, "batch-recognizing.png"),
        fullPage: true,
      });
    }
    // No confirmation, nothing to decide: only 取消.
    for (const name of ["确认入库", "停止识别", "并入", "采用", "都不是"])
      expect(await view.getByRole("button", { name }).count()).toBe(0);
    expect(await view.getByText(/需要决定/u).count()).toBe(0);
    await view.getByRole("button", { name: "取消", exact: true }).waitFor();

    // Taken in: the report lists the three kinds, with no buttons to decide.
    // The counts are the batch's, by paper, as the batch records say them;
    // the report's records (118 + 30 + 4 taken in) are 28 more than the
    // papers (100 + 20 + 4): the source's duplicate records, merged.
    await page.unroute(route("preview"));
    await patchBatch(page, (batch) => ({
      ...batch,
      counts: {
        ...(batch.counts as Record<string, number>),
        hits: 124,
        created: 100,
        enriched: 0,
        matched: 20,
        restored: 4,
        conflicts: 2,
        possible_duplicates: 3,
        needs_metadata: 5,
        rejected: 1,
      },
      pdf: { has_pdf: 0, unavailable: 0, pending: 124 },
    }));
    // What was hung on papers (ADR 0080): a PDF that differs from a
    // primary one, files, notes, links, and a second import's leftovers.
    await page.route(route("report"), (r) =>
      r.fulfill(
        reportOf({
          summary: {
            ...summary,
            files: { ...summary.files, uploaded: 118, attached: 1 },
            attachments: {
              files: 4,
              notes: 2,
              links: 0,
              differs_from_primary: 1,
              notes_updated: 0,
              notes_kept_local: 1,
              removed_not_restored: 3,
              differs_from_primary_items: [
                {
                  file_name: "argyrodite-v2.pdf",
                  literature_id: literatureA,
                  title: "Argyrodite electrolyte one",
                },
              ],
              notes_kept_local_items: [
                {
                  literature_id: literatureA,
                  literature_title: "Argyrodite electrolyte one",
                  note_id: "00000000-0000-4000-8000-0000000000f1",
                  display_title: "实验条件",
                },
              ],
              notes_too_long_items: [
                {
                  external_id: "N9",
                  record_external_id: "R1",
                  source_ref: "zotero:users/local:N9",
                  preview: "合成路线的完整实验记录……",
                },
              ],
            },
            excluded: [
              { kind: "note-without-parent", count: 2 },
              { kind: "note-too-long", count: 1 },
            ],
          },
        }),
      ),
    );
    // Two files never handed in: each says what it was for (ADR 0080).
    await page.route(route("files"), (r) =>
      r.fulfill(
        ok({
          items: [
            {
              file_id: "f-primary",
              file_name: "argyrodite.pdf",
              use: "primary-pdf",
              size_bytes: 1000,
              action: "upload",
              status: "pending",
              reason: null,
            },
            {
              file_id: "f-attachment",
              file_name: "si-data.xlsx",
              use: "attachment",
              size_bytes: 2000,
              action: "upload",
              status: "pending",
              reason: null,
            },
          ],
          next_cursor: null,
        }),
      ),
    );
    await page.route(route("items"), (r) => {
      const needs = (bodyOf(r).request as { needs?: string }).needs;
      return r.fulfill(
        ok({
          items: needs === "unpaired" ? items.filter((i) => i.unpaired) : items,
          next_cursor: null,
        }),
      );
    });
    await page.reload();
    const duplicates = view.getByRole("group", { name: "疑似重复" }),
      candidates = view.getByRole("group", { name: "可能匹配" }),
      unpaired = view.getByRole("group", { name: "未配对的文件" });
    await duplicates
      .getByRole("heading", { name: "疑似重复 3 · 已作为新文献入库" })
      .waitFor();
    await duplicates.getByText("Solid electrolytes: a review").waitFor();
    await duplicates
      .getByText(
        "文献库中：Solid electrolytes, reviewed · Doe · 2020；Solid-state electrolytes · Roe · 2019",
      )
      .waitFor();
    await candidates
      .getByRole("heading", {
        name: "可能匹配 1 · 已按书目不全入库，可用“识别书目”重新识别",
      })
      .waitFor();
    await candidates
      .getByText("候选：Argyrodite electrolyte one · Ada Li · 2021")
      .waitFor();
    await unpaired
      .getByRole("heading", { name: "未配对的文件 1 · 未入库" })
      .waitFor();
    await unpaired.getByText("supplement.pdf").waitFor();
    // Files: the differing PDF kept as an attachment, not 冲突.
    expect(await view.getByLabel("文件计数").textContent()).toBe(
      "已上传 118已有 0已作为附件保存 1未上传 0",
    );
    expect(await view.getByLabel("附件计数").textContent()).toBe(
      "文件 4笔记 2",
    );
    expect(await view.getByLabel("不导入的内容计数").textContent()).toBe(
      "独立笔记 2笔记过长 1",
    );
    const differs = view.getByRole("group", {
      name: "与主 PDF 不同，已作为附件保存",
    });
    await differs
      .getByRole("heading", { name: "与主 PDF 不同，已作为附件保存 1" })
      .waitFor();
    expect(await differs.getByRole("listitem").textContent()).toBe(
      "argyrodite-v2.pdf《Argyrodite electrolyte one》",
    );
    expect(await view.getByLabel("附件的结果").textContent()).toBe(
      "已作为附件保存 4已导入笔记 2",
    );
    await view
      .getByRole("group", { name: "本地改过、未随 Zotero 更新" })
      .getByText("实验条件")
      .waitFor();
    await view.getByText("已移除、未再加回 3 个").waitFor();
    const tooLong = view.getByRole("group", { name: "笔记过长，未导入" });
    await tooLong
      .getByRole("heading", { name: "笔记过长，未导入 1 条" })
      .waitFor();
    expect(await tooLong.getByRole("listitem").textContent()).toBe(
      "合成路线的完整实验记录……",
    );
    const owed = view.getByRole("group", { name: "未上传的文件" });
    expect(await owed.getByRole("listitem").allTextContents()).toEqual([
      "argyrodite.pdf主 PDF",
      "si-data.xlsx附件",
    ]);
    expect(await view.getByLabel("书目计数").textContent()).toBe(
      "新增 100已在库 20恢复 4冲突 2疑似重复 3书目不全 5未入库 1",
    );
    await view
      .getByText("来源中有 28 条记录与另一条是同一篇，已合并", { exact: true })
      .waitFor();
    if (shots) {
      await view
        .getByRole("heading", { name: "报告" })
        .scrollIntoViewIfNeeded();
      await page.screenshot({
        path: join(shots, "batch-report.png"),
        fullPage: true,
      });
    }
    for (const group of [duplicates, candidates, unpaired])
      expect(
        await group
          .getByRole("button", { name: /并入|新增|采用|都不是|入库/u })
          .count(),
      ).toBe(0);
    // 去扫库 opens 任务 → 疑似重复.
    await duplicates.getByRole("button", { name: "查看疑似重复" }).click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("view"))
      .toBe("dups");
    await page.getByRole("tab", { name: "疑似重复", selected: true }).waitFor();
    expect(asked).toEqual([]);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);

it("runs to its end without anyone confirming, follows the progress by polling, restores after a reload, and starts nothing networked by itself", async () => {
  const w = await nextWorkspace({ path: "/?view=disc", ready: ".intake-form" });
  try {
    const page = w.page;
    // Everything that could fetch, parse or spend.
    const started: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      // Reading the task list starts nothing.
      if (request.method() === "GET") return;
      if (
        path.startsWith("/api/tasks") ||
        path.startsWith("/api/discovery") ||
        path === "/api/v1/query/acquire-pdf-preview" ||
        /\/(confirm|decide)$/u.test(path)
      )
        started.push(`${request.method()} ${path}`);
    });
    // Taken in by the service, the batch reads as running for a while, one
    // record processed and then both; then as it is. Polls every 3 s follow it.
    let since = 0;
    await patchBatch(page, (batch) => {
      if (batch.state !== "running" && batch.state !== "finished") return batch;
      since ||= Date.now();
      const elapsed = Date.now() - since;
      if (elapsed > 8000) return batch;
      return {
        ...batch,
        state: "running",
        result: null,
        finished_at: null,
        progress: {
          phase: "metadata",
          processed_items: elapsed < 4000 ? 1 : 2,
          total_items: 2,
          files: { uploaded: 0, existing: 0, conflicts: 0, pending: 0 },
        },
      };
    });
    const { view, id } = await exportBatch(page);
    await view.getByText(/^书目入库 · 已处理 [12] \/ 2$/u).waitFor();
    await view.getByText(/^书目入库 · 已处理 2 \/ 2$/u).waitFor();
    await view.getByRole("button", { name: "返回添加文献" }).waitFor();
    // Then it finishes: the result, the report and what can follow.
    await view.getByText("已完成").first().waitFor();
    await view.getByText(/^全文已取得 0 \/ 总数 2，未取得 2/u).waitFor();
    const acquire = view.getByRole("button", { name: "获取全文 2 篇" }),
      parse = view.getByRole("button", { name: "解析全文" });
    await acquire.waitFor();
    expect(await parse.isDisabled()).toBe(true);
    await view.getByText("将联网，可能产生费用。").waitFor();
    // A reload shows the same finished batch.
    await page.reload();
    await view.getByText(/^全文已取得 0 \/ 总数 2/u).waitFor();
    expect(new URL(page.url()).searchParams.get("session")).toBe(id);
    // Running, finished and reloaded: nothing was started by itself.
    expect(started).toEqual([]);

    // “获取全文” states its scope first, as on the library page.
    await acquire.click();
    const dialog = page.getByRole("dialog", { name: "获取 PDF", exact: true });
    await expect
      .poll(() => dialog.locator(".acquire-scope").textContent())
      .toContain("批次：library.bib");
    // No “受阻时” among its options (ADR 0079 §4).
    await dialog.getByRole("button", { name: "高级选项" }).click();
    await dialog.getByLabel("尝试上限").waitFor();
    expect(await dialog.getByText("受阻时").count()).toBe(0);
    const shots = process.env.SCIRETRIEVER_WEB_0079_SHOTS;
    if (shots) {
      await mkdir(shots, { recursive: true });
      await page.screenshot({ path: join(shots, "acquire-dialog.png") });
    }
    expect(started).toEqual(["POST /api/v1/query/acquire-pdf-preview"]);
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    expect(started).toEqual(["POST /api/v1/query/acquire-pdf-preview"]);
    expect(w.env.modelCalls).toBe(0);
    expect(await w.env.app.jobs!.listJobs(10)).toHaveLength(0);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);

it("parses a batch's PDFs only from its dialog: one parse-documents task scoped to the batch", async () => {
  const w = await nextWorkspace({ path: "/?view=disc", ready: ".intake-form" });
  try {
    const page = w.page;
    const { view, id } = await exportBatch(page);
    // Taken in by the service once recognized; nobody confirms.
    await view.getByText(/^全文已取得/u).waitFor();
    // Suppose its two papers had PDFs, both parsed and not translated.
    await patchBatch(page, (batch) => ({
      ...batch,
      full_text: { total: 2, obtained: 2, missing: 0, exhausted: 0 },
      estimates: { acquire_pdf: 0, parse: 0 },
    }));
    let estimate!: (count: number) => void;
    const estimated = new Promise<number>((done) => (estimate = done));
    await page.route(
      (url) => url.pathname === "/api/v1/query/usage-estimate",
      async (route) => {
        const count = await estimated,
          asked = route.request().postData() ?? "";
        // Proofreading's counts every paper, without a PDF too, and says how
        // many are finished: here one of the two with a PDF.
        if (asked.includes('"kind":"archive"'))
          return route.fulfill({
            json: {
              protocol_version: 1,
              result: {
                schema_version: 2,
                kind: "archive",
                count: 5,
                reused_count: 1,
                total_pdf_pages: 24,
                expected_proofread_pages: 12,
                page_basis: "all-pdf-pages",
                components: [],
                total: { calls: null, input_tokens: null, output_tokens: null },
                available: true,
                no_hard_limit: true,
              },
            },
          });
        return route.fulfill({
          json: {
            protocol_version: 1,
            result: {
              schema_version: 1,
              kind: "parse-documents",
              target_language: "zh-Hans",
              count,
              reused_count: 0,
              total_pdf_pages: 24,
              components: [],
              total: { input_tokens: null, output_tokens: null },
              available: true,
              no_hard_limit: true,
            },
          },
        });
      },
    );
    // The batch may have stopped asking before the patch was in place.
    await page.reload();
    const tasks: [string, unknown][] = [];
    await page.route(
      (url) => url.pathname.startsWith("/api/tasks"),
      (route) => {
        // Reading the task list is not starting anything.
        if (route.request().method() !== "POST") return route.continue();
        const path = new URL(route.request().url()).pathname;
        tasks.push([path, route.request().postDataJSON()]);
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(
            path === "/api/tasks" ? { task: { job_id: "job-parse-1" } } : {},
          ),
        });
      },
    );
    const parse = view.getByRole("button", { name: "解析全文" });
    await parse.click();
    // The library's own dialog, over the batch (page specs “批次页”).
    const dialog = page.getByRole("dialog", { name: "解析全文" });
    // Until it is counted no number is said: the batch knows only the unparsed.
    await dialog.getByText("批次：library.bib。", { exact: true }).waitFor();
    await dialog
      .getByRole("button", { name: "解析并翻译", exact: true })
      .waitFor();
    estimate(2);
    await dialog
      .getByText("批次：library.bib，其中 2 篇有 PDF、尚无译文。")
      .waitFor();
    // Parsed and not proofread: still to do, though nothing is left to parse.
    await dialog.getByRole("tab", { name: "解析并校对" }).click();
    await dialog
      .getByText("批次：library.bib，其中 1 篇有 PDF、尚未校对完。")
      .waitFor();
    expect(
      await dialog
        .getByRole("button", { name: "解析并校对 1 篇", exact: true })
        .isDisabled(),
    ).toBe(false);
    // Nothing is left to parse.
    await dialog.getByRole("tab", { name: "只解析" }).click();
    expect(
      await dialog.getByRole("button", { name: "只解析 0 篇" }).isDisabled(),
    ).toBe(true);
    await dialog.getByRole("tab", { name: "解析并翻译" }).click();
    expect(
      await dialog
        .getByRole("tab", { name: "解析并翻译" })
        .getAttribute("aria-selected"),
    ).toBe("true");
    expect(tasks).toEqual([]);
    await dialog
      .getByRole("button", { name: "解析并翻译 2 篇", exact: true })
      .click();
    // It goes on in “进行中”, where it is followed.
    await dialog.waitFor({ state: "detached" });
    await page
      .getByRole("region", { name: "进行中" })
      .getByRole("listitem", { name: "解析全文 · 2 篇" })
      .waitFor();
    await expect
      .poll(() => tasks.map(([path]) => path))
      .toContain("/api/tasks/job-parse-1/start");
    const created = tasks.filter(([path]) => path === "/api/tasks");
    expect(created).toHaveLength(1);
    expect(created[0]![1]).toMatchObject({
      kind: "parse-documents",
      selector: {
        kind: "query",
        query: { intake_batch_ids: [id] },
        limit: null,
      },
      translate: { target_language: "zh-Hans" },
    });
    // Started as getting PDFs is.
    expect(tasks.map(([path]) => path)).toEqual([
      "/api/tasks",
      "/api/tasks/job-parse-1/start",
    ]);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);

it("shows each state's parts: collecting, running with files owed, cancelled and withdrawn", async () => {
  const w = await nextWorkspace({ path: "/?view=disc", ready: ".intake-form" });
  try {
    const page = w.page;
    const { view } = await exportBatch(page);
    // Collecting, recognition not begun: what was handed in, and 取消.
    await view.getByText(/^全文已取得/u).waitFor();
    await patchBatch(page, (batch) => ({
      ...collecting({ state: "idle", recognized: 0, total: 3 })(batch),
      file_items: 3,
    }));
    await page.reload();
    await view.getByText("已上传 3 个文件，尚未开始识别。").waitFor();
    await view.getByRole("button", { name: "入库已上传的文件" }).waitFor();
    await view.getByText("正在上传文件").first().waitFor();
    expect(
      await view.getByRole("button", { name: "确认入库", exact: true }).count(),
    ).toBe(0);
    await view.getByRole("button", { name: "取消", exact: true }).waitFor();
    expect(await view.getByRole("heading", { name: "后续操作" }).count()).toBe(
      0,
    );
    // Taken in, then shown as still waiting for files.
    await patchBatch(page, (batch) => ({
      ...batch,
      state: "running",
      result: null,
      finished_at: null,
      progress: {
        phase: "files",
        processed_items: 2,
        total_items: 2,
        files: {
          uploaded: 1,
          existing: 1,
          attached: 1,
          conflicts: 0,
          pending: 3,
        },
      },
    }));
    await page.reload();
    await view.getByText("等待文件 · 已处理 2 / 2").waitFor();
    expect(await view.getByLabel("文件进度").textContent()).toBe(
      "已上传 1已有 1已作为附件保存 1待上传 3",
    );
    await view.getByLabel("选择文件夹").waitFor();
    await view.getByRole("button", { name: "结束入库", exact: true }).waitFor();
    await view.getByRole("heading", { name: "后续操作" }).waitFor();
    // Cancelled: the report and what can follow, no actions.
    await patchBatch(page, (batch) => ({
      ...batch,
      state: "cancelled",
      result: null,
    }));
    await page.reload();
    await view.getByText("已取消").first().waitFor();
    await view.getByRole("heading", { name: "报告" }).waitFor();
    await view.getByRole("heading", { name: "后续操作" }).waitFor();
    expect(
      await view.getByRole("button", { name: "取消", exact: true }).count(),
    ).toBe(0);
    // Withdrawn: the counts only.
    await patchBatch(page, (batch) => ({ ...batch, state: "withdrawn" }));
    await page.reload();
    await view.getByText("已撤回").first().waitFor();
    await view.getByLabel("书目计数").getByText("新增 2").waitFor();
    expect(await view.getByRole("heading", { name: "报告" }).count()).toBe(0);
    expect(await view.getByRole("heading", { name: "后续操作" }).count()).toBe(
      0,
    );
    // In the records, the same row whatever the state.
    await view.getByRole("button", { name: "返回添加文献" }).click();
    await page
      .locator(".intake-record", { hasText: "library.bib" })
      .getByText("网页")
      .waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);

it("shows the intake page's four parts, the drop zone and the batch page in each state (plan 25 block 12 screenshots)", async (context) => {
  const output = process.env.SCIRETRIEVER_WEB_INTAKE_SHOTS;
  if (!output) return context.skip();
  await mkdir(output, { recursive: true });
  const w = await nextWorkspace({ path: "/?view=disc", ready: ".intake-form" });
  try {
    const page = w.page;
    await page.emulateMedia({ reducedMotion: "reduce" });
    const shot = async (name: string, width = 1440) => {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => new Promise(requestAnimationFrame));
      await page.screenshot({
        path: join(output, `${name}.png`),
        fullPage: true,
      });
    };
    const tab = (name: string) =>
      page.getByRole("tab", { name, exact: true }).click();
    // The three parts.
    await shot("intake-search");
    await tab("文件");
    await shot("intake-files");
    // The drop zone holding an export, a PDF and a file it cannot tell.
    await tab("文件");
    await page.getByLabel("选择文件", { exact: true }).setInputFiles([
      {
        name: "library.bib",
        mimeType: "text/plain",
        buffer: Buffer.from("@article{a,title={A},file={files/7/a.pdf}}"),
      },
      {
        name: "a.pdf",
        mimeType: "application/pdf",
        buffer: Buffer.from("%PDF-1.7\n"),
      },
      {
        name: "notes.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("salt, flour"),
      },
    ]);
    await page.getByRole("button", { name: "继续", exact: true }).waitFor();
    await shot("intake-drop");
    await shot("intake-drop-390", 390);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.reload();
    // Being recognized, then taken in by the service by itself.
    const { view, id } = await exportBatch(page);
    const route = (action: string) => (url: URL) =>
      url.pathname === `/api/v1/intake/batches/${id}/${action}`;
    const previewRoute = route("preview");
    await patchBatch(
      page,
      collecting({ state: "running", recognized: 3, total: 10 }),
    );
    await page.route(previewRoute, (r) =>
      r.fulfill(
        ok({
          batch: null,
          estimated: true,
          summary,
          recognition: { state: "running", recognized: 3, total: 10 },
        }),
      ),
    );
    await page.reload();
    await view.getByText("正在识别 3 / 10，识别完成后即入库").waitFor();
    await shot("batch-recognizing");
    await shot("batch-recognizing-390", 390);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.unroute(previewRoute);
    // Collecting, recognition not begun.
    await patchBatch(
      page,
      collecting({ state: "idle", recognized: 0, total: 10 }),
    );
    await page.reload();
    await view.getByText("已上传 10 个文件，尚未开始识别。").waitFor();
    await shot("batch-collecting");
    await page.unroute(batchRead);
    await page.reload();
    await view
      .locator(".intake-batch-state .ui-badge")
      .filter({ hasText: "已完成" })
      .waitFor();
    // Finished.
    await shot("batch-finished");
    // Running, files still owed.
    await patchBatch(page, (batch) => ({
      ...batch,
      state: "running",
      result: null,
      finished_at: null,
      progress: {
        phase: "files",
        processed_items: 2,
        total_items: 2,
        files: { uploaded: 1, existing: 1, conflicts: 1, pending: 3 },
      },
    }));
    await page.reload();
    await view.getByText("等待文件 · 已处理 2 / 2").waitFor();
    await shot("batch-running");
    // Cancelled and withdrawn.
    await patchBatch(page, (batch) => ({
      ...batch,
      state: "cancelled",
      result: null,
    }));
    await page.reload();
    await view.getByText("已取消").first().waitFor();
    await shot("batch-cancelled");
    await patchBatch(page, (batch) => ({ ...batch, state: "withdrawn" }));
    await page.reload();
    await view.getByText("已撤回").first().waitFor();
    await shot("batch-withdrawn");
    // The records, one kind of row.
    await page.unroute(batchRead);
    await view.getByRole("button", { name: "返回添加文献" }).click();
    await page.locator(".intake-record").first().waitFor();
    await shot("intake-records");
    // The two dialogs of what can follow.
    await page
      .locator(".intake-record", { hasText: "library.bib" })
      .getByRole("button", { name: /^打开批次/u })
      .click();
    await patchBatch(page, (batch) => ({
      ...batch,
      estimates: { acquire_pdf: 2, parse: 2 },
    }));
    await page.reload();
    await view.getByRole("button", { name: "解析全文" }).click();
    await page.getByRole("dialog", { name: "解析全文" }).waitFor();
    await shot("batch-parse-dialog");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);

it("shows a Zotero batch's annotations as they stand: importable in a preview, imported and waiting in a report, each reason in words, none without data (literature materials 6.4.13)", async () => {
  const w = await nextWorkspace({ path: "/?view=disc", ready: ".intake-form" });
  const shots = process.env.SCIRETRIEVER_WEB_INTAKE_FORMAT_SHOTS;
  try {
    const page = w.page;
    const { view, id } = await exportBatch(page);
    // A bibliography batch carries no annotation data: no “批注”.
    await view.getByLabel("书目计数").getByText("新增 2").waitFor();
    expect(await view.getByText("批注", { exact: true }).count()).toBe(0);
    const route = (action: string) => (url: URL) =>
      url.pathname === `/api/v1/intake/batches/${id}/${action}`;
    const every = {
      "unsupported-kind": 1,
      "annotation-other-file": 2,
      "pdf-differs": 3,
      "file-missing": 4,
      "position-invalid": 5,
      "comment-too-long": 6,
      "quote-invalid": 7,
      "already-imported": 8,
    };
    const zotero = {
      ...summary,
      annotations: {
        ...summary.annotations,
        imported: 0,
        importable: 12,
        by_reason: every,
      },
      excluded: [{ kind: "annotation-standalone-file", count: 3 }],
    };
    await patchBatch(
      page,
      collecting({ state: "running", recognized: 9, total: 10 }),
    );
    await page.route(route("preview"), (r) =>
      r.fulfill(
        ok({
          batch: null,
          estimated: true,
          summary: zotero,
          recognition: { state: "running", recognized: 9, total: 10 },
        }),
      ),
    );
    await page.reload();
    await expect
      .poll(() => view.getByLabel("批注计数").textContent())
      .toBe("可导入 12 条");
    expect(
      await view
        .getByLabel("不导入的批注")
        .getByRole("listitem")
        .allTextContents(),
    ).toEqual([
      "种类不支持（便笺、文字框、手绘）：1 条",
      "在本文献的其他附件上：2 条",
      "Zotero 中的 PDF 与文献库中的主 PDF 不同：3 条",
      "未上传 PDF 文件：4 条",
      "位置无法确定：5 条",
      "评论超过 20,000 个字符：6 条",
      "原文为空或超过 4,000 个字符：7 条",
      "已经导入过：8 条",
    ]);
    expect(await view.getByLabel("不导入的内容计数").textContent()).toBe(
      "独立 PDF 上的批注 3",
    );
    if (shots) {
      await mkdir(shots, { recursive: true });
      await view.getByLabel("批注计数").scrollIntoViewIfNeeded();
      await page.screenshot({
        path: join(shots, "batch-annotations-preview.png"),
        fullPage: true,
      });
    }
    // The report while files are still owed: imported, and those waiting.
    await patchBatch(page, (batch) => ({
      ...batch,
      state: "running",
      result: null,
      finished_at: null,
      progress: {
        phase: "files",
        processed_items: 2,
        total_items: 2,
        files: { uploaded: 1, existing: 0, conflicts: 0, pending: 1 },
      },
    }));
    await page.route(route("report"), (r) =>
      r.fulfill(
        ok({
          batch: null,
          estimated: false,
          summary: {
            ...zotero,
            annotations: {
              ...zotero.annotations,
              imported: 9,
              importable: 12,
              by_reason: { ...every, "file-missing": 0 },
            },
          },
          items: [],
          next_cursor: null,
        }),
      ),
    );
    await page.reload();
    await expect
      .poll(() => view.getByLabel("批注计数").textContent())
      .toBe("已导入 9 条等待文件 3 条");
    expect(
      await view.getByLabel("不导入的批注").getByRole("listitem").count(),
    ).toBe(7);
    if (shots)
      await page.screenshot({
        path: join(shots, "batch-annotations-report.png"),
        fullPage: true,
      });
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);
