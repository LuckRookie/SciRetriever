import { expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";
import { workbenchPdf } from "../../server/src/workbench/synthetic-fixture.js";

/**
 * Page specs “解析全文与加工任务的逐篇结果” and “Agent 会话” (Owner
 * 2026-12-12): a paper per row with its steps' times, one “Agent 过程”
 * link instead of a button per model call, the task's usage in one line,
 * diagnostics only by copying, and the session page narrowed to the paper
 * with its calls grouped by step.
 */
it("lists a parse task's paper with its step times, links its Agent sessions narrowed and grouped by step, and copies diagnostics", async () => {
  const w = await nextWorkspace({
    setup: async (e) => {
      await e.app.maintenance!.ingestPdf({
        literature_id: missingId,
        bytes: workbenchPdf("10.1000/task-papers"),
      });
    },
  });
  try {
    const p = w.page;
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
    // Model calls of this task for this paper: three proofread pages and
    // the bibliography, as the DSH traces record them.
    const sessions = [
      { kind: "proofread", page: 0 },
      { kind: "proofread", page: 1 },
      { kind: "proofread", page: 2 },
      { kind: "archive-metadata" },
    ];
    for (const [index, subject] of sessions.entries()) {
      const id = `task-papers-${index}`;
      await w.env.app.database.review("session-start", {
        session_id: id,
        role: subject.kind === "proofread" ? "proofreading" : "analysis",
        provider: "fixture",
        model: "fixture",
        context: { actor: "local:web", job_id: job.job_id },
        subject: { ...subject, literature_id: missingId },
        started_at: new Date(Date.now() - 60_000 + index * 1000).toISOString(),
      });
      await w.env.app.database.review("session-finish", {
        session_id: id,
        status: "completed",
        finished_at: new Date(Date.now() - 50_000 + index * 1000).toISOString(),
        calls: 1,
        input_tokens: 1000,
        output_tokens: 200,
      });
    }
    await p.setViewportSize({ width: 1440, height: 1000 });
    await p.goto(`${w.origin}/?view=task&task=${job.job_id}`);
    const panel = p.getByRole("region", { name: "任务详情" });
    const papers = panel.getByRole("region", { name: "逐篇结果" });
    await papers.waitFor({ timeout: 20_000 });
    // The task's usage: one line, no call count.
    await expect
      .poll(() => panel.locator(".task-usage").innerText(), {
        timeout: 20_000,
      })
      .toMatch(/^模型用量 输入 [\d,]+ · 输出 [\d,]+ token$/u);
    // One paper is shown opened: each step by name, no calls or tokens.
    const row = papers.getByRole("listitem");
    expect(await row.count()).toBe(1);
    expect(await row.getByRole("button", { expanded: true }).count()).toBe(1);
    const steps = row.getByLabel("各步用时");
    const line = await steps.innerText();
    for (const name of [
      "解析",
      "整理",
      "校订",
      "全文发布",
      "书目",
      "引用关系",
      "文献标签",
    ])
      expect(line).toContain(name);
    expect(await row.innerText()).toMatch(/完成|复用已有结果/u);
    await row.getByRole("button", { name: "打开阅读", exact: true }).waitFor();
    const text = await panel.innerText();
    for (const gone of [
      "次调用",
      "查看 Agent 过程",
      "技术活动记录",
      "技术详情",
      "Agent 会话",
    ])
      expect(text).not.toContain(gone);
    // Folded and opened again by its title.
    await row.getByRole("button", { expanded: true }).click();
    expect(await steps.count()).toBe(0);
    await row.getByRole("button", { expanded: false }).click();
    await steps.waitFor();
    const shots = await mkdtemp(join(tmpdir(), "sciretriever-task-papers-"));
    await p.screenshot({ path: join(shots, "task-detail.png") });
    // Diagnostics: copied, never shown.
    await p.context().grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: w.origin,
    });
    await panel.getByRole("button", { name: "更多", exact: true }).click();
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
    // “Agent 过程”: the session page narrowed to this task's paper.
    await row.getByRole("button", { name: "Agent 过程", exact: true }).click();
    await expect
      .poll(() => new URL(p.url()).searchParams.get("view"))
      .toBe("agent");
    const address = new URL(p.url()).searchParams;
    expect(address.get("agentTask")).toBe(job.job_id);
    expect(address.get("agentLiterature")).toBe(missingId);
    const filter = p.locator(".agent-filter");
    await filter
      .getByRole("button", { name: "清除筛选", exact: true })
      .waitFor();
    await expect.poll(() => filter.innerText()).toMatch(/^解析全文 · /u);
    const list = p.locator(".agent-session-list");
    const proofread = list.getByRole("region", { name: "校订", exact: true });
    await proofread.waitFor();
    // The run's own calls (one each for 整理, 校订 and 书目) and the three
    // pages above: a step with several calls folds under its name and count.
    const toggle = proofread.getByRole("button", { expanded: false });
    expect(await toggle.innerText()).toMatch(/^校订\s*4 次$/u);
    await toggle.click();
    const pages = await proofread
      .locator(".ui-master-item-open")
      .allInnerTexts();
    expect(pages).toHaveLength(4);
    expect(pages.slice(-3)).toEqual(["第 1 页", "第 2 页", "第 3 页"]);
    await list
      .getByRole("region", { name: "书目", exact: true })
      .getByText("2 次", { exact: true })
      .waitFor();
    // A step called once is one item named by the step.
    await list
      .locator(".ui-master-item-open")
      .filter({ hasText: /^整理$/u })
      .waitFor();
    expect(await list.innerText()).not.toContain("Agent 处理");
    await p.screenshot({ path: join(shots, "agent-sessions-narrowed.png") });
    console.info(`Task paper screenshots: ${shots}`);
    await filter.getByRole("button", { name: "清除筛选", exact: true }).click();
    await expect
      .poll(() => new URL(p.url()).searchParams.get("agentTask"))
      .toBe(null);
    expect(new URL(p.url()).searchParams.get("agentLiterature")).toBe(null);
    expect(await p.locator(".agent-filter").count()).toBe(0);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 90_000);
