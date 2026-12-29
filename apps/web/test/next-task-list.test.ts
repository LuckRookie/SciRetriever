import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import {
  ago,
  paper,
  serveTasks,
  task,
  uuid,
  type TaskScene,
} from "./task-page-fixture.js";
import { PDF, RUNNING, taskScene } from "./task-page-scenes.js";

/** Page specs “任务”: what needs a person, what runs, what was done. */
it("tells the list in its sections, folds what waits its turn, and finds by the service", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    const scene: TaskScene = taskScene(true, []);
    const { asked, sent } = await serveTasks(page, scene);
    await page.goto(`${w.origin}/?view=task`);
    const row = (n: number) => page.locator(`[data-outcome="${uuid(n)}"]`);
    await row(PDF).waitFor();
    const heads = () =>
      page.locator(".task-section-head > h2").allTextContents();
    expect(await heads()).toEqual(["需处理", "进行中", "已结束", "整理未完成"]);
    expect(await page.locator(".ui-page-count").textContent()).toBe(
      "5 个进行中 · 3 项需处理",
    );

    // The page says itself what runs: no small label over it, nor on a
    // task's page; elsewhere it has the number beside 任务.
    const chip = page.locator(".progress-chip"),
      beside = page.locator(".navigation-task");
    await expect.poll(() => beside.textContent()).toContain("进行中");
    expect(await page.locator(".progress-area").count()).toBe(0);
    await row(PDF).getByRole("link").click();
    await page.locator(".task-head").waitFor();
    expect(await chip.count()).toBe(0);
    await page.goto(`${w.origin}/?view=tags`);
    await page.locator(".progress-fold").click();
    const number = /(\d+) 进行中/u.exec((await beside.textContent())!)![1];
    expect(await chip.textContent()).toBe(`进行中 ${number}`);
    await page.goto(`${w.origin}/?view=task`);
    await row(PDF).waitFor();

    // The key's own service, and what a search found.
    const attention = page.getByRole("region", { name: "需处理" });
    await attention.getByText("模型服务“deepseek”拒绝了密钥").waitFor();
    // The result in words and numbers; no “已完成” anywhere.
    const past = page.getByRole("region", { name: "已结束" });
    expect(await row(PDF).locator(".ui-outcome-result").textContent()).toBe(
      "已获取 5 篇 · 没找到 PDF 1 篇",
    );
    expect(await past.textContent()).not.toContain("已完成");
    expect(await row(PDF).locator(".ui-outcome-by").textContent()).toBe(
      "Antigravity",
    );

    // Those that wait their turn are one line until opened.
    expect(await row(10).count()).toBe(0);
    await page
      .locator(".task-queue")
      .getByRole("button", { name: "展开" })
      .click();
    await row(16).waitFor();

    // Four searches in a row by the same Agent are one line, opened in place.
    const merged = past.locator(".ui-outcome", { hasText: "等 4 次" });
    expect(await merged.locator(".ui-outcome-result").textContent()).toBe(
      "文献池新增 532 篇",
    );
    await merged.getByRole("button", { name: /^展开/u }).click();
    await past.getByText("regioselective SNAr of polyhalogenated").waitFor();
    expect(
      await past.getByRole("button", { name: /^查看：主题发现/u }).count(),
    ).toBeGreaterThan(0);

    // Stopping asks first; the reply is the service's.
    await row(RUNNING).getByRole("button", { name: /^停止/u }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "停止", exact: true })
      .click();
    await expect
      .poll(() => sent.map(({ path }) => path))
      .toEqual([`/api/tasks/${uuid(RUNNING)}/cancel`]);

    // The filter and the search are the service's, and in the address.
    await past.getByRole("button", { name: /^全部/u }).click();
    const option = (name: string) =>
      page.locator('[role^="menuitem"]').filter({ hasText: name });
    await option("种类").click();
    await option("补全摘要").click();
    await expect.poll(() => past.locator(".ui-outcome").count()).toBe(1);
    expect(new URL(page.url()).searchParams.get("taskKind")).toBe(
      "fill-abstracts",
    );
    await page.goBack();
    await page.getByRole("searchbox").fill("diamond");
    await expect
      .poll(() => past.locator(".ui-outcome").allTextContents())
      .toHaveLength(1);
    expect(asked.some((path) => path.includes("q=diamond"))).toBe(true);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60_000);

it("says each cause once with its way out, and leaves out the sections with nothing in them", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    const failed = taskScene(true, []).past![0]!;
    const scene: TaskScene = {
      past: [failed],
      attention: [
        {
          kind: "tasks",
          status: "failed",
          failure: { code: "model-failed", step: "arrange" },
          papers: 10,
          tasks: [failed],
        },
      ],
    };
    const { sent } = await serveTasks(page, scene);
    await page.goto(`${w.origin}/?view=task`);
    const line = page.locator(".task-attention > li");
    await line.waitFor();
    expect(await line.locator("p").textContent()).toContain(
      "整理 · 模型调用失败",
    );
    await line.getByRole("button", { name: "重试 10 篇" }).click();
    await expect
      .poll(() => sent.map(({ path }) => path))
      .toEqual([`/api/tasks/${failed.job_id}/retry`]);
    // Ignored, it needs nobody any more and stays among what has ended.
    await line.getByRole("button", { name: "忽略" }).click();
    await line.waitFor({ state: "detached" });
    expect(sent.at(-1)).toEqual({
      path: "/api/task-attention/ignore",
      body: { job_ids: [failed.job_id] },
    });
    expect(
      await page.locator(".task-section-head > h2").allTextContents(),
    ).toEqual(["已结束"]);
    scene.past = [];
    await page.reload();
    await page.getByText("尚无任务", { exact: true }).waitFor();
    expect(await page.locator(".task-section").count()).toBe(0);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60_000);

it("goes on past a page of a search that found nothing", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    const scene = taskScene(false, []);
    await serveTasks(page, scene);
    await page.route(/\/api\/tasks\?.*q=diamond/u, async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get("cursor")) {
        url.searchParams.delete("cursor");
        return route.fallback({ url: url.href });
      }
      return route.fulfill({
        json: {
          tasks: [],
          batches: [],
          initiators: [],
          next_cursor:
            url.searchParams.get("status_group") === "past" ? "7" : null,
        },
      });
    });
    await page.goto(`${w.origin}/?view=task&taskText=diamond`);
    await page.locator(`[data-outcome="${uuid(21)}"]`).waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60_000);

it("opens “整理未完成” in place, 疑似重复 from “⋯”, and leads the old addresses to the right place", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    await serveTasks(page, {
      ...taskScene(false, []),
      incomplete: 1,
      issues: [
        {
          issue_id: "issue-1",
          literature_id: w.env.parseRequest.literature_id,
          asset_id: uuid(8001),
          step: "tags",
          reason: "tags-failed",
          affects_readiness: false,
          skipped_steps: [],
        },
      ],
    });
    await page.goto(`${w.origin}/?view=task`);
    const section = page.getByRole("region", { name: "整理未完成" });
    await section.getByRole("button", { name: "展开" }).click();
    await section.locator(".archive-issue").waitFor();
    const at = (name: string) => new URL(page.url()).searchParams.get(name);
    expect(at("open")).toBe("incomplete");

    await page
      .locator(".task-page-tools")
      .getByRole("button", { name: "更多", exact: true })
      .click();
    await page.getByRole("menuitem", { name: "疑似重复" }).click();
    await page.getByRole("heading", { level: 1, name: "疑似重复" }).waitFor();
    await page
      .getByRole("button", { name: "任务", exact: true })
      .last()
      .click();
    await page.getByRole("heading", { level: 1, name: "任务" }).waitFor();

    await page.goto(`${w.origin}/?view=archive`);
    await section.locator(".archive-issue").waitFor();
    expect([at("view"), at("open")]).toEqual(["task", "incomplete"]);
    for (const old of ["web", "agent"]) {
      await page.goto(`${w.origin}/?view=${old}`);
      await page.locator(".ui-outcome").first().waitFor();
      expect(at("view")).toBe("task");
    }
    // A link to one paper's Agent opens the task at that paper.
    await page.goto(
      `${w.origin}/?view=agent&agentTask=${uuid(PDF)}&agentLiterature=${uuid(7004)}`,
    );
    await expect.poll(() => at("paper")).toBe("target-4");
    expect(at("task")).toBe(uuid(PDF));
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60_000);

it("comes back from a search inside “等 n 次” to its row, the group still open", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    await serveTasks(page, taskScene(true, []));
    await page.goto(`${w.origin}/?view=task`);
    const merged = page.locator(".ui-outcome", { hasText: "等 4 次" });
    await merged.getByRole("button", { name: /^展开/u }).click();
    const inside = page.locator(".ui-outcome", {
      hasText: "regioselective SNAr of polyhalogenated",
    });
    await inside.getByRole("link").click();
    await page.locator(".task-head").waitFor();
    await page.getByRole("button", { name: "关闭任务详情" }).click();
    await page.locator(".task-panel").waitFor({ state: "detached" });
    await expect
      .poll(() => inside.getByRole("link").evaluate((a) => a.matches(":focus")))
      .toBe(true);
  } finally {
    await w.close();
  }
}, 60_000);

it("says of 16 papers that can be read what one still lacks, the same on the task's page, and no code of the program's", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    const texts = task(70, {
      kind: "full-text",
      status: "failed",
      papers: 16,
      title: "Sixteen papers",
      created_at: ago(3_600_000),
      result: {
        type: "full-text",
        parsed: 16,
        translated: null,
        skipped: 0,
        failed: 0,
        unfinished: { papers: 1, steps: ["metadata"] },
      },
      failure: { code: "agent-remote", step: "metadata" },
    });
    const scene = taskScene(true, []);
    await serveTasks(page, {
      ...scene,
      past: [texts, ...scene.past!],
      details: {
        ...scene.details,
        [texts.job_id]: {
          papers: Array.from({ length: 16 }, (_, n) =>
            paper(
              800 + n,
              `Paper ${n + 1}`,
              n
                ? {}
                : {
                    state: "unsuccessful",
                    cause: "failed",
                    unfinished: ["metadata"],
                  },
            ),
          ),
          processes: {
            "target-800": {
              cause: {
                code: "failed",
                detail: "agent-remote",
                step: "metadata",
                source: null,
                doi: null,
                actions: ["redo"],
              },
            },
          },
        },
      },
    });
    await page.goto(`${w.origin}/?view=task`);
    const attention = page.getByRole("region", { name: "需处理" });
    await attention
      .getByText("解析曾被取消 1 篇 · 当时解析服务没有运行 1 篇")
      .waitFor();
    const result = page.locator(
      `[data-outcome="${texts.job_id}"] .ui-outcome-result`,
    );
    expect(await result.textContent()).toBe("已解析 16 篇 · 1 篇的书目未完成");
    // Unfinished, not failed: none of it in the colour of a failure.
    expect(await result.locator("em").count()).toBe(0);
    expect(await page.locator(".task-page").textContent()).not.toContain(
      "错误码",
    );
    await page
      .locator(`[data-outcome="${texts.job_id}"]`)
      .getByRole("link")
      .click();
    const chosen = page.locator('[data-paper="target-800"]');
    await chosen.click();
    await expect
      .poll(() => chosen.locator("span").last().textContent())
      .toBe("书目未完成");
    await expect
      .poll(() => page.locator(".task-head .ui-outcome-result").textContent())
      .toBe("已解析 16 篇 · 1 篇的书目未完成");
    const cause = page.getByRole("region", { name: "未成功的原因" });
    expect(await cause.locator("h3").textContent()).toBe("书目未完成");
    expect(await cause.locator("p").textContent()).toBe("模型服务返回错误");
    await page.getByRole("button", { name: "重试 1 篇" }).waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60_000);
