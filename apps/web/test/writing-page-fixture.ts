import type { Page } from "playwright";
import { expect } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { WritingService } from "./writing-service-fixture.js";

type Workspace = Awaited<ReturnType<typeof nextWorkspace>>;
/** The writing page over a service of its own, for the person signed in. */
export async function withWriting(
  w: Workspace,
  use: (f: { page: Page; service: WritingService }) => Promise<void>,
): Promise<void> {
  const context = await w.browser.newContext({
    // A worker's requests are out of the test's hands.
    serviceWorkers: "block",
    storageState: await w.page.context().storageState(),
    viewport: { width: 1440, height: 1000 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const service = new WritingService();
    await service.serve(page);
    await use({ page, service });
    expect(errors).toEqual([]);
  } finally {
    // Left first: a page only closed keeps its place among the server's 16.
    await page.goto("about:blank").catch(() => undefined);
    await context.close();
  }
}
export const manuscriptPath = (w: Workspace, id: string) =>
  `${w.origin}/?view=write&manuscript=${id}`;
export const editor = (page: Page) => page.locator(".cm-content");
export const saved = (page: Page) => page.locator(".writing-save");
/** Puts the cursor at the end of the line that holds these words. */
export async function endOf(page: Page, words: string) {
  await page.locator(".cm-line", { hasText: words }).first().click();
  await page.keyboard.press("End");
}
