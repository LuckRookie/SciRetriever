import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import {
  FIXTURE_DOI,
  FIXTURE_TITLE,
} from "../../server/src/workbench/synthetic-fixture.js";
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
 * A highlight across a page break (plan 28 24.8): its words run from the
 * foot of page 1 to the head of page 2. A selection there on the PDF makes
 * one mark that continues on the next page; a highlight made in 全文 is
 * found across the break, drawn on both pages and saved with its
 * continuation; after a reload both pages still show it.
 */
const SHOTS = process.env.SCIRETRIEVER_TWO_PAGES_SHOTS;
const FOOT = "Nitrogen-rich salts were heated slowly",
  HEAD = "and their decomposition was recorded twice.";
const TEXT = `# Results\n\n${FOOT} ${HEAD}`;

/** A valid two-page PDF: the fixture's identity on page 1, the paragraph across the break. */
function twoPagePdf(): Uint8Array {
  const esc = (v: string) =>
    v.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
  const first = `BT /F1 14 Tf 40 740 Td (${esc(FIXTURE_TITLE)}) Tj 0 -24 Td (DOI: ${esc(FIXTURE_DOI)}) Tj 0 -24 Td (Version: published) Tj ET BT /F1 14 Tf 40 60 Td (${esc(FOOT)}) Tj ET`,
    second = `BT /F1 14 Tf 40 740 Td (${esc(HEAD)}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(first)} >>\nstream\n${first}\nendstream`,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 7 0 R >>",
    `<< /Length ${Buffer.byteLength(second)} >>\nstream\n${second}\nendstream`,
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
  return new Uint8Array(Buffer.from(body));
}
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
const drawnOn = (page: Page, n: number, color: string) =>
  page
    .locator(
      `.reading-pdf-page[data-pdf-page="${n}"] .mark-highlight[data-color="${color}"]`,
    )
    .count();
/** Both pages drawn, the break in the middle of the desk. */
const atBreak = async (page: Page) => {
  await page
    .locator('.reading-pdf-page[data-pdf-page="1"] .textLayer span')
    .first()
    .waitFor();
  await page.evaluate(() => {
    const second = document.querySelector<HTMLElement>(
      '.reading-pdf-page[data-pdf-page="2"]',
    )!;
    second.scrollIntoView({ block: "center" });
    const scroller = second.closest<HTMLElement>(
      ".reader-engine-body, .reading-scroll",
    );
    scroller?.scrollBy(0, -second.clientHeight / 2);
  });
  await page
    .locator(
      '.reading-pdf-page[data-pdf-page="2"][data-rendered="true"] .textLayer span',
    )
    .first()
    .waitFor();
  await page
    .locator('.reading-pdf-page[data-pdf-page="1"][data-rendered="true"]')
    .waitFor();
};

it("keeps one highlight across a PDF page break: made on the PDF, found from 全文, and after a reload (plan 28 24.8)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    setup: async (env) => env.setText(TEXT),
    core: { sourcePdf: twoPagePdf(), pageCount: 2 },
  });
  try {
    const page = w.page,
      paper = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    const sent = writes(page);
    await page.goto(`${w.origin}/?literature=${paper}&reader=pdf`);
    await atBreak(page);

    // 1. A selection from the foot of page 1 to the head of page 2: one mark.
    await page.evaluate(
      ({ foot, head }) => {
        const span = (n: number, words: string) =>
          [
            ...document.querySelectorAll<HTMLElement>(
              `.reading-pdf-page[data-pdf-page="${n}"] .textLayer span`,
            ),
          ].find((s) => (s.textContent ?? "").includes(words))!;
        const a = span(1, foot).firstChild as Text,
          b = span(2, head).firstChild as Text;
        const range = document.createRange();
        range.setStart(a, a.data.indexOf("heated"));
        range.setEnd(
          b,
          b.data.indexOf("decomposition") + "decomposition".length,
        );
        getSelection()!.removeAllRanges();
        getSelection()!.addRange(range);
        a.parentElement!.dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true }),
        );
        b.parentElement!.dispatchEvent(
          new PointerEvent("pointerup", { bubbles: true }),
        );
      },
      { foot: FOOT, head: HEAD },
    );
    await page.getByRole("toolbar", { name: "选中文字" }).waitFor();
    // Kept before the page is left (a navigation would cut the write).
    const madeOnPdf = page.waitForResponse(
      (r) =>
        r.url().includes("/api/v1/maintenance/marks") &&
        (r.request().postData() ?? "").includes('"operation":"create"'),
    );
    await page.keyboard.press("3");
    await madeOnPdf;
    await expect
      .poll(() => sent.filter((s) => s.operation === "create").length)
      .toBe(1);
    const made = sent.find((s) => s.operation === "create")!.request as {
      pdf: {
        page: number;
        rects: unknown[];
        continued?: { page: number; rects: unknown[] };
      };
    };
    expect(made.pdf.page).toBe(1);
    expect(made.pdf.rects.length).toBeGreaterThan(0);
    expect(made.pdf.continued?.page).toBe(2);
    expect(made.pdf.continued?.rects.length).toBeGreaterThan(0);
    await expect.poll(() => drawnOn(page, 1, "green")).toBeGreaterThan(0);
    await expect.poll(() => drawnOn(page, 2, "green")).toBeGreaterThan(0);
    await page.evaluate(() => getSelection()!.removeAllRanges());
    if (SHOTS)
      await page.screenshot({ path: join(SHOTS, "two-pages-pdf.png") });

    // 2. In 全文 the whole paragraph, red: on the PDF it is found across the
    //    break, drawn on both pages and saved with its continuation.
    await page.goto(`${w.origin}/?literature=${paper}&reader=doc`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    await page.evaluate((foot) => {
      const block = [
        ...document.querySelectorAll<HTMLElement>(
          ".reader-view:not([hidden]) article > section[data-byte-start]",
        ),
      ].find((b) => (b.textContent ?? "").includes(foot))!;
      const p = block.querySelector("p")!;
      const range = document.createRange();
      range.selectNodeContents(p);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
      p.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      p.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    }, FOOT);
    await page.getByRole("toolbar", { name: "选中文字" }).waitFor();
    const kept = page.waitForResponse(
      (r) =>
        r.url().includes("/api/v1/maintenance/marks") &&
        (r.request().postData() ?? "").includes('"operation":"create"'),
    );
    await page.keyboard.press("4");
    await kept;
    const docMark = String(
      sent.filter((s) => s.operation === "create")[1]!.request.mark_id,
    );
    // The place is kept before the page is reloaded.
    const saved = page.waitForResponse(
      (r) =>
        r.url().includes("/api/v1/maintenance/marks") &&
        (r.request().postData() ?? "").includes('"operation":"update"'),
    );
    await page.goto(`${w.origin}/?literature=${paper}&reader=pdf`);
    await atBreak(page);
    await expect
      .poll(() =>
        sent.some(
          (s) =>
            s.operation === "update" &&
            s.request.mark_id === docMark &&
            !!s.request.pdf,
        ),
      )
      .toBe(true);
    const placed = sent.find(
      (s) => s.operation === "update" && s.request.mark_id === docMark,
    )!.request.pdf as { page: number; continued?: { page: number } };
    expect(placed.page).toBe(1);
    expect(placed.continued?.page).toBe(2);
    await expect.poll(() => drawnOn(page, 1, "red")).toBeGreaterThan(0);
    await expect.poll(() => drawnOn(page, 2, "red")).toBeGreaterThan(0);

    await saved;

    // 3. After a reload both marks still lie on both pages.
    await page.reload();
    await atBreak(page);
    for (const color of ["green", "red"])
      for (const n of [1, 2])
        await expect
          .poll(() => drawnOn(page, n, color), {
            message: `${color} on page ${n}`,
            timeout: 15_000,
          })
          .toBeGreaterThan(0);
    if (SHOTS)
      await page.screenshot({ path: join(SHOTS, "two-pages-reload.png") });
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 240_000);

// Spec 3.5: with the translated pages beside the original (对照), a range
// from page 1's text layer to page 2's passes page 1's translated page in
// the DOM. The mark keeps the original's words and boxes only.
it("keeps the translated page out of a mark made across a page break beside it (reading-experience 3.5)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    translation: false,
    setup: async (env) => env.setText(TEXT),
    core: { sourcePdf: twoPagePdf(), pageCount: 2 },
  });
  try {
    const page = w.page,
      paper = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    const sent = writes(page);
    // What the menu copies, read back without the system clipboard.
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
    await page.route(
      (url) => url.pathname === "/api/translation/fulltext",
      async (route) =>
        route.fulfill({
          json: {
            summary: {
              literature_id: paper,
              target_language: "zh-Hans",
              page_count: 2,
              pages: [0, 1].map((i) => ({
                page_index: i,
                blocks: 1,
                saved: true,
              })),
              state: "complete",
            },
          },
        }),
    );
    await page.route(
      (url) => url.pathname === "/api/translation/fulltext/page",
      async (route) => {
        const request = route.request().postDataJSON() as {
          literature_id: string;
          page_index: number;
        };
        const n = request.page_index + 1;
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
                  leaf_id: `p${n}`,
                  type: "text",
                  role: "body",
                  region: [50, 50, 950, 950],
                  placement: "region",
                  source: n === 1 ? FOOT : HEAD,
                  translation: `第${n}页的译文`,
                },
              ],
            },
          },
        });
      },
    );
    // The layout (ADR 0083): each page's block on a line at its top.
    await translatedLayout(page, {
      pages: [1, 2].map((n) =>
        layoutPage(n, [
          {
            box: letterPoints([50, 50, 950, 950]),
            items: [
              layoutItem(`p${n}`, [letterPoints([50, 50, 950, 80])], {
                font_size: 14,
              }),
            ],
          },
        ]),
      ),
    });
    await page.goto(`${w.origin}/?literature=${paper}&reader=pdf`);
    await page
      .locator('.reading-pdf-page[data-pdf-page="1"] .textLayer span')
      .first()
      .waitFor();
    await readerLanguage(page, "bilingual");
    await atBreak(page);
    for (const n of [1, 2])
      await page
        .locator(
          `.reading-pdf-page[data-pdf-page="${n}"] > .ft-twin[data-state="ready"] .ft-block`,
        )
        .waitFor();
    const selectAcross = () =>
      page.evaluate(
        ({ foot, head }) => {
          const span = (n: number, words: string) =>
            [
              ...document.querySelectorAll<HTMLElement>(
                `.reading-pdf-page[data-pdf-page="${n}"] .textLayer span`,
              ),
            ].find((s) => (s.textContent ?? "").includes(words))!;
          const a = span(1, foot).firstChild as Text,
            b = span(2, head).firstChild as Text;
          const range = document.createRange();
          range.setStart(a, a.data.indexOf("heated"));
          range.setEnd(
            b,
            b.data.indexOf("decomposition") + "decomposition".length,
          );
          getSelection()!.removeAllRanges();
          getSelection()!.addRange(range);
          a.parentElement!.dispatchEvent(
            new PointerEvent("pointerdown", { bubbles: true }),
          );
          b.parentElement!.dispatchEvent(
            new PointerEvent("pointerup", { bubbles: true }),
          );
        },
        { foot: FOOT, head: HEAD },
      );
    await selectAcross();
    // The range does pass page 1's translated page.
    expect(await page.evaluate(() => getSelection()!.toString())).toContain(
      "第1页的译文",
    );
    await page.getByRole("toolbar", { name: "选中文字" }).waitFor();
    const made = page.waitForResponse(
      (r) =>
        r.url().includes("/api/v1/maintenance/marks") &&
        (r.request().postData() ?? "").includes('"operation":"create"'),
    );
    await page.keyboard.press("3");
    await made;
    await expect
      .poll(() => sent.filter((s) => s.operation === "create").length)
      .toBe(1);
    type Box = [number, number, number, number];
    const mark = sent.find((s) => s.operation === "create")!.request as {
      quote: string;
      quote_prefix: string;
      quote_suffix: string;
      pdf: {
        page: number;
        rects: Box[];
        continued?: { page: number; rects: Box[] };
      };
    };
    expect(mark.quote).toBe("heated slowly and their decomposition");
    for (const words of [mark.quote, mark.quote_prefix, mark.quote_suffix])
      expect(words).not.toMatch(/译文/u);
    expect(mark.pdf.page).toBe(1);
    expect(mark.pdf.continued?.page).toBe(2);
    // Every box within the original page (612 × 792 points).
    const boxes = [...mark.pdf.rects, ...(mark.pdf.continued?.rects ?? [])];
    expect(boxes.length).toBeGreaterThan(1);
    for (const [x, y, rw, rh] of boxes) {
      expect(x).toBeGreaterThanOrEqual(-1);
      expect(y).toBeGreaterThanOrEqual(-1);
      expect(x + rw).toBeLessThanOrEqual(613);
      expect(y + rh).toBeLessThanOrEqual(793);
    }
    // Drawn on the original pages, nothing on the translated ones.
    await expect.poll(() => drawnOn(page, 1, "green")).toBeGreaterThan(0);
    await expect.poll(() => drawnOn(page, 2, "green")).toBeGreaterThan(0);
    expect(await page.locator(".ft-twin .mark-highlight").count()).toBe(0);

    // Copied, by Ctrl+C or the menu's “复制”: the original's words only.
    await page.evaluate(() => getSelection()!.removeAllRanges());
    await selectAcross();
    await page.evaluate(() => {
      const w = window as unknown as { copiedByKey?: string };
      addEventListener("copy", (event) => {
        w.copiedByKey = event.clipboardData?.getData("text/plain") ?? "";
      });
    });
    await page.keyboard.press("Control+c");
    const byKey = await page.evaluate(
      () => (window as unknown as { copiedByKey?: string }).copiedByKey,
    );
    expect(byKey?.replace(/\s+/gu, " ")).toBe(
      "heated slowly and their decomposition",
    );
    const at = await page.evaluate(() => {
      const r = getSelection()!.getRangeAt(0).getClientRects()[0]!;
      return { x: r.left + 4, y: r.top + r.height / 2 };
    });
    await page.mouse.click(at.x, at.y, { button: "right" });
    await page
      .locator(".ui-context-menu")
      .getByRole("menuitem", { name: "复制", exact: true })
      .click();
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { copied: string[] }).copied.at(-1) ?? "",
        ),
      )
      .toContain("decomposition");
    const byMenu = await page.evaluate(
      () => (window as unknown as { copied: string[] }).copied.at(-1)!,
    );
    expect(byMenu).toBe(byKey);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 240_000);
