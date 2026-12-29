import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";
import { workbenchPdf } from "../../server/src/workbench/synthetic-fixture.js";

/** A workspace with one paper and a finished parse task over it. */
async function archivedPaper() {
  const w = await nextWorkspace({
    setup: async (e) => {
      await e.app.maintenance!.ingestPdf({
        literature_id: missingId,
        bytes: workbenchPdf("10.1000/task-papers"),
      });
    },
  });
  const job = await w.env.app.processingTasks!.submit({
    schema_version: 1,
    idempotency_key: "task-papers-archive",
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
  return { w, job };
}

/**
 * Page specs “任务详情” over the real reads: a parse task's steps with what
 * came of them, its model calls word for word at the end, grouped by step,
 * and the diagnostics only by copying.
 */
it("tells a parse task's paper by its steps, opens its model record by step, and copies diagnostics", async () => {
  const { w, job } = await archivedPaper();
  try {
    const p = w.page;
    // Two more proofread pages, as the DSH traces record them.
    for (const page of [1, 2]) {
      const id = `task-papers-${page}`;
      await w.env.app.database.review("session-start", {
        session_id: id,
        role: "proofreading",
        provider: "fixture",
        model: "fixture",
        context: { actor: "local:web", job_id: job.job_id },
        subject: { kind: "proofread", page, literature_id: missingId },
        started_at: new Date(Date.now() - 60_000 + page * 1000).toISOString(),
      });
      await w.env.app.database.review("session-finish", {
        session_id: id,
        status: "completed",
        finished_at: new Date(Date.now() - 50_000 + page * 1000).toISOString(),
        calls: 1,
        input_tokens: 1000,
        output_tokens: 200,
      });
    }
    await p.goto(`${w.origin}/?view=task&task=${job.job_id}`);
    const table = p.locator(".step-table");
    await table.waitFor({ timeout: 20_000 });
    const names = await table.getByRole("rowheader").allTextContents();
    expect(names).toEqual(
      expect.arrayContaining([
        "解析",
        "整理",
        "校对",
        "书目",
        "参考文献",
        "标签",
      ]),
    );
    expect(await table.innerText()).toMatch(/解析\s+1 页/u);
    await p.getByRole("button", { name: "打开阅读", exact: true }).waitFor();
    // No calls, codes or ids on the page until the record is opened.
    const page = p.locator(".task-panel");
    const text = await page.innerText();
    for (const gone of ["次调用", "build-archive", job.job_id])
      expect(text).not.toContain(gone);

    await p.getByRole("button", { name: "模型原始记录" }).click();
    const record = p.locator(".model-record");
    const proofread = record
      .getByRole("button")
      .filter({ hasText: "校对 · 第" });
    await proofread.first().waitFor();
    expect(await proofread.count()).toBe(3);
    const first = record
      .getByRole("button", { expanded: false })
      .filter({ hasText: "整理" });
    await first.click();
    const said = record.getByRole("list", { name: "会话记录", exact: true });
    await said.waitFor();
    // Prompts and a tool's arguments are each one line until opened.
    expect(await said.locator("details[open]").count()).toBe(0);
    expect(
      await said.locator('[data-role="user"] summary').first().innerText(),
    ).toMatch(/^输入\s[\s\S]*· [\d,]+ 字$/u);

    await p.context().grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: w.origin,
    });
    await page.getByRole("button", { name: "更多", exact: true }).click();
    await p
      .getByRole("menuitem", { name: "复制诊断信息", exact: true })
      .click();
    await p.getByText("已复制诊断信息", { exact: true }).waitFor();
    const copied = JSON.parse(
      await p.evaluate(() => navigator.clipboard.readText()),
    );
    expect(copied.task_id).toBe(job.job_id);
    expect(copied).toHaveProperty("policy");
    expect(copied).toHaveProperty("budget");
    expect(Array.isArray(copied.results)).toBe(true);
    expect(Array.isArray(copied.events)).toBe(true);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90_000);
