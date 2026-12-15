import { afterAll, beforeAll, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";
import { readPage, type WebPageData } from "../src/page.js";

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
});
afterAll(async () => {
  await browser?.close();
});

/** Serves `html` at `url` and reads it the way the popup injects the reader. */
async function read(url: string, html: string): Promise<WebPageData> {
  const page = await browser.newPage();
  try {
    await page.route("**/*", (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: html }),
    );
    await page.goto(url);
    return await page.evaluate(readPage);
  } finally {
    await page.close();
  }
}

it("hands over the page as it is: address, title, every name and property meta, JSON-LD text", async () => {
  const ld =
    '{"@context":"https://schema.org","@type":"ScholarlyArticle","headline":"Argyrodite"}';
  const page = await read(
    "https://journal.test/article/abc?ref=list",
    `<html><head><title>Argyrodite | Journal</title>
      <meta name="citation_title" content="Argyrodite  electrolyte one">
      <meta name="citation_author" content="Smith, Alice">
      <meta name="citation_author" content="Lee, Bo">
      <meta name="citation_doi" content="doi:10.5555/ABC.1">
      <meta property="og:title" content="Argyrodite (og)">
      <meta name="DC.Publisher" content="Synthetic Press">
      <meta name="citation_pdf_url" content="/article/abc/pdf">
      <meta charset="utf-8"><meta http-equiv="refresh" content="999">
      <script type="application/ld+json">${ld}</script>
      <script type="application/ld+json">{not json</script>
    </head><body></body></html>`,
  );
  // Nothing is read into fields: no DOI, no PDF address, no cleaning.
  expect(page).toEqual({
    url: "https://journal.test/article/abc?ref=list",
    title: "Argyrodite | Journal",
    meta: [
      {
        attribute: "name",
        key: "citation_title",
        content: "Argyrodite  electrolyte one",
      },
      { attribute: "name", key: "citation_author", content: "Smith, Alice" },
      { attribute: "name", key: "citation_author", content: "Lee, Bo" },
      { attribute: "name", key: "citation_doi", content: "doi:10.5555/ABC.1" },
      { attribute: "property", key: "og:title", content: "Argyrodite (og)" },
      { attribute: "name", key: "DC.Publisher", content: "Synthetic Press" },
      {
        attribute: "name",
        key: "citation_pdf_url",
        content: "/article/abc/pdf",
      },
    ],
    // Invalid JSON-LD is handed over too: the library leaves it out and counts it.
    json_ld: [ld, "{not json"],
    is_pdf: false,
  });
  // No link that may be the PDF: no `links` at all (6.4.5).
  expect("links" in page).toBe(false);
});

it("says when the page is itself a PDF, and has no title when there is none", async () => {
  const page = await read(
    "https://repository.test/files/10.5555/pdfpage.pdf",
    "<html></html>",
  );
  expect(page).toEqual({
    url: "https://repository.test/files/10.5555/pdfpage.pdf",
    title: null,
    meta: [],
    json_ld: [],
    is_pdf: true,
  });
});

it("keeps within the contract: 500 meta, 5 JSON-LD blocks of 64 KiB, 512 KiB in all", async () => {
  const metas = Array.from(
    { length: 520 },
    (_, i) => `<meta name="k${i}" content="v${i}">`,
  ).join("");
  const big = `{"@type":"Article","text":"${"x".repeat(70 * 1024)}"}`;
  const blocks = [big, ...Array.from({ length: 6 }, (_, i) => `{"n":${i}}`)]
    .map((text) => `<script type="application/ld+json">${text}</script>`)
    .join("");
  const page = await read(
    "https://journal.test/limits",
    `<html><head>${metas}${blocks}</head></html>`,
  );
  expect(page.meta).toHaveLength(500);
  expect(page.meta.at(-1)).toEqual({
    attribute: "name",
    key: "k499",
    content: "v499",
  });
  // The block over 64 KiB is left out whole, then the first five are kept.
  expect(page.json_ld).toEqual(
    Array.from({ length: 5 }, (_, i) => `{"n":${i}}`),
  );
  const total = new TextEncoder().encode(JSON.stringify(page)).byteLength;
  expect(total).toBeLessThanOrEqual(512 * 1024);
});

it("hands over the links that may be the PDF, broadly: by type, address or text; absolute http(s), each address once (literature and materials 6.4.5)", async () => {
  const long = `https://journal.test/${"x".repeat(2048)}.pdf`;
  const words = "Download ".repeat(30);
  const page = await read(
    "https://journal.test/article/abc",
    `<html><head><base href="https://journal.test/article/">
      <link rel="alternate" type="application/pdf" href="abc/epdf">
      <link rel="stylesheet" href="/site.css">
    </head><body>
      <a href="/about">About</a>
      <a href="abc/pdf">Full text</a>
      <a href="/download?id=1">  Download
        PDF  (2 MB) </a>
      <a href="/file/1" type="Application/PDF"><img alt=""></a>
      <a href="https://journal.test/article/abc/pdf">PDF again</a>
      <a href="javascript:void('pdf')">PDF</a>
      <a href="mailto:pdf@journal.test">PDF desk</a>
      <a href="${long}">Long PDF</a>
      <a href="/text.pdf">${words}</a>
      <embed src="/embed/paper.pdf"><iframe src="/viewer?file=paper.PDF"></iframe>
      <object data="/object/doc"type="application/pdf">PDF</object>
      <embed src="/movie.mp4">
    </body></html>`,
  );
  expect(page.links).toEqual([
    {
      kind: "link",
      url: "https://journal.test/article/abc/epdf",
      type: "application/pdf",
      text: null,
    },
    {
      kind: "a",
      url: "https://journal.test/article/abc/pdf",
      type: null,
      text: "Full text",
    },
    {
      kind: "a",
      url: "https://journal.test/download?id=1",
      type: null,
      text: "Download PDF (2 MB)",
    },
    {
      kind: "a",
      url: "https://journal.test/file/1",
      type: "Application/PDF",
      text: null,
    },
    {
      kind: "a",
      url: "https://journal.test/text.pdf",
      type: null,
      text: words.trim().slice(0, 200),
    },
    {
      kind: "embed",
      url: "https://journal.test/embed/paper.pdf",
      type: null,
      text: null,
    },
    {
      kind: "iframe",
      url: "https://journal.test/viewer?file=paper.PDF",
      type: null,
      text: null,
    },
    {
      kind: "object",
      url: "https://journal.test/object/doc",
      type: "application/pdf",
      text: "PDF",
    },
  ]);
});

it("hands over at most 50 links, and gives up the links first, then JSON-LD, then meta to stay within 512 KiB", async () => {
  const anchors = Array.from(
    { length: 60 },
    (_, i) => `<a href="/files/${i}.pdf">PDF ${i}</a>`,
  ).join("");
  const many = await read(
    "https://journal.test/many",
    `<html>${anchors}</html>`,
  );
  expect(many.links).toHaveLength(50);
  expect(many.links?.at(-1)?.url).toBe("https://journal.test/files/49.pdf");
  // Text is cut at whole characters, within 200 UTF-16 units.
  const emoji = await read(
    "https://journal.test/emoji",
    `<html><meta charset="utf-8"><a href="/e.pdf">${"😀".repeat(150)}</a></html>`,
  );
  expect(emoji.links?.[0]?.text).toBe("😀".repeat(100));
  // The meta alone nearly fill the page: the links go, the JSON-LD stays.
  const fill = "x".repeat(512 * 1024 - 2500);
  const full = await read(
    "https://journal.test/full",
    `<html><head><meta name="big" content="${fill}">
      <script type="application/ld+json">{"@type":"Article"}</script>
    </head><body>${anchors}</body></html>`,
  );
  expect(full.json_ld).toEqual(['{"@type":"Article"}']);
  expect(full.meta).toHaveLength(1);
  expect(full.links!.length).toBeGreaterThan(0);
  expect(full.links!.length).toBeLessThan(50);
  const total = new TextEncoder().encode(JSON.stringify(full)).byteLength;
  expect(total).toBeLessThanOrEqual(512 * 1024);
  expect(
    new TextEncoder().encode(
      JSON.stringify({ ...full, links: [...full.links!, full.links![0]] }),
    ).byteLength,
  ).toBeGreaterThan(512 * 1024);
});
