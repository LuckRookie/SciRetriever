import { expect, it } from "vitest";
import { draftPdf } from "./draft-fixture.js";
import {
  libraryStatus,
  nextWorkspace,
  selectAllLoaded,
} from "./next-workspace-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";
import { readerLanguage } from "./reader-controls.js";

/** Long enough that the paragraphs are translated in several requests. */
const paragraph = (n: number) =>
  `Paragraph ${n} says that ${"the measured rate stays the same in every plate. ".repeat(28).trim()}`;
const TEXT = [
  "# Cooling rates",
  ...Array.from({ length: 6 }, (_, i) => paragraph(i + 1)),
].join("\n\n");

/**
 * ADR 0089 against the service itself, its parser and its model faked: from
 * the library's dialog to a paper read in translation while the rest of it
 * is still being translated.
 */
it("parses and translates a paper from the library: 打开 as soon as it can be read, its translated paragraphs first, the rest as they come", async () => {
  const w = await nextWorkspace({ setup: draftPdf });
  let release!: () => void;
  const rest = new Promise<void>((open) => (release = open));
  try {
    const page = w.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    w.env.setText(TEXT);
    w.env.setTranslation(async ({ units }) => {
      // The last paragraphs wait.
      if (units.some((u) => /^Paragraph [56] /u.test(u.text))) await rest;
      return {
        translations: units.map((u) => ({
          id: u.id,
          translation: `译文：${u.text}`,
        })),
      };
    });
    await libraryStatus(page, "整理未完成");
    await selectAllLoaded(page);
    await page
      .getByRole("region", { name: "文献选择" })
      .getByRole("button", { name: /^解析全文 \d+$/ })
      .click();
    const dialog = page.getByRole("dialog", { name: "解析全文" });
    await dialog.getByText(/^翻译约用 输入 [\d,–]+ \/ 输出/u).waitFor();
    await dialog.getByRole("button", { name: "解析并翻译 1 篇" }).click();
    // “进行中” stands folded beside the selection bar.
    await page.locator(".progress-chip").click();
    const item = page
      .getByRole("region", { name: "进行中" })
      .getByRole("listitem", { name: /^解析全文 · / });
    await item
      .getByText(/^全文可读，正在翻译 \d+ \/ \d+ 段$/u)
      .waitFor({ timeout: 30_000 });
    await item.getByRole("button", { name: "打开", exact: true }).click();
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    expect(new URL(page.url()).searchParams.get("literature")).toBe(missingId);
    await readerLanguage(page, "translation");
    const block = (n: number) =>
      page
        .locator(".reader-view:not([hidden]) article > section")
        .filter({ hasText: `Paragraph ${n} says` })
        .first();
    await expect
      .poll(() => block(1).locator(".reading-translation").innerText(), {
        timeout: 20_000,
      })
      .toMatch(/^译文：Paragraph 1 /u);
    // Not translated yet: the original, unlabelled; the header says how far.
    expect(await block(6).locator(".reading-translation").count()).toBe(0);
    expect(await page.locator(".reading-untranslated").count()).toBe(0);
    const line = page.locator(
      ".reader-view:not([hidden]) .reader-page-header-line-text",
    );
    await expect
      .poll(() => line.innerText())
      .toMatch(/^正在翻译 \d+ \/ \d+ 段$/u);
    release();
    await block(6).locator(".reading-translation").waitFor({ timeout: 30_000 });
    await expect.poll(() => line.count(), { timeout: 20_000 }).toBe(0);
    await page
      .locator(".reading-long-document", { hasText: "译自未校对的全文" })
      .waitFor();
    // Nobody proofread it, and nothing did so unasked.
    expect((await w.env.app.archive.status(missingId)).status).not.toBe(
      "READY",
    );
    expect(w.errors).toEqual([]);
  } finally {
    release();
    await w.close();
  }
}, 150_000);
