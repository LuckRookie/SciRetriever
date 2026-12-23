import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";

/**
 * Pictures of a page for review, when `output` names where they go: every
 * width in the paper theme, then 1280 in the dark one.
 */
export async function shoot(
  page: Page,
  output: string | undefined,
  name: string,
  widths: readonly number[] = [390, 1280],
): Promise<void> {
  if (!output) return;
  await mkdir(output, { recursive: true });
  const take = async (width: number, theme: string) => {
    await page.setViewportSize({ width, height: 900 });
    // The theme's colours and a drawer's slide have settled.
    await page.waitForTimeout(400);
    await page.screenshot({
      path: join(output, `${name}-${width}-${theme}.png`),
    });
  };
  for (const width of widths) await take(width, "light");
  const root = page.locator("html");
  const theme = await root.getAttribute("data-theme");
  await root.evaluate((element) => (element.dataset.theme = "dark"));
  await take(1280, "dark");
  await root.evaluate((element, value) => {
    if (value === null) delete element.dataset.theme;
    else element.dataset.theme = value;
  }, theme);
}
