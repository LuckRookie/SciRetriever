import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { storedTranslation } from "./stored-translation.js";

/**
 * Reading-experience 3.4.1 “划词翻译的译文”: the card's translation is
 * selected and copied with the mouse like any text, and a new selection is
 * not caught by the bar and the card of the one before.
 */
const SHOTS = process.env.SCIRETRIEVER_TRANSLATION_SHOTS;
const TRANSLATION = "测得的能量为 4.2 电子伏特，每个数值都附有不确定度。";
const chosen = (page: Page) =>
  page.evaluate(() => getSelection()!.toString().trim());
/** Opens the full text with a translation service that answers TRANSLATION. */
async function opened() {
  const w = await nextWorkspace({ ready: "body", layers: false });
  const page = w.page,
    id = w.env.parseRequest.literature_id;
  await page.setViewportSize({ width: 1440, height: 900 });
  // What Ctrl+C copies, without reading the system clipboard.
  await page.addInitScript(() => {
    const list: string[] = [];
    (window as unknown as { copies: string[] }).copies = list;
    addEventListener("copy", () => list.push(getSelection()!.toString()));
  });
  await storedTranslation(page);
  await page.route(
    (url) => url.pathname === "/api/translation",
    (route) =>
      route.request().method() === "POST"
        ? route.fulfill({
            json: {
              result: {
                translation: TRANSLATION,
                model: "synthetic/model",
                target_language: "zh-Hans",
                cached: false,
              },
            },
          })
        : route.fallback(),
  );
  await page.goto(`${w.origin}/?literature=${id}&reader=doc`);
  await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
  const paragraph = (text: string) =>
    page
      .locator(".reader-view:not([hidden]) article > section > p")
      .filter({ hasText: text })
      .first();
  const line = (await paragraph("measured").boundingBox())!;
  const bar = page.getByRole("toolbar", { name: "选中文字" }),
    card = page.getByLabel("划词翻译"),
    words = card.locator(".translation-text");
  // “The measured …” selected and translated in the card.
  await drag(
    page,
    { x: line.x + 2, y: line.y + 10 },
    { x: line.x + 160, y: line.y + 10 },
  );
  await bar.getByRole("button", { name: "翻译选中文字" }).click();
  await words.waitFor();
  await expect.poll(() => card.getAttribute("data-shown")).toBe("true");
  await page.waitForTimeout(300);
  return { w, page, bar, card, words, paragraph };
}
async function drag(
  page: Page,
  from: { x: number; y: number },
  to: { x: number; y: number },
) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up();
}

it("selects and copies the words of the 划词翻译 card (reading-experience 3.4.1)", async () => {
  const { w, page, bar, card, words } = await opened();
  try {
    const source = await chosen(page);
    expect(source).toContain("The measured");
    // Pressed beside the words, the card keeps the selection it translates.
    await card.locator(".translation-language").click();
    expect(await chosen(page)).toBe(source);
    // Dragged over, the translation's own words are selected and copied.
    const text = (await words.boundingBox())!;
    await drag(
      page,
      { x: text.x + 1, y: text.y + 10 },
      { x: text.x + 150, y: text.y + 10 },
    );
    const part = await chosen(page);
    expect(part.length).toBeGreaterThan(4);
    expect(TRANSLATION.startsWith(part)).toBe(true);
    await page.keyboard.press("Control+c");
    expect(
      await page.evaluate(() =>
        (window as unknown as { copies: string[] }).copies.at(-1),
      ),
    ).toBe(part);
    await page.mouse.dblclick(text.x + 8, text.y + 10);
    expect(await chosen(page)).not.toBe("");
    expect(TRANSLATION).toContain(await chosen(page));
    // Dragged past an edge of the card, the selection ends in its words.
    const box = (await card.boundingBox())!,
      from = { x: text.x + 120, y: text.y + 10 };
    const before = TRANSLATION.slice(0, 5);
    for (const [to, says] of [
      [{ x: text.x + 1, y: box.y - 40 }, before],
      [{ x: text.x + 1, y: box.y + 8 }, before],
      [{ x: box.x + box.width + 60, y: from.y }, TRANSLATION.slice(-5)],
      [{ x: text.x + 60, y: box.y + box.height + 40 }, null],
    ] as const) {
      // Pressed inside selected words, a drag would move them instead.
      await page.evaluate(() => getSelection()!.removeAllRanges());
      await drag(page, from, to);
      const got = await chosen(page);
      expect(got).not.toBe("");
      expect(TRANSLATION).toContain(got);
      if (says) expect(got).toContain(says);
    }
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "card.png") });
    // The card stays, and so does the bar with what its pens would mark.
    expect(await card.count()).toBe(1);
    expect(await bar.count()).toBe(1);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);

it("starts a new selection clear of the bar and the card before it (reading-experience 3.4.1)", async () => {
  const { w, page, bar, card, paragraph } = await opened();
  try {
    const over = (await card.boundingBox())!,
      next = (await paragraph("A synthetic conclusion").boundingBox())!;
    // Dragged from a paragraph below the card into where it lies.
    expect(next.y).toBeGreaterThan(over.y + over.height);
    await page.mouse.move(next.x + 60, next.y + next.height / 2);
    await page.mouse.down();
    await page.mouse.move(over.x + over.width / 2, over.y + over.height / 2, {
      steps: 12,
    });
    await page.mouse.up();
    await bar.waitFor();
    expect(await card.count()).toBe(0);
    expect(
      await page.evaluate(() => {
        const { anchorNode, focusNode } = getSelection()!;
        return [anchorNode, focusNode].map(
          (node) => !!node?.parentElement?.closest("article"),
        );
      }),
    ).toEqual([true, true]);
    expect(await chosen(page)).not.toMatch(/写注|重新翻译/u);
    // Selected words pressed and dragged are no new selection: the bar stays.
    await page.mouse.move(next.x + 20, next.y + next.height / 2);
    await page.mouse.down();
    await page.mouse.move(next.x + 40, next.y + next.height / 2 + 4, {
      steps: 4,
    });
    expect(await bar.count()).toBe(1);
    await page.mouse.up();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 120000);
