import {
  readerMore,
  readerPanel,
  readerType,
  readerView,
} from "./reader-controls.js";
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { parseAsset, sha256 } from "@sciretriever/contracts";
import type { Page } from "playwright";
import {
  libraryStatus,
  nextWorkspace,
  runFromSnapshot,
  selectAllLoaded,
} from "./next-workspace-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";
import { workbenchPdf } from "../../server/src/workbench/synthetic-fixture.js";
import { topicDraft } from "../../server/test/tag-fixture.js";
/** A library whose one paper has a PDF and no full text yet. */
const unparsedWorkspace = () =>
  nextWorkspace({
    setup: async (e) => {
      await e.app.maintenance!.ingestPdf({
        literature_id: missingId,
        bytes: workbenchPdf("10.1000/unparsed"),
      });
    },
  });
/** “解析全文” from the selection bar; its dialog. */
async function openArchive(p: Page) {
  await p
    .getByRole("region", { name: "文献选择" })
    .getByRole("button", { name: /^解析全文 \d+$/ })
    .click();
  return p.getByRole("dialog", { name: "解析全文", exact: true });
}
it("offers archiving for an unparsed paper, and archiving parses it first", async () => {
  const w = await unparsedWorkspace();
  try {
    const p = w.page;
    await p.goto(`${w.origin}/?literature=${missingId}&reader=pdf`);
    // The side panel starts closed (spec 1.4).
    await readerPanel(p);
    const info = p.locator(".reader-info-archive");
    await expect.poll(() => info.innerText()).toContain("尚无全文");
    await expect
      .poll(() =>
        info.getByRole("button", { name: "解析并翻译", exact: true }).count(),
      )
      .toBe(1);
    expect(
      await info.getByRole("button", { name: "解析 PDF", exact: true }).count(),
    ).toBe(0);
    const parses = w.env.parseCalls;
    const job = await w.env.app.processingTasks!.submit({
      schema_version: 1,
      idempotency_key: "unparsed-archive",
      operations: [
        {
          operation: "build-archive",
          request: {
            schema_version: 2,
            literature_id: missingId,
            mode: "full",
            from_step: null,
          },
        },
      ],
    });
    await w.env.app.processingTasks!.run(job.job_id);
    await p.goto(`${w.origin}/?view=task&task=${job.job_id}`);
    const detail = p.locator(".task-detail");
    // Parsing is the first step the task shows.
    await expect
      .poll(() => detail.getByLabel("各步用时").innerText(), {
        timeout: 20_000,
      })
      .toMatch(/^解析 · 整理/u);
    expect(w.env.parseCalls).toBe(parses + 1);
    expect((await w.env.app.archive.status(missingId)).status).toBe("READY");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
it("archives a paper straight from its PDF, then exposes ready state and metadata locks", async () => {
  const w = await unparsedWorkspace();
  try {
    const p = w.page;
    // “有 PDF” is at least a PDF (ADR 0086 §2) and takes the proofread paper
    // too; the one still to archive is “整理未完成”.
    await libraryStatus(p, "整理未完成");
    await selectAllLoaded(p);
    const initial = w.env.parseCalls;
    // There is no separate parsing button; archiving parses first.
    expect(
      await p
        .getByRole("region", { name: "文献选择" })
        .getByRole("button", { name: /^解析 PDF/ })
        .count(),
    ).toBe(0);
    const build = await openArchive(p);
    await build.getByRole("tab", { name: "解析并校对", exact: true }).click();
    await build.getByRole("button", { name: /^解析并校对 \d+ 篇$/u }).click();
    // The dialog closes; the run goes on in “进行中”.
    await build.waitFor({ state: "detached" });
    await p
      .getByRole("region", { name: "进行中" })
      .getByRole("listitem", { name: /^解析全文 · / })
      .waitFor();
    await expect
      .poll(async () => (await w.env.app.archive.status(missingId)).status, {
        timeout: 20_000,
      })
      .toBe("READY");
    expect(w.env.parseCalls).toBeGreaterThan(initial);
    await p.goto(`${w.origin}/?literature=${missingId}&reader=doc`);
    await readerPanel(p);
    await p.getByRole("button", { name: "编辑书目", exact: true }).click();
    await p.getByRole("button", { name: "编辑标题", exact: true }).click();
    await p
      .getByRole("textbox", { name: "标题", exact: true })
      .fill("Manually corrected title");
    await p.getByRole("button", { name: "保存并锁定", exact: true }).click();
    // Background work started here can outlast the 1 s poll default under Full load.
    await expect
      .poll(
        async () =>
          (await w.env.app.metadataFields.read(missingId)).literature.metadata
            .title,
        { timeout: 20_000 },
      )
      .toBe("Manually corrected title");
    expect(
      (await w.env.app.metadataFields.read(missingId)).field_states.find(
        (s) => s.field === "title",
      )?.locked,
    ).toBe(true);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
it("offers three ways to parse, 解析并翻译 first, each with what it does, its own request and what it will use (ADR 0089)", async () => {
  const w = await unparsedWorkspace();
  try {
    const p = w.page;
    await libraryStatus(p, "有 PDF");
    await selectAllLoaded(p);
    const initial = w.env.parseCalls;
    // The estimate of “解析并翻译”, as the server gives it (ADR 0089).
    const estimated: unknown[] = [];
    await p.route(
      (url) => url.pathname === "/api/v1/query/usage-estimate",
      async (route) => {
        const { request } = route.request().postDataJSON() as {
          request: { kind: string };
        };
        if (request.kind !== "parse-documents") return route.continue();
        estimated.push(request);
        await route.fulfill({
          json: {
            protocol_version: 1,
            result: {
              schema_version: 1,
              kind: "parse-documents",
              count: 1,
              total_pdf_pages: 3,
              total: {
                input_tokens: { median: 11_250, p90: 11_250 },
                output_tokens: { median: 5_700, p90: 5_700 },
              },
            },
          },
        });
      },
    );
    const build = await openArchive(p);
    const way = (name: string) => build.getByRole("tab", { name, exact: true });
    expect(await build.getByRole("tab").allInnerTexts()).toEqual([
      "解析并翻译",
      "解析并校对",
      "只解析",
    ]);
    // Reading it in one's own language soon is what most papers are parsed for.
    expect(await way("解析并翻译").getAttribute("aria-selected")).toBe("true");
    const estimate = build.getByLabel("启动前用量预估");
    await estimate
      .getByText("翻译约用 输入 11,250 / 输出 5,700 token")
      .waitFor();
    expect(await estimate.innerText()).toContain("1 篇文献 · 约 3 页");
    expect(estimated).toEqual([
      {
        kind: "parse-documents",
        request: {
          selector: { kind: "literatures", literature_ids: [missingId] },
          translate: { target_language: "zh-Hans" },
        },
      },
    ]);
    expect(await build.innerText()).toContain("译为简体中文");
    await build.getByRole("button", { name: /^解析并翻译 \d+ 篇$/u }).waitFor();
    // Proofreading does every step, and says how much of each (2-B4).
    await way("解析并校对").click();
    await build.getByRole("button", { name: /^解析并校对 \d+ 篇$/u }).waitFor();
    const steps = build.getByRole("list", { name: "各步工作量", exact: true });
    await expect.poll(() => steps.innerText()).toContain("校对");
    expect(await steps.innerText()).toContain("翻译");
    await way("只解析").click();
    await expect.poll(() => build.innerText()).toContain("不调用模型");
    expect(await build.getByLabel("启动前用量预估").count()).toBe(0);
    const sent = p.waitForRequest(
      (r) =>
        r.method() === "POST" && new URL(r.url()).pathname === "/api/tasks",
    );
    await build.getByRole("button", { name: /^只解析 \d+ 篇$/u }).click();
    const body = (await sent).postDataJSON() as Record<string, unknown>;
    expect(body).toMatchObject({
      kind: "parse-documents",
      selector: { kind: "literatures", literature_ids: [missingId] },
    });
    expect(body).not.toHaveProperty("translate");
    await build.waitFor({ state: "detached" });
    // The parsing service reads the PDF; the full processing does not run.
    await expect
      .poll(() => w.env.parseCalls, { timeout: 20_000 })
      .toBeGreaterThan(initial);
    expect((await w.env.app.archive.status(missingId)).status).not.toBe(
      "READY",
    );
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
it("creates a snapshot and runs mapped DSH summaries and synthesis with clickable evidence", async () => {
  const w = await nextWorkspace();
  try {
    w.env.setModel((input) =>
      input.purpose
        ? {
            outcome: "completed",
            title: "Synthetic summary",
            statements: [
              {
                statement_id: "s1",
                category: "finding",
                epistemic: "reported",
                text: "合成文献报告测量结果。",
                conditions: [],
                quantity: null,
                evidence_segment_ids: [input.segments![0]!.segment_id],
              },
            ],
          }
        : {
            claims: [
              {
                text: "综合测量证据。",
                source_ids: (input.candidates as { id: string }[]).map(
                  (c) => c.id,
                ),
              },
            ],
          },
    );
    const p = w.page;
    await p.getByRole("button", { name: "批量操作", exact: true }).click();
    await p.getByRole("menuitem", { name: "生成快照", exact: true }).click();
    // Generating a snapshot opens it directly.
    await p.getByRole("heading", { name: /1 篇/ }).waitFor();
    expect(
      (await w.env.app.snapshots.list({ after: null, limit: 10 })).items,
    ).toHaveLength(1);
    await runFromSnapshot(p, "多篇综合", (dialog) =>
      dialog
        .getByRole("textbox", { name: "综合问题", exact: true })
        .fill("Compare the saved measurements."),
    );
    await expect
      .poll(
        async () =>
          (await w.env.app.processorRead!.list()).items.filter(
            (i) => i.processor_id === "knowledge-synthesis",
          ).length,
        { timeout: 20_000 },
      )
      .toBe(1);
    const result = (await w.env.app.processorRead!.list()).items.find(
      (i) => i.processor_id === "knowledge-synthesis",
    )!;
    await p.goto(
      `${w.origin}/?view=ext&result=${result.result_id}&resultHash=${result.content_sha256}`,
    );
    await p.getByRole("region", { name: "结果覆盖与版本" }).waitFor();
    expect(
      await p.getByRole("region", { name: "结果覆盖与版本" }).textContent(),
    ).toContain("有结果 1 篇");
    expect(
      await p.getByRole("table", { name: "提取结果" }).textContent(),
    ).toContain("综合测量证据");
    expect(
      await p.getByRole("table", { name: "提取结果" }).textContent(),
    ).toContain("综合值");
    await p
      .getByRole("table", { name: "提取结果" })
      .getByRole("button", { name: "综合测量证据。", exact: true })
      .first()
      .click();
    const evidence = p.getByRole("dialog", { name: "字段证据", exact: true });
    await evidence
      .getByRole("button", { name: "在 PDF 中核对区域", exact: true })
      .first()
      .click();
    await p.getByLabel("证据对应区域", { exact: true }).waitFor();
    await p.reload();
    await p.getByLabel("证据对应区域", { exact: true }).waitFor();
    // 综合 (`syn`) opens the same snapshot on its own route.
    const snapshot = (
      await w.env.app.snapshots.list({ after: null, limit: 10 })
    ).items[0]!;
    await p.goto(`${w.origin}/?view=syn&snapshot=${snapshot.snapshot_id}`);
    await p.getByRole("heading", { name: /1 篇/ }).waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
it("previews undo dependencies before reverting a vocabulary change", async () => {
  const w = await nextWorkspace();
  try {
    const tags = w.env.app.tags;
    await tags.change({
      mutation: { op: "create", tag: topicDraft("Extra topic") },
      expected_version: (await tags.state()).version,
      reason: "synthetic vocabulary",
    });
    const tag = (await tags.list({ query: "Extra topic" })).items[0]!;
    const changed = await tags.change(
      {
        mutation: {
          op: "edit-definition",
          tag_id: tag.tag_id,
          definition: { includes: "Changed definition", excludes: "" },
        },
        expected_version: (await tags.state()).version,
        reason: "consolidation fixture",
      },
      "consolidation",
    );
    const p = w.page;
    await p.goto(
      `${w.origin}/?literature=${w.env.parseRequest.literature_id}&reader=doc`,
    );
    await readerPanel(p);
    await p.getByRole("button", { name: "编辑标签", exact: true }).click();
    // A person's tag needs no evidence and no reason (ADR 0086 §3).
    await p
      .getByRole("textbox", { name: "添加标签", exact: true })
      .fill("Extra");
    await p.getByRole("button", { name: "Extra topic", exact: true }).click();
    await expect
      .poll(
        async () =>
          (await tags.assignment(w.env.parseRequest.literature_id))?.items.find(
            (i) => i.tag_id === tag.tag_id,
          )?.locked,
      )
      .toBe(true);
    // The reader page's navigation is in its drawer (spec 1.3); the
    // vocabulary is in the library's own menu (page specs “词表”).
    await p.getByRole("button", { name: "打开导航", exact: true }).click();
    await p
      .getByRole("dialog", { name: "导航" })
      .getByRole("button", { name: "文件夹操作：文献库", exact: true })
      .click();
    await p.getByRole("menuitem", { name: "标签词表", exact: true }).click();
    await p
      .getByRole("heading", { level: 1, name: "标签词表", exact: true })
      .waitFor();
    await p.getByRole("button", { name: "词表变更日志", exact: true }).click();
    await p
      .getByRole("article", { name: `词表变更 ${changed.version}` })
      .getByRole("button", { name: "查看撤销影响", exact: true })
      .click();
    const dialog = p.getByRole("dialog", {
      name: "确认撤销词表变更",
      exact: true,
    });
    await dialog.getByText(/无后续依赖/).waitFor();
    await dialog.getByRole("button", { name: "确认撤销", exact: true }).click();
    await expect
      .poll(async () => (await tags.get(tag.tag_id))!.tag.definition.includes)
      .toBe("Extra topic");
    await p.getByRole("button", { name: "Extra topic", exact: true }).click();
    await p.getByRole("button", { name: "编辑标签", exact: true }).click();
    expect(
      await p
        .getByRole("textbox", { name: "纳入定义", exact: true })
        .inputValue(),
    ).toBe("Extra topic");
    w.env.setModel((input) =>
      input.task === "backfill"
        ? {
            decisions: (
              input.input as {
                materials: {
                  literature_id: string;
                  assignment: { items: { tag_id: string }[] };
                }[];
              }
            ).materials.map((m) => ({
              literature_id: m.literature_id,
              tag_ids: m.assignment.items.map((i) => i.tag_id),
              reason: "Keep checked assignment",
            })),
          }
        : {},
    );
    await p.getByRole("button", { name: "预估回溯", exact: true }).click();
    await p.getByText(/预计模型调用/).waitFor();
    await p
      .getByRole("button", { name: "确认并启动回溯", exact: true })
      .click();
    // The page stays; the run is followed in “进行中” and ends there.
    const backfill = p
      .getByRole("region", { name: "进行中" })
      .getByRole("listitem", { name: /^标签回溯 · / });
    await backfill.waitFor();
    expect(new URL(p.url()).searchParams.get("view")).not.toBe("task");
    await expect
      .poll(async () => (await w.env.app.jobs!.listJobs(10)).length)
      .toBeGreaterThan(0);
    const task = (await w.env.app.jobs!.listJobs(10))[0]!.job_id;
    await expect
      .poll(
        async () => (await w.env.app.processingTasks!.read(task)).job.status,
        { timeout: 20_000 },
      )
      .toBe("completed");
    await expect
      .poll(() => backfill.getAttribute("data-state"), { timeout: 20_000 })
      .toBe("done");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);

it("locks an edited block, marks its summary stale and locates the fixed PDF region", async () => {
  const w = await nextWorkspace();
  try {
    const id = w.env.parseRequest.literature_id;
    w.env.setModel((input) => ({
      outcome: "completed",
      title: "Synthetic summary",
      statements: [
        {
          statement_id: "s1",
          category: "finding",
          epistemic: "reported",
          text: "测量证据。",
          conditions: [],
          quantity: null,
          evidence_segment_ids: [input.segments![0]!.segment_id],
        },
      ],
    }));
    const run = await w.env.app.processors!.runBatch({
      schema_version: 1,
      idempotency_key: "reader-summary",
      name: "reader-summary",
      processor: { id: "summary", version: "2" },
      spec: {},
      inputs: [{ kind: "literature", literature_id: id }],
    });
    expect(run.failures).toEqual([]);
    const result_id = (run.results[0] as { result: { result_id: string } })
      .result.result_id;
    const p = w.page;
    await p.goto(`${w.origin}/?literature=${id}&reader=doc`);
    await readerType(p, "显示核对依据");
    await p
      .getByRole("button", { name: /查看区块来源/ })
      .first()
      .click();
    const editor = p.getByRole("region", { name: "编辑全文", exact: true });
    const field = editor.getByRole("textbox", {
      name: "第 1 页全文",
      exact: true,
    });
    await field.waitFor();
    const original = await field.inputValue();
    // Arranged drafts accept word edits inside an existing paragraph; new paragraphs have no source.
    const lines = original.split("\n"),
      prose = lines.findIndex((l) => /^[A-Za-z][^ ]* [^ ]/.test(l));
    expect(prose).toBeGreaterThanOrEqual(0);
    lines[prose] = lines[prose]!.replace(" ", " manually corrected ");
    await field.fill(lines.join("\n"));
    await editor.getByRole("button", { name: "保存修订", exact: true }).click();
    await p
      .getByText("修订已保存，全文已重新生成。", { exact: true })
      .waitFor();
    expect(
      (await w.env.app.processorRead!.byId(result_id))!.freshness?.state,
    ).toBe("stale");
    await expect
      .poll(() =>
        p
          .locator(".reading-pdf-page canvas")
          .first()
          .evaluate(
            (canvas: HTMLCanvasElement) =>
              canvas.width > 0 && canvas.height > 0,
          ),
      )
      .toBe(true);
    expect(new URL(p.url()).searchParams.get("reader")).toBe("edit");
    expect(new URL(p.url()).searchParams.get("page")).toBe("1");
    const pdfBox = await p.locator(".reader-surface").boundingBox(),
      editorBox = await editor.boundingBox();
    expect(editorBox!.x).toBeGreaterThanOrEqual(pdfBox!.x + pdfBox!.width);
    await p.goto(`${w.origin}/?view=archive`);
    await p
      .getByRole("tab", { name: "解析待补", exact: true, selected: true })
      .waitFor();
    await p.screenshot({
      path: "/tmp/sciretriever-archive-implementation-yzz1ycub/archive-desktop.png",
    });
    await p.setViewportSize({ width: 390, height: 844 });
    await p.screenshot({
      path: "/tmp/sciretriever-archive-implementation-yzz1ycub/archive-mobile.png",
    });
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);

it("recovers archive issues and parses a new supplement in the same run, readable in the reader", async () => {
  const w = await nextWorkspace();
  try {
    const e = w.env,
      id = e.parseRequest.literature_id,
      bytes = workbenchPdf("10.1000/extra"),
      stage = await e.app.files.stage({ maxBytes: bytes.length });
    await stage.write(bytes);
    await e.app.files.publish(stage, "objects/extra.pdf");
    await stage.discard();
    const asset = parseAsset({
      asset_id: randomUUID(),
      sha256: await sha256(bytes),
      size_bytes: bytes.length,
      media_type: "application/pdf",
      path: "objects/extra.pdf",
    });
    await e.app.database.putLiteratureAsset({
      literature_asset_id: randomUUID(),
      literature_id: id,
      asset,
      role: "supplementary-pdf",
      source_url: null,
      provenance: {
        provenance_id: randomUUID(),
        source_kind: "user",
        source_name: "fixture",
        source_record_id: null,
        observed_at: "2026-10-20T00:00:00Z",
        input_sha256: asset.sha256,
        parameters_sha256: null,
      },
    });
    const failed = vi.spyOn(e.app.tags, "build").mockRejectedValueOnce(
      Object.assign(new Error("synthetic tags failure"), {
        code: "tags-failed",
      }),
    );
    await e.app.archive.build({
      schema_version: 2,
      selector: { kind: "literatures", literature_ids: [id] },
      mode: "full",
      from_step: "tags",
      idempotency_key: randomUUID(),
    });
    // Background work started here can outlast the 1 s poll default under Full load.
    await expect
      .poll(async () => (await e.app.archive.status(id)).status, {
        timeout: 20_000,
      })
      .toBe("ARCHIVE_FAILED");
    failed.mockRestore();
    const p = w.page;
    await p.goto(`${w.origin}/?view=archive`);
    // The group says the problem itself; the row says the step skipped and
    // whether the paper reads, with 重做 and 忽略 on it (ADR 0079 §5).
    const group = p.locator(".archive-group").first();
    await group.waitFor();
    expect(await group.locator("h2").innerText()).toMatch(/^标签生成失败/u);
    const issue = group.locator(".archive-issue").first();
    expect(await issue.locator(".archive-issue-steps").innerText()).toBe(
      "问题步骤：文献标签",
    );
    // A failed tags step skips nothing (technical 04 §6.8): no “连带跳过”;
    // the paper still reads, only its arrangement is not complete (2-B3).
    expect(await issue.locator(".ui-description").innerText()).toMatch(
      /^(影响整理完成|不影响阅读)$/u,
    );
    expect(
      await issue
        .locator(".archive-issue-actions")
        .getByRole("button")
        .allTextContents(),
    ).toEqual(["编辑文献标签", "重做", "忽略"]);
    expect(await p.getByText(/继续|跳过此项|确认已处理/u).count()).toBe(0);
    const shots = process.env.SCIRETRIEVER_WEB_0079_SHOTS;
    if (shots) {
      await issue.getByRole("checkbox").check({ force: true });
      await p.getByRole("button", { name: "重做 1 项" }).waitFor();
      await p.setViewportSize({ width: 1440, height: 900 });
      await p.screenshot({
        path: `${shots}/archive-issues.png`,
        fullPage: true,
      });
      await issue.getByRole("checkbox").uncheck({ force: true });
    }
    // The raw code is not on the page; the group's “更多 → 复制诊断信息”
    // copies it (rule 8, 2-B30).
    expect(await group.innerText()).not.toContain("tags-failed");
    expect(await group.getByText("复制诊断信息").count()).toBe(0);
    await p.context().grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: new URL(p.url()).origin,
    });
    await group.getByRole("button", { name: "更多", exact: true }).click();
    await p
      .getByRole("menuitem", { name: "复制诊断信息", exact: true })
      .click();
    await p.locator(".ui-toast", { hasText: "已复制诊断信息" }).waitFor();
    const copied = await p.evaluate(() => navigator.clipboard.readText());
    expect(copied).toMatch(/^reason: tags-failed$/mu);
    expect(copied).toContain(`literature_id ${id}`);
    await p.getByRole("button", { name: "编辑文献标签", exact: true }).click();
    await p
      .getByRole("region", { name: "文献标签编辑", exact: true })
      .waitFor();
    await issue.getByRole("button", { name: "重做", exact: true }).click();
    await expect
      .poll(async () => (await e.app.archive.status(id)).status, {
        timeout: 20_000,
      })
      .toBe("READY");
    // The new supplement was parsed by the same archive run (Owner 2026-10-30).
    const after = await e.app.archive.status(id);
    expect(
      after.parts.find((part) => part.part === "supplementary")?.raw_profiles
        .length,
    ).toBeGreaterThan(0);
    expect(after.issues.filter((i) => i.reason === "needs-parse")).toEqual([]);
    await p.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await readerMore(p, "阅读部分");
    await p.getByRole("menuitem", { name: "补充材料 1", exact: true }).click();
    await expect
      .poll(() => new URL(p.url()).searchParams.get("asset"))
      .toBe(asset.asset_id);
    await p.locator(".reader-page-header-page").first().waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    await w.close();
  }
}, 60000);

it("preserves summary reading position and presents evidence on demand across screen sizes", async () => {
  const w = await nextWorkspace({
    setup: async (e) => {
      e.setText(
        "# Measurements\nThe reagent $\\mathrm{SnBu}_4$ was measured at 4.2 eV. " +
          "Additional cited context and experimental procedure. ".repeat(50) +
          "\n\n## Context\nA separate discussion.\n",
      );
    },
  });
  try {
    const e = w.env,
      id = e.parseRequest.literature_id;
    let citedSegment = "";
    const experimentId = "00000000-0000-0000-0000-000000009999";
    e.setModel((input) => {
      citedSegment = input.segments!.find((s) =>
        s.text.includes("SnBu"),
      )!.segment_id;
      return {
        outcome: "completed",
        title: "Synthetic summary",
        statements: Array.from({ length: 24 }, (_, index) => ({
          statement_id: `s${index + 1}`,
          category: "finding",
          epistemic: "reported",
          text: `第 ${index + 1} 项测量：合成材料用于验证总结排版、长文位置和证据核对，不代表实际研究结论。【${citedSegment}】实验编号【${experimentId}】。`,
          conditions: [],
          quantity: null,
          evidence_segment_ids: [citedSegment],
        })),
      };
    });
    await e.app.processors!.runBatch({
      schema_version: 1,
      idempotency_key: "summary-layout",
      name: "summary-layout",
      processor: { id: "summary", version: "2" },
      spec: {},
      inputs: [{ kind: "literature", literature_id: id }],
    });
    const p = w.page;
    await p.goto(`${w.origin}/?literature=${id}&reader=know`);
    const summary = p.getByRole("region", { name: "文献总结", exact: true });
    await summary
      .getByRole("region", { name: "总结条目 24", exact: true })
      .waitFor();
    const prose = await summary.locator(".reader-prose").first().innerText();
    expect(prose).not.toContain(citedSegment);
    expect(prose).toContain(`实验编号【${experimentId}】`);
    await p.screenshot({
      path: "/tmp/sciretriever-archive-implementation-yzz1ycub/reader-desktop.png",
    });
    await p.setViewportSize({ width: 390, height: 844 });
    await p.screenshot({
      path: "/tmp/sciretriever-archive-implementation-yzz1ycub/reader-mobile.png",
    });
    await p.setViewportSize({ width: 1440, height: 1000 });
    const scroll = () =>
      summary.evaluate(
        (el) => el.closest<HTMLElement>(".reading-scroll")!.scrollTop,
      );
    await summary.evaluate((el) => {
      el.closest<HTMLElement>(".reading-scroll")!.scrollTop = 900;
    });
    await expect.poll(scroll).toBeGreaterThan(800);
    await readerView(p, "doc");
    await readerMore(p, "加工结果");
    await p.getByRole("button", { name: "阅读总结", exact: true }).click();
    await expect.poll(scroll).toBeGreaterThan(800);
    await summary.getByRole("button", { name: "[1.1]", exact: true }).click();
    await p
      .getByRole("button", { name: "在原文中核对", exact: true })
      .waitFor();
    await p.keyboard.press("Escape");
    const firstClaim = summary.getByRole("region", {
      name: "总结条目 1",
      exact: true,
    });
    expect(
      await firstClaim.locator(".reader-value-check").getAttribute("open"),
    ).toBeNull();
    await firstClaim.locator(".reader-value-check > summary").click();
    expect(await firstClaim.innerText()).not.toMatch(
      /At least one|corrected fragment|verification-not-configured/,
    );
    await firstClaim
      .getByRole("button", { name: "查看对应原文", exact: true })
      .first()
      .click();
    await p
      .getByRole("button", { name: "在原文中核对", exact: true })
      .waitFor();
    await p.keyboard.press("Escape");
    for (const width of [1440, 390]) {
      await p.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      const citation = summary.getByRole("button", {
        name: "[1.1]",
        exact: true,
      });
      await citation.scrollIntoViewIfNeeded();
      await p.evaluate(() => new Promise(requestAnimationFrame));
      await citation.click();
      const preview = p.getByRole("dialog", { name: "证据 1.1", exact: true });
      await preview
        .getByRole("button", { name: "在原文中核对", exact: true })
        .waitFor();
      expect(await preview.locator(".katex").count()).toBeGreaterThan(0);
      await expect
        .poll(async () => {
          const popup = await p.locator(".ui-evidence-popover").boundingBox();
          const area = await p.locator(".reader-surface").boundingBox();
          return (
            !!popup &&
            !!area &&
            popup.x >= area.x - 1 &&
            popup.x + popup.width <= area.x + area.width + 1 &&
            popup.y >= Math.max(0, area.y) - 1 &&
            popup.y + popup.height <=
              Math.min(width === 390 ? 844 : 1000, area.y + area.height) + 1
          );
        })
        .toBe(true);
      await p.keyboard.press("Escape");
    }
    await readerView(p, "全文");
    await readerType(p, "显示核对依据");
    await readerMore(p, "编辑全文");
    const editor = p.getByRole("region", { name: "编辑全文", exact: true });
    await editor.getByRole("tab", { name: "预览", exact: true }).click();
    await editor.locator(".katex").first().waitFor();
    await p.setViewportSize({ width: 1440, height: 1000 });
    // The reader page's navigation is in its drawer (spec 1.3); the
    // vocabulary is in the library's own menu (page specs “词表”).
    await p.getByRole("button", { name: "打开导航", exact: true }).click();
    await p
      .getByRole("dialog", { name: "导航" })
      .getByRole("button", { name: "文件夹操作：文献库", exact: true })
      .click();
    await p.getByRole("menuitem", { name: "标签词表", exact: true }).click();
    await p.getByRole("button", { name: "Spectroscopy", exact: true }).click();
    await p
      .getByRole("heading", { name: "Spectroscopy", exact: true })
      .waitFor();
    await p.screenshot({
      path: "/tmp/sciretriever-archive-implementation-yzz1ycub/tags-desktop.png",
    });
    await p.setViewportSize({ width: 390, height: 844 });
    await p.screenshot({
      path: "/tmp/sciretriever-archive-implementation-yzz1ycub/tags-mobile.png",
    });
    expect(
      await p.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);

it("shows all states and styled ranked tags on a cold library entry", async () => {
  const w = await unparsedWorkspace();
  try {
    const p = w.page;
    // No archive, vocabulary or reader route has been loaded in this browser.
    await expect.poll(() => p.locator(".paper-row").count()).toBe(2);
    await p
      .locator(".paper-row")
      .getByText("Unparsed source", { exact: true })
      .waitFor();
    // “有 PDF” no longer carries “待建档” (page specs “界面用词”); the status
    // badge itself shows the page styles arrived on a cold entry.
    const status = p.locator(".paper-status", { hasText: "有 PDF" }).first();
    expect(await status.innerText()).toBe("有 PDF");
    // An unstyled span would be “inline”; the badge lays out as flex.
    expect(await status.evaluate((el) => getComputedStyle(el).display)).toMatch(
      /flex$/u,
    );
    // The tags are in the right column, with the current row (page specs
    // “文献行”, “右栏”): ranked, the first one told apart.
    await libraryStatus(p, "有全文");
    await expect.poll(() => p.locator(".paper-row").count()).toBe(1);
    expect(await p.locator(".paper-row .paper-tag").count()).toBe(0);
    const tags = p
      .getByRole("region", { name: "文献预览", exact: true })
      .locator(".bibliography-tags");
    await tags.waitFor();
    expect(await tags.evaluate((el) => getComputedStyle(el).display)).toBe(
      "flex",
    );
    expect(
      await tags.evaluate((el) => parseFloat(getComputedStyle(el).columnGap)),
    ).toBeGreaterThan(0);
    const primary = tags.locator(".paper-tag.primary");
    expect(
      await primary.evaluate((el) => Number(getComputedStyle(el).fontWeight)),
    ).toBeGreaterThanOrEqual(500);
    // Ranked tags are told apart by a tinted fill, not a border.
    expect(
      await primary.evaluate((el) => getComputedStyle(el).backgroundColor),
    ).not.toBe("rgba(0, 0, 0, 0)");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
