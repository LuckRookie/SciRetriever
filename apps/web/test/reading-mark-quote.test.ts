import { expect, it } from "vitest";

/**
 * A mark's quote and the words around it are the author's visible words
 * only (reading-experience 2.5, 3.3.6): a formula once, as drawn (not its
 * MathML too), none of the source control's “对照 PDF 自带的文字”, margin
 * notes or what 概览 and 脉络 add. A quote saved before that is looked for
 * by the clean words of its place.
 */
it("takes a quote and its context from the author's visible words only", async () => {
  const { build } = await import("esbuild");
  const { chromium } = await import("playwright");
  const script = await build({
    stdin: {
      contents:
        'export { authorWords, cleanQuote, visibleText, withoutUiWords } from "./apps/web/src/reading/marks.ts";',
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "iife",
    globalName: "Marks",
    platform: "browser",
  });
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox"],
  });
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ content: script.outputFiles[0]!.text });
    const out = await page.evaluate(() => {
      const M = (
        window as unknown as {
          Marks: {
            authorWords(range: Range): string;
            cleanQuote(quote: string, clean: string): string | null;
            visibleText(markdown: string): string;
            withoutUiWords(text: string): string;
          };
        }
      ).Marks;
      // A paragraph as the full text draws it: the source control, then
      // the words with a formula (KaTeX: MathML, then the visible HTML).
      document.body.innerHTML =
        '<section data-byte-start="0" data-byte-end="60"><button class="reading-block-source">对照 PDF 自带的文字</button>' +
        '<p id="p">with D-A-<span class="katex"><span class="katex-mathml"><math><mi>𝜋</mi></math></span><span class="katex-html" aria-hidden="true"><span>π</span></span></span>-A structure</p>' +
        '<div class="rl-pi rl-below"><p>方法 a note</p></div></section>';
      const section = document.querySelector("section")!;
      const range = document.createRange();
      range.setStartBefore(section.firstChild!);
      range.setEndAfter(section.lastChild!);
      return {
        words: M.authorWords(range).replace(/\s+/gu, " ").trim(),
        visible: M.visibleText("with D-A-$\\pi$-A structure"),
        labels: M.withoutUiWords(
          "ple organic dye 对照 PDF 自带的文字Auxiliary acceptor 对照 PDF 自带的文字ABSTRACT",
        ),
        clean: M.cleanQuote(
          "with D-A- 𝜋 π -A structure 对照 PDF 自带的文字",
          "Two dyes with D-A-π-A structure were made.",
        ),
      };
    });
    expect(out.words).toBe("with D-A-π-A structure");
    expect(out.visible).toBe("with D-A-π-A structure");
    expect(out.labels).toBe("ple organic dye Auxiliary acceptor ABSTRACT");
    expect(out.clean).toBe("withd-a-π-astructure");
  } finally {
    await browser.close();
  }
}, 30_000);
