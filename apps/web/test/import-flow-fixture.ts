import type { Page } from "playwright";

/**
 * The Web import of an export file: put it on the intake page's drop zone,
 * continue with its recognized format, and wait for its result.
 */
export async function importExport(
  page: Page,
  file: { name: string; content: string },
) {
  await page.getByRole("tab", { name: "文件", exact: true }).click();
  await page.getByLabel("选择文件", { exact: true }).setInputFiles({
    name: file.name,
    mimeType: "text/plain",
    buffer: Buffer.from(file.content),
  });
  await page.getByRole("button", { name: "继续", exact: true }).click();
  const view = page.getByRole("region", { name: "批次", exact: true });
  // Recognized, the batch is taken in by itself (ADR 0079); it is done once
  // it has a result.
  await view
    .locator(".intake-batch-state .ui-badge")
    .filter({ hasText: /^(已完成|部分完成|失败|已中断)$/u })
    .waitFor({ timeout: 30_000 });
  return view;
}
