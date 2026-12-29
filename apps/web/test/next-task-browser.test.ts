import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { serveTasks, uuid } from "./task-page-fixture.js";
import { RUNNING, watchedScene } from "./task-page-scenes.js";
import { runningInBrowser } from "./task-browser-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";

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
    // The list is still there, its row marked; closed, nothing is.
    expect(await row.getAttribute("data-current")).toBe("true");
    await page.getByRole("button", { name: "关闭任务详情" }).click();
    await expect.poll(() => address().get("task")).toBeNull();
    expect(await row.getAttribute("data-current")).toBeNull();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
