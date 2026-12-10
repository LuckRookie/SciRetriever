/**
 * Opening a PDF in the reader (reading-experience 5.1, 6.3, 6.4): the first
 * page waits only for what it needs — the paper's details, its material and
 * the PDF's bytes. The full text's reads (`document-default`,
 * `document-describe`) and the side reads (annotation, outline, marks,
 * parts, reading status, attachments, the translated page) come after it,
 * and each is asked once. Numbers go to the console with
 * SCIRETRIEVER_OPEN_REPORT set.
 */
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { nextWorkspace } from "./next-workspace-fixture.js";

const FIRST_PAGE = '.reading-pdf-page[data-pdf-page="1"][data-rendered="true"]';
/** Reads a first PDF page never needs: they wait for it. */
const LATER = [
  "document-default",
  "document-describe",
  "document-annotation",
  "document-outline",
  "document-segments",
  "document-parts",
  "marks",
  "reading-status",
  "attachments",
];
const name = (url: string) => {
  const path = new URL(url).pathname;
  return path.startsWith("/api/v1/query/material-bytes")
    ? "material-bytes"
    : path.replace(/^\/api\/(?:v1\/query\/)?/u, "");
};

/** The version's structure annotation, as the segments name it (one page). */
async function annotated(page: Page) {
  const id = "a".repeat(64);
  await page.route(
    (url) => url.pathname === "/api/v1/query/document-segments",
    async (route) => {
      const response = await route.fetch();
      const value = await response.json();
      value.result.annotation_id = id;
      await route.fulfill({ response, json: value });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/v1/query/document-annotation",
    async (route) => {
      const request = route.request().postDataJSON() as {
        request: { document_version_id: string };
      };
      const annotation = {
        schema_version: 2,
        annotation_id: id,
        document_version_id: request.request.document_version_id,
        part: "main",
        arrangement_id: "b".repeat(64),
        method: { generator: "arrangement-v1", method_sha256: "c".repeat(64) },
        manual_revision: 0,
        sections: [],
        segment_roles: [],
        figures: [],
        references: [],
        body_content_leaf_ids: [],
      };
      await route.fulfill({
        json: {
          protocol_version: 1,
          result: {
            annotation_id: id,
            text: JSON.stringify(annotation),
            continuation: null,
          },
        },
      });
    },
  );
}

/**
 * Opens the paper in its PDF and records, in the page's own clock, when each
 * request started and when the first page was drawn (`READER_PAINTED`).
 * `hold`: these reads are answered only once the first page is on screen (or
 * after 15 s); `delay`: every query waits this long first, as a busy
 * server's queue does.
 */
async function open(options: { hold?: readonly string[]; delay?: number }) {
  const w = await nextWorkspace({ ready: "body", translation: false });
  const page = w.page,
    id = w.env.parseRequest.literature_id;
  await page.setViewportSize({ width: 1440, height: 900 });
  await annotated(page);
  await page.addInitScript(() => {
    performance.setResourceTimingBufferSize(2000);
    addEventListener("sciretriever:reader-painted", () => {
      const at = window as unknown as { painted?: number };
      at.painted ??= performance.now();
    });
  });
  let shown = false;
  let release: () => void = () => {};
  const released = new Promise<void>((done) => {
    release = done;
    setTimeout(done, 15_000);
  });
  const answeredBeforePage: string[] = [];
  await page.route(
    (url) => url.pathname.startsWith("/api/v1/query/"),
    async (route) => {
      const asked = name(route.request().url());
      if (options.delay)
        await new Promise((done) => setTimeout(done, options.delay));
      if (options.hold?.includes(asked)) {
        await released;
        if (!shown) answeredBeforePage.push(asked);
      }
      await route.fallback();
    },
  );
  await page.goto(`${w.origin}/?literature=${id}&reader=pdf`);
  await page.locator(FIRST_PAGE).waitFor({ timeout: 30_000 });
  shown = true;
  release();
  // Everything the open asks for, the later reads included; then the side
  // panel, hidden at first in the PDF, is opened and reads its own.
  await page.waitForTimeout(2500);
  const asked = () =>
    page.evaluate(() =>
      performance
        .getEntriesByType("resource")
        .filter((e) => new URL(e.name).pathname.startsWith("/api/"))
        .map((e) => ({ url: e.name, at: e.startTime })),
    );
  const closed = (await asked()).length;
  await page.locator('button[aria-label="显示信息"]').first().click();
  await page
    .locator('.reader-information [aria-label="章节、图表与参考文献"]')
    .waitFor();
  await page.waitForTimeout(1500);
  const painted = await page.evaluate(
    () => (window as unknown as { painted?: number }).painted ?? 0,
  );
  const requests = (await asked()).map((r) => ({
    name: name(r.url),
    at: r.at,
  }));
  const count = (asked: string) =>
    requests.filter((r) => r.name === asked).length;
  const before = requests.filter((r) => r.at <= painted).map((r) => r.name);
  const report = {
    firstPageMs: Math.round(painted),
    beforePaint: before.length,
    beforePaintNames: [...new Set(before)].sort(),
    total: requests.length,
    panelClosed: closed,
    counts: Object.fromEntries(
      [...new Set(requests.map((r) => r.name))]
        .sort()
        .map((asked) => [asked, count(asked)]),
    ),
    answeredBeforePage,
  };
  if (process.env.SCIRETRIEVER_OPEN_REPORT)
    console.log(`open-requests ${JSON.stringify(report)}`);
  return { w, page, report, before, count };
}

it("draws the first PDF page before the full text's reads are answered, then reads each once (spec 5.1, 6.3)", async () => {
  const { w, report, before, count } = await open({
    hold: ["document-default", "document-describe"],
  });
  try {
    // The page showed while the full text's reads were held back.
    expect(report.answeredBeforePage).toEqual([]);
    expect(report.firstPageMs).toBeGreaterThan(0);
    expect(report.firstPageMs).toBeLessThan(15_000);
    // Before it: only the details, the material and its bytes.
    expect(before.filter((asked) => LATER.includes(asked))).toEqual([]);
    expect(before).toContain("material-evidence");
    expect(before).toContain("material-bytes");
    // After it: each read once, the side panel's included.
    expect(count("material-evidence")).toBe(1);
    expect(count("document-default")).toBe(1);
    expect(count("document-describe")).toBe(1);
    expect(count("document-annotation")).toBe(1);
    expect(count("document-outline")).toBe(1);
    expect(w.errors.filter((e) => !/Failed to load resource/u.test(e))).toEqual(
      [],
    );
  } finally {
    await w.close();
  }
}, 120_000);

it("asks nothing the first page does not need before it, under a busy server", async () => {
  const { w, report } = await open({ delay: 150 });
  try {
    expect(report.beforePaintNames.filter((n) => LATER.includes(n))).toEqual(
      [],
    );
  } finally {
    await w.close();
  }
}, 120_000);
