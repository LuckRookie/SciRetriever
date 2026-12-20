import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { FIXTURE_LITERATURE } from "../../server/src/workbench/synthetic-fixture.js";
import { nextWorkspace } from "./next-workspace-fixture.js";

/**
 * The library page's side panel and selection bar fit what they hold: a
 * long journal name runs the full width with its DOI after it, the
 * “主题词” label sits on one line, and the floating selection bar leaves
 * the list's last row in view.
 */
const SHOTS = process.env.SCIRETRIEVER_LIBRARY_FIT_SHOTS;
const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};
const VENUE =
  "Journal of the Chinese Society of Propellants, Explosives and Pyrotechnics: Energetic Materials Section";
const DOI = "10.5555/a-long-journal.2026.004211";
const TERMS = [
  "Nitrogen-rich heterocycles",
  "Energetic salts",
  "Detonation performance",
  "Thermal stability",
];
/** The fixture paper with a long journal, a DOI and subject terms only. */
function longVenue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(longVenue);
  if (!value || typeof value !== "object") return value;
  const v = Object.fromEntries(
    Object.entries(value).map(([k, x]) => [k, longVenue(x)]),
  ) as Record<string, unknown>;
  if (
    v.literature_id === FIXTURE_LITERATURE.literature_id &&
    v.metadata &&
    typeof v.metadata === "object"
  )
    v.metadata = {
      ...(v.metadata as object),
      venue: VENUE,
      volume: "34",
      issue: "7",
      pages: "612-631",
      keywords: [],
      subject_terms: TERMS,
      identifiers: [{ namespace: "doi", value: DOI }],
    };
  return v;
}

it("runs a long journal name the panel's full width with the DOI after it, keeps 主题词 on one line, and keeps the last row clear of the selection bar", async () => {
  const w = await nextWorkspace();
  try {
    const page = w.page;
    await page.route(
      (url) =>
        url.pathname === "/api/v1/query/search" ||
        url.pathname === "/api/v1/query/read",
      async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: longVenue(await response.json()),
        });
      },
    );
    await page.setViewportSize({ width: 2000, height: 1000 });
    await page.reload();
    const title = FIXTURE_LITERATURE.metadata.title!;
    const row = page.locator(
      `.paper-row[data-literature-id="${FIXTURE_LITERATURE.literature_id}"]`,
    );
    await row.locator(".paper-open").click();
    const panel = page.locator(".library-page .bibliography");
    await panel.getByText(VENUE).waitFor();

    // B1: the source line is the panel's width and wraps; the DOI follows.
    const fit = await panel.evaluate((sheet) => {
      const source = sheet.querySelector(".bibliography-source")!;
      const label = sheet.querySelector(".bibliography-terms > span")!;
      return {
        sheet: Math.round(sheet.getBoundingClientRect().width),
        source: Math.round(source.getBoundingClientRect().width),
        doiLines: source.querySelector("a")!.getClientRects().length,
        labelLines: label.getClientRects().length,
        label: label.getBoundingClientRect(),
      };
    });
    expect(fit.source).toBe(fit.sheet);
    expect(fit.doiLines).toBeGreaterThan(0);
    expect(await panel.locator(".bibliography-source").innerText()).toContain(
      `doi:${DOI}`,
    );
    // B2: the label is one line, wider than it is tall.
    expect(fit.labelLines).toBe(1);
    expect(fit.label.width).toBeGreaterThan(fit.label.height);
    expect(await panel.locator(".bibliography-terms").innerText()).toBe(
      `主题词${TERMS.join(" · ")}`,
    );
    await shot(page, "panel-long-journal");
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(300);
    expect(
      await panel.evaluate(
        (sheet) =>
          Math.round(
            sheet.querySelector(".bibliography-source")!.getBoundingClientRect()
              .width,
          ) === Math.round(sheet.getBoundingClientRect().width),
      ),
    ).toBe(true);
    await shot(page, "panel-long-journal-1280");

    // B3: short enough that the list scrolls; every row chosen, the list
    // scrolled to its foot: the last row ends above the bar.
    await page.setViewportSize({ width: 1280, height: 420 });
    await page.keyboard.press("Escape");
    await row
      .getByRole("checkbox", { name: `选择 ${title}`, exact: true })
      .check({ force: true });
    const bar = page.getByRole("region", { name: "文献选择" });
    await bar.waitFor();
    const last = page.locator(".paper-row").last();
    await last.evaluate((element) => {
      let box: HTMLElement | null = element.parentElement;
      while (box && box.scrollHeight <= box.clientHeight)
        box = box.parentElement;
      if (box) box.scrollTop = box.scrollHeight;
    });
    await page.waitForTimeout(200);
    const lastBottom = await page
      .locator(".paper-row")
      .last()
      .evaluate((element) => element.getBoundingClientRect().bottom);
    const barTop = await bar.evaluate(
      (element) => element.getBoundingClientRect().top,
    );
    expect(lastBottom).toBeLessThanOrEqual(barTop);
    await shot(page, "selection-bar-last-row");
    // The room goes with the bar, and the 找 ball at the lower right keeps
    // its own: the last row still ends above the ball (2-B13).
    await page.keyboard.press("Escape");
    await bar.waitFor({ state: "detached" });
    // Short enough that the rows reach below the ball's top unless the
    // list leaves room for it.
    await page.setViewportSize({ width: 1280, height: 340 });
    await page.waitForTimeout(200);
    await last.evaluate((element) => {
      let box: HTMLElement | null = element.parentElement;
      while (box && box.scrollHeight <= box.clientHeight)
        box = box.parentElement;
      if (box) box.scrollTop = box.scrollHeight;
    });
    await page.waitForTimeout(200);
    const ballTop = await page
      .locator(".find-corner")
      .evaluate((element) => element.getBoundingClientRect().top);
    expect(
      await last.evaluate((element) => element.getBoundingClientRect().bottom),
    ).toBeLessThanOrEqual(ballTop);
    await shot(page, "find-ball-last-row");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120_000);
