import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { readerLanguage, readerType } from "./reader-controls.js";
import {
  LAYOUT_KEY,
  layoutItem,
  layoutPage,
  letterPoints,
  onePagePdf,
  pagesPdf,
  storedTranslation,
  translatedLayout,
} from "./stored-translation.js";

/**
 * ADR 0083, document spec 9.10 “浏览器排版”: the translated page is the
 * clean PDF's page (the translated lines' text removed by the server) with
 * the translation set over it on a layer with no ground: each group where
 * the layout puts it, its items flowing in it with the original's starts,
 * right edge, alignment and slant; the page's type as large as it has
 * room for; a group that does not fit is set smaller as a whole, and
 * marked by a dot in the margin at the floor. A page that could not be
 * cleaned shows its original and says why. Screenshots go to
 * SCIRETRIEVER_F24_SHOTS when it is set.
 */
const SHOTS = process.env.SCIRETRIEVER_F24_SHOTS;

const esc = (v: string) =>
  v.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
const line = (y: number, parts: [string, string][], x = 72) =>
  `BT ${x} ${y} Td ${parts.map(([f, t]) => `/${f} 10 Tf (${esc(t)}) Tj`).join(" ")} ET`;
/** The display formula of `coverPdf`, which the clean page keeps. */
const FORMULA = [
  "BT 260 642 Td /F2 12 Tf (E = mc) Tj /F1 8 Tf 5 Ts (2) Tj 0 Ts ET",
  "BT 520 642 Td /F1 10 Tf (\\(1\\)) Tj ET",
];
/** A page of one paragraph (an italic run inside), a display formula, and an italic note. */
function coverPdf(): Buffer {
  return onePagePdf([
    line(700, [
      ["F1", "Typography and geography apply jagged gypsy spelling, quickly;"],
    ]),
    line(688, [
      ["F1", "the yelping puppy jogged by a glossy pygmy hippo, gaping."],
    ]),
    line(676, [
      ["F1", "We apply "],
      ["F2", "strongly fitting jiggly polygonal glyphs"],
      ["F1", " to every page,"],
    ]),
    line(664, [
      ["F1", "typically spaced in jagged groups below, by the gypsy:"],
    ]),
    ...FORMULA,
    "BT 72 620 Td /F2 10 Tf (Note: the jagged glyph edges typify the gap) Tj /F1 10 Tf (.) Tj ET",
  ]);
}
/**
 * A page with a heading line, a three-item list, two closing lines and a
 * contents entry with a leader to its page number.
 */
function listPdf(): Buffer {
  return onePagePdf([
    line(720, [["F1", "We use the following settings for every run:"]]),
    // The bullet, octal 267 in the font's standard encoding.
    "BT 84 700 Td /F1 10 Tf (\\267) Tj ET",
    line(
      700,
      [["F1", "OT batch size of 256 samples drawn per training step"]],
      96,
    ),
    "BT 84 684 Td /F1 10 Tf (\\267) Tj ET",
    line(684, [["F1", "FM"]], 96),
    "BT 84 668 Td /F1 10 Tf (\\267) Tj ET",
    line(668, [["F1", "Warm up the flow matching model for ten epochs"]], 96),
    line(640, [["F1", "The rest of the settings follow the original paper."]]),
    line(628, [["F1", "All runs use one seed."]]),
    line(600, [["F1", "C.1"]]),
    line(600, [["F1", "Variational bounds . . . . . . . . . . . . . . ."]], 96),
    line(600, [["F1", "24"]], 530),
    line(570, [["F1", "Proof. First, we note that the equality holds."]]),
  ]);
}

type Box = [number, number, number, number];
const SHEET = '.reading-pdf-page[data-pdf-page="1"]';
const SPANS = `${SHEET} .textLayer span`;
const TWIN = `${SHEET} > .ft-twin`;
/** The union, in page points, of the original page's spans starting with one of `starts`. */
const pointsOf = async (page: Page, starts: string[]): Promise<Box> =>
  letterPoints(
    await page.evaluate(
      ({ SPANS, SHEET, starts }) => {
        const sheet = document.querySelector(SHEET)!.getBoundingClientRect();
        const boxes = [...document.querySelectorAll<HTMLElement>(SPANS)]
          .filter((s) => !s.querySelector("span"))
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
/** The translated page's blocks, as the service would give them. */
const serveBlocks = (page: Page, blocks: unknown[]) =>
  page.route(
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
            blocks,
          },
        },
      });
    },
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
/** Where an element of the translated page stands, in page points. */
const placeOf = (page: Page, selector: string) =>
  page.evaluate(
    ({ TWIN, selector }) => {
      const twin = document.querySelector(TWIN)!.getBoundingClientRect(),
        el = document.querySelector(`${TWIN} ${selector}`);
      if (!el) return null;
      const s = 612 / twin.width;
      const pt = (r: DOMRect) => ({
        left: (r.left - twin.left) * s,
        top: (r.top - twin.top) * s,
        right: (r.right - twin.left) * s,
        bottom: (r.bottom - twin.top) * s,
      });
      // The lines its words are set on: each text run's boxes, by line.
      const range = document.createRange();
      range.selectNodeContents(el);
      const lines: ReturnType<typeof pt>[] = [];
      for (const r of [...range.getClientRects()].map(pt)) {
        if (r.right - r.left < 0.5) continue;
        const same = lines.find(
          (l) => Math.abs((l.top + l.bottom) / 2 - (r.top + r.bottom) / 2) < 2,
        );
        if (same) {
          same.left = Math.min(same.left, r.left);
          same.right = Math.max(same.right, r.right);
          same.top = Math.min(same.top, r.top);
          same.bottom = Math.max(same.bottom, r.bottom);
        } else lines.push({ ...r });
      }
      lines.sort((a, b) => a.top - b.top);
      const style = getComputedStyle(el);
      return {
        box: pt(el.getBoundingClientRect()),
        lines,
        size: parseFloat((el as HTMLElement).style.fontSize),
        leading: parseFloat((el as HTMLElement).style.lineHeight),
        italic: style.fontStyle,
        text: el.textContent ?? "",
      };
    },
    { TWIN, selector },
  );
/** Dark pixels of a twin's or an original's picture inside a box of page points. */
const inkIn = (page: Page, canvas: string, [x0, y0, x1, y1]: Box) =>
  page.evaluate(
    ({ canvas, box }) => {
      const c = document.querySelector<HTMLCanvasElement>(canvas)!;
      const s = c.width / 612;
      const [a, b, w, h] = [
        Math.floor(box[0] * s),
        Math.floor(box[1] * s),
        Math.ceil((box[2] - box[0]) * s),
        Math.ceil((box[3] - box[1]) * s),
      ];
      const data = c.getContext("2d")!.getImageData(a, b, w, h).data;
      let dark = 0;
      for (let i = 0; i < data.length; i += 4)
        if (data[i]! + data[i + 1]! + data[i + 2]! < 384) dark++;
      return dark;
    },
    { canvas, box: [x0, y0, x1, y1] as Box },
  );
/** Every element of the translated page that paints a ground, but its picture and its notes. */
const grounds = (page: Page) =>
  page.evaluate(
    (TWIN) =>
      [...document.querySelectorAll<HTMLElement>(`${TWIN} *`)].filter(
        (el) =>
          el.tagName !== "CANVAS" &&
          !el.closest(".ft-unplaced, .ft-kept, .ft-dots, .ft-bars") &&
          getComputedStyle(el).backgroundColor !== "rgba(0, 0, 0, 0)",
      ).length,
    TWIN,
  );
async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  await readerType(page, "200%");
  await page.locator(`${TWIN}[data-state="ready"]`).waitFor();
  const sheet = page.locator(SHEET);
  await sheet.evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.waitForTimeout(300);
  const at = (await page.locator(TWIN).boundingBox())!;
  await page.screenshot({
    path: join(SHOTS, name),
    clip: {
      x: Math.max(0, at.x),
      y: Math.max(0, at.y),
      width: Math.min(at.width, 1440 - at.x),
      height: Math.min(560, 900 - Math.max(0, at.y)),
    },
  });
  await readerType(page, "100%");
  await page.locator(`${TWIN}[data-state="ready"]`).waitFor();
}

it("draws the translated page on the clean PDF with no ground, each item set where the layout puts it, read once (ADR 0083)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    translation: false,
    core: { sourcePdf: coverPdf() },
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    await storedTranslation(page, { state: "complete" });
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator(SPANS).first().waitFor();
    const lines = [
      await pointsOf(page, ["Typography"]),
      await pointsOf(page, ["the yelping"]),
      await pointsOf(page, ["We apply", "strongly", " to every", "to every"]),
      await pointsOf(page, ["typically"]),
    ];
    const formula = await pointsOf(page, ["E = mc", "(1)"]),
      note = await pointsOf(page, ["Note:"]);
    const right = Math.max(...lines.map((l) => l[2]));
    await serveBlocks(page, [
      block(
        "para",
        "Typography and geography apply jagged gypsy spelling, quickly; the yelping puppy jogged by a glossy pygmy hippo, gaping. We apply *strongly fitting jiggly polygonal glyphs* to every page, typically spaced in jagged groups below, by the gypsy:",
        "排版与地理学采用参差的吉普赛拼写，很快；叫着的小狗跑过一只光亮的侏儒河马，张着嘴。我们把*紧贴而抖动的多边形字形*用在每一页上，通常在下方按参差的组排开，如下：",
      ),
      block(
        "note",
        "Note: the jagged glyph edges typify the gap.",
        "注：参差的字形边缘正说明了这道缝。",
      ),
    ]);
    const asked = await translatedLayout(page, {
      pages: [
        layoutPage(1, [
          {
            box: [72, lines[0]![1], right, formula[1]],
            items: [
              layoutItem("para", lines, {
                align: "justify",
                right_x: right,
              }),
            ],
          },
          {
            box: [72, note[1], right, note[3] + 12],
            items: [layoutItem("note", [note], { italic: true })],
          },
        ]),
      ],
      // The clean page: the formula only, the paragraph and the note gone.
      clean: onePagePdf(FORMULA),
    });
    await readerLanguage(page, "bilingual");
    await page.locator(`${TWIN}[data-state="ready"]`).waitFor();
    await page.locator(`${TWIN} .ft-block[data-leaf-id="note"]`).waitFor();

    // Spec 9.10 “按页生成”: the layout of the page drawn and the next ones
    // (the server's window of four), and the page's own clean page.
    expect(asked.layout.length).toBe(1);
    expect(asked.layout[0]!.searchParams.get("target_language")).toBe(
      "zh-Hans",
    );
    expect(asked.layout[0]!.searchParams.get("document_version_id")).toMatch(
      /^[0-9a-f-]{36}$/u,
    );
    expect(asked.layout[0]!.searchParams.get("pages")).toBe("1-4");
    expect(
      asked.clean.map((u) => [
        u.searchParams.get("layout_key"),
        u.searchParams.get("page"),
      ]),
    ).toEqual([[LAYOUT_KEY, "1"]]);
    // The picture is the clean page: the paragraph's ink is gone from it,
    // the formula's is there, as on the original.
    const twinCanvas = `${TWIN} > canvas`,
      original = `${SHEET} > canvas`;
    expect(await page.locator(twinCanvas).getAttribute("data-base")).toBe(
      "clean",
    );
    const paragraph: Box = [72, lines[0]![1], right, lines[3]![3]];
    expect(await inkIn(page, original, paragraph)).toBeGreaterThan(200);
    expect(await inkIn(page, twinCanvas, paragraph)).toBe(0);
    expect(await inkIn(page, original, formula)).toBeGreaterThan(20);
    expect(await inkIn(page, twinCanvas, formula)).toBeGreaterThan(20);
    // No ground anywhere on the translation, and no cover.
    expect(await grounds(page)).toBe(0);
    expect(
      await page.locator(`${TWIN} .ft-cover, ${TWIN} .ft-covers`).count(),
    ).toBe(0);
    await shot(page, "cover-clean.png");

    // The paragraph: its group at the layout's box, its first line on the
    // original's first line, its lines between the starts and the right
    // edge; it stops above the formula. Its type is the page's body size
    // times the page's coefficient, the largest the page has room for
    // (spec 9.10): with room to spare, above 0.94, at most 1.15; the note
    // on the same page at the same size.
    const para = (await placeOf(page, '.ft-block[data-leaf-id="para"]'))!;
    expect(para.size).toBeGreaterThan(9.4 + 0.05);
    expect(para.size).toBeLessThanOrEqual(11.5 + 1e-6);
    // Leading 1.4 times the type (spec 9.10), not the original's.
    expect(para.leading).toBeCloseTo(para.size * 1.4, 2);
    expect(para.box.left).toBeCloseTo(72, 0);
    expect(para.box.right).toBeCloseTo(right, 0);
    const mid = (l: { top: number; bottom: number }) => (l.top + l.bottom) / 2;
    expect(
      Math.abs(mid(para.lines[0]!) - (lines[0]![1] + lines[0]![3]) / 2),
    ).toBeLessThan(2);
    for (const l of para.lines) {
      expect(l.left).toBeGreaterThanOrEqual(72 - 0.5);
      expect(l.right).toBeLessThanOrEqual(right + 0.5);
    }
    expect(para.lines.length).toBeGreaterThanOrEqual(2);
    expect(para.box.bottom).toBeLessThanOrEqual(formula[1] + 0.5);
    // The note below the formula: an italic original is set upright (no CJK italic).
    const noteSet = (await placeOf(page, '.ft-block[data-leaf-id="note"]'))!;
    expect(noteSet.size).toBe(para.size);
    expect(noteSet.italic).toBe("normal");
    expect(noteSet.box.top).toBeGreaterThan(formula[3]);

    // Taken off and back on: the layout is not asked for again.
    await readerLanguage(page, "original");
    await expect.poll(() => page.locator(".ft-twin").count()).toBe(0);
    await readerLanguage(page, "bilingual");
    await page.locator(`${TWIN}[data-state="ready"]`).waitFor();
    expect(asked.layout.length).toBe(1);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);

it("hangs list bullets and labels as printed, sets a contents entry's number at its right with dots, shrinks a group as a whole and marks one that still overflows (spec 9.10)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    translation: false,
    core: { sourcePdf: listPdf() },
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    await storedTranslation(page, { state: "complete" });
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator(SPANS).first().waitFor();
    const heading = await pointsOf(page, ["We use"]);
    const items = [
      await pointsOf(page, ["OT batch"]),
      await pointsOf(page, ["FM"]),
      await pointsOf(page, ["Warm up"]),
    ].map((b): Box => [84, b[1], b[2], b[3]]);
    const rest = await pointsOf(page, ["The rest"]),
      seed = await pointsOf(page, ["All runs"]),
      toc = await pointsOf(page, ["C.1", "Variational", "24"]),
      number = await pointsOf(page, ["24"]),
      proof = await pointsOf(page, ["Proof."]);
    const list = (leaf: string, source: string, translation: string) => ({
      ...block(leaf, source, translation),
      type: "list",
    });
    await serveBlocks(page, [
      block(
        "heading",
        "We use the following settings for every run:",
        // Far too long for its one line, even at the smallest type.
        "我们在每一次运行中都使用下面这些设置，".repeat(9),
      ),
      list(
        "li-1",
        "- OT batch size of 256 samples drawn per training step",
        "- OT 批大小：每个训练步抽取 256 个样本",
      ),
      list("li-2", "- FM", "- FM"),
      list(
        "li-3",
        "- Warm up the flow matching model for ten epochs",
        "- 将流匹配模型预热十个轮次",
      ),
      block(
        "rest",
        "The rest of the settings follow the original paper.",
        // One line at a smaller size, two at the page's.
        "其余的设置全部遵循原始论文中给出的做法与取值，我们没有对这些设置做任何修改，也没有另外调整，以便与原文直接比较。",
      ),
      block("seed", "All runs use one seed.", "所有运行使用同一个种子。"),
      block(
        "proof",
        "Proof. First, we note that the equality holds.",
        // A formula with no place to break, carried to the next line with
        // the closing mark after it; a citation set as a bare superscript.
        "证明。$^{[3]}$首先，我们注意到 $\\mathbb{E}_{\\mathbb{P}}\\left[\\exp\\left(\\frac{W_{\\theta}(X_0,X_1,X_2,X_3)}{Z_a Z_b}\\right)\\log\\left(\\frac{U(X_0)}{U(X_1)}\\right)\\right]$，即得。",
      ),
      block("toc", "C.1 Variational bounds 24", "C.1 变分界 24"),
    ]);
    const bottom = (b: Box) => b[3];
    await translatedLayout(page, {
      pages: [
        layoutPage(1, [
          {
            box: [72, heading[1], 540, bottom(heading) + 1],
            items: [layoutItem("heading", [heading])],
          },
          {
            box: [84, items[0]![1], 540, rest[1] - 4],
            items: items.map((b, i) =>
              layoutItem(`li-${i + 1}`, [b], {
                first_x: 84,
                hang_x: 96,
                right_x: 540,
                line_pitch: 12,
              }),
            ),
          },
          {
            box: [72, rest[1], 540, bottom(seed) + 1],
            items: [
              layoutItem("rest", [rest], { right_x: 540 }),
              layoutItem("seed", [seed], { right_x: 540 }),
            ],
          },
          {
            box: [72, toc[1], 540, bottom(toc) + 8],
            items: [
              layoutItem("toc", [toc], {
                first_x: 72,
                hang_x: 96,
                right_x: 540,
                trailing: { text: "24", right: number[2], leader: true },
              }),
            ],
          },
          {
            box: [72, proof[1], 300, proof[1] + 80],
            items: [
              layoutItem("proof", [[72, proof[1], 300, proof[3]]], {
                align: "justify",
                right_x: 300,
              }),
            ],
          },
        ]),
      ],
    });
    await readerLanguage(page, "bilingual");
    await page.locator(`${TWIN}[data-state="ready"]`).waitFor();
    await page.locator(`${TWIN} .ft-block[data-leaf-id="toc"]`).waitFor();
    await shot(page, "list-page.png");

    // Each item at its own line, the bullet where the print's is and the
    // words where the print's words start; a bullet for the Markdown marker.
    const set = await Promise.all(
      ["li-1", "li-2", "li-3"].map(
        async (leaf) =>
          (await placeOf(page, `.ft-block[data-leaf-id="${leaf}"]`))!,
      ),
    );
    const hangs = await Promise.all(
      ["li-1", "li-2", "li-3"].map(
        async (leaf) =>
          (await placeOf(page, `.ft-block[data-leaf-id="${leaf}"] .ft-hang`))!,
      ),
    );
    set.forEach((item, k) => {
      const want = (items[k]![1] + items[k]![3]) / 2;
      expect(
        Math.abs((item.lines[0]!.top + item.lines[0]!.bottom) / 2 - want),
      ).toBeLessThan(4);
      expect(hangs[k]!.box.left).toBeCloseTo(84, 0);
      // The words after the bullet start at the hang.
      expect(hangs[k]!.box.right).toBeGreaterThanOrEqual(96 - 0.5);
      if (k)
        expect(item.box.top).toBeGreaterThanOrEqual(
          set[k - 1]!.box.bottom - 0.5,
        );
    });
    expect(set.map((s) => s.text)).toEqual([
      "• OT 批大小：每个训练步抽取 256 个样本",
      "• FM",
      "• 将流匹配模型预热十个轮次",
    ]);
    expect(await page.locator(`${TWIN} .ft-unplaced`).count()).toBe(0);

    // The contents entry: its label in the hang, its number at the
    // original's right, dots between.
    const label = (await placeOf(
      page,
      '.ft-block[data-leaf-id="toc"] .ft-hang',
    ))!;
    const trail = (await placeOf(
      page,
      '.ft-block[data-leaf-id="toc"] .ft-trail',
    ))!;
    const leader = (await placeOf(
      page,
      '.ft-block[data-leaf-id="toc"] .ft-leader',
    ))!;
    expect(label.text.trim()).toBe("C.1");
    expect(label.box.left).toBeCloseTo(72, 0);
    expect(trail.text).toBe("24");
    expect(Math.abs(trail.box.right - number[2])).toBeLessThan(1);
    expect(leader.box.right - leader.box.left).toBeGreaterThan(100);
    expect(
      await page
        .locator(`${TWIN} .ft-block[data-leaf-id="toc"] .ft-leader[data-dots]`)
        .count(),
    ).toBe(1);
    expect(
      await page
        .locator(`${TWIN} .ft-block[data-leaf-id="toc"] .ft-text`)
        .innerText(),
    ).not.toContain("24");

    // The closing group did not fit: both its items at one smaller size,
    // above the floor, the long one on one line; no overflow.
    const restSet = (await placeOf(page, '.ft-block[data-leaf-id="rest"]'))!,
      seedSet = (await placeOf(page, '.ft-block[data-leaf-id="seed"]'))!;
    expect(restSet.size).toBeLessThan(9.4);
    expect(restSet.size).toBeGreaterThan(9.4 * 0.8);
    expect(seedSet.size).toBe(restSet.size);
    expect(restSet.lines.length).toBe(1);
    const groups = page.locator(`${TWIN} .ft-group`);
    expect(await groups.nth(2).getAttribute("data-overflow")).toBeNull();
    // The heading cannot fit at the floor: set at it, and marked by a small
    // dot outside the page's right edge, level with its first line; the
    // page itself says nothing (spec 9.10).
    const headingSet = (await placeOf(
      page,
      '.ft-block[data-leaf-id="heading"]',
    ))!;
    expect(headingSet.size).toBeCloseTo(9.4 * 0.8, 2);
    expect(await groups.nth(0).getAttribute("data-overflow")).toBe("true");
    const dots = page.locator(`${TWIN} .ft-overflow-dot`);
    expect(await dots.count()).toBe(1);
    expect(await dots.getAttribute("title")).toBe(
      "此处译文排不下，已缩到最小字号",
    );
    expect(await dots.getAttribute("data-leaf-id")).toBe("heading");
    expect(await dots.innerText()).toBe("");
    const dot = (await placeOf(page, ".ft-overflow-dot"))!;
    expect(dot.box.left).toBeGreaterThan(612);
    expect(dot.box.right - dot.box.left).toBeLessThan(8);
    expect(
      Math.abs(
        (dot.box.top + dot.box.bottom) / 2 - (heading[1] + heading[3]) / 2,
      ),
    ).toBeLessThan(1.5);
    expect(await page.locator(`${TWIN} .ft-overflow`).count()).toBe(0);
    expect(await grounds(page)).toBe(0);
    // A justified line whose formula went on to the next line: set flush
    // left by a break at its end, not stretched (the Owner, 2026-12-09).
    const loose = page.locator(`${TWIN} .ft-block[data-leaf-id="proof"]`);
    // (At the page's larger type the words after the formula's line go on
    // to another line too, which is also set flush left.)
    expect(await loose.locator(".ft-br").count()).toBeGreaterThanOrEqual(1);
    expect(
      await loose
        .locator(".ft-br")
        .first()
        .evaluate((br) => !!br.nextElementSibling?.matches(".katex")),
    ).toBe(true);
    const proofSet = (await placeOf(page, '.ft-block[data-leaf-id="proof"]'))!;
    expect(proofSet.lines.length).toBeGreaterThanOrEqual(2);
    expect(proofSet.lines[0]!.right).toBeLessThan(300 - 2 * proofSet.size);
    // The closing mark after the formula goes with it, and the citation set
    // as a bare superscript with the mark before it: neither starts a line.
    const held = loose.locator(".ft-held");
    expect(await held.count()).toBe(2);
    expect(await held.nth(0).innerText()).toMatch(/^。/u);
    expect(await held.nth(1).innerText()).toMatch(/，$/u);
    const oneLine = (el: Element) => {
      const formula = el.querySelector(".katex")!.getBoundingClientRect(),
        text = [...el.childNodes].find((n) => n instanceof Text) as Text,
        mark = document.createRange();
      mark.setStart(text, 0);
      mark.setEnd(text, 1);
      const at = mark.getBoundingClientRect(),
        middle = at.top + at.height / 2;
      return middle > formula.top && middle < formula.bottom;
    };
    expect(await held.nth(0).evaluate(oneLine)).toBe(true);
    expect(await held.nth(1).evaluate(oneLine)).toBe(true);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);

it("shows the original page and says why when a page cannot be cleaned or the layout cannot be had (spec 9.10)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    translation: false,
    core: { sourcePdf: coverPdf() },
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    await storedTranslation(page, { state: "complete" });
    await serveBlocks(page, [
      block(
        "note",
        "Note: the jagged glyph edges typify the gap.",
        "注：参差的字形边缘正说明了这道缝。",
      ),
    ]);
    const served = layoutPage(1, [], {
      status: "no-text-layer",
      reason: "no-text-layer",
    });
    const options: Parameters<typeof translatedLayout>[1] = {
      pages: [served],
    };
    await translatedLayout(page, options);
    const kept = async (says: string) => {
      await page.locator(`${TWIN}[data-state="ready"]`).waitFor();
      const note = page.locator(`${TWIN} .ft-kept`);
      expect(await note.innerText()).toBe(says);
      expect(
        await page.locator(`${TWIN} > canvas`).getAttribute("data-base"),
      ).toBe("original");
      expect(await page.locator(`${TWIN} .ft-block`).count()).toBe(0);
      // The original's ink, copied.
      const drawn = await page.evaluate((TWIN) => {
        const c = document.querySelector<HTMLCanvasElement>(
          `${TWIN} > canvas`,
        )!;
        const data = c
          .getContext("2d")!
          .getImageData(0, 0, c.width, c.height).data;
        let dark = 0;
        for (let i = 0; i < data.length; i += 4) if (data[i]! < 128) dark++;
        return dark;
      }, TWIN);
      expect(drawn).toBeGreaterThan(500);
    };
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator(SPANS).first().waitFor();
    await readerLanguage(page, "bilingual");
    await kept("此页无 PDF 自带的文字，译文请在读本中查看");
    await shot(page, "kept-no-text-layer.png");
    // The removal could not be verified on this page.
    (served as { status: string; reason: string | null }).status =
      "verify-failed";
    served.reason = "residue 2, lost 0";
    await page.reload();
    await page.locator(SPANS).first().waitFor();
    await kept("此页无法替换原文");
    expect(
      await page.locator(`${TWIN} .ft-kept`).getAttribute("title"),
    ).toContain("residue 2");
    // No layout at all (no MuPDF on the server): every page its original.
    options.fail = { status: 503, reason: "mupdf-unavailable" };
    await page.reload();
    await page.locator(SPANS).first().waitFor();
    await kept("此页无法替换原文");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);

/**
 * A page of a three-line paragraph, a heading, a one-line paragraph, and
 * two single lines close together.
 */
function placesPdf(): Buffer {
  return onePagePdf([
    line(720, [
      ["F1", "Experimental methods were carried out as follows in every case,"],
    ]),
    line(708, [
      ["F1", "with the samples dried overnight before each measurement run,"],
    ]),
    line(696, [
      ["F1", "and stored under argon until they were weighed again."],
    ]),
    line(672, [["F1", "Results"]]),
    line(652, [
      ["F1", "Crystal data were collected at low temperature on the device."],
    ]),
    line(600, [["F1", "Short line one."]]),
    line(588, [["F1", "Short line two."]]),
  ]);
}

it("starts each item at its original's first line, pushes the next one down only after a longer one, sets a sans-serif original in Hei, and leaves words inside a figure unmarked (spec 9.10)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    translation: false,
    core: { sourcePdf: placesPdf() },
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    await storedTranslation(page, { state: "complete" });
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator(SPANS).first().waitFor();
    const methods = [
      await pointsOf(page, ["Experimental"]),
      await pointsOf(page, ["with the"]),
      await pointsOf(page, ["and stored"]),
    ];
    const results = await pointsOf(page, ["Results"]),
      crystal = await pointsOf(page, ["Crystal"]),
      one = await pointsOf(page, ["Short line one"]),
      two = await pointsOf(page, ["Short line two"]);
    const right = Math.max(...methods.map((l) => l[2]));
    await serveBlocks(page, [
      block(
        "methods",
        "Experimental methods were carried out as follows in every case, with the samples dried overnight before each measurement run, and stored under argon until they were weighed again.",
        // Far shorter than its three lines.
        "实验方法如下。",
      ),
      { ...block("results", "Results", "结果"), type: "title" },
      block(
        "crystal",
        "Crystal data were collected at low temperature on the device.",
        "晶体数据在低温下收集（$\\lambda = 0.71073\\AA$）。",
      ),
      block(
        "one",
        "Short line one.",
        // Far longer than its one line: it reaches past the next item's start.
        "第一句短句的译文比原文长得多，".repeat(5),
      ),
      block("two", "Short line two.", "第二句短句。"),
      // Words inside a figure (none on the text layer), and a paragraph
      // on it that the layout could not place.
      block("figure", "MeO $^{t}$Bu", "甲氧基 叔丁基"),
      block("lost", "Crystal data were collected", "未能放置的一段"),
    ]);
    await translatedLayout(page, {
      pages: [
        layoutPage(
          1,
          [
            {
              box: [72, methods[0]![1], right, crystal[3] + 12],
              items: [
                layoutItem("methods", methods, {
                  align: "justify",
                  right_x: right,
                }),
                layoutItem("results", [results], {
                  bold: true,
                  font_size: 12,
                  serif: false,
                  right_x: right,
                }),
                layoutItem("crystal", [crystal], {
                  right_x: right,
                  serif: true,
                }),
              ],
            },
            {
              box: [72, one[1], 300, one[1] + 160],
              items: [
                layoutItem("one", [[72, one[1], 300, one[3]]], {
                  right_x: 300,
                }),
                layoutItem("two", [[72, two[1], 300, two[3]]], {
                  right_x: 300,
                }),
              ],
            },
          ],
          { unplaced: ["figure", "lost"] },
        ),
      ],
    });
    await readerLanguage(page, "bilingual");
    await page.locator(`${TWIN}[data-state="ready"]`).waitFor();
    await page.locator(`${TWIN} .ft-block[data-leaf-id="two"]`).waitFor();
    await shot(page, "places-page.png");
    const mid = (l: { top: number; bottom: number }) => (l.top + l.bottom) / 2;
    const middleOf = (b: Box) => (b[1] + b[3]) / 2;
    const at = async (leaf: string) =>
      (await placeOf(page, `.ft-block[data-leaf-id="${leaf}"]`))!;

    // A short translation leaves space below it: the heading and the next
    // paragraph are still at their own heights.
    const methodsSet = await at("methods"),
      resultsSet = await at("results"),
      crystalSet = await at("crystal");
    expect(methodsSet.lines.length).toBe(1);
    expect(
      Math.abs(mid(methodsSet.lines[0]!) - middleOf(methods[0]!)),
    ).toBeLessThan(2);
    expect(
      Math.abs(mid(resultsSet.lines[0]!) - middleOf(results)),
    ).toBeLessThan(2);
    // (Its line is its widest run: the formula's accent and scripts are
    // runs of their own, above and below it.)
    const crystalLine = crystalSet.lines.reduce((a, b) =>
      b.right - b.left > a.right - a.left ? b : a,
    );
    expect(Math.abs(mid(crystalLine) - middleOf(crystal))).toBeLessThan(2);
    expect(resultsSet.box.top - methodsSet.box.bottom).toBeGreaterThan(20);

    // A longer translation pushes the next item down, right after it.
    const oneSet = await at("one"),
      twoSet = await at("two");
    expect(oneSet.lines.length).toBeGreaterThanOrEqual(3);
    expect(twoSet.box.top).toBeGreaterThanOrEqual(oneSet.box.bottom - 0.5);
    expect(twoSet.box.top - oneSet.box.bottom).toBeLessThan(12);
    expect(mid(twoSet.lines[0]!) - middleOf(two)).toBeGreaterThan(10);
    // A larger type would push “two” further from its place: the page's
    // coefficient stays at 0.94 (spec 9.10, see `fitPage`).
    expect(twoSet.size).toBeCloseTo(9.4, 2);
    expect(crystalSet.size).toBe(twoSet.size);
    expect(await page.locator(`${TWIN} .ft-overflow-dot`).count()).toBe(0);

    // The face follows the original: Hei for a sans-serif one, Song for a
    // serif one and for an item without the field (an older layout).
    const face = (leaf: string) =>
      page
        .locator(`${TWIN} .ft-block[data-leaf-id="${leaf}"]`)
        .evaluate((el) => ({
          face: (el as HTMLElement).dataset.face,
          family: getComputedStyle(el).fontFamily,
        }));
    const hei = await face("results");
    expect(hei.face).toBe("sans");
    expect(hei.family).toMatch(/^"Noto Sans SC"/u);
    expect(hei.family).toMatch(/sans-serif$/u);
    for (const leaf of ["methods", "crystal", "one"]) {
      const song = await face(leaf);
      expect(song.face).toBe("serif");
      expect(song.family).toMatch(/^"Noto Serif SC"/u);
    }

    // `\AA` is drawn by KaTeX, not refused in red.
    const crystalBlock = page.locator(
      `${TWIN} .ft-block[data-leaf-id="crystal"]`,
    );
    expect(await crystalBlock.locator(".katex").count()).toBe(1);
    expect(await page.locator(`${TWIN} .katex-error`).count()).toBe(0);

    // The figure's words are not marked; the paragraph on the text layer is.
    const badge = page.locator(`${TWIN} .ft-unplaced`);
    expect(await badge.innerText()).toBe("1 段未放置");
    expect(await badge.getAttribute("title")).toBe("未能放置的一段");
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);

it("sets a page's type as large as it has room for with every item at its original's place, goes round a table beside the text, and keeps a formula from making its line taller (spec 9.10)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    translation: false,
    core: { sourcePdf: placesPdf() },
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    await storedTranslation(page, { state: "complete" });
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator(SPANS).first().waitFor();
    const text = "图中数据按样品的编号排列，每一组都在同样的条件下测量并记录。";
    await serveBlocks(page, [
      // Twenty-eight letters: one line of 228 points, two at a larger size.
      block("a", "A", "甲".repeat(28)),
      block("b", "B", "乙行。"),
      block("wide", "Wide", text.repeat(9)),
      block("formula", "F", `设 $x_{i_{j}}^{2^{n}}$ 为${text}${text}`),
      block("plain", "P", `设 x 为${text}${text}`),
      block(
        "cite",
        "Bennett acceptance ratio [BAR, Bennett, 1976] extends it; see [12] and 3,4.",
        "Bennett 接受率 [BAR, Bennett, 1976] 将其推广；见$^{[12]}$与$^{3,4}$。",
      ),
      block(
        "twice",
        "Smith showed that Smith's model works.",
        "Smith 证明了该模型有效。",
      ),
      // A heading with its paragraph one original line below it.
      { ...block("head2", "Results", "结果"), type: "title" },
      block("para2", "Data", "数据按编号排列，在同样条件下测量。"),
      // One paragraph in two columns: one translation unit.
      block("split1", "Split", "丙".repeat(28)),
      block("split2", "Split", "丁行。"),
      // One leaf set in two places, each part its own words (v4).
      block(
        "twofig",
        "Figure 2 here. Figure 3 here.",
        "图 2 的说明文字。图 3 的说明文字。",
      ),
    ]);
    const small = (leaf: string, lines: Box[], right: number) =>
      layoutItem(leaf, lines, {
        font_size: 8,
        line_pitch: 10,
        right_x: right,
      });
    const TABLE: Box = [440, 140, 540, 220];
    await translatedLayout(page, {
      pages: [
        {
          ...layoutPage(1, [
            {
              box: [72, 100, 300, 160],
              items: [
                small("a", [[72, 100, 300, 109]], 300),
                small("b", [[72, 112, 300, 121]], 300),
              ],
            },
            {
              box: [320, 100, 540, 330],
              obstacles: [TABLE],
              items: [
                small(
                  "wide",
                  [
                    [320, 100, 540, 109],
                    [320, 110, 540, 119],
                  ],
                  540,
                ),
              ],
            },
            {
              box: [72, 400, 300, 520],
              items: [
                small(
                  "formula",
                  [
                    [72, 400, 300, 409],
                    [72, 410, 300, 419],
                  ],
                  300,
                ),
              ],
            },
            {
              box: [320, 400, 548, 520],
              items: [
                small(
                  "plain",
                  [
                    [320, 400, 548, 409],
                    [320, 410, 548, 419],
                  ],
                  548,
                ),
              ],
            },
            {
              box: [72, 560, 540, 620],
              items: [
                layoutItem("cite", [[72, 560, 540, 569]], {
                  font_size: 8,
                  line_pitch: 10,
                  right_x: 540,
                  // Spec 9.10 “颜色片段”: the citation's name, not the
                  // heading's; a citation set as a formula.
                  color_runs: [
                    { text: "Bennett", color: "#0000ff" },
                    { text: "[12]", color: "#ff0000" },
                    { text: "3", color: "#00aa00" },
                    { text: "4", color: "#00aa00" },
                  ],
                }),
                layoutItem("twice", [[72, 590, 540, 599]], {
                  font_size: 8,
                  line_pitch: 10,
                  right_x: 540,
                  // One of two, not in brackets: cannot be placed for certain.
                  color_runs: [{ text: "Smith", color: "#00aa00" }],
                }),
              ],
            },
            {
              box: [72, 640, 540, 700],
              items: [
                small("head2", [[72, 640, 540, 649]], 540),
                small(
                  "para2",
                  [
                    [72, 649.3, 540, 658.3],
                    [72, 658.6, 540, 667.6],
                  ],
                  540,
                ),
              ].map((it) => ({ ...it, line_pitch: 9.3 })),
            },
            {
              box: [72, 720, 300, 731],
              items: [small("split1", [[72, 720, 300, 729]], 300)],
            },
            {
              box: [320, 720, 540, 735],
              items: [
                {
                  ...small("split2", [[320, 720, 540, 729]], 540),
                  continues: "split1",
                },
              ],
            },
            {
              box: [72, 745, 300, 760],
              items: [
                {
                  ...small("twofig", [[72, 745, 300, 754]], 300),
                  translation: "图 2 的说明文字。",
                },
              ],
            },
            {
              box: [320, 745, 540, 760],
              items: [
                {
                  ...small("twofig", [[320, 745, 540, 754]], 540),
                  translation: "图 3 的说明文字。",
                  continues: "twofig",
                  color_runs: [{ text: "3", color: "#cc0000" }],
                },
              ],
            },
          ]),
          body_font_size: 8,
        },
      ],
    });
    await readerLanguage(page, "bilingual");
    await page.locator(`${TWIN}[data-state="ready"]`).waitFor();
    await page.locator(`${TWIN} .ft-block[data-leaf-id="plain"]`).waitFor();
    await shot(page, "page-coefficient.png");
    const at = async (leaf: string) =>
      (await placeOf(page, `.ft-block[data-leaf-id="${leaf}"]`))!;
    const mid = (l: { top: number; bottom: number }) => (l.top + l.bottom) / 2;
    const a = await at("a"),
      b = await at("b"),
      wide = await at("wide");
    // Spec 9.10 “本页系数”: the page's text (the long paragraphs) as large
    // as it has room for; the tight item “甲…” smaller on its own, larger
    // than 0.94 of the 8-point body and no larger than leaves it on its one
    // line: a step larger (0.035) would set it on two and push “乙” from
    // its place, which stays. “乙”, with room below it, is not held back:
    // it is as large as the page's text.
    const formulaSet = await at("formula"),
      plainSet = await at("plain");
    expect(a.size).toBeGreaterThan(8 * 0.94 + 0.03);
    expect(b.size).toBe(wide.size);
    expect(wide.size).toBeGreaterThan(a.size);
    expect(formulaSet.size).toBe(wide.size);
    expect(plainSet.size).toBe(wide.size);
    // A heading's line box, taller than the original's line, overlaps the
    // paragraph's in their leading: the paragraph stays at its place and is
    // as large as the page's text.
    const para2 = await at("para2");
    expect(para2.size).toBe(wide.size);
    expect(Math.abs(mid(para2.lines[0]!) - 653.8)).toBeLessThan(2);
    // A paragraph in two columns (the layout's `continues`) is one size:
    // the tighter part's.
    const split1 = await at("split1"),
      split2 = await at("split2");
    expect(split1.size).toBeLessThan(wide.size);
    expect(split2.size).toBe(split1.size);
    // A leaf set in two places: each part its own words, its colour runs
    // found in them, both one size.
    const parts = page.locator(`${TWIN} .ft-block[data-leaf-id="twofig"]`);
    expect(await parts.count()).toBe(2);
    expect(await parts.nth(0).textContent()).toBe("图 2 的说明文字。");
    expect(await parts.nth(1).textContent()).toBe("图 3 的说明文字。");
    expect(
      await parts
        .nth(1)
        .locator(".ft-color")
        .evaluateAll((els) =>
          els.map((e) => [e.textContent, getComputedStyle(e).color]),
        ),
    ).toEqual([["3", "rgb(204, 0, 0)"]]);
    expect(await parts.nth(0).locator(".ft-color").count()).toBe(0);
    const sizes = await parts.evaluateAll((els) =>
      els.map((e) => (e as HTMLElement).style.fontSize),
    );
    expect(sizes[1]).toBe(sizes[0]);
    expect(a.lines.length).toBe(1);
    expect(Math.abs(mid(b.lines[0]!) - 116.5)).toBeLessThan(2);
    const linesAt = (size: number) =>
      page.evaluate(
        ({ TWIN, size }) => {
          const el = document.querySelector<HTMLElement>(
            `${TWIN} .ft-block[data-leaf-id="a"]`,
          )!;
          const copy = el.cloneNode(true) as HTMLElement;
          Object.assign(copy.style, {
            position: "fixed",
            left: "0",
            top: "0",
            width: "228px",
            fontSize: `${size}px`,
            fontFamily: getComputedStyle(el).fontFamily,
          });
          document.body.append(copy);
          const lines = Math.round(
            copy.getBoundingClientRect().height /
              parseFloat(el.style.lineHeight),
          );
          copy.remove();
          return lines;
        },
        { TWIN, size },
      );
    expect(await linesAt(a.size)).toBe(1);
    expect(await linesAt(a.size + 8 * 0.035)).toBe(2);

    // The table beside the text: the lines at its height end before it,
    // the lines below it run to the group's right edge again.
    const beside = wide.lines.filter(
      (l) => l.bottom > TABLE[1] + 1 && l.top < TABLE[3] - 1,
    );
    expect(beside.length).toBeGreaterThanOrEqual(3);
    for (const l of beside) expect(l.right).toBeLessThanOrEqual(TABLE[0]);
    expect(
      wide.lines.some((l) => l.bottom < TABLE[1] && l.right > TABLE[0] + 40),
    ).toBe(true);
    expect(
      wide.lines.some((l) => l.top > TABLE[3] && l.right > TABLE[0] + 40),
    ).toBe(true);
    expect(wide.box.bottom).toBeLessThanOrEqual(330 + 0.5);

    // A formula with stacked scripts: its lines no taller than the same
    // words' with a plain letter (spec 9.10 “行内公式不撑高行”).
    const formula = formulaSet,
      plain = plainSet;
    const tall = (s: typeof formula) => s.box.bottom - s.box.top;
    expect(formula.leading).toBe(plain.leading);
    expect(Math.abs(tall(formula) - tall(plain))).toBeLessThan(0.5);
    const count = Math.round(tall(formula) / formula.leading);
    expect(count).toBeGreaterThanOrEqual(2);
    expect(Math.abs(tall(formula) - count * formula.leading)).toBeLessThan(0.5);
    expect(await page.locator(`${TWIN} .ft-overflow-dot`).count()).toBe(0);

    // Colour runs placed by their order among all the original's places of
    // the same words: the “Bennett” in the citation, not the heading's; a
    // formula that is exactly a run's words in its colour; a run that
    // cannot be placed for certain left uncoloured.
    const coloured = await page
      .locator(`${TWIN} .ft-block[data-leaf-id="cite"] .ft-color`)
      .evaluateAll((list) =>
        list.map((el) => {
          const before = document.createRange();
          before.setStart(el.closest(".ft-block")!, 0);
          before.setEnd(el, 0);
          return [
            before.toString().trim(),
            el.textContent,
            getComputedStyle(el).color,
          ];
        }),
      );
    expect(coloured).toEqual([
      ["Bennett 接受率 [BAR,", "Bennett", "rgb(0, 0, 255)"],
    ]);
    expect(
      await page
        .locator(`${TWIN} .ft-block[data-leaf-id="cite"] .katex`)
        .evaluateAll((list) => list.map((el) => getComputedStyle(el).color)),
    ).toEqual(["rgb(255, 0, 0)", "rgb(0, 170, 0)"]);
    expect(
      await page
        .locator(`${TWIN} .ft-block[data-leaf-id="twice"] .ft-color`)
        .count(),
    ).toBe(0);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);

it("reads the translated pages page by page: the pages drawn with the next ones, each its own clean page, a page not ready said so on a blank page (spec 9.10 “按页生成”)", async () => {
  const PAGES = 8;
  const w = await nextWorkspace({
    ready: "body",
    translation: false,
    core: {
      sourcePdf: pagesPdf(
        Array.from({ length: PAGES }, (_, i) => [
          `BT 72 700 Td /F1 10 Tf (Page ${i + 1} opens with this sentence.) Tj ET`,
          `BT 72 600 Td /F1 10 Tf (Kept line ${i + 1}.) Tj ET`,
        ]),
      ),
      pageCount: PAGES,
    },
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    await storedTranslation(page, { state: "complete" });
    await serveBlocks(page, [block("p", "Page opens", "本页以这句话开头。")]);
    // Every page has a block to translate.
    await page.route(
      (url) => url.pathname === "/api/translation/fulltext",
      (route) =>
        route.fulfill({
          json: {
            summary: {
              literature_id: new URL(route.request().url()).searchParams.get(
                "literature_id",
              ),
              target_language: "zh-Hans",
              page_count: PAGES,
              state: "complete",
              pages: Array.from({ length: PAGES }, (_, i) => ({
                page_index: i,
                blocks: 1,
                saved: true,
              })),
            },
          },
        }),
    );
    const asked = await translatedLayout(page, {
      pages: Array.from({ length: PAGES }, (_, i) =>
        layoutPage(i + 1, [
          {
            box: [72, 88, 540, 110],
            items: [layoutItem("p", [[72, 90, 300, 102]], { right_x: 540 })],
          },
        ]),
      ),
      clean: (n) =>
        onePagePdf([`BT 72 600 Td /F1 10 Tf (Kept line ${n}.) Tj ET`]),
      delay: 1500,
    });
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
    // The first page asked for with the next three, never the whole paper;
    // a clean page for each page drawn, not for the pages further on.
    const range = (u: URL) => u.searchParams.get("pages") ?? "";
    expect(range(asked.layout[0]!)).toBe("1-4");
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
    expect(
      asked.layout.some((u) => {
        const [from, to] = range(u).split("-").map(Number);
        return from! > 4 && from! <= PAGES && to! >= PAGES;
      }),
    ).toBe(true);
    // Each clean page read once.
    expect(new Set(cleanPages()).size).toBe(cleanPages().length);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);

it("reads the translated page in view ahead while the reading page is idle, for a paper with a complete translation only, and sets a page only once its faces are in (spec 9.10 “按页生成”)", async () => {
  const PAGES = 6;
  // Letters outside the interface's: their face slices are not loaded yet.
  const RARE = "鳕鲽鲟鳜";
  const w = await nextWorkspace({
    ready: "body",
    translation: false,
    core: {
      sourcePdf: pagesPdf(
        Array.from({ length: PAGES }, (_, i) => [
          `BT 72 700 Td /F1 10 Tf (Page ${i + 1} opens with this sentence.) Tj ET`,
          `BT 72 600 Td /F1 10 Tf (Kept line ${i + 1}.) Tj ET`,
        ]),
      ),
      pageCount: PAGES,
    },
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    const stored = await storedTranslation(page, { state: "partial" });
    await serveBlocks(page, [
      block("p", "Page opens", `本页以这句话开头：${RARE}。`),
    ]);
    await page.route(
      (url) => url.pathname === "/api/translation/fulltext",
      (route) =>
        route.fulfill({
          json: {
            summary: {
              literature_id: id,
              target_language: "zh-Hans",
              page_count: PAGES,
              state: "complete",
              pages: Array.from({ length: PAGES }, (_, i) => ({
                page_index: i,
                blocks: 1,
                saved: true,
              })),
            },
          },
        }),
    );
    const asked = await translatedLayout(page, {
      pages: Array.from({ length: PAGES }, (_, i) =>
        layoutPage(i + 1, [
          {
            box: [72, 88, 540, 110],
            items: [layoutItem("p", [[72, 90, 300, 102]], { right_x: 540 })],
          },
        ]),
      ),
      clean: (n) =>
        onePagePdf([`BT 72 600 Td /F1 10 Tf (Kept line ${n}.) Tj ET`]),
    });
    const range = (u: URL) => u.searchParams.get("pages") ?? "";
    const cleanPages = () =>
      asked.clean.map((u) => Number(u.searchParams.get("page")));
    // A translation with paragraphs missing: nothing is read ahead.
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator(SPANS).first().waitFor();
    await page.waitForTimeout(2500);
    expect(asked.layout).toEqual([]);
    expect(asked.clean).toEqual([]);
    // A complete one: page 1's window and its clean page, while idle.
    stored.state = "complete";
    await page.reload();
    await page.locator(SPANS).first().waitFor();
    await expect
      .poll(() => asked.layout.map(range), { timeout: 5000 })
      .toEqual(["1-4"]);
    await expect.poll(cleanPages, { timeout: 5000 }).toEqual([1]);
    const hasRare = () =>
      page.evaluate(
        (rare) => document.fonts.check('16px "Noto Serif SC"', rare),
        RARE,
      );
    expect(await hasRare()).toBe(false);
    // Whether the rare letters' faces were in when page 1's words were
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
                  '16px "Noto Serif SC"',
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

it("hangs the PDF's list mark or number (the layout's marker) where the translation lacks one, never twice, and only for an item that has one; a mark in its own colour, a single symbol as large as its ink on the original (spec 9.10 “列表符号与编号从 PDF 取”)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    translation: false,
    core: {
      sourcePdf: onePagePdf([
        "BT 72 700 Td /F1 10 Tf (\\267) Tj ET",
        line(700, [["F1", "Highlights of the work done here"]], 90),
        line(670, [["F1", "2.2.1."]], 72),
        line(670, [["F1", "Triplet energy levels"]], 110),
        line(640, [["F1", "A plain sentence with no mark."]], 90),
        "BT 72 610 Td /F1 10 Tf (\\267) Tj ET",
        line(610, [["F1", "A blue bullet drawn large"]], 90),
        line(580, [["F1", "(b)"]], 72),
        line(580, [["F1", "A blue label"]], 90),
      ]),
    },
  });
  try {
    const page = w.page,
      id = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    await storedTranslation(page, { state: "complete" });
    await serveBlocks(page, [
      // The parser left the bullet out: the translation has none.
      {
        ...block("bullet", "Highlights of the work done here", "本工作的要点"),
        type: "list",
      },
      // The translation keeps the number: not added again.
      {
        ...block(
          "numbered",
          "2.2.1. Triplet energy levels",
          "2.2.1. 三重态能级",
        ),
        type: "title",
      },
      block("plain", "A plain sentence with no mark.", "一句没有符号的话。"),
      {
        ...block("inked", "A blue bullet drawn large", "画大的蓝色圆点"),
        type: "list",
      },
      { ...block("label", "A blue label", "蓝色的编号"), type: "list" },
    ]);
    // Page points from the top: a 10 pt line at baseline y spans 792 − y − 8 … 792 − y + 2.
    const at = (y: number, x0: number, x1: number): Box => [
      x0,
      792 - y - 8,
      x1,
      792 - y + 2,
    ];
    await translatedLayout(page, {
      pages: [
        layoutPage(1, [
          {
            box: [72, 82, 540, 220],
            items: [
              layoutItem("bullet", [at(700, 72, 300)], {
                first_x: 72,
                hang_x: 90,
                right_x: 540,
                marker: "•",
              }),
              layoutItem("numbered", [at(670, 72, 300)], {
                first_x: 72,
                hang_x: 110,
                right_x: 540,
                marker: "2.2.1.",
              }),
              layoutItem("plain", [at(640, 90, 300)], {
                first_x: 90,
                hang_x: 90,
                right_x: 540,
              }),
              // translated-page-v6: the mark's colour, and a symbol's ink.
              layoutItem("inked", [at(610, 72, 300)], {
                first_x: 72,
                hang_x: 90,
                right_x: 540,
                marker: "•",
                marker_color: "#1f5fbf",
                marker_ink: { width: 6, height: 6 },
              }),
              layoutItem("label", [at(580, 72, 300)], {
                first_x: 72,
                hang_x: 90,
                right_x: 540,
                marker: "(b)",
                marker_color: "#1f5fbf",
                marker_ink: null,
              }),
            ],
          },
        ]),
      ],
      clean: onePagePdf([]),
    });
    await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
    await page.locator(SPANS).first().waitFor();
    await readerLanguage(page, "bilingual");
    await page.locator(`${TWIN}[data-state="ready"]`).waitFor();
    await page.locator(`${TWIN} .ft-block[data-leaf-id="plain"]`).waitFor();
    const hung = (leaf: string) =>
      page
        .locator(`${TWIN} .ft-block[data-leaf-id="${leaf}"]`)
        .evaluate((el) => {
          const hang = el.querySelector<HTMLElement>(":scope .ft-hang");
          const twin = el.closest(".ft-twin")!.getBoundingClientRect();
          const s = 612 / twin.width;
          // Where the words start: the first text after the hang.
          const range = document.createRange();
          range.selectNodeContents(el);
          const words = [...range.getClientRects()].filter(
            (r) =>
              r.width > 0.5 &&
              (!hang || r.left >= hang.getBoundingClientRect().right - 0.5),
          );
          const style = getComputedStyle(el);
          const mark = hang ? getComputedStyle(hang, "::before") : null;
          return {
            marker: hang?.dataset.marker ?? null,
            drawn: mark?.content ?? null,
            markSize: mark?.fontSize ?? null,
            markColor: mark?.color ?? null,
            markWeight: mark?.fontWeight ?? null,
            size: style.fontSize,
            color: style.color,
            weight: style.fontWeight,
            hangLeft: hang
              ? (hang.getBoundingClientRect().left - twin.left) * s
              : null,
            wordsLeft: words.length
              ? (Math.min(...words.map((r) => r.left)) - twin.left) * s
              : null,
            text: el.textContent,
          };
        });
    // Missing from the translation: hung at the mark's place, the words at
    // the original's text start, in the item's own type; not in the words.
    const bullet = await hung("bullet");
    expect(bullet.marker).toBe("•");
    expect(bullet.drawn).toContain("•");
    expect(bullet.markSize).toBe(bullet.size);
    expect(bullet.markColor).toBe(bullet.color);
    expect(bullet.markWeight).toBe(bullet.weight);
    expect(Math.abs(bullet.hangLeft! - 72)).toBeLessThan(1);
    expect(Math.abs(bullet.wordsLeft! - 90)).toBeLessThan(1.5);
    expect(bullet.text).toBe("本工作的要点");
    // Already numbered: no marker added, the number hung once as a label.
    const numbered = await hung("numbered");
    expect(numbered.marker).toBeNull();
    expect(numbered.text).toBe("2.2.1. 三重态能级");
    expect(numbered.text!.match(/2\.2\.1/gu)).toHaveLength(1);
    // No marker: as before.
    const plain = await hung("plain");
    expect(plain.marker).toBeNull();
    expect(plain.drawn).toBeNull();
    expect(plain.text).toBe("一句没有符号的话。");
    // A number in its colour, at the item's own size.
    const blue = "rgb(31, 95, 191)";
    const label = await hung("label");
    expect(label.marker).toBe("(b)");
    expect(label.markColor).toBe(blue);
    expect(label.markSize).toBe(label.size);
    // A symbol in its colour, its ink as tall as the original's (6 pt at
    // the page's scale), centred on the middle of the line's letters; the
    // words still at the original's text start.
    const inked = await hung("inked");
    expect(inked.markColor).toBe(blue);
    expect(Math.abs(inked.wordsLeft! - 90)).toBeLessThan(1.5);
    const geometry = await page
      .locator(`${TWIN} .ft-block[data-leaf-id="inked"]`)
      .evaluate((el) => {
        const twin = el.closest(".ft-twin")!.getBoundingClientRect();
        const hang = el.querySelector(".ft-hang")!.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(el);
        const words = [...range.getClientRects()].filter((r) => r.width > 0.5);
        const top = Math.min(...words.map((r) => r.top)),
          bottom = Math.max(...words.map((r) => r.bottom));
        return {
          scale: twin.width / 612,
          left: hang.left,
          right: hang.left + 18 * (twin.width / 612),
          top: top - 20,
          bottom: bottom + 20,
          middle: (top + bottom) / 2,
        };
      });
    const shot = await page.screenshot({
      clip: {
        x: geometry.left - 2,
        y: geometry.top,
        width: geometry.right - geometry.left,
        height: geometry.bottom - geometry.top,
      },
    });
    // The blue rows of the shot: the mark's ink.
    const rows = await page.evaluate(async (png) => {
      const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(
        new Blob([bytes], { type: "image/png" }),
      );
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(bitmap, 0, 0);
      const { data } = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
      const blue: number[] = [];
      for (let y = 0; y < bitmap.height; y++)
        for (let x = 0; x < bitmap.width; x++) {
          const i = (y * bitmap.width + x) * 4;
          if (data[i + 2]! - data[i]! > 60) {
            blue.push(y);
            break;
          }
        }
      return blue;
    }, shot.toString("base64"));
    expect(rows.length).toBeGreaterThan(0);
    const inkHeight = rows.at(-1)! - rows[0]! + 1;
    expect(Math.abs(inkHeight - 6 * geometry.scale)).toBeLessThanOrEqual(1);
    const inkMiddle = geometry.top + (rows[0]! + rows.at(-1)! + 1) / 2;
    expect(Math.abs(inkMiddle - geometry.middle)).toBeLessThan(
      3 * geometry.scale,
    );
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180000);
