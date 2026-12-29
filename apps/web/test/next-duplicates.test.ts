import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Route } from "playwright";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { captureLightDark } from "./next-feature-capture-fixture.js";

/**
 * 任务 → 疑似重复 (page specs “疑似重复”, ADR 0079 §2): the last scan's
 * pairs side by side, “保留此文献” asked first, a stale pair said in words.
 * The service's three routes are stood in for; the rest is the real page.
 */
const ok = (result: unknown) => ({
  status: 200,
  contentType: "application/json",
  body: JSON.stringify({ protocol_version: 1, result }),
});
const refused = (status: number, code: string) => ({
  status,
  contentType: "application/json",
  body: JSON.stringify({ protocol_version: 1, code }),
});
const other = "00000000-0000-4000-8000-0000000000e2";

/** A collecting batch from this web page, its files in, recognition not begun. */
const stopped = {
  batch_id: "00000000-0000-4000-8000-0000000000b9",
  kind: "import",
  label: "PhysRevB 等 3 个文件",
  default_label: "PhysRevB 等 3 个文件",
  renamed: false,
  origin: "web",
  created_at: "2026-12-05T02:00:00.000Z",
  finished_at: null,
  state: "collecting",
  result: null,
  confirmation: null,
  confirmed_at: null,
  initiated_by: "local:web",
  source: null,
  progress: null,
  request: { format: "file", file_name: null },
  counts: {
    hits: 0,
    created: 0,
    enriched: 0,
    matched: 0,
    rejected: 0,
    restored: 0,
    conflicts: 0,
    possible_duplicates: 0,
    pending_decision: 0,
    needs_metadata: 0,
  },
  pdf: { has_pdf: 0, unavailable: 0, pending: 0 },
  full_text: { total: 0, obtained: 0, missing: 0, exhausted: 0 },
  estimates: { acquire_pdf: 0, parse: 0 },
  discovery_run_id: null,
  source_failures: 0,
  folder_ids: [],
  file_items: 3,
  recognition: { state: "idle", recognized: 0, total: 3 },
};

it("lists the last scan's pairs side by side, merges only after asking, says a stale pair in words, and scans on request", async () => {
  const w = await nextWorkspace({ path: "/?view=dups", ready: ".dups-page" });
  const shots = process.env.SCIRETRIEVER_WEB_0079_SHOTS;
  try {
    const page = w.page;
    const kept = w.env.parseRequest.literature_id;
    const pair = {
      pair_id: "scan-1:pair-1",
      literatures: [
        {
          literature_id: kept,
          title: "Solid electrolytes: a review",
          authors: ["Doe", "Roe"],
          publication_year: 2020,
          container_title: "Journal of Power Sources",
          doi: "10.1016/j.jpowsour.2020.1",
          has_pdf: true,
        },
        {
          literature_id: other,
          title: "Solid electrolytes — a review",
          authors: ["Doe"],
          publication_year: 2019,
          container_title: null,
          doi: null,
          has_pdf: false,
        },
      ],
      similarity: 0.962,
      reasons: ["title-similarity", "first-author", "year"],
    };
    let listed = [pair];
    const merges: unknown[] = [];
    const scans: unknown[] = [];
    const asked: boolean[] = [];
    await page.route(
      (url: URL) => url.pathname === "/api/v1/query/duplicates",
      (route: Route) => {
        const { request } = route.request().postDataJSON() as {
          request: { in_library: boolean };
        };
        asked.push(request.in_library);
        return route.fulfill(
          ok({
            scan: {
              job_id: "job-scan-1",
              state: "completed",
              finished_at: "2026-12-05T06:28:00.000Z",
            },
            items: listed,
            next_cursor: null,
          }),
        );
      },
    );
    await page.route(
      (url: URL) => url.pathname === "/api/v1/maintenance/duplicates-merge",
      (route) => {
        merges.push(route.request().postDataJSON());
        if (merges.length === 1)
          return route.fulfill(refused(409, "duplicate-pair-stale"));
        listed = [];
        return route.fulfill(
          ok({ pair_id: pair.pair_id, kept, removed: other }),
        );
      },
    );
    await page.route(
      (url: URL) => url.pathname === "/api/v1/maintenance/duplicates-scan",
      (route) => {
        scans.push(route.request().postDataJSON());
        return route.fulfill(ok({ job_id: "job-scan-2" }));
      },
    );
    // A batch sent from this web page and closed before recognition began:
    // “进行中” holds it until 入库已上传的文件 or 取消 (page specs “进行中”).
    await page.route(
      (url: URL) => url.pathname === "/api/v1/intake/batches/list",
      (route) => route.fulfill(ok({ items: [stopped], next_cursor: null })),
    );
    await page.reload();
    await page.getByRole("heading", { level: 1, name: "疑似重复" }).waitFor();
    const list = page.getByRole("list", { name: "疑似重复的文献" });
    await list.getByText("Solid electrolytes — a review").waitFor();
    await page.getByText(/^最近一次扫描 .+ · 共 1 对$/u).waitFor();
    // Both in the library, unless the pool is asked for too.
    expect(asked.at(-1)).toBe(true);
    await page.getByRole("tab", { name: "含文献池" }).click();
    await expect.poll(() => asked.at(-1)).toBe(false);
    await page.getByRole("tab", { name: "文献库", exact: true }).click();
    await list.getByText("Solid electrolytes — a review").waitFor();
    // The two papers side by side, the rules they met beneath.
    await list.getByText("DOI 10.1016/j.jpowsour.2020.1").waitFor();
    await list.getByText("无标识").waitFor();
    await list.getByText("尚无 PDF").waitFor();
    await list.getByText("标题相似 96% · 第一作者同姓 · 年份相差 1").waitFor();
    expect(await list.getByRole("button", { name: "保留此文献" }).count()).toBe(
      2,
    );
    // No “不是重复”: a pair that is not one paper needs nothing.
    expect(await page.getByText("不是重复").count()).toBe(0);
    if (shots) {
      await mkdir(shots, { recursive: true });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.screenshot({
        path: join(shots, "duplicates.png"),
        fullPage: true,
      });
    }

    // The other paper holds a note and a link (ADR 0080): they come over.
    await page.route(
      (url: URL) => url.pathname === "/api/v1/query/attachments",
      (route) => {
        const at = "2026-12-08T01:00:00.000Z";
        return route.fulfill(
          ok({
            primary_pdf: null,
            notes: [
              {
                note_id: "00000000-0000-4000-8000-0000000000a1",
                literature_id: other,
                title: "读书笔记",
                display_title: "读书笔记",
                body_preview: "要点。",
                body_length: 3,
                revision: 1,
                created_at: at,
                updated_at: at,
                created_by_kind: "human",
                updated_by_kind: "human",
                source_ref: null,
                removed_at: null,
              },
            ],
            files: [],
            links: [
              {
                link_id: "00000000-0000-4000-8000-0000000000a2",
                literature_id: other,
                url: "https://example.org/data",
                label: "数据集",
                source_ref: null,
                added_at: at,
                removed_at: null,
              },
            ],
          }),
        );
      },
    );
    // 保留此文献 asks first and says what happens to the other.
    await list.getByRole("button", { name: "保留此文献" }).first().click();
    const dialog = page.getByRole("dialog", { name: "合并疑似重复" });
    await dialog
      .getByText(
        "保留《Solid electrolytes: a review》，并入《Solid electrolytes — a review》；《Solid electrolytes — a review》移至“最近删除”。",
      )
      .waitFor();
    await dialog
      .getByText(
        "30 天内可在“最近删除”中恢复《Solid electrolytes — a review》，恢复后为独立文献。",
      )
      .waitFor();
    await dialog
      .getByText(
        "附件 2（笔记 1 · 链接 1）并入《Solid electrolytes: a review》",
      )
      .waitFor();
    if (shots)
      await page.screenshot({
        path: join(shots, "duplicates-merge.png"),
        fullPage: true,
      });
    expect(merges).toEqual([]);
    // A stale pair: said in words, nothing merged.
    await dialog.getByRole("button", { name: "合并", exact: true }).click();
    await dialog
      .getByText("该文献对中有一篇已删除、已撤回或已合并，请重新扫描。")
      .waitFor();
    await dialog.getByRole("button", { name: "合并", exact: true }).click();
    await page.getByText("已合并到《Solid electrolytes: a review》").waitFor();
    expect(merges).toEqual([
      {
        protocol_version: 1,
        request: { pair_id: pair.pair_id, keep: kept },
      },
      {
        protocol_version: 1,
        request: { pair_id: pair.pair_id, keep: kept },
      },
    ]);
    await page.getByText("文献库中未发现疑似重复。").waitFor();

    // 扫一遍: one scan task, the button busy while it runs.
    await page.getByRole("button", { name: "开始扫描", exact: true }).click();
    await expect.poll(() => scans.length).toBe(1);
    const busy = page.getByRole("button", { name: "正在扫描", exact: true });
    await busy.waitFor();
    expect(await busy.isDisabled()).toBe(true);
    const area = page.getByRole("region", { name: "进行中" });
    await area.getByText("扫描疑似重复").waitFor();
    // The batch whose sending stopped: a result held with its two buttons.
    await area.getByText("已上传 3 个文件后中断").waitFor();
    await area.getByRole("button", { name: "入库已上传的文件" }).waitFor();
    expect(await area.getByText(/等你|确认|决定/u).count()).toBe(0);
    if (shots) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.screenshot({ path: join(shots, "progress.png") });
    }
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);

it("lists pairs found before any scan of the whole library, saying so in the toolbar", async () => {
  const w = await nextWorkspace({ path: "/?view=dups", ready: ".dups-page" });
  try {
    const page = w.page;
    // Pairs from intake (task 171) with no scan yet: listed all the same.
    await page.route(
      (url: URL) => url.pathname === "/api/v1/query/duplicates",
      (route: Route) =>
        route.fulfill(
          ok({
            scan: null,
            items: [
              {
                pair_id: "intake:pair-1",
                literatures: [
                  {
                    literature_id: w.env.parseRequest.literature_id,
                    title: "Layered oxides at high voltage",
                    authors: ["Lee"],
                    publication_year: 2021,
                    container_title: "Chemistry of Materials",
                    doi: "10.1021/cm.2021.1",
                    has_pdf: true,
                  },
                  {
                    literature_id: other,
                    title: "Layered oxides at high voltage (preprint)",
                    authors: ["Lee"],
                    publication_year: 2020,
                    container_title: null,
                    doi: null,
                    has_pdf: false,
                  },
                ],
                similarity: 0.91,
                reasons: ["title-similarity", "first-author"],
              },
            ],
            next_cursor: null,
          }),
        ),
    );
    await page.reload();
    const list = page.getByRole("list", { name: "疑似重复的文献" });
    await list.getByText("Layered oxides at high voltage (preprint)").waitFor();
    await page.getByText("尚未扫描全库", { exact: true }).waitFor();
    expect(await page.getByText("尚未扫描。").count()).toBe(0);
    // The way to scan is the one it always was.
    await page.getByRole("button", { name: "开始扫描", exact: true }).waitFor();
    await page.setViewportSize({ width: 1440, height: 900 });
    await captureLightDark(page, "fe-d-duplicates-unscanned-1440");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
