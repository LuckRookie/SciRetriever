import { afterAll, beforeAll, expect, it } from "vitest";
import type { TaskPaper } from "@sciretriever/contracts";
import { motionOptions, nextWorkspace } from "./next-workspace-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";
import { runningInBrowser } from "./task-browser-fixture.js";
import {
  ago,
  paper,
  serveTasks,
  task,
  uuid,
  type TaskScene,
} from "./task-page-fixture.js";
import {
  DISCOVERY,
  MANY,
  PDF,
  RUNNING,
  taskScene,
  watchedScene,
} from "./task-page-scenes.js";

/** Page specs “任务详情”: what stays in hand while a task and its list move. */
type Place = (name: string) => string | null;
/**
 * One service for them all, which none of them changes: every task they read
 * is served to the page. Each has a page of its own, signed in as that one.
 */
let shared: Awaited<ReturnType<typeof nextWorkspace>>;
beforeAll(async () => {
  shared = await nextWorkspace();
}, 120_000);
afterAll(() => shared?.close(), 60_000);
async function taskPage(
  scene: TaskScene,
  address: string,
  prepare?: (
    page: Awaited<ReturnType<typeof nextWorkspace>>["page"],
  ) => unknown,
) {
  const { browser, origin } = shared;
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    ...motionOptions(),
    storageState: await shared.page.context().storageState(),
  });
  const page = await context.newPage(),
    errors: string[] = [];
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (error) => errors.push(error.message));
  const served = await serveTasks(page, scene);
  await prepare?.(page);
  await page.goto(`${origin}/?view=task${address}`);
  const at: Place = (name) => new URL(page.url()).searchParams.get(name);
  return {
    page,
    origin,
    errors,
    ...served,
    at,
    chosen: page.locator("[data-paper][aria-current]"),
    close: () => context.close(),
  };
}
const failed = (n: number, count: number) =>
  Array.from({ length: count }, (_, i) =>
    paper(n + i, `Not found ${i + 1}`, {
      state: "unsuccessful",
      cause: "not-found",
    }),
  );
const withPapers = (
  scene: TaskScene,
  papers: readonly TaskPaper[],
): TaskScene => ({
  ...scene,
  details: {
    ...scene.details,
    [uuid(RUNNING)]: { ...scene.details![uuid(RUNNING)]!, papers },
  },
});

it("shows the picture of a paper that is not among those loaded, and keeps it when it leaves them", async () => {
  const scene = watchedScene(missingId),
    own = scene.details![uuid(RUNNING)]!.papers!;
  const live = withPapers(scene, [...failed(500, 60), ...own]);
  const w = await taskPage(live, "", runningInBrowser);
  try {
    await w.page
      .locator(`[data-outcome="${uuid(RUNNING)}"]`)
      .getByRole("button", { name: /^观看 Agent/u })
      .click();
    await expect.poll(() => w.at("paper")).toBe("target-2");
    await w.page.locator(".browser-live").waitFor();
    // It has its row, though its place is further on.
    await expect
      .poll(() => w.chosen.getAttribute("data-paper"))
      .toBe("target-2");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60_000);

it("keeps the picture when the paper moves off the first page", async () => {
  const scene = watchedScene(missingId),
    own = scene.details![uuid(RUNNING)]!.papers!;
  const live = withPapers(scene, own);
  const w = await taskPage(
    live,
    `&task=${uuid(RUNNING)}&paper=target-2`,
    runningInBrowser,
  );
  try {
    await w.page.locator(".browser-live").waitFor();
    Object.assign(live, withPapers(scene, [...failed(500, 60), ...own]));
    await w.page
      .locator('[data-paper="target-500"]')
      .waitFor({ timeout: 20_000 });
    expect(await w.page.locator(".browser-live").count()).toBe(1);
  } finally {
    await w.close();
  }
}, 60_000);

it("keeps the page and its filter when no paper is without success any more", async () => {
  const scene = taskScene(true, []);
  const three = failed(500, 3);
  const live = withPapers(scene, [...three, paper(510, "Got one")]);
  const w = await taskPage(live, `&task=${uuid(RUNNING)}&papers=unsuccessful`);
  try {
    await w.page.locator('[data-paper="target-500"]').click();
    // Four papers: the filter is on, so it can be taken off.
    const filter = w.page.getByRole("checkbox", { name: /^只看未成功的/u });
    expect(await filter.isChecked()).toBe(true);
    // 重试: all wait again.
    Object.assign(
      live,
      withPapers(scene, [
        ...three.map((one) => ({
          ...one,
          state: "queued" as const,
          cause: null,
        })),
        paper(510, "Got one"),
      ]),
    );
    await expect
      .poll(() => w.page.getByText("只看未成功的 0 篇").count(), {
        timeout: 20_000,
      })
      .toBe(1);
    expect(await w.chosen.getAttribute("data-paper")).toBe("target-500");
    expect(await w.page.locator(".paper-open").count()).toBe(1);
    await w.page.getByText("只看未成功的 0 篇").click();
    await expect.poll(() => w.page.locator("[data-paper]").count()).toBe(4);
    // Opened so with nothing left to list, it says so and is still a list.
    await w.page.goto(
      `${w.origin}/?view=task&task=${uuid(RUNNING)}&papers=unsuccessful`,
    );
    await w.page.getByText("没有未成功的文献").waitFor();
    expect(await filter.isChecked()).toBe(true);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60_000);

it("gives the box back when the next paper has no picture to enlarge", async () => {
  const w = await taskPage(
    taskScene(false, []),
    `&task=${uuid(PDF)}&paper=target-2&wide=1`,
  );
  try {
    await w.page.getByRole("button", { name: "只看画面" }).click();
    await w.page.getByRole("button", { name: "还原" }).waitFor();
    await w.page.keyboard.press("ArrowDown");
    await expect.poll(() => w.at("paper")).toBe("target-3");
    await w.page.locator(".paper-process").waitFor();
    expect(await w.page.locator(".paper-list").isVisible()).toBe(true);
    // Escape is the way back again.
    await w.page.keyboard.press("Escape");
    await expect.poll(() => w.at("wide")).toBeNull();
    expect(w.at("paper")).toBe("target-3");
  } finally {
    await w.close();
  }
}, 60_000);

it("goes on past the loaded papers by key, from the one that is shown", async () => {
  const w = await taskPage(
    taskScene(false, []),
    `&task=${uuid(MANY)}&paper=target-149`,
  );
  try {
    await w.page.locator('[data-paper="target-149"]').waitFor();
    await w.page.keyboard.press("ArrowDown");
    await expect.poll(() => w.at("paper")).toBe("target-150");
    await expect
      .poll(() => w.chosen.evaluate((node) => node.matches(":focus")))
      .toBe(true);
    // One further on than what is loaded: down goes to the one after it.
    await w.page.goto(
      `${w.origin}/?view=task&task=${uuid(MANY)}&paper=target-230`,
    );
    await expect
      .poll(() => w.chosen.getAttribute("data-paper"))
      .toBe("target-230");
    await w.page.keyboard.press("ArrowDown");
    await expect.poll(() => w.at("paper")).toBe("target-231");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60_000);

it("opens a task from 进行中 on its own papers, not on those of the page before", async () => {
  const scene = taskScene(true, []);
  const held = task(60, {
    kind: "full-text",
    status: "interrupted",
    title: "Held one",
    created_at: ago(60_000),
    finished_at: null,
    result: scene.current!.find(({ kind }) => kind === "full-text")!.result,
  });
  const w = await taskPage(
    {
      ...scene,
      current: [...scene.current!, held],
      details: {
        ...scene.details,
        [held.job_id]: { papers: [paper(600, "Held one")] },
      },
    },
    `&task=${uuid(MANY)}&paper=target-103&papers=unsuccessful`,
  );
  try {
    await w.page.locator('[data-paper="target-103"]').waitFor();
    await w.page.locator(".navigation-task-count").click();
    await w.page
      .getByRole("button", { name: /打开任务/u })
      .first()
      .click();
    await expect.poll(() => w.at("task")).toBe(held.job_id);
    expect(w.at("papers")).toBeNull();
    await expect.poll(() => w.at("paper")).toBe("target-600");
  } finally {
    await w.close();
  }
}, 60_000);

it("reads a paper's process once more when the paper ends before its task", async () => {
  const scene = taskScene(true, []),
    detail = scene.details![uuid(RUNNING)]!;
  const live = withPapers(scene, detail.papers!);
  const w = await taskPage(live, `&task=${uuid(RUNNING)}&paper=target-1`);
  try {
    await w.page.getByText("正在准备").waitFor();
    // What was done is there from when the list says that it ended: a read of
    // the process sent with the list's still finds nothing.
    let written = false;
    await w.page.route(/\/papers\/target-1(\?|$)/u, async (route) => {
      if (written) return route.fallback();
      const { job_id } = scene.current![0]!,
        one = detail.papers!.find(({ target_id }) => target_id === "target-1")!;
      await route.fulfill({
        json: {
          process: {
            job_id,
            paper: one,
            cause: null,
            sources: [],
            unused_sources: [],
            browser: { record: "none", sessions: [], steps: [] },
            steps: [],
            usage: { calls: 0, input_tokens: null, output_tokens: null },
          },
        },
      });
    });
    await w.page.route(/\/papers\?/u, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      written = true;
      await route.fallback();
    });
    live.details = {
      ...live.details,
      [uuid(RUNNING)]: {
        ...detail,
        papers: detail.papers!.map((one) =>
          one.target_id === "target-1" ? { ...one, state: "done" } : one,
        ),
        processes: {
          "target-1": scene.details![uuid(PDF)]!.processes!["target-3"]!,
        },
      },
    };
    await w.page
      .locator(".paper-process h3")
      .first()
      .waitFor({ timeout: 20_000 });
  } finally {
    await w.close();
  }
}, 60_000);

it("counts the time of a task taken up again from then", async () => {
  const scene = taskScene(true, []);
  const again = task(61, {
    status: "running",
    papers: 2,
    title: "Taken up again",
    created_at: ago(9 * 3_600_000),
    run_started_at: ago(65_000),
  });
  const w = await taskPage(
    {
      ...scene,
      current: [again],
      details: { [again.job_id]: { papers: failed(700, 2) } },
    },
    "",
  );
  try {
    const row = w.page.locator(`[data-outcome="${again.job_id}"]`);
    await row.waitFor();
    expect(await row.textContent()).not.toContain("小时");
    await row.getByRole("link").click();
    const line = w.page.locator(".task-head-line small");
    await expect.poll(() => line.textContent()).toContain("已用 1 分");
  } finally {
    await w.close();
  }
}, 60_000);

it("reads the model's records of a whole task, and the earlier ones beyond 200", async () => {
  const scene = taskScene(false, []);
  const sessions = Array.from({ length: 230 }, (_, n) => ({
    session_id: `session-${n}`,
    role: "agent",
    subject: { kind: "literature-recognition", page: null },
    status: "completed",
    started_at: ago(60_000 + n * 1000),
    finished_at: ago(59_000 + n * 1000),
    input_tokens: 10,
    output_tokens: 2,
  }));
  const w = await taskPage({ ...scene, sessions }, `&task=${uuid(DISCOVERY)}`);
  try {
    await w.page.getByRole("button", { name: "模型原始记录" }).click();
    const rows = w.page.locator(".model-record-session");
    await expect.poll(() => rows.count()).toBe(200);
    await w.page.getByRole("button", { name: "更早的" }).click();
    await expect.poll(() => rows.count()).toBe(230);
    expect(await w.page.getByRole("button", { name: "更早的" }).count()).toBe(
      0,
    );
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60_000);
