import type { Page } from "playwright";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { readerLanguage } from "./reader-controls.js";
import {
  PDF_PAGE_1_SHEET as SHEET,
  PDF_PAGE_1_SPANS as SPANS,
  serveFulltextPage as serveBlocks,
} from "./reader-translated-fixture.js";
import {
  layoutItem,
  layoutPage,
  onePagePdf,
  pagesPdf,
  storedTranslation,
  translatedLayout,
  serveWhole,
} from "./stored-translation.js";

/**
 * Spec 9.10 “按页生成”: which translated pages are asked for, when, and in
 * what order: the page in view first and alone, the rest behind it, none of
 * the pages scrolled past too fast to read.
 */
const TWIN = `${SHEET} > .ft-twin`;
const block = (leaf: string, source: string, translation: string) => ({
  leaf_id: leaf,
  type: "text",
  role: "body",
  region: null,
  placement: "text-layer",
  source,
  translation,
});
/** The pages of layout requests, in order of their numbers: one asked for twice stands twice. */
const pagesAsked = (urls: readonly URL[]) =>
  urls
    .flatMap((u) => {
      const [from, to] = u.searchParams.get("pages")!.split("-").map(Number);
      return Array.from({ length: to! - from! + 1 }, (_, i) => from! + i);
    })
    .sort((a, b) => a - b);

async function openNumberedPagesWorkspace(
  pages: number,
  options: {
    storedState: "complete" | "partial";
    blockTranslation: string;
    delay?: number;
  },
) {
  const w = await nextWorkspace({
    ready: "body",
    translation: false,
    core: {
      sourcePdf: pagesPdf(
        Array.from({ length: pages }, (_, i) => [
          `BT 72 700 Td /F1 10 Tf (Page ${i + 1} opens with this sentence.) Tj ET`,
          `BT 72 600 Td /F1 10 Tf (Kept line ${i + 1}.) Tj ET`,
        ]),
      ),
      pageCount: pages,
    },
  });
  try {
    const page = w.page;
    const id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    const stored = await storedTranslation(page, {
      state: options.storedState,
    });
    await serveBlocks(page, [
      block("p", "Page opens", options.blockTranslation),
    ]);
    await serveWhole(page, id, pages);
    const asked = await translatedLayout(page, {
      pages: Array.from({ length: pages }, (_, i) =>
        layoutPage(i + 1, [
          {
            box: [72, 88, 540, 110],
            items: [
              layoutItem("p", [[72, 90, 300, 102]], {
                right_x: 540,
                serif: false,
              }),
            ],
          },
        ]),
      ),
      clean: (n) =>
        onePagePdf([`BT 72 600 Td /F1 10 Tf (Kept line ${n}.) Tj ET`]),
      ...(options.delay !== undefined ? { delay: options.delay } : {}),
    });
    return { w, page, id, stored, asked };
  } catch (error) {
    await w.close();
    throw error;
  }
}

it("reads the translated pages page by page: the page drawn first and alone, the others behind it, a clean page for each page drawn, a page not ready said so on a blank page (spec 9.10 “按页生成”)", async () => {
  const PAGES = 8;
  const { w, page, id, asked } = await openNumberedPagesWorkspace(PAGES, {
    storedState: "complete",
    blockTranslation: "本页以这句话开头。",
    delay: 1500,
  });
  try {
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator(SPANS).first().waitFor();
    await readerLanguage(page, "bilingual");
    // Not ready: the page says it is being prepared, with neither an older
    // drawing nor the original under it.
    const pending = page.locator(`${TWIN}[data-state="pending"]`);
    await pending.waitFor();
    expect(await page.locator(`${TWIN} > canvas`).count()).toBe(0);
    expect(
      await pending.evaluate((el) => getComputedStyle(el, "::after").content),
    ).toBe('"正在准备本页译文…"');
    await page.locator(`${TWIN}[data-state="ready"]`).waitFor();
    expect(
      await page.locator(`${TWIN} > canvas`).getAttribute("data-base"),
    ).toBe("clean");
    // The page in view asked for alone, so it waits for no other; a clean
    // page for each page drawn, not for the pages further on.
    const range = (u: URL) => u.searchParams.get("pages") ?? "";
    expect(range(asked.layout[0]!)).toBe("1-1");
    expect(asked.layout.every((u) => /^\d+-\d+$/u.test(range(u)))).toBe(true);
    const cleanPages = () =>
      asked.clean.map((u) => Number(u.searchParams.get("page")));
    expect(cleanPages().every((n) => n >= 1)).toBe(true);
    expect(cleanPages()).toContain(1);
    expect(Math.max(...cleanPages())).toBeLessThanOrEqual(4);
    // The last page, scrolled to: asked for then, on its own clean page.
    const last = `.reading-pdf-page[data-pdf-page="${PAGES}"]`;
    await page
      .locator(last)
      .evaluate((el) => el.scrollIntoView({ block: "start" }));
    await page.locator(`${last} > .ft-twin[data-state="ready"]`).waitFor();
    await page
      .locator(`${last} > .ft-twin .ft-block[data-leaf-id="p"]`)
      .waitFor();
    expect(cleanPages()).toContain(PAGES);
    // Every page's layout read, each once.
    await expect
      .poll(() => pagesAsked(asked.layout).filter((n) => n <= PAGES))
      .toEqual(Array.from({ length: PAGES }, (_, i) => i + 1));
    // Each clean page read once.
    expect(new Set(cleanPages()).size).toBe(cleanPages().length);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);

it("reads the translated page in view ahead while the reading page is idle, for a paper with a complete translation only, and sets a page only once its faces are in (spec 9.10 “按页生成”)", async () => {
  const PAGES = 6;
  // Set in the Hei face, which is not loaded ahead as the Song face is.
  const RARE = "鳕鲽鲟鳜";
  const { w, page, id, stored, asked } = await openNumberedPagesWorkspace(
    PAGES,
    {
      storedState: "partial",
      blockTranslation: `本页以这句话开头：${RARE}。`,
    },
  );
  try {
    const range = (u: URL) => u.searchParams.get("pages") ?? "";
    const cleanPages = () =>
      asked.clean.map((u) => Number(u.searchParams.get("page")));
    // A translation with paragraphs missing: nothing is read ahead.
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator(SPANS).first().waitFor();
    await page.waitForTimeout(2500);
    expect(asked.layout).toEqual([]);
    expect(asked.clean).toEqual([]);
    // A complete one, while idle: page 1's layout and its clean page, then
    // the other pages' layouts, which the server makes when first asked.
    stored.state = "complete";
    await page.reload();
    await page.locator(SPANS).first().waitFor();
    await expect
      .poll(() => pagesAsked(asked.layout).filter((n) => n <= PAGES), {
        timeout: 20_000,
      })
      .toEqual([1, 2, 3, 4, 5, 6]);
    expect(range(asked.layout[0]!)).toBe("1-1");
    await expect.poll(cleanPages, { timeout: 20_000 }).toEqual([1]);
    const hasRare = () =>
      page.evaluate(
        (rare) => document.fonts.check('16px "Noto Sans SC Whole"', rare),
        RARE,
      );
    expect(await hasRare()).toBe(false);
    // Whether the rare letters' face was in when page 1's words were
    // first put on it.
    await page.evaluate(
      ({ TWIN, RARE }) => {
        const seen = window as unknown as { facesAtFirst: boolean | null };
        seen.facesAtFirst = null;
        const watch = new MutationObserver((changes) => {
          for (const c of changes)
            for (const n of c.addedNodes)
              if (
                n instanceof HTMLElement &&
                n.classList.contains("ft-flow") &&
                n.parentElement?.matches(TWIN) &&
                seen.facesAtFirst === null
              ) {
                seen.facesAtFirst = document.fonts.check(
                  '16px "Noto Sans SC Whole"',
                  RARE,
                );
                watch.disconnect();
              }
        });
        watch.observe(document.body, { subtree: true, childList: true });
      },
      { TWIN, RARE },
    );
    await readerLanguage(page, "bilingual");
    await page.locator(`${TWIN}[data-state="ready"]`).waitFor();
    await page.locator(`${TWIN} .ft-block[data-leaf-id="p"]`).waitFor();
    await page.waitForTimeout(800);
    // Opening asks nothing more for page 1: its layout and clean page as read.
    expect(
      asked.layout.filter((u) => range(u).split("-").map(Number)[0] === 1),
    ).toHaveLength(1);
    expect(cleanPages().filter((n) => n === 1)).toHaveLength(1);
    // Its faces were in before it was set: set with the rare letters' own.
    expect(
      await page.evaluate(
        () =>
          (window as unknown as { facesAtFirst: boolean | null }).facesAtFirst,
      ),
    ).toBe(true);
    expect(await hasRare()).toBe(true);
    expect(
      await page.locator(`${TWIN} .ft-block[data-leaf-id="p"]`).textContent(),
    ).toContain(RARE);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);

/** Scrolls the page's column down a window's height a frame, `frames` times. */
const scrollFast = (page: Page, frames: number) =>
  page.evaluate(async (frames) => {
    let area = document.querySelector<HTMLElement>("[data-pdf-page]")!;
    while (!/auto|scroll/u.test(getComputedStyle(area).overflowY))
      area = area.parentElement!;
    for (let i = 0; i < frames; i++) {
      area.scrollTop += innerHeight;
      await new Promise(requestAnimationFrame);
    }
  }, frames);

it("draws no page scrolled past too fast to read, neither the original nor the translated, and the page stopped at without waiting for them (spec 9.10 “按页生成”)", async () => {
  const PAGES = 40;
  const { w, page, id, asked } = await openNumberedPagesWorkspace(PAGES, {
    storedState: "complete",
    blockTranslation: "本页以这句话开头。",
  });
  try {
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator(SPANS).first().waitFor();
    await readerLanguage(page, "bilingual");
    await page.locator(`${TWIN}[data-state="ready"]`).waitFor();
    // Every original page that gets a picture on the way.
    await page.evaluate(() => {
      const seen = new Set<string>();
      Object.assign(window, { drawnPages: seen });
      new MutationObserver(() => {
        for (const el of document.querySelectorAll<HTMLElement>(
          "[data-pdf-page][data-rendered]",
        ))
          seen.add(el.dataset.pdfPage!);
      }).observe(document.body, {
        subtree: true,
        attributes: true,
        attributeFilter: ["data-rendered"],
      });
    });
    await scrollFast(page, 30);
    const at = await page.evaluate(() => {
      const middle = innerHeight / 2;
      return Number(
        [...document.querySelectorAll<HTMLElement>("[data-pdf-page]")].find(
          (el) => el.getBoundingClientRect().bottom > middle,
        )!.dataset.pdfPage,
      );
    });
    expect(at).toBeGreaterThan(15);
    await page
      .locator(`[data-pdf-page="${at}"] > .ft-twin[data-state="ready"]`)
      .waitFor();
    await page
      .locator(`[data-pdf-page="${at}"] > .ft-twin [data-leaf-id="p"]`)
      .waitFor();
    // Around where it began and where it stopped; the ones between passed by.
    const between = (n: number) => n > 5 && n < at - 3;
    const clean = asked.clean
      .map((u) => Number(u.searchParams.get("page")))
      .filter(between);
    const drawn = await page.evaluate(() =>
      [...(window as unknown as { drawnPages: Set<string> }).drawnPages].map(
        Number,
      ),
    );
    expect(drawn).toContain(at);
    expect(clean.length).toBeLessThan((at - 9) / 3);
    expect(drawn.filter(between).length).toBeLessThan((at - 9) / 3);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);
