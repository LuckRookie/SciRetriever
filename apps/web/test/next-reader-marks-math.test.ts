import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";

/**
 * A mark round trip through a paragraph with inline math (reading-
 * experience 2.5, 3.3.6): the full text's first paragraph is the fixture
 * PDF's first line, with a formula in it. A highlight made in 全文 keeps the
 * author's visible words and is placed on the PDF; one made on the PDF is
 * drawn in 全文; one saved earlier with the formula's MathML and the source
 * control's words in it is still placed on the PDF, by the clean words of
 * its full-text place, and is not rewritten.
 */
const TEXT = "Synthetic $literature$ workbench";
const sheet = ".reader-view:not([hidden])";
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
/** The reply to the next marks create: the mark is kept before the page is left. */
const created = (page: Page) =>
  page.waitForResponse(
    (response) =>
      response.url().includes("/api/v1/maintenance/marks") &&
      (response.request().postData() ?? "").includes('"operation":"create"'),
  );
const drawnOnPdf = (page: Page) =>
  page.locator('.reading-pdf-page[data-pdf-page="1"] .mark-highlight').count();
const drawnInText = (page: Page) =>
  page.evaluate(
    () =>
      [...CSS.highlights.keys()]
        .filter((k) => /^mark-(?!hot|flash|preview)/u.test(k))
        .flatMap((k) =>
          [...CSS.highlights.get(k)!].map((r) => (r as Range).toString()),
        ).length,
  );

it("keeps a mark's words clean across 全文 and the PDF through inline math (reading-experience 2.5)", async () => {
  const noisyId = "00000000-0000-4000-8000-0000000000b1";
  const w = await nextWorkspace({
    ready: "body",
    setup: async (env) => env.setText(TEXT),
  });
  try {
    const page = w.page,
      paper = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    // A mark saved before quotes were cleaned: the formula's MathML twice
    // over and the source control's words around it; a full-text place only.
    const db = new DatabaseSync(join(w.env.home, "catalog.sqlite"));
    try {
      const version = (
        db
          .prepare(
            "SELECT document_version_id FROM document_versions WHERE literature_id=? ORDER BY created_at DESC LIMIT 1",
          )
          .get(paper) as { document_version_id: string }
      ).document_version_id;
      const now = new Date().toISOString();
      db.prepare(
        "INSERT INTO reading_marks VALUES(?,?,?,?,?,?,?,?,NULL,NULL,NULL,?,?,?,?,?,NULL,?,NULL)",
      ).run(
        noisyId,
        paper,
        "highlight",
        "green",
        "摘要",
        "Synthetic 𝑙𝑖𝑡𝑒𝑟𝑎𝑡𝑢𝑟𝑒literature workbench",
        "对照 PDF 自带的文字",
        "对照 PDF 自带的文字",
        version,
        0,
        new TextEncoder().encode(TEXT).length,
        now,
        now,
        "test",
      );
    } finally {
      db.close();
    }
    const sent = writes(page);

    // 1. On the PDF the old mark is found by the clean words of its place;
    //    the place is saved, the words are not.
    await page.goto(`${w.origin}/?literature=${paper}&reader=pdf`);
    await page
      .locator('.reading-pdf-page[data-rendered="true"] .textLayer span')
      .first()
      .waitFor();
    await expect.poll(() => drawnOnPdf(page)).toBeGreaterThan(0);
    await expect
      .poll(() =>
        sent.some(
          (s) => s.operation === "update" && s.request.mark_id === noisyId,
        ),
      )
      .toBe(true);
    const placed = sent.find(
      (s) => s.operation === "update" && s.request.mark_id === noisyId,
    )!;
    expect(placed.request.pdf).toBeTruthy();
    expect(placed.request).not.toHaveProperty("quote");

    // 2. A highlight made in 全文 across the formula keeps the visible words.
    await page.goto(`${w.origin}/?literature=${paper}&reader=doc`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    await page.evaluate((sheet) => {
      const block = [
        ...document.querySelectorAll<HTMLElement>(
          `${sheet} article > section[data-byte-start]`,
        ),
      ].find((b) => (b.textContent ?? "").includes("workbench"))!;
      const p = block.querySelector("p")!;
      const range = document.createRange();
      range.selectNodeContents(p);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
      p.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      p.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    }, sheet);
    await page.getByRole("toolbar", { name: "选中文字" }).waitFor();
    const kept = created(page);
    await page.keyboard.press("3");
    await kept;
    await expect
      .poll(() => sent.filter((s) => s.operation === "create").length)
      .toBe(1);
    const made = sent.find((s) => s.operation === "create")!.request;
    expect(made.quote).toBe("Synthetic literature workbench");
    expect(String(made.quote_prefix)).not.toContain("对照");
    expect(String(made.quote_suffix)).not.toContain("对照");
    expect(made.pdf).toBeNull();
    const madeId = String(made.mark_id);

    // …and is placed on the PDF, its place saved.
    await page.goto(`${w.origin}/?literature=${paper}&reader=pdf`);
    await page
      .locator('.reading-pdf-page[data-rendered="true"] .textLayer span')
      .first()
      .waitFor();
    await expect
      .poll(() =>
        sent.some(
          (s) => s.operation === "update" && s.request.mark_id === madeId,
        ),
      )
      .toBe(true);

    // 3. A highlight made on the PDF is drawn in 全文 over the formula.
    const before = sent.filter((s) => s.operation === "create").length;
    await page.evaluate(() => {
      const span = [
        ...document.querySelectorAll<HTMLElement>(
          '.reading-pdf-page[data-pdf-page="1"] .textLayer span',
        ),
      ].find((s) => (s.textContent ?? "").includes("Synthetic literature"))!;
      const text = span.firstChild as Text;
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, text.data.length);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
      span.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      span.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    });
    await page.getByRole("toolbar", { name: "选中文字" }).waitFor();
    const keptOnPdf = created(page);
    await page.keyboard.press("4");
    await keptOnPdf;
    await expect
      .poll(() => sent.filter((s) => s.operation === "create").length)
      .toBe(before + 1);
    await page.goto(`${w.origin}/?literature=${paper}&reader=doc`);
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    // All three marks are drawn on the paragraph with the formula.
    await expect.poll(() => drawnInText(page)).toBe(3);
    expect(w.errors).toEqual([]);
  } finally {
    await w.close();
  }
}, 180_000);
