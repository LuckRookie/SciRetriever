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
 * Reading-experience 3.5 “译文页上的选字与菜单”: the translated PDF page
 * reads and copies like the reading copy's translation. A selection stays
 * on the translated page and has only “复制”; a block's menu copies it,
 * quotes its original and shows the original; the marking tools do nothing
 * there.
 */
const SHOTS = process.env.SCIRETRIEVER_TRANSLATED_SELECT_SHOTS;
const spans = '.reading-pdf-page[data-pdf-page="1"] .textLayer span';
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
const menuItems = (page: Page) =>
  page
    .locator(".ui-context-menu")
    .getByRole("menuitem")
    .evaluateAll((list) =>
      list.map((item) =>
        (item.querySelector('[slot="label"]')?.textContent ?? "").trim(),
      ),
    );
const copied = (page: Page) =>
  page.evaluate(() => (window as unknown as { copied: string[] }).copied);

it("lets the translated page be selected and copied, with the reading copy's block menu, and keeps marks off it (reading-experience 3.5)", async () => {
  const w = await nextWorkspace({ ready: "body", translation: false });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    // What is copied, read back without the system clipboard.
    await page.addInitScript(() => {
      const list: string[] = [];
      (window as unknown as { copied: string[] }).copied = list;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: (text: string) => {
            list.push(text);
            return Promise.resolve();
          },
        },
      });
    });
    await storedTranslation(page, { state: "complete" });
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator(spans).first().waitFor();
    const top = await regionOf(page, ["Synthetic", "DOI"]);
    // The layout (ADR 0083): each block on its own lines of the page.
    const title = letterPoints(await regionOf(page, ["Synthetic"])),
      doi = letterPoints(await regionOf(page, ["DOI"])),
      version = letterPoints(await regionOf(page, ["Version"]));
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
          region: number[] | null,
          placement: "region" | "text-layer",
          source: string,
          translation: string,
        ) => ({
          leaf_id: leaf,
          type: "text",
          role: "body",
          region,
          placement,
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
              blocks:
                request.page_index === 0
                  ? [
                      block(
                        "top",
                        top,
                        "region",
                        "Synthetic literature workbench DOI: 10.5555/sciretriever.fixture",
                        "合成文献工作台　编号：10.5555/sciretriever.fixture",
                      ),
                      // No region: placed by the layout (its lines), its original likewise.
                      block(
                        "below",
                        null,
                        "text-layer",
                        "Version: published",
                        "版本：已出版",
                      ),
                    ]
                  : [],
            },
          },
        });
      },
    );
    await readerLanguage(page, "bilingual");
    const twin = page.locator(".ft-twin[data-state='ready']").first();
    await twin.waitFor();
    const first = twin.locator('.ft-block[data-leaf-id="top"]'),
      second = twin.locator('.ft-block[data-leaf-id="below"]');
    await first.waitFor();
    await second.waitFor();
    const toolbar = page.getByRole("toolbar", { name: "选中文字" });

    // Selected with the mouse: the translation's words, no selection bar.
    const box = (await first.boundingBox())!;
    const y = box.y + Math.min(8, box.height / 2);
    await page.mouse.move(box.x + 2, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, y, { steps: 4 });
    await page.mouse.move(box.x + box.width - 2, y, { steps: 4 });
    await page.mouse.up();
    const chosen = await page.evaluate(() => getSelection()!.toString());
    expect(chosen).toContain("合成文献");
    await page.waitForTimeout(300);
    expect(await toolbar.count()).toBe(0);
    if (SHOTS)
      await page.screenshot({ path: join(SHOTS, "translated-selected.png") });
    // Its menu: “复制” only.
    await page.mouse.click(box.x + 20, y, { button: "right" });
    await page.locator(".ui-context-menu").waitFor();
    expect(await menuItems(page)).toEqual(["复制"]);
    await page.keyboard.press("Escape");
    await page.locator(".ui-context-menu").waitFor({ state: "detached" });

    // Dragged on to the original page, the selection stays on the translation.
    const original = (await page
      .locator(spans)
      .filter({ hasText: "Synthetic" })
      .first()
      .boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(original.x + 4, original.y + original.height / 2, {
      steps: 8,
    });
    await page.mouse.up();
    const across = await page.evaluate(() => getSelection()!.toString());
    expect(across).not.toMatch(/Synthetic|workbench/u);
    // And from the original page on to the translation: the original only.
    await page.mouse.move(original.x + 2, original.y + original.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, y, { steps: 8 });
    await page.mouse.up();
    const back = await page.evaluate(() => getSelection()!.toString());
    expect(back).toContain("Synthetic");
    expect(back).not.toContain("合成");
    await page.evaluate(() => getSelection()!.removeAllRanges());

    // A block's menu: copy it, quote its original, show the original;
    // then the reading part and the paper part, as on the PDF page.
    const second0 = (await second.boundingBox())!;
    await page.mouse.click(second0.x + 6, second0.y + second0.height / 2, {
      button: "right",
    });
    await page.locator(".ui-context-menu").waitFor();
    const items = await menuItems(page);
    expect(items.slice(0, 3)).toEqual([
      "复制本段",
      "复制本段为引用",
      "在原文中查看",
    ]);
    expect(items).not.toContain("划线");
    expect(items).not.toContain("翻译本段");
    expect(items).not.toContain("跳到页码");
    expect(items.slice(-3)).toEqual([
      "关闭本文献",
      "关闭其他文献",
      "关闭所有文献",
    ]);
    if (SHOTS)
      await page.screenshot({ path: join(SHOTS, "translated-menu.png") });
    await page
      .locator(".ui-context-menu")
      .getByRole("menuitem", { name: "复制本段", exact: true })
      .click();
    await expect
      .poll(async () => (await copied(page)).at(-1))
      .toBe("版本：已出版");
    await page.mouse.click(second0.x + 6, second0.y + second0.height / 2, {
      button: "right",
    });
    await page
      .locator(".ui-context-menu")
      .getByRole("menuitem", { name: "复制本段为引用" })
      .click();
    await expect
      .poll(async () => (await copied(page)).at(-1) ?? "")
      .toContain("Version: published");
    const quotation = (await copied(page)).at(-1)!;
    expect(quotation).not.toContain("已出版");
    expect(quotation).toMatch(/p\. ?1|第 ?1 ?页/u);

    // “在原文中查看”: the original block, with the 2 px line left of it.
    await page.mouse.click(box.x + 20, y, { button: "right" });
    await page
      .locator(".ui-context-menu")
      .getByRole("menuitem", { name: "在原文中查看" })
      .click();
    const line = page.locator(
      '.reading-pdf-page[data-pdf-page="1"] > .reading-pdf-locator',
    );
    await line.waitFor();
    const at = await line.evaluate((el) => ({
      top: Number.parseFloat(el.style.top),
      width: el.getBoundingClientRect().width,
    }));
    expect(Math.abs(at.top - top[1]! / 10)).toBeLessThan(0.2);
    expect(at.width).toBe(2);
    if (SHOTS)
      await page.screenshot({ path: join(SHOTS, "translated-original.png") });
    await line.waitFor({ state: "detached", timeout: 6000 });

    // The region tool does nothing on the translated page: no box, no crosshair.
    await page.keyboard.press("r");
    await expect
      .poll(() =>
        page.locator(".reader-engine-body[data-mark-tool='region']").count(),
      )
      .toBe(1);
    expect(await first.evaluate((el) => getComputedStyle(el).cursor)).not.toBe(
      "crosshair",
    );
    await page.mouse.move(box.x + 4, box.y + 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 4, box.y + box.height - 2, {
      steps: 6,
    });
    expect(await page.locator(".mark-marquee").count()).toBe(0);
    await page.mouse.up();
    await page.waitForTimeout(300);
    expect(await page.getByRole("dialog", { name: /框选/u }).count()).toBe(0);
    await page.keyboard.press("r");

    // Over the original, “在原文中查看” brings the original back first.
    await readerLanguage(page, "translation");
    await expect
      .poll(() =>
        page.locator(".reading-pdf-pages[data-fulltext='only']").count(),
      )
      .toBe(1);
    const over = page.locator(
      '.ft-twin[data-state="ready"] .ft-block[data-leaf-id="top"]',
    );
    await over.waitFor();
    await over.click({ button: "right", position: { x: 20, y: 4 } });
    await page
      .locator(".ui-context-menu")
      .getByRole("menuitem", { name: "在原文中查看" })
      .click();
    await expect
      .poll(() => page.locator(".reading-pdf-pages[data-fulltext]").count())
      .toBe(0);
    await line.waitFor();
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);
