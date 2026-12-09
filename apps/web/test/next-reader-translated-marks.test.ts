import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { readerLanguage } from "./reader-controls.js";
import {
  layoutItem,
  layoutPage,
  letterPoints,
  storedTranslation,
  translatedLayout,
} from "./stored-translation.js";

/**
 * Reading-experience 3.5 (Owner 2026-11-30: “只画色线”): on the PDF's
 * translated page a mark is a 3 px bar in its colour outside the left edge
 * of the block holding its words, no wash; bars of one block stand side by
 * side; a bar opens the marks' notes, and “在原文中查看” shows the place on
 * the original page.
 */
const SHOTS = process.env.SCIRETRIEVER_TRANSLATED_MARKS_SHOTS;
const spans = '.reading-pdf-page[data-pdf-page="1"] .textLayer span';
/** Selects `word` (and `length` letters) in the first span starting with `start`. */
const select = (page: Page, start: string, word: string, length: number) =>
  page.evaluate(
    ({ spans, start, word, length }) => {
      const span = [...document.querySelectorAll<HTMLElement>(spans)].find(
        (s) => (s.textContent ?? "").startsWith(start),
      )!;
      const text = span.firstChild as Text;
      const at = text.data.indexOf(word);
      const range = document.createRange();
      range.setStart(text, at);
      range.setEnd(text, Math.min(text.data.length, at + length));
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
      span.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      span.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    },
    { spans, start, word, length },
  );
/** The box of the spans starting with each of `starts`, in 0–1000 page coordinates. */
const regionOf = (page: Page, starts: string[]) =>
  page.evaluate(
    ({ spans, starts }) => {
      const sheet = document
        .querySelector('.reading-pdf-page[data-pdf-page="1"]')!
        .getBoundingClientRect();
      const boxes = [...document.querySelectorAll<HTMLElement>(spans)]
        .filter((s) => starts.some((w) => (s.textContent ?? "").startsWith(w)))
        .map((s) => s.getBoundingClientRect());
      const x = (v: number) =>
        Math.round(((v - sheet.left) / sheet.width) * 1000);
      const y = (v: number) =>
        Math.round(((v - sheet.top) / sheet.height) * 1000);
      return [
        x(Math.min(...boxes.map((b) => b.left))) - 2,
        y(Math.min(...boxes.map((b) => b.top))) - 2,
        x(Math.max(...boxes.map((b) => b.right))) + 2,
        y(Math.max(...boxes.map((b) => b.bottom))) + 2,
      ];
    },
    { spans, starts },
  );

it("draws marks on the translated page as colour bars beside their block, with their notes and the way back to the original (reading-experience 3.5)", async () => {
  const w = await nextWorkspace({ ready: "body", translation: false });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    await storedTranslation(page, { state: "complete" });
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator(`${spans}`).first().waitFor();
    // Two marks in one block (the title and the DOI): green, and blue with a note.
    const bar = page.getByRole("toolbar", { name: "选中文字" });
    // The note first, in the pen's colour (blue until a digit picks another).
    await select(page, "DOI", "10.5555", 20);
    await bar.waitFor();
    await page.keyboard.press("n");
    const field = page.getByRole("textbox", { name: "笔记" });
    await field.fill("Check the DOI.");
    await field.press("Control+Enter");
    await expect.poll(() => page.locator(".mark-highlight").count()).toBe(1);
    await select(page, "Synthetic", "Synthetic", 20);
    await bar.waitFor();
    await page.keyboard.press("3");
    await expect.poll(() => page.locator(".mark-highlight").count()).toBe(2);
    // The translated page: one block for the title and the DOI, one for the
    // version line below, which holds no marked words.
    const top = await regionOf(page, ["Synthetic", "DOI"]),
      below = await regionOf(page, ["Version"]);
    // The layout (ADR 0083): each block on its own lines of the page.
    const title = letterPoints(await regionOf(page, ["Synthetic"])),
      doi = letterPoints(await regionOf(page, ["DOI"])),
      version = letterPoints(below);
    await translatedLayout(page, {
      pages: [
        layoutPage(1, [
          {
            box: [title[0], title[1], 560, doi[3] + 4],
            items: [
              layoutItem("top", [title, doi], {
                right_x: 560,
                font_size: 14,
                line_pitch: 24,
              }),
            ],
          },
          {
            box: [version[0], version[1], 560, version[3] + 12],
            items: [
              layoutItem("below", [version], { right_x: 560, font_size: 14 }),
            ],
          },
        ]),
      ],
    });
    await page.route(
      (url) => url.pathname === "/api/translation/fulltext/page",
      async (route) => {
        const request = route.request().postDataJSON() as {
          literature_id: string;
          page_index: number;
        };
        const block = (
          leaf: string,
          region: number[],
          source: string,
          translation: string,
        ) => ({
          leaf_id: leaf,
          type: "text",
          role: "body",
          region,
          placement: "region",
          source,
          translation,
        });
        await route.fulfill({
          json: {
            page: {
              literature_id: request.literature_id,
              page_index: request.page_index,
              target_language: "zh-Hans",
              model: null,
              saved: true,
              state: "complete",
              blocks: [
                block(
                  "top",
                  top,
                  "Synthetic literature workbench DOI: 10.5555/sciretriever.fixture",
                  "合成文献工作台　DOI：10.5555/sciretriever.fixture",
                ),
                block("below", below, "Version: published", "版本：已出版"),
              ],
            },
          },
        });
      },
    );
    await readerLanguage(page, "bilingual");
    const twin = page.locator(".ft-twin[data-state='ready']").first();
    await twin.waitFor();
    const bars = twin.locator(".ft-bar");
    await expect.poll(() => bars.count()).toBe(2);
    expect(await twin.locator(".ft-bars").count()).toBe(1);
    const look = await twin.evaluate((t) => {
      const block = t.querySelector<HTMLElement>(".ft-block[data-marks]")!,
        b = block.getBoundingClientRect();
      return {
        ground: getComputedStyle(block).backgroundColor,
        marks: block.dataset.marks,
        bars: [...t.querySelectorAll<HTMLElement>(".ft-bar")].map((el) => {
          const r = el.getBoundingClientRect();
          return {
            color: el.dataset.color,
            width: r.width,
            outside: r.right <= b.left - 1,
            tall: Math.abs(r.height - b.height) <= 1,
            top: Math.abs(r.top - b.top) <= 1,
            paint: getComputedStyle(el).backgroundColor,
            left: r.left,
          };
        }),
      };
    });
    // No wash and no ground: the translation lies on the clean page (ADR 0083).
    expect(look.ground).toBe("rgba(0, 0, 0, 0)");
    expect(look.marks).toBe("2");
    expect(look.bars.map((b) => b.color).sort()).toEqual(["blue", "green"]);
    for (const b of look.bars) {
      expect(b).toMatchObject({
        width: 3,
        outside: true,
        tall: true,
        top: true,
      });
      expect(b.paint).not.toBe("rgba(0, 0, 0, 0)");
    }
    // Side by side, 2 px apart.
    const [a, c] = look.bars.map((b) => b.left).sort((p, q) => p - q);
    expect(c! - a!).toBe(5);
    if (SHOTS)
      await page.screenshot({ path: join(SHOTS, "translated-marks.png") });

    // A bar opens the block's notes; Esc closes them, the view stays.
    await bars.first().click();
    const pop = page.getByRole("dialog", { name: "本段的 2 条批注" });
    await pop.waitFor();
    await pop.getByText("Check the DOI.").waitFor();
    expect(
      await pop.getByRole("button", { name: "在原文中查看" }).count(),
    ).toBe(2);
    if (SHOTS)
      await page.screenshot({
        path: join(SHOTS, "translated-marks-notes.png"),
      });
    await page.keyboard.press("Escape");
    await pop.waitFor({ state: "detached" });
    expect(await twin.isVisible()).toBe(true);
    // “在原文中查看”: the original page shows the mark's place.
    await bars.first().click();
    await pop
      .locator(".ft-mark-note", { hasText: "Check the DOI." })
      .getByRole("button", { name: "在原文中查看" })
      .click();
    await pop.waitFor({ state: "detached" });
    await page
      .locator(
        '.reading-pdf-page[data-pdf-page="1"] .mark-flash[data-color="blue"]',
      )
      .first()
      .waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);

// The Owner's paper, 2026-12-03: a caption the parser boxed over its table
// or figure. ADR 0083: it is set on the lines the layout found for it, one
// line high, never over the table's box, not left “未放置”.
it("sets a caption the parser boxed over its table on its own lines from the layout (ADR 0083)", async () => {
  const w = await nextWorkspace({ ready: "body", translation: false });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    await storedTranslation(page, { state: "complete" });
    await page.route(
      (url) => url.pathname === "/api/translation/fulltext/page",
      async (route) => {
        const request = route.request().postDataJSON() as {
          literature_id: string;
          page_index: number;
        };
        await route.fulfill({
          json: {
            page: {
              literature_id: request.literature_id,
              page_index: request.page_index,
              target_language: "zh-Hans",
              model: null,
              saved: true,
              state: "complete",
              blocks: [
                {
                  leaf_id: "caption",
                  type: "caption",
                  role: "results",
                  // The parser's box: the whole table under the caption.
                  region: [60, 60, 900, 600],
                  placement: "text-layer",
                  source: "Synthetic $\\mathrm{literature}$ workbench",
                  translation: "合成文献工作台",
                },
              ],
            },
          },
        });
      },
    );
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator(".reading-pdf-page .textLayer span").first().waitFor();
    const title = letterPoints(await regionOf(page, ["Synthetic"]));
    await translatedLayout(page, {
      pages: [
        layoutPage(1, [
          {
            box: [title[0], title[1], 560, title[3] + 4],
            items: [
              layoutItem("caption", [title], {
                right_x: 560,
                font_size: 14,
              }),
            ],
          },
        ]),
      ],
    });
    await readerLanguage(page, "bilingual");
    const twin = page.locator(".ft-twin[data-state='ready']").first();
    await twin.waitFor();
    await twin.locator(".ft-block").waitFor();
    const placed = await twin.evaluate((t) => {
      const box = t.getBoundingClientRect(),
        block = t
          .querySelector<HTMLElement>(".ft-block")!
          .getBoundingClientRect();
      return {
        unplaced: !!t.querySelector(".ft-unplaced"),
        // One line high, not the table's box.
        line: block.height / box.height < 0.05,
      };
    });
    expect(placed).toEqual({ unplaced: false, line: true });
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);
