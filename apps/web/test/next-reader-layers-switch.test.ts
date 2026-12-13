import type { Page } from "playwright";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import {
  LAYERS_POINTS,
  LAYERS_TEXT,
  longLayersText,
  storedLayers,
} from "./stored-layers.js";

/**
 * Going between 概览, 脉络 and 全文 (reading-experience 3.3.1) quickly and
 * on a long paper: layers chosen faster than a change runs end on the last
 * one chosen, without the page sending itself back and forth; and a layer
 * the sheet has shown before is shown again from what it kept, not set and
 * laid out anew, so its cost does not grow with the paper.
 */
const sheet = ".reader-view:not([hidden])[data-view='doc']";
const shows = (page: Page, layer: string) =>
  page.locator(`${sheet}[data-layer="${layer}"]`).waitFor();
const settled = (page: Page) =>
  page.waitForFunction(() => !document.querySelector(".rl-stage > *"));
/** Presses the stops of the depth bar one after another, `frames` animation frames apart. */
const pressAll = (page: Page, steps: readonly (readonly [string, number])[]) =>
  page.evaluate(
    (steps) =>
      new Promise<void>((done) => {
        const tab = (name: string) =>
          [
            ...document.querySelectorAll<HTMLElement>(
              '[role="tablist"][aria-label="阅读详略"] [role="tab"]',
            ),
          ].find((t) => t.textContent === name)!;
        const next = (i: number) => {
          if (i >= steps.length) return done();
          const [name, frames] = steps[i]!;
          tab(name).click();
          let left = frames;
          const wait = () =>
            left-- > 0 ? requestAnimationFrame(wait) : next(i + 1);
          wait();
        };
        next(0);
      }),
    steps,
  );

it("ends on the layer chosen last when layers are chosen faster than a change runs (reading-experience 3.3.1)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    setup: async (env) => env.setText(LAYERS_TEXT),
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });
    await storedLayers(page, { translated: false });
    await page.goto(`${w.origin}/?literature=${id}&reader=doc`);
    await shows(page, "full");
    await expect
      .poll(() => page.locator(`${sheet} .rl-side .rl-pi`).count())
      .toBe(LAYERS_POINTS.length);
    // Each press ends the change the one before began.
    await pressAll(page, [
      ["概览", 2],
      ["脉络", 1],
      ["全文", 2],
      ["概览", 0],
      ["脉络", 2],
    ]);
    await settled(page);
    await shows(page, "outline");
    // Nothing sends the address back to a layer passed on the way.
    await page.waitForTimeout(1500);
    await shows(page, "outline");
    expect(new URL(page.url()).searchParams.get("layer")).toBe("outline");
    await expect
      .poll(() =>
        page
          .getByRole("tablist", { name: "阅读详略" })
          .getByRole("tab", { name: "脉络", exact: true })
          .getAttribute("aria-selected"),
      )
      .toBe("true");
    expect(await page.getByText("当前页面未能显示").count()).toBe(0);
    expect(errors.filter((e) => /#185|Maximum update depth/u.test(e))).toEqual(
      [],
    );
    expect(errors).toEqual([]);
    // The sheet still answers: 全文 again, with every note in its margin.
    await pressAll(page, [["全文", 0]]);
    await settled(page);
    await shows(page, "full");
    await expect
      .poll(() => page.locator(`${sheet} .rl-side .rl-pi`).count())
      .toBe(LAYERS_POINTS.length);
  } finally {
    await w.close();
  }
}, 180_000);

it("shows a layer it has shown before from what it kept, not set anew, on a long paper (reading-experience 3.3.1)", async () => {
  const copies = 12;
  const w = await nextWorkspace({
    ready: "body",
    setup: async (env) => env.setText(longLayersText(copies)),
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    await storedLayers(page, { translated: false, copies });
    await page.goto(`${w.origin}/?literature=${id}&reader=doc`);
    await shows(page, "full");
    const points = copies * LAYERS_POINTS.length;
    await expect
      .poll(() => page.locator(`${sheet} .rl-side .rl-pi`).count())
      .toBe(points);
    // Reading half way down.
    await page
      .locator(`${sheet} article > section[data-point]`)
      .nth(40)
      .evaluate((el) => {
        const body = el.closest<HTMLElement>(".reading-scroll")!;
        body.scrollTop += el.getBoundingClientRect().top - 300;
      });
    await page.waitForTimeout(300);
    /**
     * Presses a stop and counts the elements put into the full text and
     * into the leaf of 概览 and 脉络 until the change has run: the work that
     * grows with the paper.
     */
    const press = async (name: string, layer: string) => {
      await page.evaluate(() => {
        const scope = window as unknown as { __added?: number };
        scope.__added = 0;
        const size = (node: Node) =>
          node.nodeType === 1
            ? 1 + (node as Element).querySelectorAll("*").length
            : 0;
        const observer = new MutationObserver((records) => {
          for (const r of records) {
            const at =
              r.target instanceof Element ? r.target : r.target.parentElement;
            if (!at?.closest(".reading-article, .rl-col")) continue;
            for (const n of r.addedNodes) scope.__added! += size(n);
          }
        });
        observer.observe(
          document.querySelector(
            ".reader-view:not([hidden])[data-view='doc']",
          )!,
          { childList: true, subtree: true },
        );
        (window as unknown as { __stop?: () => void }).__stop = () => {
          for (const r of observer.takeRecords()) {
            const at =
              r.target instanceof Element ? r.target : r.target.parentElement;
            if (!at?.closest(".reading-article, .rl-col")) continue;
            for (const n of r.addedNodes) scope.__added! += size(n);
          }
          observer.disconnect();
        };
      });
      await pressAll(page, [[name, 0]]);
      await settled(page);
      await shows(page, layer);
      return page.evaluate(() => {
        (window as unknown as { __stop: () => void }).__stop();
        return (window as unknown as { __added: number }).__added;
      });
    };
    // The first time 脉络 is set, it is written out whole.
    const first = await press("脉络", "outline");
    expect(first).toBeGreaterThan(points * 4);
    const reading = await page
      .locator(`${sheet} .rl-gang[data-point]`)
      .evaluateAll((gangs) => {
        const third = innerHeight / 3;
        return gangs
          .map((g) => ({
            point: (g as HTMLElement).dataset.point!,
            d: Math.abs(g.getBoundingClientRect().top - third),
          }))
          .sort((a, b) => a.d - b.d)[0]!.point;
      });
    // Back to 全文 and to 脉络 again: nothing of either is set anew.
    const sentence = await page
      .locator(`${sheet} article .rl-ev`)
      .first()
      .evaluateHandle((el) => el);
    expect(await press("全文", "full")).toBeLessThan(20);
    expect(
      await sentence.evaluate(
        (el) => el.isConnected && !!el.closest(".reading-article"),
      ),
    ).toBe(true);
    await expect
      .poll(() => page.locator(`${sheet} .rl-side .rl-pi`).count())
      .toBe(points);
    expect(await press("脉络", "outline")).toBeLessThan(20);
    // The paragraph being read is still where it was read.
    const near = await page
      .locator(`${sheet} .rl-gang[data-point="${reading}"]`)
      .evaluate((g) => [
        g.getBoundingClientRect().top - innerHeight / 3,
        innerHeight / 3,
      ]);
    expect(Math.abs(near[0]!)).toBeLessThan(near[1]!);
    expect(
      await page.locator(`${sheet} .rl-leaf:not([hidden]) .rl-gang`).count(),
    ).toBe(points);
    // 概览 is written the first time, and 全文 is still kept.
    expect(await press("概览", "overview")).toBeGreaterThan(0);
    expect(await press("全文", "full")).toBeLessThan(20);
    // 概览 and 脉络 each keep their own leaf: a round between them, and
    // another, writes neither anew.
    const round = async () => [
      await press("概览", "overview"),
      await press("脉络", "outline"),
      await press("概览", "overview"),
    ];
    expect(await round()).toEqual([0, 0, 0]);
    const gang = await page
      .locator(`${sheet} .rl-leaf:not([hidden]) .rl-gang`)
      .first()
      .evaluateHandle((el) => el);
    expect(await round()).toEqual([0, 0, 0]);
    expect(await gang.evaluate((el) => el.isConnected)).toBe(true);
  } finally {
    await w.close();
  }
}, 180_000);

it("keeps both pages and the place read when 概览 and 脉络 change beside the PDF (reading-experience 3.3.1, 1.9)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    setup: async (env) => env.setText(LAYERS_TEXT),
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1600, height: 900 });
    await storedLayers(page, { translated: false });
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    // The reading copy beside the PDF has no margin: 全文 sets its notes
    // under their paragraphs and keeps them while 概览 or 脉络 shows.
    await page.locator('[data-ball="read"] .reader-ball').dblclick();
    await shows(page, "full");
    const go = async (name: string, layer: string) => {
      await pressAll(page, [[name, 0]]);
      await settled(page);
      await shows(page, layer);
    };
    await go("概览", "overview");
    const main = "[data-paired] > .reader-engine-body:not(.reader-beside)";
    await page.locator(main).evaluate((el) => (el.scrollTop = 400));
    /** Both pages' nodes and scroll; each note's height against a third of the desk. */
    const look = () =>
      page.evaluate((main) => {
        const body = document.querySelector<HTMLElement>(main)!,
          beside = document.querySelector<HTMLElement>(".reader-beside")!;
        const third = body.getBoundingClientRect().top + body.clientHeight / 3;
        const nodes = [body, beside, body.querySelector(".reading-article")];
        const scope = window as unknown as { kept?: (Element | null)[] };
        scope.kept ??= nodes;
        const notes = body.querySelectorAll<HTMLElement>(".rl-leaf .rl-gang");
        const top = (g: HTMLElement) => g.getBoundingClientRect().top - third;
        return {
          same: scope.kept.every((n, i) => !!n?.isConnected && n === nodes[i]),
          scroll: [body.scrollTop, beside.scrollTop],
          tops: Object.fromEntries(
            [...notes].map((g) => [g.dataset.point!, top(g)] as const),
          ),
        };
      }, main);
    const before = await look();
    await go("脉络", "outline");
    const outline = await look();
    // The note being read stays at its height; neither page is set up anew.
    expect(
      Object.entries(outline.tops).some(
        ([p, top]) => Math.abs(top - (before.tops[p] ?? NaN)) < 3,
      ),
    ).toBe(true);
    await go("概览", "overview");
    expect(await look()).toMatchObject({ same: true, scroll: before.scroll });
  } finally {
    await w.close();
  }
}, 180_000);
