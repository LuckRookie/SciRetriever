import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { FIXTURE_LITERATURE } from "../../server/src/workbench/synthetic-fixture.js";
import { loginWorkbenchPage } from "../../server/test/workbench-auth-fixture.js";
import { nextWorkspace } from "./next-workspace-fixture.js";

/** Design core “碰到才出现”: touch keeps a row's actions in view, Tab reaches them. */
const SHOTS = process.env.SCIRETRIEVER_TOUCH_SHOTS;
const id = FIXTURE_LITERATURE.literature_id;
const shown = (el: Locator) =>
  el.evaluate(
    (e) => getComputedStyle(e).opacity === "1" && e.getClientRects().length > 0,
  );
async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}
async function check(page: Page, origin: string, touch: boolean) {
  await page.setViewportSize({ width: 900, height: 800 });
  await page.goto(origin);
  const row = page.locator(`.paper-row[data-literature-id="${id}"]`);
  const preview = row.locator(".paper-preview");
  expect(await shown(preview)).toBe(touch);
  if (!touch) {
    await row.focus();
    const focused = () =>
      page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
    // The box, the arrow and the citation come first.
    for (let i = 0; i < 6 && (await focused()) !== "预览"; i++)
      await page.keyboard.press("Tab");
    await expect.poll(() => shown(preview)).toBe(true);
    await page.keyboard.press("Tab");
    expect(await focused()).toBe("文献操作");
  } else expect(await shown(row.getByLabel("文献操作"))).toBe(true);
  await shot(page, `library-${touch ? "touch" : "keyboard"}`);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/?literature=${id}&reader=pdf`);
  await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
  // The PDF/full-text ball: it comes once the full text is known, ahead of
  // the note's ball, so a plain first enabled tag changes under the test.
  const pair = page.locator(
    '.reader-ball-row[data-ball="read"] .reader-ball-pair:enabled',
  );
  await expect.poll(() => shown(pair)).toBe(touch);
  await shot(page, `reader-${touch ? "touch" : "desktop"}`);
  if (touch) return pair.tap();
  // The tag stands before its ball: one Shift+Tab back from the ball.
  await pair.locator("xpath=following-sibling::button[1]").focus();
  await page.keyboard.press("Shift+Tab");
  expect(await pair.evaluate((e) => e === document.activeElement)).toBe(true);
  await expect.poll(() => shown(pair)).toBe(true);
  await shot(page, "reader-keyboard");
}

it("keeps a row's preview and menu and the “并排” tag in view on touch, and reaches them by Tab", async () => {
  const w = await nextWorkspace();
  try {
    await w.page.mouse.move(5, 795);
    await shot(w.page, "library-desktop");
    await check(w.page, w.origin, false);
    const touch = await (
      await w.browser.newContext({ hasTouch: true })
    ).newPage();
    await loginWorkbenchPage(touch, w.origin);
    expect(
      await touch.evaluate(() => matchMedia("(hover: none)").matches),
    ).toBe(true);
    await check(touch, w.origin, true);
    await expect
      .poll(() => touch.locator(".reader-ball-pair").first().textContent())
      .toBe("取消并排");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);
