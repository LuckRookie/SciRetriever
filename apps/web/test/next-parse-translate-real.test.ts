import { parseLiterature } from "@sciretriever/contracts";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { createTaskOperations } from "../../server/src/entry/task-operations.js";
import {
  FIXTURE_LITERATURE,
  workbenchPdf,
} from "../../server/src/workbench/synthetic-fixture.js";
import { draftPdf } from "./draft-fixture.js";
import {
  libraryStatus,
  nextWorkspace,
  selectAllLoaded,
} from "./next-workspace-fixture.js";
import { missingId } from "./processor-workspace-fixture.js";
import { readerLanguage, readerView } from "./reader-controls.js";

/** “解析并翻译” from the library over its `count` unfinished papers; “进行中” then. */
async function parseAndTranslate(page: Page, count: number) {
  await libraryStatus(page, "整理未完成");
  await selectAllLoaded(page);
  await page
    .getByRole("region", { name: "文献选择" })
    .getByRole("button", { name: `解析全文 ${count}`, exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "解析全文" });
  await dialog.getByText(/^翻译约用 输入 [\d,–]+ \/ 输出/u).waitFor();
  await dialog
    .getByRole("button", { name: `解析并翻译 ${count} 篇`, exact: true })
    .click();
  // “进行中” stands folded beside the selection bar.
  await page.locator(".progress-chip").click();
  return page.getByRole("region", { name: "进行中" });
}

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
    const running = await parseAndTranslate(page, 1);
    const item = running.getByRole("listitem", { name: /^解析全文 · / });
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

it("offers 校对全文 on a paper that is done while its task still works on another, and stops asking after it (ADR 0089)", async () => {
  const secondId = "00000000-0000-0000-0000-000000005201";
  const w = await nextWorkspace({
    setup: async (env) => {
      await draftPdf!(env);
      await env.app.database.putLiterature(
        parseLiterature({
          ...FIXTURE_LITERATURE,
          literature_id: secondId,
          meta_literature_id: "00000000-0000-0000-0000-000000005202",
          metadata: {
            ...FIXTURE_LITERATURE.metadata,
            title: "Second source",
            identifiers: [],
          },
        }),
      );
      await env.app.database.collectLiteratures([secondId]);
      await env.app.maintenance!.ingestPdf({
        literature_id: secondId,
        bytes: workbenchPdf("10.1000/second"),
      });
    },
  });
  let release!: () => void;
  const other = new Promise<void>((open) => (release = open));
  try {
    const page = w.page;
    w.env.setText("# Cooling rates\n\nParagraph 1 says little.");
    // One paper goes through; the other waits for the parser.
    let parses = 0;
    w.env.setParseHook(async () => {
      if (parses++) await other;
    });
    const running = await parseAndTranslate(page, 2);
    await running.getByText("全文 1 · 已译 1 / 2").waitFor({ timeout: 40_000 });
    // Opened from the list: this page knows which papers its task is over.
    const [job] = await w.env.app.jobs!.listJobs(1),
      { targets } = await createTaskOperations(w.env.app)!.read(job!.job_id),
      done = targets.find((target) => target.stage === "completed")!;
    await page
      .getByText(
        done.literature_id === secondId ? "Second source" : "Unparsed source",
        { exact: true },
      )
      .first()
      .click();
    await page.getByRole("button", { name: "打开阅读", exact: true }).click();
    await page.locator('.react-reader[data-reading-ready="true"]').waitFor();
    await readerView(page, "doc");
    await readerLanguage(page, "translation");
    const note = page.locator(
      ".reader-view:not([hidden]) .reading-long-document",
      { hasText: "译自未校对的全文" },
    );
    await note.waitFor();
    await page.waitForTimeout(5000);
    let described = 0;
    page.on("request", (r) => {
      if (new URL(r.url()).pathname.endsWith("/document-describe")) described++;
    });
    await page.waitForTimeout(8000);
    expect(described).toBe(0);
    expect(
      await page.locator(".reader-page-header-line-text").allInnerTexts(),
    ).toEqual([]);
    await note.getByRole("button", { name: "校对全文" }).click();
    await page
      .getByRole("dialog", { name: "解析全文" })
      .getByRole("button", { name: "解析并校对 1 篇" })
      .waitFor();
    // The task itself is still at the other paper.
    expect((await w.env.app.jobs!.listJobs(1))[0]!.status).toBe("running");
    expect(w.errors).toEqual([]);
  } finally {
    release();
    await w.close();
  }
}, 150_000);
