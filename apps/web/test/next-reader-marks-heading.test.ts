import { EventEmitter } from "node:events";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";
import { readerView } from "./reader-controls.js";
import {
  observeMarkWrites,
  type MarkWriteRequest,
} from "./reader-mark-writes.js";

/**
 * A highlight made on the PDF, under a heading, in a paragraph whose
 * full text writes a word as a formula a little differently (the Owner's
 * “D–A–π–A” against “D-A- $\pi$ -A”, 2026-11-30): in 全文 it covers its own
 * words only, not the heading's last letter; its full-text place is the
 * paragraph; back on the PDF it is still drawn from its own place.
 */
const TEXT =
  "# Results\n\nSynthetic $literatre$ workbench, measured twice under the same conditions.";
const sheet = ".reader-view:not([hidden])";
const drawnOnPdf = (page: Page) =>
  page.locator('.reading-pdf-page[data-pdf-page="1"] .mark-highlight').count();

it("keeps a PDF highlight under a heading to its own words in 全文, and drawn on the PDF after (reading-experience 2.5)", async () => {
  const w = await nextWorkspace({
    ready: "body",
    setup: async (env) => env.setText(TEXT),
  });
  const marks = observeMarkWrites(w.page);
  try {
    const page = w.page,
      paper = w.env.parseRequest.literature_id;
    await page.setViewportSize({ width: 1440, height: 900 });
    const sent = marks.sent;
    await page.goto(`${w.origin}/?literature=${paper}&reader=pdf`);
    await page
      .locator('.reading-pdf-page[data-rendered="true"] .textLayer span')
      .first()
      .waitFor();
    // 1. On the PDF: the first line, green.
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
    const kept = page.waitForResponse(
      (response) =>
        response.url().includes("/api/v1/maintenance/marks") &&
        (response.request().postData() ?? "").includes('"operation":"create"'),
    );
    await page.keyboard.press("3");
    await kept;
    await expect.poll(() => drawnOnPdf(page)).toBeGreaterThan(0);
    const id = String(
      sent.find((s) => s.operation === "create")!.request.mark_id,
    );

    // 2. 全文: drawn on the paragraph's words only; its place is the paragraph.
    await readerView(page, "全文");
    await expect
      .poll(() =>
        page.evaluate(() =>
          [...(CSS.highlights.get("mark-green") ?? [])].map((r) =>
            (r as Range).toString(),
          ),
        ),
      )
      .toEqual([expect.stringMatching(/^Synthetic/u)]);
    await expect
      .poll(() =>
        sent.some((s) => s.operation === "update" && s.request.mark_id === id),
      )
      .toBe(true);
    const placed = sent.find(
      (s) => s.operation === "update" && s.request.mark_id === id,
    )!.request.document as { start_utf8: number; end_utf8: number };
    const paragraph = await page.evaluate((sheet) => {
      const block = [
        ...document.querySelectorAll<HTMLElement>(
          `${sheet} article > section[data-byte-start]`,
        ),
      ].find((b) => (b.textContent ?? "").includes("workbench"))!;
      return {
        start_utf8: Number(block.dataset.byteStart),
        end_utf8: Number(block.dataset.byteEnd),
      };
    }, sheet);
    expect(placed).toMatchObject(paragraph);
    expect(paragraph.start_utf8).toBeGreaterThan(0);

    // 3. Back on the PDF: still drawn, from its own place.
    await readerView(page, "pdf");
    await page
      .locator('.reading-pdf-page[data-rendered="true"] .textLayer span')
      .first()
      .waitFor();
    await expect.poll(() => drawnOnPdf(page)).toBeGreaterThan(0);
    expect(w.errors).toEqual([]);
  } finally {
    marks.stop();
    await w.close();
  }
}, 180_000);

it("unbinds the mark-write observer on stop and isolates consecutive cases", () => {
  const emitter = new EventEmitter();
  const emit = (url: string, payload: unknown) => {
    const request: MarkWriteRequest = {
      url: () => url,
      postDataJSON: () => payload,
    };
    emitter.emit("request", request);
  };

  const first = observeMarkWrites(emitter);
  emit("/api/v1/maintenance/marks", {
    request: { operation: "list", request: {} },
  });
  emit("/api/v1/maintenance/marks", {
    request: { operation: "create", request: { mark_id: "m-1" } },
  });
  expect(first.sent).toEqual([
    { operation: "create", request: { mark_id: "m-1" } },
  ]);
  expect(emitter.listenerCount("request")).toBe(1);

  first.stop();
  expect(emitter.listenerCount("request")).toBe(0);
  emit("/api/v1/maintenance/marks", {
    request: { operation: "update", request: { mark_id: "m-1" } },
  });
  expect(first.sent).toHaveLength(1);

  const second = observeMarkWrites(emitter);
  emit("/api/v1/maintenance/marks", {
    request: { operation: "create", request: { mark_id: "m-2" } },
  });
  expect(second.sent).toEqual([
    { operation: "create", request: { mark_id: "m-2" } },
  ]);
  expect(first.sent).toHaveLength(1);
  second.stop();
  expect(emitter.listenerCount("request")).toBe(0);
});
