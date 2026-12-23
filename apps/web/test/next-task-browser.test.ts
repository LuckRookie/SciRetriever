import { expect, it } from "vitest";
import type { Page } from "playwright";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";

const JOB = "00000000-0000-4000-8000-0000000000b1";
const LIVE = "session-live";
const OTHER = "00000000-0000-0000-0000-000000009999";
const TITLE = "A paper the Agent has open";
/** A running 获取 PDF task over a scope, so only its detail names the paper. */
const job = {
  job_id: JOB,
  status: "running",
  selector: { goal: "pdf", selector: { kind: "all-pending" } },
  created_at: "2026-12-23T01:00:00.000Z",
};
/** Answers the list, the task and the Browser: one paper of the task open there, one of no task, one still waiting. */
async function runningInBrowser(page: Page) {
  await page.route(/\/api\/tasks\?/u, (route) =>
    route.fulfill({ json: { tasks: [job], next_cursor: null } }),
  );
  await page.route(`**/api/tasks/${JOB}*`, (route) =>
    route.fulfill({
      json: {
        task: {
          job,
          start_requested: true,
          targets: [
            {
              target_id: "target-1",
              ordinal: 0,
              literature_id: missingId,
              stage: "acquiring",
            },
          ],
          results: [],
          skipped: [],
          failures: [],
          events: [],
        },
      },
    }),
  );
  // The fixture's own (empty) view is pushed over the event stream; muted,
  // the sessions below stay the only source.
  await page.addInitScript(() => {
    const add = EventSource.prototype.addEventListener;
    EventSource.prototype.addEventListener = function (
      this: EventSource,
      type: string,
      ...rest: unknown[]
    ) {
      if (type !== "view")
        (add as (...args: unknown[]) => void).call(this, type, ...rest);
    } as typeof add;
  });
  const session = (id: string, article: string, phase: string) => ({
    session_id: id,
    article_id: article,
    generation: 0,
    phase,
    operation_id: "operation-1",
    title: TITLE,
    queued_at: "2026-12-23T01:00:10.000Z",
  });
  const sessions = [
    session("session-other", OTHER, "deciding"),
    session("session-queued", missingId, "queued"),
    session(LIVE, missingId, "deciding"),
  ];
  let selected = false;
  type View = { control: object } & Record<string, unknown>;
  const show = (view: View) => ({
    ...view,
    sessions,
    ...(selected
      ? {
          session_id: LIVE,
          article_id: missingId,
          control: { ...view.control, workspace_id: LIVE },
        }
      : {}),
  });
  let view: View | undefined;
  await page.route(/\/api\/view(\?|$)/u, async (route) => {
    const response = await route.fetch();
    view = (await response.json()) as View;
    await route.fulfill({ response, json: show(view) });
  });
  await page.route(/\/api\/sessions\/select/u, async (route) => {
    selected = true;
    await route.fulfill({ json: { view: show(view!) } });
  });
}

/**
 * Page specs “任务与 Agent 会话”: a task that uses the Browser opens its
 * picture from its row and from its detail, and the way back is that task.
 */
it("opens the picture from the row and the detail of the task that uses the Browser, and comes back to the task", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    await runningInBrowser(page);
    await page.goto(`${w.origin}/?view=task`);
    const row = page.locator(`[data-task-id="${JOB}"]`);
    const watch = { name: "观看 Agent", exact: true } as const;
    await row.getByRole("button", watch).click();
    const viewer = page.getByRole("dialog", { name: "观看 Agent" });
    await viewer.waitFor();
    const address = () => new URL(page.url()).searchParams;
    expect(address().get("view")).toBe("web");
    await viewer.getByRole("button", { name: "返回会话列表" }).click();
    await viewer.waitFor({ state: "detached" });
    await page.getByRole("button", { name: "返回任务", exact: true }).click();
    // The task it was opened from, with its papers in the Browser now: one
    // of them, not the waiting one nor another task's.
    const open = page
      .getByRole("region", { name: "任务详情" })
      .getByRole("region", { name: "正在使用浏览器" });
    await open.waitFor();
    expect(address().get("task")).toBe(JOB);
    expect(await open.getByRole("listitem").count()).toBe(1);
    expect(await open.innerText()).toContain(TITLE);
    await open.getByRole("button", watch).click();
    await viewer.waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
