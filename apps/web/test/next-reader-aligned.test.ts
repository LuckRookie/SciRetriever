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
 * ADR 0076, reading-experience 3.4.1 and 3.5: a translation aligned with
 * its original by chunk. In 对照 the pair under the pointer shows on both
 * sides; a selection on aligned translation marks the paired original
 * words; a mark shows under the paired translated words. Where a unit has
 * no alignment, the translation is only copied, as before.
 */
const SHOTS = process.env.SCIRETRIEVER_ALIGNED_SHOTS;
const FIRST =
  "Nitrogen-rich salts were heated slowly and their decomposition was recorded twice.";
const SECOND = "The second paragraph keeps its translation without pairs.";
const TEXT = `# Results\n\n${FIRST}\n\n${SECOND}`;
const T1 = "富氮盐被缓慢加热，其分解被记录了两次。";
/** Original phrase ↔ translated phrase, in the first paragraph. */
const CHUNKS: readonly (readonly [string, string])[] = [
  ["Nitrogen-rich salts", "富氮盐"],
  ["were heated slowly", "被缓慢加热"],
  ["and their decomposition", "其分解"],
  ["was recorded twice", "被记录了两次"],
];
const bytes = (s: string) => Buffer.byteLength(s);
/** A chunk's UTF-8 range in `text` from `offset` bytes on. */
const span = (text: string, word: string, offset = 0) => {
  const at = text.indexOf(word);
  if (at < 0) throw new Error(`${word} not in ${text}`);
  return [
    offset + bytes(text.slice(0, at)),
    offset + bytes(text.slice(0, at + word.length)),
  ] as const;
};
/** The marks requests the page sends, with their bodies. */
const writes = (page: Page) => {
  const sent: { operation: string; request: Record<string, unknown> }[] = [];
  page.on("request", (request) => {
    if (!request.url().includes("/api/v1/maintenance/marks")) return;
    const body = (
      request.postDataJSON() as {
        request?: { operation?: string; request?: Record<string, unknown> };
      } | null
    )?.request;
    if (body?.operation && body.operation !== "list")
      sent.push({ operation: body.operation, request: body.request ?? {} });
  });
  return sent;
};
/** The words each range of a CSS highlight holds. */
const highlighted = (page: Page, name: string) =>
  page.evaluate(
    (name) =>
      [...((CSS.highlights.get(name) as Set<Range> | undefined) ?? [])].map(
        (r) => r.toString(),
      ),
    name,
  );
/** The middle of `words` in the first element under `selector` that holds them. */
const pointOf = (page: Page, selector: string, words: string) =>
  page.evaluate(
    ({ selector, words }) => {
      for (const el of document.querySelectorAll(selector)) {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          const at = (n as Text).data.indexOf(words);
          if (at < 0) continue;
          const range = document.createRange();
          range.setStart(n, at);
          range.setEnd(n, at + words.length);
          const r = range.getClientRects()[0]!;
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }
      }
      throw new Error(`${words} not shown`);
    },
    { selector, words },
  );
/** Selects `from` to the end of `to` within one text node under `selector`. */
const select = (page: Page, selector: string, from: string, to: string) =>
  page.evaluate(
    ({ selector, from, to }) => {
      for (const el of document.querySelectorAll(selector)) {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          const text = (n as Text).data,
            a = text.indexOf(from),
            b = text.indexOf(to, Math.max(0, a));
          if (a < 0 || b < 0) continue;
          const range = document.createRange();
          range.setStart(n, a);
          range.setEnd(n, b + to.length);
          getSelection()!.removeAllRanges();
          getSelection()!.addRange(range);
          const host = n.parentElement!;
          host.dispatchEvent(
            new PointerEvent("pointerdown", { bubbles: true }),
          );
          host.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
          return;
        }
      }
      throw new Error(`${from}…${to} not shown`);
    },
    { selector, from, to },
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

it("pairs the reading copy's translation with its original, marks the original from the translation and draws marks on it (ADR 0076, reading-experience 3.4.1)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    translation: false,
    setup: async (env) => env.setText(TEXT),
  });
  try {
    const page = w.page,
      paper = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    const sent = writes(page);
    await storedTranslation(page, { state: "complete" });
    // The served text and its segments, to write the pairs in their bytes.
    let markdown = "";
    const segments: {
      segment_id: string;
      kind: string;
      start_utf8: number;
      end_utf8: number;
    }[] = [];
    await page.route(
      (url) => url.pathname === "/api/v1/query/document-segments",
      async (route) => {
        const response = await route.fetch();
        const value = await response.json();
        for (const s of value.result.segments as typeof segments)
          if (!segments.some((x) => x.segment_id === s.segment_id))
            segments.push(s);
        await route.fallback();
      },
    );
    await page.route(
      (url) => url.pathname === "/api/v1/query/document-slice",
      async (route) => {
        const body = route.request().postDataJSON() as {
          request: { text?: string };
        };
        if (body.request.text && body.request.text !== "original")
          return route.fallback();
        const response = await route.fetch();
        const value = await response.json();
        if (value.result?.actual_range?.start_utf8 === 0)
          markdown = value.result.text as string;
        await route.fulfill({ response, json: value });
      },
    );
    await page.route(
      (url) => url.pathname === "/api/v1/query/document-translation",
      async (route) => {
        const response = await route.fetch();
        const value = await response.json();
        const whole = Buffer.from(markdown);
        const units = segments
          .filter((s) => s.kind === "heading" || s.kind === "text")
          .map((s) => {
            const text = whole
              .subarray(s.start_utf8, s.end_utf8)
              .toString("utf8");
            const first = text.includes("Nitrogen-rich");
            return {
              unit_id: s.segment_id,
              segment_ids: [s.segment_id],
              translation: first
                ? T1
                : s.kind === "heading"
                  ? "结果"
                  : "第二段保留译文，但没有对应。",
              alignment: first
                ? {
                    pairs: CHUNKS.map(([source, translation]) => ({
                      source: [span(text, source, s.start_utf8)],
                      translation: [span(T1, translation)],
                    })),
                  }
                : null,
            };
          });
        value.result = {
          ...value.result,
          state: "complete",
          alignment_state: "partial",
          units,
          total: units.length,
          next_cursor: null,
        };
        await route.fulfill({ json: value });
      },
    );
    await page.goto(`${w.origin}/?literature=${paper}&reader=doc`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    await readerLanguage(page, "bilingual");
    const translation = ".reader-view:not([hidden]) .reading-translation";
    await page.locator(translation).filter({ hasText: "缓慢加热" }).waitFor();

    // 对看: on the translation, its pair on both sides; on the original too.
    const at = await pointOf(page, translation, "缓慢加热");
    await page.mouse.move(at.x, at.y);
    await expect
      .poll(async () => (await highlighted(page, "align-pair")).sort())
      .toEqual(["were heated slowly", "被缓慢加热"].sort());
    if (SHOTS)
      await page.screenshot({ path: join(SHOTS, "aligned-doc-pair.png") });
    const there = await pointOf(
      page,
      ".reader-view:not([hidden]) section[data-byte-start] > p",
      "decomposition",
    );
    await page.mouse.move(there.x, there.y);
    await expect
      .poll(async () => (await highlighted(page, "align-pair")).sort())
      .toEqual(["and their decomposition", "其分解"].sort());
    await page.mouse.move(5, 450);
    await expect.poll(() => highlighted(page, "align-pair")).toEqual([]);

    // A selection on the aligned translation: 划线, 笔记, 复制; the mark is
    // the original's paired words.
    await select(page, translation, "缓慢加热", "其分解");
    const bar = page.getByRole("toolbar", { name: "选中文字" });
    await bar.waitFor();
    expect(await bar.getByRole("button", { name: "写笔记" }).count()).toBe(1);
    expect(await bar.getByRole("button", { name: "复制" }).count()).toBe(1);
    expect(await bar.getByRole("button", { name: "复制为引用" }).count()).toBe(
      0,
    );
    const made = page.waitForResponse(
      (r) =>
        r.url().includes("/api/v1/maintenance/marks") &&
        (r.request().postData() ?? "").includes('"operation":"create"'),
    );
    await page.keyboard.press("3");
    await made;
    const mark = sent.find((s) => s.operation === "create")!.request as {
      quote: string;
      document: { start_utf8: number; end_utf8: number };
    };
    expect(mark.quote).toBe("were heated slowly and their decomposition");
    const first = segments.find((s) =>
      Buffer.from(markdown)
        .subarray(s.start_utf8, s.end_utf8)
        .toString()
        .includes("Nitrogen-rich"),
    )!;
    expect(mark.document.start_utf8).toBeLessThanOrEqual(first.start_utf8);
    expect(mark.document.end_utf8).toBeGreaterThanOrEqual(first.end_utf8);
    // Drawn on the original and under the paired translated words.
    await expect
      .poll(async () => (await highlighted(page, "mark-green")).sort())
      .toEqual(
        [
          "其分解",
          "被缓慢加热",
          "were heated slowly and their decomposition",
        ].sort(),
      );
    await page.evaluate(() => getSelection()!.removeAllRanges());
    // The pair's ground in each of the seven themes, beside a mark and a
    // selection, so the three are told apart.
    if (SHOTS) {
      const shown = await pointOf(page, translation, "富氮盐");
      for (const theme of [
        "light",
        "oldbook",
        "xuan",
        "bean",
        "eink",
        "dark",
        "candle",
      ]) {
        await page.evaluate((theme) => {
          document.documentElement.dataset.theme = theme;
          const text = [
            ...document.querySelectorAll(
              ".reader-view:not([hidden]) section[data-byte-start] > p",
            ),
          ]
            .map((p) => p.firstChild as Text)
            .find((t) => t?.data.includes("recorded twice"))!;
          const at = text.data.indexOf("recorded twice");
          const range = document.createRange();
          range.setStart(text, at);
          range.setEnd(text, at + "recorded twice".length);
          getSelection()!.removeAllRanges();
          getSelection()!.addRange(range);
        }, theme);
        await page.mouse.move(shown.x + 1, shown.y);
        await page.mouse.move(shown.x, shown.y);
        await expect
          .poll(() => highlighted(page, "align-pair"))
          .toContain("富氮盐");
        await page.screenshot({
          path: join(SHOTS, `tint-${theme}.png`),
          clip: { x: 280, y: 180, width: 760, height: 240 },
        });
      }
      await page.evaluate(() => {
        document.documentElement.dataset.theme = "light";
        getSelection()!.removeAllRanges();
      });
      await page.mouse.move(5, 450);
    }

    // Without pairs: the translation is only copied.
    await select(page, translation, "第二段", "对应");
    await page.waitForTimeout(300);
    expect(await bar.count()).toBe(0);
    const second = await pointOf(page, translation, "保留译文");
    await page.mouse.click(second.x, second.y, { button: "right" });
    await page.locator(".ui-context-menu").waitFor();
    expect(await menuItems(page)).toEqual(["复制"]);
    await page.keyboard.press("Escape");
    await page.evaluate(() => getSelection()!.removeAllRanges());

    // The translation reading: the mark under the translated words, no
    // “批注 n” beside the aligned paragraph; pressing it opens the mark.
    await readerLanguage(page, "translation");
    await expect
      .poll(async () => (await highlighted(page, "mark-green")).sort())
      .toEqual(
        [
          "其分解",
          "被缓慢加热",
          "were heated slowly and their decomposition",
        ].sort(),
      );
    expect(
      await page
        .locator(".reader-view:not([hidden]) .reading-translation-marks")
        .count(),
    ).toBe(0);
    if (SHOTS)
      await page.screenshot({ path: join(SHOTS, "aligned-doc-mark.png") });
    const drawn = await pointOf(page, translation, "其分解");
    await page.mouse.click(drawn.x, drawn.y);
    await page.getByRole("toolbar", { name: "批注" }).waitFor();
    // No 对看 in the translation reading.
    await page.mouse.move(at.x + 1, drawn.y);
    await page.waitForTimeout(200);
    expect(await highlighted(page, "align-pair")).toEqual([]);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 240_000);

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

it("pairs the PDF's translated page with the original page, marks the original from it and draws marks under its words (ADR 0076, reading-experience 3.5)", async () => {
  const w = await nextWorkspace({ ready: "body", translation: false });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    const sent = writes(page);
    await storedTranslation(page, { state: "complete" });
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator(spans).first().waitFor();
    const top = await regionOf(page, ["Synthetic"]),
      below = await regionOf(page, ["Version"]);
    const SOURCE = "Synthetic literature workbench",
      TRANSLATION = "合成文献工作台";
    // The layout (ADR 0083): each block on its own lines of the page.
    const title = letterPoints(top),
      version = letterPoints(below);
    await translatedLayout(page, {
      pages: [
        layoutPage(1, [
          {
            box: [title[0], title[1], 560, title[3] + 12],
            items: [
              layoutItem("title", [title], { right_x: 560, font_size: 14 }),
            ],
          },
          {
            box: [version[0], version[1], 560, version[3] + 12],
            items: [
              layoutItem("version", [version], {
                right_x: 560,
                font_size: 14,
              }),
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
                  leaf_id: "title",
                  type: "text",
                  role: "body",
                  region: top,
                  placement: "region",
                  source: SOURCE,
                  translation: TRANSLATION,
                  unit_id: "u-title",
                  translation_start: 0,
                  translation_end: bytes(TRANSLATION),
                  source_start: 100,
                  source_end: 100 + bytes(SOURCE),
                },
                {
                  leaf_id: "version",
                  type: "text",
                  role: "body",
                  region: below,
                  placement: "region",
                  source: "Version: published",
                  translation: "版本：已出版",
                  unit_id: "u-version",
                  translation_start: 0,
                  translation_end: bytes("版本：已出版"),
                  source_start: 200,
                  source_end: 218,
                },
              ],
              alignments: {
                "u-title": [
                  {
                    source: [span(SOURCE, "Synthetic", 100)],
                    translation: [span(TRANSLATION, "合成")],
                  },
                  {
                    source: [span(SOURCE, "literature workbench", 100)],
                    translation: [span(TRANSLATION, "文献工作台")],
                  },
                ],
              },
            },
          },
        });
      },
    );
    await readerLanguage(page, "bilingual");
    const twin = ".reading-pdf-page[data-pdf-page='1'] > .ft-twin";
    await page
      .locator(`${twin}[data-state='ready'] .ft-block`)
      .first()
      .waitFor();

    // 对看 from the translated page, and from the original's words.
    // The page is drawn sharp again a moment after it shows: the pointer
    // moves a little while the pair is read.
    let jitter = 0;
    const pairUnder = async (p: { x: number; y: number }) => {
      jitter = 1 - jitter;
      await page.mouse.move(p.x + jitter, p.y);
      await page.waitForTimeout(50);
      return (await highlighted(page, "align-pair")).sort();
    };
    const onTwin = await pointOf(page, `${twin} .ft-block`, "文献工作台");
    await expect
      .poll(() => pairUnder(onTwin))
      .toEqual(["literature workbench", "文献工作台"].sort());
    if (SHOTS) {
      await page.screenshot({ path: join(SHOTS, "aligned-pdf-pair.png") });
      // The PDF's pages are white paper at night too: the day's wash there.
      await page.evaluate(
        () => (document.documentElement.dataset.theme = "dark"),
      );
      await expect
        .poll(() => pairUnder(onTwin))
        .toEqual(["literature workbench", "文献工作台"].sort());
      await page.screenshot({
        path: join(SHOTS, "tint-pdf-dark.png"),
        clip: { x: 0, y: 100, width: 1440, height: 160 },
      });
      await page.evaluate(
        () => (document.documentElement.dataset.theme = "light"),
      );
    }
    const onOriginal = await pointOf(page, spans, "Synthetic");
    await expect
      .poll(() => pairUnder({ x: onOriginal.x - 20, y: onOriginal.y }))
      .toEqual(["Synthetic", "合成"].sort());
    await page.mouse.move(5, 450);
    await expect.poll(() => highlighted(page, "align-pair")).toEqual([]);

    // A selection on the aligned block marks the original's paired words.
    await select(page, `${twin} .ft-block`, "文献", "工作台");
    const bar = page.getByRole("toolbar", { name: "选中文字" });
    await bar.waitFor();
    expect(await bar.getByRole("button", { name: "复制为引用" }).count()).toBe(
      0,
    );
    const made = page.waitForResponse(
      (r) =>
        r.url().includes("/api/v1/maintenance/marks") &&
        (r.request().postData() ?? "").includes('"operation":"create"'),
    );
    await page.keyboard.press("3");
    await made;
    const mark = sent.find((s) => s.operation === "create")!.request as {
      quote: string;
      pdf: { page: number; rects: [number, number, number, number][] };
    };
    expect(mark.quote).toBe("literature workbench");
    expect(mark.pdf.page).toBe(1);
    for (const [x, , rw] of mark.pdf.rects)
      expect(x + rw).toBeLessThanOrEqual(613);
    // Drawn on the original page, and under the paired translated words
    // without the block's bar.
    await page
      .locator(
        '.reading-pdf-page[data-pdf-page="1"] > .mark-under .mark-highlight[data-color="green"]',
      )
      .first()
      .waitFor();
    await expect
      .poll(() => highlighted(page, "ft-mark-green"))
      .toEqual(["文献工作台"]);
    expect(await page.locator(`${twin} .ft-bar`).count()).toBe(0);
    await page.evaluate(() => getSelection()!.removeAllRanges());
    if (SHOTS)
      await page.screenshot({ path: join(SHOTS, "aligned-pdf-mark.png") });
    // Pressed, the mark's note opens.
    const drawn = await pointOf(page, `${twin} .ft-block`, "工作台");
    await page.mouse.click(drawn.x, drawn.y);
    const pop = page.getByRole("dialog", { name: "本段的 1 条批注" });
    await pop.waitFor();
    await page.keyboard.press("Escape");
    await pop.waitFor({ state: "detached" });

    // Without pairs: copied only.
    await select(page, `${twin} .ft-block`, "版本", "出版");
    await page.waitForTimeout(300);
    expect(await bar.count()).toBe(0);
    const plain = await pointOf(page, `${twin} .ft-block`, "已出版");
    await page.mouse.click(plain.x, plain.y, { button: "right" });
    await page.locator(".ui-context-menu").waitFor();
    expect(await menuItems(page)).toEqual(["复制"]);
    await page.keyboard.press("Escape");
    await page.evaluate(() => getSelection()!.removeAllRanges());

    // Over the original (只看译文) there is no 对看.
    await readerLanguage(page, "translation");
    await expect
      .poll(() =>
        page.locator(".reading-pdf-pages[data-fulltext='only']").count(),
      )
      .toBe(1);
    const over = await pointOf(page, `${twin} .ft-block`, "文献工作台");
    await page.mouse.move(over.x, over.y);
    await page.waitForTimeout(200);
    expect(await highlighted(page, "align-pair")).toEqual([]);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 240_000);
