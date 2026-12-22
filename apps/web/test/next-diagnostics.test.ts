import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Page } from "playwright";
import { TypeScriptConfigurationOwner } from "../../server/src/configuration/owner.js";
import { executeConfiguration } from "../../server/src/entry/configuration-operations.js";
import { nextWorkspace } from "./next-workspace-fixture.js";

/**
 * Design core rule 8 (Owner 2026-12-12): no page keeps a “技术详情” drawer;
 * reason codes and ids leave the page only by “复制诊断信息” — a row's
 * “⋯” menu where the object has one, a text button where it has none.
 */
const SHOTS = process.env.SCIRETRIEVER_DIAGNOSTICS_SHOTS;
async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}
async function copied(page: Page) {
  await page.locator(".ui-toast", { hasText: "已复制诊断信息" }).waitFor();
  return page.evaluate(() => navigator.clipboard.readText());
}
async function allowClipboard(page: Page, origin: string) {
  await page
    .context()
    .grantPermissions(["clipboard-read", "clipboard-write"], { origin });
}

it("gives a failed source test “错误” and its codes only by the row's “⋯ → 复制诊断信息” (page specs “错误的呈现”)", async () => {
  let owner: TypeScriptConfigurationOwner;
  let baseline = "";
  const w = await nextWorkspace({
    path: "/?view=set&setting=sources",
    ready: 'label:has-text("书目结果上限")',
    setup: async (env) => {
      owner = new TypeScriptConfigurationOwner(env.home);
      baseline = (await owner.read()).revision;
    },
    configuration: () => ({
      runtime_revision: baseline,
      read: (s) => owner.read(s),
      status: (s) => owner.status(s),
      publishConfiguration: (c, r, sections, s) =>
        owner.publishConfiguration(c, r, sections, s),
      credential: (e, r, s) => owner.credential(e, r, s),
      sourceOperation: (operation, value, s) =>
        executeConfiguration(owner, operation, value, s),
    }),
  });
  try {
    const page = w.page;
    let failedSource = "";
    // The first testable source's last test failed with a timeout; no live
    // source is contacted.
    await page.route(
      (url) => url.pathname === "/api/configuration/sources",
      async (route) => {
        const response = await route.fetch();
        const value = await response.json();
        const row = (
          value.result.rows as {
            source: string;
            source_revision: string;
            test: Record<string, unknown>;
          }[]
        ).find((r) => r.test.availability === "ready")!;
        failedSource = row.source;
        row.test = {
          ...row.test,
          state: "finished",
          current_test_id: null,
          latest: {
            test_id: "synthetic-test-1",
            source: row.source,
            source_revision: row.source_revision,
            method_version: "v1",
            started_at: "2026-12-12T08:00:00Z",
            finished_at: "2026-12-12T08:00:01Z",
            elapsed_ms: 1000,
            status: "error",
            checks: [],
            requests_started: 1,
            received_bytes: 0,
            browser_launched: false,
            library_written: false,
            assets_published: false,
            technical_details: {
              diagnostics: [
                { code: "http-timeout", scope: "test", http_status: 504 },
              ],
            },
          },
        };
        await route.fulfill({ response, json: value });
      },
    );
    await page.reload();
    const cell = page.locator(".source-test-cell", { hasText: "错误" });
    await cell.waitFor();
    const table = page.locator(".source-table");
    expect(await table.innerText()).not.toContain("http-timeout");
    expect(await page.getByRole("button", { name: "技术详情" }).count()).toBe(
      0,
    );
    await allowClipboard(page, w.origin);
    await page.setViewportSize({ width: 1440, height: 900 });
    await cell.scrollIntoViewIfNeeded();
    await cell.getByRole("button", { name: "更多", exact: true }).click();
    await page.getByRole("menuitem", { name: "复制诊断信息" }).waitFor();
    await shot(page, "sources-row-menu");
    await page
      .getByRole("menuitem", { name: "复制诊断信息", exact: true })
      .click();
    const text = await copied(page);
    expect(text).toMatch(new RegExp(`^source: ${failedSource}$`, "mu"));
    expect(text).toMatch(/^test_id: synthetic-test-1$/mu);
    expect(text).toMatch(/^reason: http-timeout · test · HTTP 504$/mu);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);

it("says a failed index update in words and copies its reason code beside “重试更新” (page specs “搜索结果”)", async () => {
  const w = await nextWorkspace({
    path: `/?view=lib&query=${encodeURIComponent(JSON.stringify({ text: "synthetic" }))}`,
    ready: ".match-location",
  });
  try {
    const page = w.page;
    await page.route(
      (url) => url.pathname === "/api/v1/query/index-status",
      async (route) => {
        const response = await route.fetch();
        const value = await response.json();
        await route.fulfill({
          response,
          json: {
            ...value,
            result: {
              ...value.result,
              status: "failed",
              index_state: "ready",
              operation: null,
              progress: null,
              rule_current: true,
              library_search_rule_current: true,
              technical_details: { code: "index-write-failed" },
            },
          },
        });
      },
    );
    await page.reload();
    const line = page.getByTestId("retrieval-index");
    await expect
      .poll(() => line.textContent())
      .toContain("全文索引上次更新未完成");
    expect(await line.innerText()).not.toContain("index-write-failed");
    expect(await page.getByRole("button", { name: "技术详情" }).count()).toBe(
      0,
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    await shot(page, "retrieval-index-failed");
    await allowClipboard(page, w.origin);
    await line
      .getByRole("button", { name: "复制诊断信息", exact: true })
      .click();
    const text = await copied(page);
    expect(text).toMatch(/^index_status: failed$/mu);
    expect(text).toMatch(/^reason: index-write-failed$/mu);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 60000);
