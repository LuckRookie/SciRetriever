import { expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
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
 * Page specs “解析全文与加工任务的逐篇结果” and “Agent 会话” (Owner
 * 2026-12-12): a paper per row with its steps' times, one “Agent 过程”
 * link instead of a button per model call, the task's usage in one line,
 * diagnostics only by copying, and the session page narrowed to the paper
 * with its calls grouped by step.
 */
it("lists a parse task's paper with its step times, links its Agent sessions narrowed and grouped by step, and copies diagnostics", async () => {
  const { w, job } = await archivedPaper();
  try {
    const p = w.page;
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

const ago = (seconds: number) =>
  new Date(Date.now() - seconds * 1000).toISOString();
type Json = Record<string, unknown>;
/** The id of running paper n: a literature id of its own, not in the library. */
const runningId = (n: number) =>
  `00000000-0000-0000-0000-${String(5200 + n).padStart(12, "0")}`;
const RUNNING_ID = /^00000000-0000-0000-0000-0000000052\d\d$/u;
const ORDER = ["parse", "arrange", "proofread"] as const;
const SPENT = { parse: 29_000, arrange: 57_000, proofread: 0 };
/**
 * One paper of a parse task in progress, shaped as task-run reads it: parsed
 * in 29 s, arranged in 57 s with two calls, and `current` running for 38 s;
 * a proofread over `pages` pages has accepted `accepted` of them.
 */
function runningPaper(
  job: string,
  n: number,
  current: "arrange" | "proofread",
  pages = { required: 18, accepted: 4 },
): Json {
  const literature = runningId(n),
    asset = `asset-${n}`;
  const at = ORDER.indexOf(current);
  return {
    target_id: `target-${n}`,
    status: "analysis",
    operation: "build-archive",
    processor: null,
    literatures: [{ literature_id: literature, title: `进行中的文献 ${n}` }],
    literature_count: 1,
    synthesis: false,
    sessions: [],
    result: null,
    failure: null,
    skipped_because: null,
    steps: ORDER.slice(0, at + 1).map((step, i) => ({
      job_id: job,
      literature_id: literature,
      asset_id: asset,
      step,
      status: i < at ? "done" : "running",
      reason: null,
      calls: step === "arrange" && i < at ? 2 : 0,
      input_tokens: step === "arrange" && i < at ? 12_000 : 0,
      output_tokens: step === "arrange" && i < at ? 3_000 : 0,
      elapsed_ms: i < at ? SPENT[step] : 0,
      updated_at: i < at ? ago(200) : ago(38),
      usage_complete: true,
    })),
    archive: {
      schema_version: 2,
      literature_id: literature,
      steps:
        current === "proofread"
          ? [
              {
                asset_id: asset,
                step: "proofread",
                status: "running",
                // As the step's latest archive-progress event reports them.
                pages: {
                  ...pages,
                  failed: 0,
                  reused: 0,
                  pending: pages.required - pages.accepted,
                },
              },
            ]
          : [],
    },
  };
}

/** The same paper as task-run's first page names it among the whole task's targets at work. */
function activeOf(paper: Json): Json {
  const steps = paper.steps as Json[],
    running = steps.find((s) => s.status === "running")!;
  const archive = ((paper.archive as Json).steps as Json[])[0];
  return {
    target_id: paper.target_id,
    literature_id: running.literature_id,
    title: (paper.literatures as Json[])[0]!.title,
    step: running.step,
    started_at: running.updated_at,
    pages: archive?.pages ?? null,
  };
}
/** The paper once its task has ended: every step done, the row complete. */
function finishedPaper(paper: Json): Json {
  return {
    ...paper,
    status: "completed",
    steps: (paper.steps as Json[]).map((s) => ({
      ...s,
      status: "done",
      elapsed_ms: Number(s.elapsed_ms) || 41_000,
    })),
  };
}

/**
 * Page specs “解析全文与加工任务的逐篇结果 · 进行中” (Owner 2026-12-15: “完全
 * 看不到过程啊，到底进行到哪里了？”): a running task's summary says the step
 * it is on, page by page or by the seconds the step has run, with the run's
 * steps in a line; many papers name those at work; the usage line goes on
 * while it runs; each paper's row says its step and its time moves.
 */
it("says which step a running parse task is on, for one paper and for many, with its usage so far and what can be read already", async () => {
  const { w, job } = await archivedPaper();
  const id = job.job_id;
  let papers: Json[] = [],
    active: Json = { count: 0, items: [] },
    status = "running";
  // Each running paper's default text level, as the library reads it.
  let levels: Record<string, string | null> = {};
  const reads: string[] = [];
  try {
    const p = w.page;
    // The running papers read as the archived one, with their own id and level.
    await p.route(
      (url) => url.pathname === "/api/v1/query/read",
      async (r) => {
        const body = r.request().postDataJSON() as { request: Json };
        const asked = String(body.request.literature_id);
        if (!RUNNING_ID.test(asked)) return r.continue();
        reads.push(asked);
        const response = await r.fetch({
          postData: JSON.stringify({
            ...body,
            request: { literature_id: missingId },
          }),
        });
        const value = (await response.json()) as { detail: Json };
        const detail = value.detail;
        value.detail = {
          ...detail,
          literature: {
            ...(detail.literature as Json),
            literature_id: asked,
          },
          text_level: levels[asked] ?? null,
          // A draft says what is known about it (technical 06 2.1.7).
          draft_facts:
            levels[asked] === "draft"
              ? {
                  differs_segments: 0,
                  differences: 0,
                  image_only_pages: 0,
                  citing_results: 0,
                  unfound_citations: 0,
                }
              : null,
        };
        await r.fulfill({ response, json: value });
      },
    );
    // The finished task read as one still running, with `papers` as its run.
    await p.route(
      (url) => url.pathname === `/api/tasks/${id}`,
      async (r) => {
        const response = await r.fetch();
        const value = (await response.json()) as { task: Json };
        const task = value.task,
          target = (task.targets as Json[])[0]!;
        task.job = { ...(task.job as Json), status };
        if (status === "running") delete (task.job as Json).finished_at;
        delete task.progress;
        task.targets = papers.map((paper) => ({
          ...target,
          target_id: paper.target_id,
          stage: paper.status === "completed" ? "completed" : "analysis",
        }));
        await r.fulfill({ response, json: value });
      },
    );
    await p.route(
      (url) => url.pathname === "/api/v1/query/task-run",
      async (r) => {
        const response = await r.fetch();
        const value = (await response.json()) as { result: Json };
        value.result.job = { ...(value.result.job as Json), status };
        value.result.active = active;
        value.result.usage = {
          calls: 3,
          input_tokens: 12_000,
          output_tokens: 3_000,
        };
        value.result.items = papers;
        value.result.next_offset = null;
        await r.fulfill({ response, json: value });
      },
    );
    await p.setViewportSize({ width: 2000, height: 1100 });
    const panel = p.getByRole("region", { name: "任务详情" });
    const summary = panel.getByRole("region", { name: "本次任务" });
    const headline = summary.locator(".task-summary-headline");
    const shots = await mkdtemp(join(tmpdir(), "sciretriever-task-progress-"));
    const open = async () => {
      await p.goto(`${w.origin}/?view=task&task=${id}`);
      await panel.getByRole("region", { name: "逐篇结果" }).waitFor({
        timeout: 20_000,
      });
    };

    // One paper on page 5 of 18: the page, a bar by pages, the steps so far.
    papers = [runningPaper(id, 1, "proofread")];
    await open();
    await expect
      .poll(() => headline.innerText(), { timeout: 20_000 })
      .toBe("正在校订 · 第 5 / 18 页");
    const bar = summary.locator(".task-summary-progress");
    expect(await bar.getAttribute("data-indeterminate")).toBe(null);
    expect(
      parseFloat(
        await bar.locator("i").evaluate((i) => (i as HTMLElement).style.width),
      ),
    ).toBeCloseTo((4 / 18) * 100, 2);
    const steps = summary.getByLabel("各步", { exact: true });
    expect(await steps.innerText()).toBe(
      "解析 › 整理 57 秒 › 校订（18 页） › 全文发布 › 书目 › 引用关系 › 文献标签",
    );
    expect(
      await steps
        .locator('[data-status="live"]')
        .evaluate((e) => getComputedStyle(e).fontWeight),
    ).toBe("600");
    expect(await steps.locator('[data-status="pending"]').count()).toBe(4);
    // The usage recorded so far, said to be still going.
    await expect
      .poll(() => panel.locator(".task-usage").innerText())
      .toBe("模型用量 输入 12,000 · 输出 3,000 token（进行中）");
    // The paper's row: its step, not an internal stage, and a moving time.
    const row = panel
      .getByRole("region", { name: "逐篇结果" })
      .getByRole("listitem");
    const outcome = row.locator(".task-paper-outcome"),
      time = row.locator(".task-paper-time");
    expect(await outcome.innerText()).toBe("正在校订 · 第 5 / 18 页");
    const before = await time.innerText();
    await expect.poll(() => time.innerText()).not.toBe(before);
    const text = await panel.innerText();
    for (const gone of ["正在处理", "分析材料", "未记录"])
      expect(text).not.toContain(gone);
    await p.screenshot({ path: join(shots, "one-paper-proofread.png") });
    // No full text yet: nothing to read early. Once the draft is there the
    // block says so with a way in, and so does the row; then the proofread
    // text, after which the paper is not read again (page specs “进行中”).
    const readable = summary.locator(".task-summary-readable"),
      paper = runningId(1);
    expect(await readable.count()).toBe(0);
    levels = { [paper]: "draft" };
    await expect
      .poll(() => readable.innerText(), { timeout: 20_000 })
      .toMatch(/^可以先读：未校对的全文\s*打开阅读$/u);
    expect(
      await readable.getByRole("button", { name: "打开阅读" }).count(),
    ).toBe(1);
    await expect
      .poll(() => outcome.innerText(), { timeout: 20_000 })
      .toBe("正在校订 · 第 5 / 18 页 · 可以先读：未校对的全文");
    levels = { [paper]: "proofread" };
    await expect
      .poll(() => readable.innerText(), { timeout: 20_000 })
      .toMatch(/^可以先读：已校对的全文\s*打开阅读$/u);
    await expect
      .poll(() => outcome.innerText(), { timeout: 20_000 })
      .toBe("正在校订 · 第 5 / 18 页 · 可以先读：已校对的全文");
    await p.screenshot({ path: join(shots, "one-paper-readable.png") });
    const settled = reads.length;
    levels = { [paper]: "draft" };
    await p.waitForTimeout(7_000);
    expect(reads.length).toBe(settled);
    expect(await outcome.innerText()).toContain("可以先读：已校对的全文");
    // Watched until it ends, without reloading: the paper opens by itself,
    // and what it ended with replaces the early read.
    expect(await row.getByRole("button", { expanded: false }).count()).toBe(1);
    papers = [finishedPaper(papers[0]!)];
    status = "completed";
    await row
      .getByRole("button", { expanded: true })
      .waitFor({ timeout: 20_000 });
    await row.getByLabel("各步用时").waitFor();
    expect(await outcome.innerText()).not.toContain("可以先读");
    expect(await readable.count()).toBe(0);
    status = "running";

    // One paper arranging: the seconds the step has run, moving; no count.
    papers = [runningPaper(id, 1, "arrange")];
    await open();
    await expect
      .poll(() => headline.innerText(), { timeout: 20_000 })
      .toMatch(/^正在整理 · 已 (3[89]|4\d) 秒$/u);
    const first = await headline.innerText();
    await expect.poll(() => headline.innerText()).not.toBe(first);
    expect(await bar.getAttribute("data-indeterminate")).toBe("");
    expect(await steps.innerText()).toBe(
      "解析 › 整理 › 校订 › 全文发布 › 书目 › 引用关系 › 文献标签",
    );
    await p.screenshot({ path: join(shots, "one-paper-arrange.png") });

    // Five papers, one done and four at work: three named, the rest counted,
    // from the whole task's count rather than the rows loaded.
    papers = [
      runningPaper(id, 1, "proofread"),
      runningPaper(id, 2, "arrange"),
      runningPaper(id, 3, "proofread", { required: 9, accepted: 2 }),
      runningPaper(id, 4, "arrange"),
      {
        ...runningPaper(id, 5, "arrange"),
        steps: [],
        archive: null,
        status: "completed",
      },
    ];
    active = { count: 4, items: papers.slice(0, 3).map(activeOf) };
    // Each paper at work says what can be read on its row; one not at work
    // in this run says nothing, whatever text it has.
    levels = Object.fromEntries(
      ["draft", "proofread", null, "draft", "proofread"].map((level, i) => [
        runningId(i + 1),
        level,
      ]),
    );
    await open();
    await expect
      .poll(() => headline.innerText(), { timeout: 20_000 })
      .toBe("已处理 1 / 5 篇");
    const outcomes = panel
      .getByRole("region", { name: "逐篇结果" })
      .locator(".task-paper-outcome");
    await expect
      .poll(() => outcomes.allInnerTexts(), { timeout: 20_000 })
      .toEqual([
        "正在校订 · 第 5 / 18 页 · 可以先读：未校对的全文",
        expect.stringMatching(/^正在整理 · 已 .+ · 可以先读：已校对的全文$/u),
        "正在校订 · 第 3 / 9 页",
        expect.stringMatching(/^正在整理 · 已 .+ · 可以先读：未校对的全文$/u),
        "完成",
      ]);
    await expect
      .poll(() => summary.locator(".task-summary-doing").innerText())
      .toBe(
        "正在：《进行中的文献 1》 校订 5 / 18 页 · 《进行中的文献 2》 整理 · 《进行中的文献 3》 校订 3 / 9 页 · 等 1 篇",
      );
    expect(await summary.getByLabel("各步", { exact: true }).count()).toBe(0);
    await p.screenshot({ path: join(shots, "many-papers.png") });

    // Nothing at work among the rows loaded, paper 51 at work further on.
    papers = [
      finishedPaper(runningPaper(id, 1, "arrange")),
      finishedPaper(runningPaper(id, 2, "arrange")),
      { ...runningPaper(id, 3, "arrange"), steps: [], status: "queued" },
    ];
    active = { count: 1, items: [activeOf(runningPaper(id, 51, "proofread"))] };
    await open();
    await expect
      .poll(() => summary.locator(".task-summary-doing").innerText(), {
        timeout: 20_000,
      })
      .toBe("正在：《进行中的文献 51》 校订 5 / 18 页");

    // The second lane translating and aligning together (batch review
    // 2026-12-15 M09): both steps named, in the task's line and on the row.
    const parallel = runningPaper(id, 1, "arrange"),
      parsed = (parallel.steps as Json[])[0]!;
    parallel.steps = [
      parsed,
      ...(["translate", "align"] as const).map((name, i) => ({
        ...parsed,
        step: name,
        status: "running",
        elapsed_ms: 0,
        updated_at: ago(20 - 10 * i),
        intervals: [{ started_at: ago(20 - 10 * i), ended_at: null }],
      })),
    ];
    papers = [parallel, finishedPaper(runningPaper(id, 2, "arrange"))];
    active = {
      count: 1,
      items: [
        {
          ...activeOf(parallel),
          steps: [
            { step: "translate", pages: null },
            { step: "align", pages: null },
          ],
        },
      ],
    };
    await open();
    await expect
      .poll(() => summary.locator(".task-summary-doing").innerText(), {
        timeout: 20_000,
      })
      .toBe("正在：《进行中的文献 1》 翻译、对应译文");
    await expect
      .poll(() => outcomes.first().innerText())
      .toBe("正在翻译 · 正在对应译文 · 可以先读：未校对的全文");
    await p.screenshot({ path: join(shots, "two-steps-together.png") });
    console.info(`Task progress screenshots: ${shots}`);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 150_000);

/**
 * 2-B5, 2-B6, 2-B7: a failed paper's row says where it failed and, with no
 * reason kept, “原因未记录” and a number found in the diagnostics, once;
 * its title sets sub- and superscripts as the library does; “查看解析待补”
 * shows only when the paper has an issue there and opens 解析待补 narrowed
 * to it, where an unfinished tags step “影响整理完成” (2-B3) and the group's
 * diagnostics sit in its “更多” menu (2-B30).
 */
it("words a failed paper once with its stage, sets its title's subscripts, and links 解析待补 narrowed to it only when it has an issue there", async () => {
  const { w, job } = await archivedPaper();
  const id = job.job_id,
    target = "target-failed-1234abcd";
  let issues = 0;
  try {
    const p = w.page;
    await p.route(
      (url) => url.pathname === `/api/tasks/${id}`,
      async (r) => {
        const response = await r.fetch();
        const value = (await response.json()) as { task: Json };
        const task = value.task,
          first = (task.targets as Json[])[0]!;
        task.job = { ...(task.job as Json), status: "failed" };
        task.targets = [{ ...first, target_id: target, stage: "failed" }];
        task.failures = [
          {
            target_id: target,
            attempt_id: "attempt-0000-5678efgh",
            failure: { code: "processing-failed" },
          },
        ];
        await r.fulfill({ response, json: value });
      },
    );
    await p.route(
      (url) => url.pathname === "/api/v1/query/task-run",
      async (r) => {
        const response = await r.fetch();
        const value = (await response.json()) as { result: Json };
        value.result.job = { ...(value.result.job as Json), status: "failed" };
        value.result.items = [
          {
            target_id: target,
            status: "failed",
            operation: "build-archive",
            processor: null,
            literatures: [
              {
                literature_id: missingId,
                title: "Li<sub>6</sub>PS<sub>5</sub>Cl cathodes",
              },
            ],
            literature_count: 1,
            synthesis: false,
            sessions: [],
            result: null,
            failure: "processing-failed",
            skipped_because: null,
            steps: [],
          },
        ];
        value.result.next_offset = null;
        await r.fulfill({ response, json: value });
      },
    );
    // 解析待补 for this paper: `issues` of them, one tags step left unfinished.
    await p.route(
      (url) => url.pathname === "/api/v1/query/archive",
      async (r) => {
        const body = r.request().postDataJSON() as { request: Json };
        const asked = body.request.request as Json | undefined;
        if (body.request.operation !== "issues" || !asked?.literature_id)
          return r.continue();
        expect(asked.literature_id).toBe(missingId);
        const response = await r.fetch();
        const value = (await response.json()) as { result: Json };
        value.result = {
          items: Array.from({ length: issues }, () => ({
            issue_id: "issue-task-papers",
            literature_id: missingId,
            asset_id: "asset-task-papers",
            part: "main",
            step: "tags",
            reason: "tags-failed",
            affects_readiness: true,
            skipped_steps: [],
          })),
          groups: issues ? [{ reason: "tags-failed", count: issues }] : [],
          total_count: issues,
          next_offset: null,
        };
        await r.fulfill({ response, json: value });
      },
    );
    await p.setViewportSize({ width: 1440, height: 1000 });
    const panel = p.getByRole("region", { name: "任务详情" });
    const open = async () => {
      await p.goto(`${w.origin}/?view=task&task=${id}`);
      await panel
        .getByRole("region", { name: "逐篇结果" })
        .waitFor({ timeout: 20_000 });
    };
    // The paper's issues are asked for once its detail is read.
    const asked = p.waitForResponse((r) => {
      if (new URL(r.url()).pathname !== "/api/v1/query/archive") return false;
      const { request } = r.request().postDataJSON() as { request: Json };
      return (
        request.operation === "issues" &&
        (request.request as Json | undefined)?.literature_id === missingId
      );
    });
    await open();
    await asked;
    const row = panel.locator(".task-run-row");
    // The stage, then the reason; none was kept, so its number instead.
    await expect
      .poll(() => row.locator(".task-paper-outcome").innerText())
      .toBe("解析全文 · 原因未记录（诊断编号 1234abcd）");
    expect(await row.locator(".task-run-title sub").count()).toBe(2);
    expect(await row.innerText()).not.toContain("<sub>");
    const text = await panel.innerText();
    expect(text).not.toContain("服务日志");
    expect(text.match(/原因未记录/gu)).toHaveLength(1);
    expect(
      await panel.getByRole("button", { name: /^失败 \d+ 项$/u }).count(),
    ).toBe(0);
    // No issue for it in 解析待补: no link.
    expect(
      await panel.getByRole("button", { name: "查看解析待补" }).count(),
    ).toBe(0);
    // With one, the summary's link opens 解析待补 narrowed to this paper.
    issues = 1;
    await open();
    await panel
      .getByRole("button", { name: "查看解析待补", exact: true })
      .click();
    await expect
      .poll(() => new URL(p.url()).searchParams.get("focusLiterature"))
      .toBe(missingId);
    expect(new URL(p.url()).searchParams.get("view")).toBe("archive");
    const focus = p.locator(".archive-focus");
    await expect
      .poll(() => focus.innerText())
      .toMatch(/^仅《.+》\s*显示全部$/u);
    const group = p.locator(".archive-group").first();
    expect(await group.locator(".ui-description").innerText()).toBe(
      "影响整理完成",
    );
    expect(await group.getByText("复制诊断信息").count()).toBe(0);
    await group.getByRole("button", { name: "更多", exact: true }).click();
    await p
      .getByRole("menuitem", { name: "复制诊断信息", exact: true })
      .waitFor();
    await p.keyboard.press("Escape");
    // 显示全部: the whole list again.
    await focus.getByRole("button", { name: "显示全部", exact: true }).click();
    await expect
      .poll(() => new URL(p.url()).searchParams.get("focusLiterature"))
      .toBe(null);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120_000);
