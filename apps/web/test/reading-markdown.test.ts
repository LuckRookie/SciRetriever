import { expect, it } from "vitest";
import { markdownBlocks, markdown } from "../src/reading/markdown.js";

it("maps normalized Markdown blocks back to original UTF-8 boundaries including CRLF and non-BMP text", () => {
  const text = "# 标题🙂\r\n\r\nαβ content.\r\n";
  const blocks = markdownBlocks(text),
    bytes = Buffer.from(text);
  expect(bytes.subarray(blocks[0]!.start, blocks[0]!.end).toString()).toBe(
    "# 标题🙂",
  );
  const paragraph = blocks.find((b) => b.token.type === "paragraph")!;
  expect(paragraph.start).toBe(bytes.indexOf(Buffer.from("αβ")));
  expect(
    bytes.subarray(paragraph.start, paragraph.end).toString().trimEnd(),
  ).toBe("αβ content.");
  const unsafe = markdown.parse(
    '<img src="https://example.invalid/tracker" onerror="alert(1)"> [x](javascript:alert(1)) ![x](https://example.invalid/image)',
    { async: false },
  );
  expect(unsafe).not.toMatch(/<img|href="javascript:/);
  expect(unsafe).toContain("&lt;img");
  const pending = markdown.parse("![](images/content-hash.png)", {
    async: false,
  });
  expect(pending).toContain('data-resource="images/content-hash.png"');
  expect(pending).toContain(">图片待加载</span>");
  expect(pending).not.toContain("图片：images/");
});

it("keeps glued inline formulas inline and draws plain Unicode in a formula", () => {
  // A real paper's text: one formula's closing `$` runs into the next's
  // opening `$`. It once opened a display formula that swallowed 15 KB of
  // text, figures and tables up to the next `$$`.
  const text =
    "MP: $177–178^{\\circ}C.$${}^{1}\\mathbf{H}$ NMR $(300\\,\\mathrm{MHz}$, DMSO).\n\n" +
    "![](images/figure.jpg)\n\nFig. 2. Absorption spectra $(3\\times$$10^{-5}\\,\\mathrm{M})$.\n\n" +
    "Then a formula on its own lines:\n$$\nE = h \\nu\n$$\n\nAnd the end.";
  const blocks = markdownBlocks(text).filter((b) => b.token.type !== "space");
  expect(blocks.map((b) => b.token.type)).toEqual([
    "paragraph",
    "paragraph",
    "paragraph",
    "paragraph",
    "displayMath",
    "paragraph",
  ]);
  const html = markdown.parse(text, { async: false });
  expect(html).not.toContain("katex-error");
  expect(html).toContain('data-resource="images/figure.jpg"');
  expect(html.match(/class="katex-display"/g)).toHaveLength(1);
});

it("draws \\AA as an ångström and a formula KaTeX refuses as its source, never in red", () => {
  // Nature Communications p. 8: “(λ = 0.71073\AA)”, a text-mode command
  // KaTeX refuses in math mode.
  const html = markdown.parseInline("波长 $\\lambda = 0.71073\\AA$。", {
    async: false,
  }) as string;
  expect(html).toContain('class="katex"');
  expect(html).not.toContain("katex-error");
  expect(html).toContain("˚");
  // The stored text is not rewritten: the TeX annotation keeps `\AA`.
  expect(html).toContain("0.71073\\AA</annotation>");
  const refused = markdown.parseInline("得 $\\notacommand{x}$。", {
    async: false,
  }) as string;
  expect(refused).toMatch(
    /<span class="katex-error" title="[^"]*">\\notacommand\{x\}<\/span>/u,
  );
  expect(refused).not.toMatch(/color|#cc0000/u);
});

// Real Chromium work reached 1.8 s under Full (36/12) load, too close to the 5 s default.
it("renders corrected HTML tables with spans and math while refusing active markup and remote resources", async () => {
  const { build } = await import("esbuild");
  const { chromium } = await import("playwright");
  const script = await build({
    entryPoints: ["apps/web/src/reading/markdown.ts"],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "ReadingMarkdown",
    platform: "browser",
  });
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox"],
  });
  try {
    const page = await browser.newPage();
    const requests: string[] = [];
    page.on("request", (request) => requests.push(request.url()));
    await page.setContent("<main></main>");
    await page.addScriptTag({ content: script.outputFiles[0]!.text });
    await page.evaluate(() => {
      const renderer = (
        window as unknown as {
          ReadingMarkdown: {
            markdown: {
              parse(text: string, options: { async: false }): string;
            };
          };
        }
      ).ReadingMarkdown.markdown;
      document.querySelector("main")!.innerHTML = renderer.parse(
        '<table onclick="window.attacked=true" style="background:url(https://example.invalid/style)"><caption>Original data</caption><thead><tr><th colspan="2">$E=mc^2$</th></tr></thead><tbody><tr><td rowspan="2">α</td><td>4.2 eV <sub>2</sub><img src="https://example.invalid/tracker"><img src="images/saved.png" onerror="window.attacked=true"></td></tr><tr><td>NR<script>window.attacked=true</script><iframe src="https://example.invalid/frame"></iframe></td></tr></tbody></table>',
        { async: false },
      );
    });
    expect(await page.locator("table").count()).toBe(1);
    expect(await page.locator("th").getAttribute("colspan")).toBe("2");
    expect(await page.locator("td").first().getAttribute("rowspan")).toBe("2");
    expect(await page.locator("table").innerText()).toContain("4.2 eV");
    expect(await page.locator(".katex").count()).toBe(1);
    expect(
      await page
        .locator(
          "table img, table script, table iframe, table [onclick], table [style*='example.invalid']",
        )
        .count(),
    ).toBe(0);
    expect(
      await page.locator(".reading-resource").getAttribute("data-resource"),
    ).toBe("images/saved.png");
    await page.locator("table").click();
    expect(await page.evaluate(() => Object.hasOwn(window, "attacked"))).toBe(
      false,
    );
    expect(await page.locator("table").getAttribute("style")).toBeNull();
    expect(requests).toEqual([]);
  } finally {
    await browser.close();
  }
}, 30_000);

/**
 * Owner 2026-12-10 (F33): a display formula wider than the text column was
 * cut off on the left, and its equation number lay over its end. The page
 * here is the reader's text column with the reader's and KaTeX's own
 * stylesheets, KaTeX's unlayered as in the app, at the column widths of a
 * 1440 px, a 900 px and a 640 px desk.
 */
const DISPLAY_FORMULAS = {
  wideTagged:
    "\\Delta F = -\\log \\mathbb{E}_a\\left[\\exp(-\\Phi)\\right], \\quad \\Phi(x) = U_b(T(x)) - U_a(x) - \\log\\left|\\nabla T(x)\\right| - \\sum_{i=1}^{N} \\frac{\\partial^2 U_b}{\\partial x_i^2} + \\overrightarrow{AB} \\tag{5}",
  narrowTagged: "\\overrightarrow{AB} = \\frac{a^2}{b_i^2} \\tag{2}",
  wideUntagged:
    "\\Phi(x) = U_b(T(x)) - U_a(x) - \\log\\left|\\nabla T(x)\\right| + \\int_0^{\\infty} \\frac{e^{-\\beta U(x)}}{Z} \\, dx - \\sum_{k=1}^{K} \\frac{\\lambda_k}{k!} - \\overrightarrow{v_1 v_2} + \\sum_{k=1}^{K} \\frac{\\lambda_k}{k!}",
  narrowUntagged: "E = h\\nu",
};
async function displayMathPage(
  browser: import("playwright").Browser,
  column: number,
) {
  const { readFile } = await import("node:fs/promises");
  const { resolve } = await import("node:path");
  const { build } = await import("esbuild");
  const katexDir = resolve("apps/web/node_modules/katex/dist");
  const script = await build({
    entryPoints: ["apps/web/src/reading/markdown.ts"],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "ReadingMarkdown",
    platform: "browser",
  });
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  await page.route("http://reader.test/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/")
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html><head><meta charset="utf-8"><style>@layer tokens, base, components, pages;</style><link rel="stylesheet" href="/reader/katex.css"></head><body style="margin:0;background:#fff"><div class="react-reader" style="height:auto;overflow:visible"><article class="reading-article" style="width:${column}px;max-width:none;margin:0 24px;font-family:serif"></article></div></body></html>`,
      });
    if (path === "/reader/katex.css")
      return route.fulfill({
        contentType: "text/css",
        body: await readFile(resolve(katexDir, "katex.min.css")),
      });
    if (path.startsWith("/reader/fonts/"))
      return route.fulfill({
        body: await readFile(resolve(katexDir, "fonts", path.slice(14))),
      });
    return route.abort();
  });
  await page.goto("http://reader.test/");
  await page.addStyleTag({
    content: await readFile(
      "apps/web/src/app/features/reader/reading.css",
      "utf8",
    ),
  });
  await page.addScriptTag({ content: script.outputFiles[0]!.text });
  await page.evaluate((formulas) => {
    const { markdown } = (
      window as unknown as {
        ReadingMarkdown: {
          markdown: { parse(text: string, o: { async: false }): string };
        };
      }
    ).ReadingMarkdown;
    document.querySelector("article")!.innerHTML = markdown.parse(
      Object.entries(formulas)
        .map(([name, tex]) => `${name}:\n\n$$\n${tex}\n$$\n`)
        .join("\n"),
      { async: false },
    );
    const displays = document.querySelectorAll(".katex-display");
    Object.keys(formulas).forEach((name, i) =>
      displays[i]!.setAttribute("data-case", name),
    );
  }, DISPLAY_FORMULAS);
  await page.evaluate(() => document.fonts.ready);
  return page;
}

it("keeps a display formula reachable on both sides and its number clear of it (F33)", async () => {
  const { chromium } = await import("playwright");
  const { sheetGeometry } = await import(
    "../src/app/features/reader/geometry.js"
  );
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox"],
  });
  try {
    for (const desk of [1440, 900, 640]) {
      const column = sheetGeometry(desk, 20).column;
      const page = await displayMathPage(browser, column);
      const measure = (name: string, scroll: "start" | "end") =>
        page.evaluate(
          ([name, scroll]) => {
            const box = document.querySelector<HTMLElement>(
              `.katex-display[data-case="${name}"]`,
            )!;
            box.scrollLeft = scroll === "start" ? 0 : box.scrollWidth;
            const rect = (el: Element) => {
              const r = el.getBoundingClientRect();
              return {
                left: r.left,
                right: r.right,
                top: r.top,
                bottom: r.bottom,
              };
            };
            const bases = [
              ...box.querySelectorAll(".katex-html > .katex-base"),
            ];
            // The number as drawn: its text, not the room it keeps.
            const tag = box.querySelector(".katex-html > .katex-tag > .mord");
            // What is drawn: glyphs, rules and arrows, not KaTeX's struts.
            const ink = [
              ...box.querySelectorAll(
                ".katex-html :is(.mord, .mbin, .mrel, .mopen, .mclose, .mop, .mpunct, .frac-line, svg)",
              ),
            ]
              .map(rect)
              .filter((r) => r.right > r.left && r.bottom > r.top);
            return {
              box: rect(box),
              clientWidth: box.clientWidth,
              scrollWidth: box.scrollWidth,
              first: rect(bases[0]!),
              last: rect(bases.at(-1)!),
              tag: tag && rect(tag),
              top: Math.min(...ink.map((r) => r.top)),
              bottom: Math.max(...ink.map((r) => r.bottom)),
              em: parseFloat(
                getComputedStyle(box.querySelector(".katex")!).fontSize,
              ),
            };
          },
          [name, scroll] as const,
        );
      for (const name of Object.keys(DISPLAY_FORMULAS)) {
        const where = `${name}, ${desk} px desk, ${column} px column`;
        const start = await measure(name, "start"),
          end = await measure(name, "end");
        const wide = name.startsWith("wide");
        // Nothing tall is cut: every glyph lies inside the box's height.
        expect(start.top, where).toBeGreaterThanOrEqual(start.box.top - 0.5);
        expect(start.bottom, where).toBeLessThanOrEqual(start.box.bottom + 0.5);
        if (wide) {
          expect(start.scrollWidth, where).toBeGreaterThan(start.clientWidth);
          // Scrolled to the start, the formula's first glyph is in the box.
          expect(start.first.left, where).toBeGreaterThanOrEqual(
            start.box.left - 0.5,
          );
          expect(start.first.left, where).toBeLessThan(
            start.box.left + start.em,
          );
          // Scrolled to the end, its last piece is in the box too.
          const last = end.tag ?? end.last;
          expect(last.right, where).toBeLessThanOrEqual(end.box.right + 0.5);
          expect(last.right, where).toBeGreaterThan(end.box.right - start.em);
        } else {
          expect(start.scrollWidth, where).toBe(start.clientWidth);
          // A formula that fits stays centred in the column.
          const middle = (start.first.left + start.last.right) / 2;
          expect(
            Math.abs(middle - (start.box.left + start.box.right) / 2),
            where,
          ).toBeLessThan(1);
        }
        if (name.endsWith("Tagged"))
          // The number never lies over the formula: at least 1em after it,
          // at the column's right edge when the formula fits.
          for (const m of wide ? [start, end] : [start]) {
            expect(m.tag!.left - m.last.right, where).toBeGreaterThanOrEqual(
              m.em - 0.5,
            );
            if (!wide)
              expect(Math.abs(m.tag!.right - m.box.right), where).toBeLessThan(
                1,
              );
          }
        else expect(start.tag, where).toBeNull();
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
}, 60_000);
