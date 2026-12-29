import { expect, it } from "vitest";
import type { Page } from "playwright";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { serveTasks, uuid } from "./task-page-fixture.js";
import { RUNNING, watchedScene } from "./task-page-scenes.js";
import { missingId } from "./processor-workspace-fixture.js";

const LIVE = "session-live";
const OTHER = "00000000-0000-0000-0000-000000009999";
const TITLE = "A paper the Agent has open";
/** The Browser as the page reads it: a paper of the task open there, one of no task, one still waiting. */
async function runningInBrowser(page: Page) {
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

/** Page specs “任务”: the row of a task that uses the Browser leads to its picture. */
it("opens the paper the Agent has in the Browser from the task's row, and comes back to the row", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    await serveTasks(page, watchedScene(missingId));
    await runningInBrowser(page);
    await page.goto(`${w.origin}/?view=task`);
    // One of the task's papers is open: not the waiting one nor another's.
    const row = page.locator(`[data-outcome="${uuid(RUNNING)}"]`);
    const watch = row.getByRole("button", { name: /^观看 Agent/u });
    await watch.waitFor();
    expect(await row.locator(".ui-outcome-result").textContent()).toBe(
      "3 / 6 · 浏览器中 1 篇",
    );
    expect(
      await page.getByRole("button", { name: /^观看 Agent/u }).count(),
    ).toBe(1);
    await watch.click();
    const address = () => new URL(page.url()).searchParams;
    await expect.poll(() => address().get("paper")).toBe("target-2");
    expect(address().get("task")).toBe(uuid(RUNNING));
    await page.locator(".browser-live").waitFor();
    await page.locator(".ui-back").click();
    await watch.waitFor();
    expect(address().get("task")).toBeNull();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
