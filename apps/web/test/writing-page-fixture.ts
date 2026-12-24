import type { BrowserContext, Page } from "playwright";
import { expect } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { WritingService } from "./writing-service-fixture.js";

type Workspace = Awaited<ReturnType<typeof nextWorkspace>>;
/** The writing page over a service of its own, for the person signed in. */
export async function withWriting(
  w: Workspace,
  use: (f: {
    page: Page;
    service: WritingService;
    /** A browser of another account's, over the same service. */
    as: (account: string) => Promise<Page>;
  }) => Promise<void>,
): Promise<void> {
  const contexts: BrowserContext[] = [],
    errors: string[] = [],
    service = new WritingService();
  const as = async (account: string) => {
    const context = await w.browser.newContext({
      // A worker's requests are out of the test's hands.
      serviceWorkers: "block",
      storageState: await w.page.context().storageState(),
      viewport: { width: 1440, height: 1000 },
    });
    contexts.push(context);
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    page.on("pageerror", (error) => errors.push(error.message));
    await service.serve(page, account);
    return page;
  };
  try {
    await use({ page: await as("a"), service, as });
    expect(errors).toEqual([]);
  } finally {
    for (const context of contexts) {
      // Left first: a page only closed keeps its place among the server's 16.
      for (const page of context.pages())
        await page.goto("about:blank").catch(() => undefined);
      await context.close();
    }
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
