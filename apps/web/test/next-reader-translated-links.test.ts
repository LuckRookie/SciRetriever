import type { Page } from "playwright";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { readerLanguage } from "./reader-controls.js";
import {
  layoutItem,
  layoutPage,
  letterPoints,
  onePagePdf,
  type PdfAnnotation,
  storedTranslation,
  translatedLayout,
} from "./stored-translation.js";

/**
 * Reading-experience 3.5 “译文页上的链接” (Owner 2026-12-09: “翻译页面现在
 * 是没有链接的”): the original page's links on the translated page. A link
 * over kept print stays where it is; a link over a translated item's words
 * is laid on the same words in its translation (a number kept as it is);
 * a link over most of an item's lines makes the whole item the link; one
 * found nowhere is not laid. They hover, preview, jump and take the menu
 * as the original page's links do.
 */
const t = (x: number, y: number, text: string) =>
  `BT ${x} ${y} Td /F1 10 Tf (${text}) Tj ET`;
/** The page: a sentence with two links, a contents entry, a kept equation number, a link not found. */
const LINES = [
  t(72, 720, "Table 4"),
  t(120, 720, "and"),
  t(200, 720, "Kabsch, 1976"),
  t(280, 720, "give the details."),
  t(72, 690, "C.1"),
  t(96, 690, "Variational bounds . . . . . . . . . . . . . . . . ."),
  t(530, 690, "24"),
  t(520, 650, "\\(12\\)"),
  t(72, 670, "B"),
  t(96, 670, "Extended review"),
  t(72, 620, "See Section C."),
];
const LINKS = [
  { rect: [71, 716, 104, 729], to: [72, 700] },
  { rect: [199, 716, 266, 729], uri: "https://example.org/kabsch" },
  { rect: [70, 686, 542, 699], to: [72, 730] },
  { rect: [518, 646, 540, 659], uri: "https://example.org/eq12" },
  // A contents heading's link on its label and title only.
  { rect: [70, 666, 170, 679], to: [72, 730] },
  { rect: [88, 616, 130, 629], uri: "https://example.org/section" },
] as const;
const SHEET = '.reading-pdf-page[data-pdf-page="1"]';
const SPANS = `${SHEET} .textLayer span`;
const TWIN = `${SHEET} > .ft-twin`;
const pointsOf = async (page: Page, starts: string[]) =>
  letterPoints(
    await page.evaluate(
      ({ SPANS, SHEET, starts }) => {
        const sheet = document.querySelector(SHEET)!.getBoundingClientRect();
        const boxes = [...document.querySelectorAll<HTMLElement>(SPANS)]
          .filter((s) =>
            starts.some((w) => (s.textContent ?? "").startsWith(w)),
          )
          .map((s) => s.getBoundingClientRect());
        const x = (v: number) => ((v - sheet.left) / sheet.width) * 1000,
          y = (v: number) => ((v - sheet.top) / sheet.height) * 1000;
        return [
          x(Math.min(...boxes.map((b) => b.left))),
          y(Math.min(...boxes.map((b) => b.top))),
          x(Math.max(...boxes.map((b) => b.right))),
          y(Math.max(...boxes.map((b) => b.bottom))),
        ];
      },
      { SPANS, SHEET, starts },
    ),
  );
const block = (leaf: string, source: string, translation: string) => ({
  leaf_id: leaf,
  type: "text",
  role: "body",
  region: null,
  placement: "text-layer",
  source,
  translation,
});
/** The paper with its translated page beside it, its layout and clean page served. */
async function open() {
  const w = await nextWorkspace({
    ready: "body",
    translation: false,
    core: {
      sourcePdf: onePagePdf(
        LINES,
        LINKS.map((l) => ({ ...l }) as unknown as PdfAnnotation),
      ),
    },
  });
  const page = w.page,
    id = w.env.parseRequest.literature_id;
  await page.setViewportSize({ width: 1440, height: 900 });
  await storedTranslation(page, { state: "complete" });
  await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
  await page.locator(SPANS).first().waitFor();
  await page.locator(`${SHEET} > .pdf-links > .pdf-link`).first().waitFor();
  const ref = await pointsOf(page, ["Table 4", "and", "Kabsch", "give"]),
    toc = await pointsOf(page, ["C.1", "Variational", "24"]),
    head = await pointsOf(page, ["B", "Extended"]),
    see = await pointsOf(page, ["See Section"]),
    number = await pointsOf(page, ["24"]);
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
              block(
                "ref",
                "Table 4 and Kabsch, 1976 give the details.",
                "表 4 与 Kabsch, 1976 给出了细节。",
              ),
              block("toc", "C.1 Variational bounds 24", "C.1 变分界 24"),
              block("head", "B Extended review", "B 扩展综述"),
              block("see", "See Section C.", "见第 C 节。"),
            ],
          },
        },
      });
    },
  );
  const item = (b: [number, number, number, number]) => ({
    box: [72, b[1], 540, b[3] + 4] as [number, number, number, number],
  });
  await translatedLayout(page, {
    pages: [
      layoutPage(1, [
        {
          ...item(ref),
          items: [
            layoutItem("ref", [ref], {
              right_x: 540,
              // Spec 9.10 “颜色片段”: the print's links in their colours.
              color_runs: [
                { text: "Table 4", color: "#0000ff" },
                { text: "Kabsch, 1976", color: "#cc0000" },
              ],
            }),
          ],
        },
        {
          ...item(toc),
          items: [
            layoutItem("toc", [toc], {
              hang_x: 96,
              right_x: 540,
              trailing: { text: "24", right: number[2], leader: true },
            }),
          ],
        },
        { ...item(see), items: [layoutItem("see", [see], { right_x: 540 })] },
        {
          ...item(head),
          items: [layoutItem("head", [head], { hang_x: 96, right_x: 540 })],
        },
      ]),
    ],
    // The clean page keeps the equation number only.
    clean: onePagePdf([t(520, 650, "\\(12\\)")]),
  });
  await readerLanguage(page, "bilingual");
  await page.locator(`${TWIN}[data-state="ready"]`).waitFor();
  await page
    .locator(`${TWIN} .ft-flow > .pdf-links > .pdf-link`)
    .first()
    .waitFor();
  return { w, page };
}
/** A twin link's parts, in client pixels, and its address. */
const anchors = (page: Page, layer: "page" | "flow") =>
  page.evaluate(
    ({ TWIN, layer }) =>
      [
        ...document.querySelectorAll<HTMLAnchorElement>(
          layer === "page"
            ? `${TWIN} > .pdf-links > .pdf-link`
            : `${TWIN} .ft-flow > .pdf-links > .pdf-link`,
        ),
      ].map((a) => {
        const r = a.getBoundingClientRect();
        return {
          href: a.getAttribute("href"),
          internal: a.hasAttribute("data-reading-fragment"),
          box: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
          parts: [...a.children].map((p) => {
            const q = p.getBoundingClientRect();
            return {
              left: q.left,
              top: q.top,
              right: q.right,
              bottom: q.bottom,
            };
          }),
        };
      }),
    { TWIN, layer },
  );
/** The words of the translated page under a point. */
const wordAt = (page: Page, x: number, y: number) =>
  page.evaluate(
    ({ x, y }) => {
      const r = document.caretRangeFromPoint(x, y);
      const node = r?.startContainer;
      if (!node || node.nodeType !== Node.TEXT_NODE) return "";
      const data = (node as Text).data;
      return data.slice(Math.max(0, r!.startOffset - 1), r!.startOffset + 1);
    },
    { x, y },
  );

it("lays a link over print the clean page keeps where it is on the translated page, and it opens its preview there (reading-experience 3.5)", async () => {
  const { w, page } = await open();
  try {
    const kept = await anchors(page, "page");
    expect(kept.map((a) => a.href)).toEqual(["https://example.org/eq12"]);
    // Where the original's is, beside it.
    const original = await page
      .locator(
        `${SHEET} > .pdf-links > .pdf-link[href="https://example.org/eq12"]`,
      )
      .boundingBox();
    const twin = (await page.locator(TWIN).boundingBox())!,
      sheet = (await page.locator(SHEET).boundingBox())!;
    const k = kept[0]!.box;
    expect(Math.abs(k.left - twin.x - (original!.x - sheet.x))).toBeLessThan(1);
    expect(Math.abs(k.top - twin.y - (original!.y - sheet.y))).toBeLessThan(1);
    expect(Math.abs(k.right - k.left - original!.width)).toBeLessThan(1);
    // Hovered: the hand, the tint and the address's preview.
    await page.mouse.move((k.left + k.right) / 2, (k.top + k.bottom) / 2);
    const preview = page.locator(".pdf-link-preview");
    await preview.waitFor();
    expect(await preview.innerText()).toContain("example.org");
    expect(
      await page
        .locator(
          `${TWIN} > .pdf-links > .pdf-link[data-hover] > .pdf-link-part`,
        )
        .evaluate((el) => getComputedStyle(el).backgroundColor),
    ).not.toBe("rgba(0, 0, 0, 0)");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);

it("lays a link on the same words in the translation, a number kept as it is, with the original's menu (reading-experience 3.5)", async () => {
  const { w, page } = await open();
  try {
    const words = await anchors(page, "flow");
    const kabsch = words.find((a) => a.href === "https://example.org/kabsch")!;
    const table = words.find(
      (a) => a.internal && a.parts.length && a.box.right - a.box.left < 30,
    )!;
    expect(kabsch).toBeTruthy();
    expect(table).toBeTruthy();
    // “Kabsch, 1976” is found in the translation: the link lies on it.
    const p = kabsch.parts[0]!;
    const range = await page.evaluate((TWIN) => {
      const el = document.querySelector(
        `${TWIN} .ft-block[data-leaf-id="ref"]`,
      )!;
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node: Node | null = walker.nextNode();
      while (node && !(node.textContent ?? "").includes("Kabsch"))
        node = walker.nextNode();
      node = node!;
      const at = node.textContent!.indexOf("Kabsch");
      const r = document.createRange();
      r.setStart(node, at);
      r.setEnd(node, at + "Kabsch, 1976".length);
      const b = r.getBoundingClientRect();
      return { left: b.left, right: b.right, top: b.top, bottom: b.bottom };
    }, TWIN);
    expect(Math.abs(p.left - range.left)).toBeLessThan(1);
    expect(Math.abs(p.right - range.right)).toBeLessThan(1);
    // “Table 4” is not in the translation; its number is: the link lies on “4”.
    const q = table.parts[0]!;
    expect(
      await wordAt(page, (q.left + q.right) / 2 + 0.5, (q.top + q.bottom) / 2),
    ).toContain("4");
    // “Section C” is not in the translation; its letter, standing alone, is:
    // the link lies on the “C” of “第 C 节”.
    const section = words.find((a) => a.href === "https://example.org/section");
    expect(section).toBeTruthy();
    const c = section!.parts[0]!;
    expect(c.right - c.left).toBeLessThan(12);
    expect(
      await wordAt(page, (c.left + c.right) / 2 + 0.5, (c.top + c.bottom) / 2),
    ).toContain("C");
    // Spec 9.10 “颜色片段”: a run found whole in the translation is in its
    // colour; one that is not, by its number; nothing else is coloured.
    const colours = await page
      .locator(`${TWIN} .ft-block[data-leaf-id="ref"] .ft-color`)
      .evaluateAll((list) =>
        list.map((el) => [el.textContent, getComputedStyle(el).color]),
      );
    expect(colours).toEqual([
      ["4", "rgb(0, 0, 255)"],
      ["Kabsch, 1976", "rgb(204, 0, 0)"],
    ]);
    expect(
      await page
        .locator(`${TWIN} .ft-block[data-leaf-id="see"] .ft-color`)
        .count(),
    ).toBe(0);
    // The menu of a link, as on the original page.
    await page.mouse.click((p.left + p.right) / 2, (p.top + p.bottom) / 2, {
      button: "right",
    });
    const menu = page.locator(".ui-context-menu");
    await menu.waitFor();
    const items = await menu
      .getByRole("menuitem")
      .evaluateAll((list) =>
        list.map((i) =>
          (i.querySelector('[slot="label"]')?.textContent ?? "").trim(),
        ),
      );
    expect(items.slice(0, 2)).toEqual(["打开链接", "复制链接地址"]);
    await page.keyboard.press("Escape");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);

it("makes a whole contents entry the link when the link covers its line, and jumps on the translated page (reading-experience 3.5)", async () => {
  const { w, page } = await open();
  try {
    const words = await anchors(page, "flow");
    const entry = (await page
      .locator(`${TWIN} .ft-block[data-leaf-id="toc"]`)
      .boundingBox())!;
    const whole = words.find(
      (a) =>
        a.internal &&
        Math.abs(a.box.left - entry.x) < 1 &&
        Math.abs(a.box.right - (entry.x + entry.width)) < 1,
    );
    expect(whole).toBeTruthy();
    expect(Math.abs(whole!.box.top - entry.y)).toBeLessThan(1);
    expect(Math.abs(whole!.box.bottom - (entry.y + entry.height))).toBeLessThan(
      1,
    );
    // A contents heading whose link covers only its label and title meets
    // its one line and starts at its label: the whole heading, too.
    const heading = (await page
      .locator(`${TWIN} .ft-block[data-leaf-id="head"]`)
      .boundingBox())!;
    expect(
      words.some(
        (a) =>
          a.internal &&
          Math.abs(a.box.left - heading.x) < 1 &&
          Math.abs(a.box.right - (heading.x + heading.width)) < 1 &&
          Math.abs(a.box.top - heading.y) < 1,
      ),
    ).toBe(true);
    // Pressed: the jump, the line left of the target; the translation stays.
    await page.mouse.click(
      entry.x + entry.width / 2,
      entry.y + entry.height / 2,
    );
    await page
      .locator(`${SHEET} > .reading-pdf-locator`)
      .waitFor({ timeout: 20_000 });
    expect(
      await page.locator(".reading-pdf-pages[data-fulltext='pair']").count(),
    ).toBe(1);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);
