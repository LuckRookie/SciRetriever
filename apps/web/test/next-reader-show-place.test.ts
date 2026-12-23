import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import {
  LINES,
  linesOnPage,
  shownWidth,
  TURNED_PAGES,
  turnedPagesPdf,
} from "./turned-pages-fixture.js";

/**
 * An Agent's “给你看” of a place in a PDF whose pages differ in size (共同视野,
 * reading-experience 3.5): the line stands beside the words and the words on
 * the reading line, on a page drawn already and on one far away; a page whose
 * size is still being read moves nobody who has gone on meanwhile.
 */
const SHOTS = process.env.SCIRETRIEVER_SHOW_PLACE_SHOTS;
const sheet = (n: number) => `.reading-pdf-page[data-pdf-page="${n}"]`;
const drawnSheet = (n: number) => `${sheet(n)}[data-rendered="true"]`;

type Watched = {
  /** Every locator line shown: its page, and how long it stood (ms). */
  lines: {
    page: number;
    top: string;
    height: string;
    at: number;
    stood: number | null;
  }[];
  /** The page whose size the PDF worker is not asked for yet, and the requests held. */
  hold: number | null;
  held: (() => void)[];
};
async function openPdf() {
  const w = await nextWorkspace({
    ready: "body",
    translation: false,
    core: { sourcePdf: turnedPagesPdf(), pageCount: TURNED_PAGES.length },
  });
  const page = w.page;
  await page.addInitScript((slow) => {
    const watched: Watched = { lines: [], hold: null, held: [] };
    (window as unknown as { watched: Watched }).watched = watched;
    const seen = new Map<Element, Watched["lines"][number]>();
    new MutationObserver((changes) => {
      for (const { target, addedNodes } of changes) {
        for (const el of addedNodes)
          if (
            el instanceof HTMLElement &&
            el.classList.contains("reading-pdf-locator")
          ) {
            const line = {
              page: Number(el.parentElement!.dataset.pdfPage),
              top: el.style.top,
              height: el.style.height,
              at: performance.now(),
              stood: null,
            };
            seen.set(el, line);
            watched.lines.push(line);
          }
        const line = seen.get(target as Element);
        if (line) line.stood ??= performance.now() - line.at;
      }
    }).observe(document, {
      subtree: true,
      childList: true,
      attributeFilter: ["data-fading"],
    });
    const post = Worker.prototype.postMessage as (...a: unknown[]) => void;
    Worker.prototype.postMessage = function (...args: unknown[]) {
      const message = args[0] as {
        action?: string;
        data?: { pageIndex?: number };
      } | null;
      if (
        message?.action === "GetPage" &&
        message.data?.pageIndex === (watched.hold ?? 0) - 1
      )
        watched.held.push(() => post.apply(this, args));
      else post.apply(this, args);
    };
    // For the pictures only: the line stands long enough to be taken.
    if (slow) {
      const later = window.setTimeout.bind(window);
      window.setTimeout = ((run: () => void, ms?: number) =>
        later(run, ms === 3000 ? 20_000 : ms)) as typeof window.setTimeout;
    }
  }, !!SHOTS);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(
    `${w.origin}/?literature=${w.env.parseRequest.literature_id}&reader=pdf`,
  );
  await page.locator(drawnSheet(2)).waitFor();
  return w;
}
type Opened = Awaited<ReturnType<typeof openPdf>>;
/** The Agent shows both lines of page `n`; the reader opens it from “进行中”. */
async function show(w: Opened, n: number) {
  await w.sharedView.createShow(
    {
      target: {
        kind: "literature",
        literature_id: w.env.parseRequest.literature_id,
        location: {
          pdf: {
            sha256: w.env.parseRequest.asset_sha256,
            page: n,
            rects: linesOnPage(TURNED_PAGES[n - 1]!) as [
              number,
              number,
              number,
              number,
            ][],
          },
        },
      },
      note: `第 ${n} 页的这两行。`,
    },
    "mcp:web-key",
  );
  const chip = w.page.locator(".reader-progress-slot .progress-chip"),
    open = w.page
      .getByRole("region", { name: "进行中" })
      .getByRole("button", { name: "打开", exact: true });
  // Folded to its chip, or still open from the place shown before.
  await chip.or(open).first().waitFor();
  if (await chip.isVisible()) await chip.click();
  await open.click();
  await open.waitFor({ state: "detached" });
}
const watched = (page: Page) =>
  page.evaluate(() => {
    const { lines, held } = (window as unknown as { watched: Watched }).watched;
    return { lines, held: held.length };
  });
/** Page `n` and its neighbours drawn, in points of the shown page: how far the line is from the words, and the words from the reading line. */
async function distances(page: Page, n: number) {
  for (const near of [n - 1, n, n + 1])
    await page.locator(drawnSheet(near)).waitFor();
  const spec = TURNED_PAGES[n - 1]!,
    box = (await page.locator(sheet(n)).boundingBox())!,
    scale = box.width / shownWidth(spec),
    [first, second] = linesOnPage(spec) as [number[], number[]];
  // The words are where the page is known to have them.
  const words = (await page
    .locator(`${sheet(n)} .textLayer span`, { hasText: LINES[0] })
    .boundingBox())!;
  expect(Math.abs((words.y - box.y) / scale - first[1]!)).toBeLessThan(
    5 * spec.unit,
  );
  const line = (await watched(page)).lines.at(-1)!;
  expect(line.page).toBe(n);
  const top = (parseFloat(line.top) / 100) * (box.height / scale),
    bottom = top + (parseFloat(line.height) / 100) * (box.height / scale);
  const readingLine = await page.evaluate(() => {
    const body = document.querySelector<HTMLElement>(".reader-engine-body")!,
      rule =
        document.querySelector<HTMLElement>(".reader-page-header")
          ?.offsetHeight ?? 0;
    return (
      body.getBoundingClientRect().top +
      rule +
      (body.clientHeight - rule) * 0.28
    );
  });
  return {
    top: top - first[1]!,
    bottom: bottom - second[1]! - second[3]!,
    readingLine: box.y + first[1]! * scale - readingLine,
    stood: line.stood,
  };
}
async function check(page: Page, n: number) {
  const off = await distances(page, n);
  console.info(`page ${n} (${TURNED_PAGES[n - 1]!.name})`, off);
  if (SHOTS) {
    await mkdir(SHOTS, { recursive: true });
    await page.screenshot({ path: join(SHOTS, `page-${n}.png`) });
  }
  // The line is as high as the two lines of digits, and beside them.
  expect.soft(Math.abs(off.top), `page ${n}, top`).toBeLessThan(1);
  expect.soft(Math.abs(off.bottom), `page ${n}, bottom`).toBeLessThan(1);
  expect.soft(Math.abs(off.readingLine), `page ${n}, desk`).toBeLessThan(3);
  // Drawing the neighbours at their own sizes is not the reader's scroll.
  expect.soft(off.stood ?? 3000, `page ${n}, stood`).toBeGreaterThan(2900);
}

it("puts the line beside the words and the words on the reading line, on a page drawn already and on one far away, each of its own size", async () => {
  const w = await openPdf();
  try {
    await show(w, 2);
    await check(w.page, 2);
    // Far away: not drawn, its placeholder as large as the first page.
    expect(await w.page.locator(drawnSheet(5)).count()).toBe(0);
    await show(w, 5);
    await check(w.page, 5);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180_000);

it("moves nobody once a page's size arrives: not who scrolled meanwhile, was shown another place or reads beside the line", async () => {
  const w = await openPdf();
  try {
    const page = w.page,
      at = () =>
        page.locator(".reader-engine-body").evaluate((e) => e.scrollTop);
    const hold = (n: number) =>
      page.evaluate((n) => {
        (window as unknown as { watched: Watched }).watched.hold = n;
      }, n);
    const release = async () => {
      await page.evaluate(() => {
        const { watched } = window as unknown as { watched: Watched };
        watched.hold = null;
        for (const send of watched.held.splice(0)) send();
      });
      await page.waitForTimeout(1000);
    };
    await show(w, 2);
    await hold(7);
    await show(w, 7);
    await expect.poll(async () => (await watched(page)).held).toBe(1);
    const desk = (await page.locator(".reader-engine-body").boundingBox())!;
    await page.mouse.move(desk.x + desk.width / 2, desk.y + desk.height / 2);
    const from = await at();
    await page.mouse.wheel(0, -120);
    await expect.poll(at).toBeLessThan(from - 100);
    await page.waitForTimeout(300);
    const scrolled = await at();
    await release();
    expect(Math.abs((await at()) - scrolled)).toBeLessThan(2);

    await hold(8);
    await show(w, 8);
    await expect.poll(async () => (await watched(page)).held).toBe(1);
    await show(w, 2);
    const shown = await at();
    await release();
    expect(Math.abs((await at()) - shown)).toBeLessThan(2);
    expect((await watched(page)).lines.map((line) => line.page)).toEqual([
      2, 2,
    ]);

    // The page above takes its own size with the line already standing: the
    // place stays, and so does the line.
    await hold(4);
    await show(w, 5);
    await expect
      .poll(async () => (await watched(page)).lines.at(-1)!.page)
      .toBe(5);
    await page.locator(drawnSheet(5)).waitFor();
    const top = async () => (await page.locator(sheet(5)).boundingBox())!.y,
      [stood, below] = [await top(), await at()];
    await release();
    await page.locator(drawnSheet(4)).waitFor();
    expect(Math.abs((await at()) - below)).toBeGreaterThan(50);
    expect(Math.abs((await top()) - stood)).toBeLessThan(2);
    expect((await watched(page)).lines.at(-1)!.stood ?? 3000).toBeGreaterThan(
      2900,
    );
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180_000);
