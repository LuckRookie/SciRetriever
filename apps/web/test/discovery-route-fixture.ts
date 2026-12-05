import type { Page } from "playwright";

/**
 * Intercept `POST /api/discovery` (ADR 0079: it answers `{job_id}` and the
 * run goes on as a task). Each request gets its own task id, and that task's
 * detail reads as completed, so “进行中” ends the item once the active task
 * list no longer has it. These tests check the request the form sends, not
 * the server's run of it.
 */
export async function routeDiscovery(
  page: Page,
  options: { hold?: (index: number) => Promise<void> } = {},
) {
  const bodies: Record<string, unknown>[] = [];
  const ids: string[] = [];
  await page.route("**/api/discovery?*", async (route) => {
    const index = bodies.length;
    bodies.push(route.request().postDataJSON());
    const id = `00000000-0000-4000-8000-${String(990_000 + index).padStart(12, "0")}`;
    ids.push(id);
    await page.route(
      (url: URL) => url.pathname === `/api/tasks/${id}`,
      (task) =>
        task.request().method() === "GET"
          ? task.fulfill({
              status: 200,
              json: {
                task: {
                  job: {
                    job_id: id,
                    status: "completed",
                    operation: "discovery",
                  },
                  targets: [],
                  results: [],
                  skipped: [],
                  failures: [],
                  events: [],
                },
              },
            })
          : task.fallback(),
    );
    await options.hold?.(index);
    await route.fulfill({ status: 200, json: { job_id: id } });
  });
  return { bodies, ids };
}
