import type { Page } from "playwright";
import { expect } from "vitest";

/** Opens a batch from the first row of its name in 最近添加. */
export async function openRecentBatch(page: Page, name: string) {
  await page
    .getByRole("region", { name: "最近添加", exact: true })
    .getByRole("link", { name, exact: true })
    .first()
    .click();
  return page.getByRole("region", { name: "批次", exact: true });
}

/**
 * The Web import of an export file: choose it on the page “添加文献”, continue
 * with its recognized format, open its batch and wait for its result.
 */
export async function importExport(
  page: Page,
  file: { name: string; content: string },
) {
  const recent = page.getByRole("region", { name: "最近添加", exact: true });
  await recent.waitFor();
  const rows = recent.locator("[data-fresh]");
  const before = await rows.count();
  await page.getByLabel("选择文件", { exact: true }).setInputFiles({
    name: file.name,
    mimeType: "text/plain",
    buffer: Buffer.from(file.content),
  });
  await page.getByRole("button", { name: "继续", exact: true }).click();
  // The page stays; its row is the first one.
  await expect.poll(() => rows.count()).toBe(before + 1);
  const view = await openRecentBatch(page, file.name);
  // Recognized, the batch is taken in by itself (ADR 0079); it is done once
  // it has a result.
  await view
    .locator(".intake-batch-state .ui-badge")
    .filter({ hasText: /^(已完成|部分完成|失败|已中断)$/u })
    .waitFor({ timeout: 30_000 });
  return view;
}
