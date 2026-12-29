import type { Page } from "playwright";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { readerPanel } from "./reader-controls.js";
import { observeMarkWrites } from "./reader-mark-writes.js";
import {
  LINES,
  linesOnPage,
  shownWidth,
  TURNED_PAGES,
  turnedPagesPdf,
} from "./turned-pages-fixture.js";

const sheet = (n: number) => `.reading-pdf-page[data-pdf-page="${n}"]`;
/** Page `n` drawn at the top of the desk: its corner and pixels per point. */
async function shown(page: Page, n: number) {
  const el = page.locator(sheet(n));
  // Pages above take their own size as they are drawn: settle on this one.
  await expect
    .poll(async () => {
      await el.evaluate((e) => e.scrollIntoView({ block: "start" }));
      return page.locator(`${sheet(n)}[data-rendered="true"] span`).count();
    })
    .toBeGreaterThan(0);
  const box = (await el.boundingBox())!;
  return { ...box, scale: box.width / shownWidth(TURNED_PAGES[n - 1]!) };
}
/**
 * Where what `selector` finds lies on page `n`, in points of the shown page.
 * Found and measured in one step (`evaluateAll` takes two): in between, marks
 * drawn anew would have left the page, and the page itself may move.
 */
async function placed(page: Page, n: number, selector: string) {
  await shown(page, n);
  return page.locator(sheet(n)).evaluate(
    (el, { selector, width }) => {
      const at = el.getBoundingClientRect(),
        scale = at.width / width;
      return [...el.querySelectorAll(selector)].map((e) => {
        const r = e.getBoundingClientRect();
        return {
          text: e.textContent,
          box: [r.x - at.x, r.y - at.y, r.width, r.height].map(
            (v) => v / scale,
          ),
        };
      });
    },
    { selector, width: shownWidth(TURNED_PAGES[n - 1]!) },
  );
}
const drawn = async (page: Page, n: number) =>
  (await placed(page, n, ".mark-highlight")).map(({ box }) => box);
/**
 * `rects` lie on `lines` (the digits' own height): the same ends along the
 * words, and across them no more than the font's box around the digits.
 */
function onLines(rects: number[][], page: (typeof TURNED_PAGES)[number]) {
  const lines = linesOnPage(page);
  expect(rects.length, page.name).toBe(lines.length);
  const [along, across] = page.sideways ? [1, 0] : [0, 1];
  // Lines of a sideways page are kept from the left, so the last one first.
  const kept = page.sideways ? [...rects].reverse() : rects;
  for (const [i, line] of lines.entries()) {
    const rect = kept[i]!.map((v) => v / page.unit),
      want = line.map((v) => v / page.unit);
    const says = `${page.name}, line ${i + 1}: ${rect.join(" ")}`;
    expect(Math.abs(rect[along]! - want[along]!), says).toBeLessThan(1.5);
    expect(Math.abs(rect[along + 2]! - want[along + 2]!), says).toBeLessThan(3);
    expect(rect[across]!, says).toBeLessThan(want[across]! + 0.5);
    expect(rect[across]!, says).toBeGreaterThan(want[across]! - 5);
    const end = (r: number[]) => r[across]! + r[across + 2]!;
    expect(end(rect), says).toBeGreaterThan(end(want) - 0.5);
    expect(end(rect), says).toBeLessThan(end(want) + 5);
  }
}

it("lays a highlight on the words of a page turned by /Rotate, enlarged by /UserUnit or cut by a CropBox: dragged over them, at another scale and after a reload", async () => {
  const w = await nextWorkspace({
    ready: "body",
    translation: false,
    core: { sourcePdf: turnedPagesPdf(), pageCount: TURNED_PAGES.length },
  });
  const marks = observeMarkWrites(w.page);
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(
      `${w.origin}/?literature=${w.env.parseRequest.literature_id}&reader=pdf`,
    );
    for (const [i, spec] of TURNED_PAGES.entries()) {
      const { x, y, scale } = await shown(page, i + 1);
      // From the first digit of one line to the last of the next, where they
      // are seen, as a person drags.
      const [a, b] = linesOnPage(spec) as [number[], number[]];
      const [from, to] = spec.sideways
        ? [
            [a[0]! + a[2]! / 2, a[1]! + 1],
            [b[0]! + b[2]! / 2, b[1]! + b[3]! - 1],
          ]
        : [
            [a[0]! + 1, a[1]! + a[3]! / 2],
            [b[0]! + b[2]! - 1, b[1]! + b[3]! / 2],
          ];
      await page.mouse.move(x + from![0]! * scale, y + from![1]! * scale);
      await page.mouse.down();
      await page.mouse.move(x + to![0]! * scale, y + to![1]! * scale, {
        steps: 8,
      });
      await page.mouse.up();
      await page.getByRole("toolbar", { name: "选中文字" }).waitFor();
      await page.keyboard.press("3");
      await expect.poll(() => marks.sent.length).toBe(i + 1);
      const made = marks.sent[i]!.request as {
        quote: string;
        pdf: { page: number; rects: number[][] };
      };
      expect(made.quote.replace(/\s/gu, ""), spec.name).toBe(LINES.join(""));
      expect(made.pdf.page).toBe(i + 1);
      onLines(made.pdf.rects, spec);
      await expect.poll(() => drawn(page, i + 1)).toHaveLength(2);
      onLines(await drawn(page, i + 1), spec);
    }
    const everyPage = async () => {
      for (const [i, spec] of TURNED_PAGES.entries()) {
        await expect.poll(() => drawn(page, i + 1)).toHaveLength(2);
        onLines(await drawn(page, i + 1), spec);
        // The words themselves are where the page shows them.
        const words = (await placed(page, i + 1, ".textLayer span")).filter(
          ({ text }) => text?.includes(LINES[0]),
        );
        expect(words, spec.name).toHaveLength(1);
        const [lx, ly] = linesOnPage(spec)[0]!;
        const off = [words[0]!.box[0]! - lx!, words[0]!.box[1]! - ly!];
        for (const d of off)
          expect(Math.abs(d), `${spec.name}: ${off.join(" ")}`).toBeLessThan(
            5 * spec.unit,
          );
      }
    };
    await page.keyboard.press("Control+-");
    await everyPage();
    await page.reload();
    await everyPage();

    // Jumps from the list, larger than the desk is wide: across the page too.
    await page.keyboard.press("Control+0");
    for (let i = 0; i < 3; i++) await page.keyboard.press("Control+=");
    await readerPanel(page, "批注");
    await page.getByRole("tab", { name: /^批注 \d/u }).click();
    const desk = (await page.locator(".reader-engine-body").boundingBox())!;
    for (const [i, spec] of TURNED_PAGES.entries()) {
      if (!spec.sideways) continue;
      await page
        .locator(".reader-engine-body")
        .evaluate((e) => e.scrollTo(0, 0));
      await page.locator(".mark-card").nth(i).click();
      const mark = page.locator(`${sheet(i + 1)} .mark-highlight`).first();
      await expect
        .poll(async () => {
          const box = await mark.boundingBox();
          return (
            !!box &&
            box.x >= desk.x &&
            box.x + box.width <= desk.x + desk.width &&
            box.y >= desk.y &&
            box.y + box.height <= desk.y + desk.height
          );
        })
        .toBe(true);
    }
    expect(w.errors).toEqual([]);
  } finally {
    marks.stop();
    await w.close();
  }
}, 240_000);
