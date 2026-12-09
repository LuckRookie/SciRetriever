import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { readerLanguage, readerType } from "./reader-controls.js";
import { storedTranslation } from "./stored-translation.js";

/**
 * ADR 0051: a translated block covers its original. The parser's box is not
 * the print's ink: descenders, an italic's overhang and a line's last stop
 * stand outside it (Owner's screenshot, 2026-12-09). The cover takes in the
 * block's own glyphs on the text layer and stops short of the display
 * formula below; the translation keeps the parser's box. Screenshots go to
 * SCIRETRIEVER_F23_SHOTS when it is set.
 */
const SHOTS = process.env.SCIRETRIEVER_F23_SHOTS;

const esc = (v: string) =>
  v.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
const line = (y: number, parts: [string, string][], x = 72) =>
  `BT ${x} ${y} Td ${parts.map(([f, t]) => `/${f} 10 Tf (${esc(t)}) Tj`).join(" ")} ET`;
/** A page of one paragraph (descenders, an italic run), a display formula, and an italic note. */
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
    // The display formula, 22 pt below the paragraph's last baseline.
    "BT 260 642 Td /F2 12 Tf (E = mc) Tj /F1 8 Tf 5 Ts (2) Tj 0 Ts ET",
    "BT 520 642 Td /F1 10 Tf (\\(1\\)) Tj ET",
    "BT 72 620 Td /F2 10 Tf (Note: the jagged glyph edges typify the gap) Tj /F1 10 Tf (.) Tj ET",
  ]);
}
/**
 * A page with a three-item list under a heading line; the second item is
 * too short to be found on the text layer.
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
  ]);
}
function onePagePdf(lines: string[]): Buffer {
  const content = lines.join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Times-Italic >>",
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [i, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(body));
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
    .map((o) => `${String(o).padStart(10, "0")} 00000 n `)
    .join(
      "\n",
    )}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body);
}

type Box = { left: number; top: number; right: number; bottom: number };
const SPANS = '.reading-pdf-page[data-pdf-page="1"] .textLayer span';
const TWIN = '.reading-pdf-page[data-pdf-page="1"] > .ft-twin';
/** The original page's spans starting with one of `starts`, in 0–1000 page coordinates. */
const spansOf = (page: Page, starts: string[]) =>
  page.evaluate(
    ({ SPANS, starts }) => {
      const sheet = document
        .querySelector('.reading-pdf-page[data-pdf-page="1"]')!
        .getBoundingClientRect();
      const x = (v: number) => ((v - sheet.left) / sheet.width) * 1000,
        y = (v: number) => ((v - sheet.top) / sheet.height) * 1000;
      return [...document.querySelectorAll<HTMLElement>(SPANS)]
        .filter((s) => !s.querySelector("span"))
        .filter((s) => starts.some((w) => (s.textContent ?? "").startsWith(w)))
        .map((s) => {
          const r = s.getBoundingClientRect();
          return {
            left: x(r.left),
            top: y(r.top),
            right: x(r.right),
            bottom: y(r.bottom),
          };
        });
    },
    { SPANS, starts },
  );
/** A twin element's box in 0–1000 page coordinates. */
const boxOf = (page: Page, selector: string) =>
  page.evaluate(
    ({ TWIN, selector }) => {
      const twin = document.querySelector(TWIN)!.getBoundingClientRect(),
        el = document.querySelector(`${TWIN} ${selector}`);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const x = (v: number) => ((v - twin.left) / twin.width) * 1000,
        y = (v: number) => ((v - twin.top) / twin.height) * 1000;
      return {
        left: x(r.left),
        top: y(r.top),
        right: x(r.right),
        bottom: y(r.bottom),
      };
    },
    { TWIN, selector },
  );
const union = (boxes: Box[]): Box => ({
  left: Math.min(...boxes.map((b) => b.left)),
  top: Math.min(...boxes.map((b) => b.top)),
  right: Math.max(...boxes.map((b) => b.right)),
  bottom: Math.max(...boxes.map((b) => b.bottom)),
});
const holds = (outer: Box, inner: Box) =>
  outer.left <= inner.left + 0.5 &&
  outer.top <= inner.top + 0.5 &&
  outer.right >= inner.right - 0.5 &&
  outer.bottom >= inner.bottom - 0.5;
const meets = (a: Box, b: Box) =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
/** At 300 %, the translated page from a block's top, `tall` times its height; then back to 100 %. */
async function zoomShot(page: Page, leaf: string, name: string, tall: number) {
  if (!SHOTS) return;
  await readerType(page, "300%");
  await page.locator(`${TWIN}[data-state="ready"]`).waitFor();
  const block = page.locator(`${TWIN} .ft-block[data-leaf-id="${leaf}"]`);
  await block.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.waitForTimeout(300);
  const twin = (await page.locator(TWIN).boundingBox())!,
    at = (await block.boundingBox())!;
  const x = Math.max(twin.x, at.x - 30),
    y = Math.max(0, at.y - 60);
  await page.screenshot({
    path: join(SHOTS, name),
    clip: {
      x,
      y,
      width: Math.min(at.width + 60, 1440 - x),
      height: Math.min(at.height * tall, 900 - y),
    },
  });
  await readerType(page, "100%");
  await page.locator(`${TWIN}[data-state="ready"]`).waitFor();
}
/** The translated page's blocks, as the service would give them for every page. */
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

it("covers a translated block's descenders, italic overhang and last stop, and leaves the display formula below it showing (ADR 0051)", async () => {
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
    const lines = await spansOf(page, [
      "Typography",
      "the yelping",
      "We apply",
      "strongly",
      " to every",
      "to every",
      "typically",
    ]);
    expect(lines.length).toBeGreaterThanOrEqual(6);
    const ink = union(lines);
    const last = lines.find(
      (l) => l.top === Math.max(...lines.map((b) => b.top)),
    )!;
    // The parser's box as MinerU gives it: about the baseline at the
    // bottom, a little short of the longest line at the right.
    const region = [
      Math.round(ink.left),
      Math.round(ink.top + 2),
      Math.round(ink.right - 4),
      Math.round(last.bottom - (last.bottom - last.top) * 0.3),
    ];
    const formula = union(await spansOf(page, ["E = mc", "2", "(1)"]));
    await serveBlocks(page, [
      {
        leaf_id: "para",
        type: "text",
        role: "body",
        region,
        placement: "region",
        source:
          "Typography and geography apply jagged gypsy spelling, quickly; the yelping puppy jogged by a glossy pygmy hippo, gaping. We apply *strongly fitting jiggly polygonal glyphs* to every page, typically spaced in jagged groups below, by the gypsy:",
        translation:
          "排版与地理学采用参差的吉普赛拼写，很快；叫着的小狗跑过一只光亮的侏儒河马，张着嘴。我们把*紧贴而抖动的多边形字形*用在每一页上，通常在下方按参差的组排开，如下：",
      },
      {
        leaf_id: "note",
        type: "text",
        role: "body",
        region: null,
        placement: "text-layer",
        source: "Note: the jagged glyph edges typify the gap.",
        translation: "注：参差的字形边缘正说明了这道缝。",
      },
    ]);
    await readerLanguage(page, "bilingual");
    await page.locator(`${TWIN}[data-state="ready"]`).waitFor();
    await page.locator(`${TWIN} .ft-block[data-leaf-id="note"]`).waitFor();
    await zoomShot(page, "para", "translated-page.png", 2.6);

    // The translation keeps the parser's box.
    const text = (await boxOf(page, '.ft-block[data-leaf-id="para"]'))!;
    expect(text.left).toBeCloseTo(region[0]!, 0);
    expect(text.top).toBeCloseTo(region[1]!, 0);
    expect(text.right).toBeCloseTo(region[2]!, 0);
    expect(text.bottom).toBeCloseTo(region[3]!, 0);
    // Its cover takes in every glyph of the paragraph, and not the formula.
    const cover = (await boxOf(page, '.ft-cover[data-leaf-id="para"]'))!;
    expect(cover).not.toBeNull();
    for (const l of lines) expect(holds(cover, l)).toBe(true);
    expect(cover.bottom).toBeGreaterThan(text.bottom);
    expect(meets(cover, formula)).toBe(false);
    // The note found on the text layer: its last stop, a span of its own, too.
    const stop = (await spansOf(page, ["."])).filter(
      (s) => s.top > formula.bottom,
    );
    expect(stop.length).toBe(1);
    const note = (await boxOf(page, '.ft-cover[data-leaf-id="note"]'))!;
    expect(holds(note, stop[0]!)).toBe(true);
    expect(meets(note, formula)).toBe(false);
  } finally {
    await w.close();
  }
}, 180000);

it("sets each item of a list the parser gave one box where it is printed, a short one in the gap, as bullets, none left unplaced (FEAT, NeurIPS 2025)", async () => {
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
    // The items' lines, in order, and the list's box as MinerU gives each item.
    const items = [
      await spansOf(page, ["OT batch"]),
      await spansOf(page, ["FM"]),
      await spansOf(page, ["Warm up"]),
    ].map((found) => union(found));
    const ink = union([...items, ...(await spansOf(page, ["•"]))]);
    const shared = [
      Math.round(ink.left),
      Math.round(ink.top + 1),
      Math.round(ink.right - 3),
      Math.round(ink.bottom - 2),
    ];
    const item = (leaf: string, source: string, translation: string) => ({
      leaf_id: leaf,
      type: "list",
      role: "body",
      region: shared,
      placement: "region",
      source,
      translation,
    });
    await serveBlocks(page, [
      item(
        "li-1",
        "- OT batch size of 256 samples drawn per training step",
        "- OT 批大小：每个训练步抽取 256 个样本",
      ),
      item("li-2", "- FM", "- FM"),
      item(
        "li-3",
        "- Warm up the flow matching model for ten epochs",
        "- 将流匹配模型预热十个轮次",
      ),
    ]);
    await readerLanguage(page, "bilingual");
    await page.locator(`${TWIN}[data-state="ready"]`).waitFor();
    await page.locator(`${TWIN} .ft-block[data-leaf-id="li-3"]`).waitFor();
    await zoomShot(page, "li-1", "list-page.png", 5);

    const leaves = ["li-1", "li-2", "li-3"];
    const boxes = await Promise.all(
      leaves.map(
        async (leaf) =>
          (await boxOf(page, `.ft-block[data-leaf-id="${leaf}"]`))!,
      ),
    );
    // Each item stands at its own line, within the list's box, clear of the others.
    boxes.forEach((box, k) => {
      const mid = (items[k]!.top + items[k]!.bottom) / 2;
      expect(box.top).toBeLessThanOrEqual(mid);
      expect(box.bottom).toBeGreaterThanOrEqual(mid);
      expect(box.top).toBeGreaterThanOrEqual(shared[1]! - 0.5);
      expect(box.bottom).toBeLessThanOrEqual(shared[3]! + 0.5);
      if (k) expect(box.top).toBeGreaterThanOrEqual(boxes[k - 1]!.bottom - 0.5);
    });
    // Its words show, a bullet for the Markdown marker.
    const texts = await Promise.all(
      leaves.map((leaf) =>
        page.locator(`${TWIN} .ft-block[data-leaf-id="${leaf}"]`).innerText(),
      ),
    );
    expect(texts.map((t) => t.trim())).toEqual([
      "• OT 批大小：每个训练步抽取 256 个样本",
      "• FM",
      "• 将流匹配模型预热十个轮次",
    ]);
    expect(await page.locator(`${TWIN} .ft-unplaced`).count()).toBe(0);
    // The list's box is covered as one, with its ink.
    const cover = (await boxOf(page, '.ft-cover[data-leaf-id="li-1"]'))!;
    for (const line of items) expect(holds(cover, line)).toBe(true);
  } finally {
    await w.close();
  }
}, 180000);
